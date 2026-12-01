-- Project CLR: require the authenticator step (aal2) for all application data access (ADR-0022).
-- Fixes penetration-test finding F-07: the app enforced MFA only in the web proxy, so a password-only
-- session (JWT aal='aal1') was accepted as fully authenticated by the Data API. This enforces the
-- authenticator step in the database, the same place the data lives, so the proxy can no longer be
-- bypassed. The MFA enrollment/verify flow runs at aal1 and must keep working; the few things it
-- touches (reading one's own user_roles row, inserting one's own audit_events row, is_owner(),
-- complete_authenticator_reset()) are left reachable at aal1 (is_owner just returns false then).
-- Depends on all earlier migrations.

-- 1. The assurance-level test. True only when the request completed the authenticator step.
create function public.is_aal2()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(auth.jwt() ->> 'aal', '') = 'aal2';
$$;
revoke execute on function public.is_aal2() from public;
grant execute on function public.is_aal2() to anon, authenticated, service_role;

-- 2. Gate the central authorization helpers: an aal1 session is treated as having no access. Every
--    RLS policy and RPC that authorizes through these now denies an aal1 session. Gating is_owner()
--    also covers admin_set_role / admin_request_reset (which authorize via is_owner) and the
--    user_roles "owner reads all" policy; is_owner stays callable at aal1 and simply returns false,
--    so the site header still renders during MFA.
create or replace function public.is_owner()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.is_aal2() and exists (
    select 1 from public.user_roles
    where user_id = auth.uid() and permission_level = 'owner'
  );
$$;

create or replace function public.permission_on_batch(p_batch_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select ur.permission_level
  from public.batch_members bm
  join public.user_roles ur on ur.user_id = bm.user_id
  where bm.batch_id = p_batch_id
    and bm.user_id = auth.uid()
    and public.is_aal2();
$$;

create or replace function public.can_manage_batch(p_batch_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.is_aal2() and exists (
    select 1
    from public.batches b
    join public.batch_members bm on bm.batch_id = b.id and bm.user_id = auth.uid()
    join public.user_roles ur on ur.user_id = auth.uid()
    where b.id = p_batch_id
      and (b.created_by = auth.uid() or ur.permission_level = 'owner')
  );
$$;

create or replace function public.current_user_type()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select ur.user_type from public.user_roles ur
  where ur.user_id = auth.uid() and public.is_aal2();
$$;

-- 3. Belt and suspenders: a restrictive aal2 policy on every application-data table, so a signed-in
--    session's direct table access is denied at aal1 regardless of the permissive policies. This does
--    not change aal2 behaviour (is_aal2() is then true and the permissive policies decide). user_roles
--    and audit_events are intentionally omitted: the MFA flow reads one's own role and writes one's own
--    audit row at aal1. review_log_shares has no policies or grants, so it needs none. Security-definer
--    functions bypass RLS, so these cover direct access only; the function guards below cover the rest.
create policy require_aal2 on public.batches
  as restrictive for all to authenticated using (public.is_aal2()) with check (public.is_aal2());
create policy require_aal2 on public.batch_members
  as restrictive for all to authenticated using (public.is_aal2()) with check (public.is_aal2());
create policy require_aal2 on public.decision_events
  as restrictive for all to authenticated using (public.is_aal2()) with check (public.is_aal2());
create policy require_aal2 on public.records
  as restrictive for all to authenticated using (public.is_aal2()) with check (public.is_aal2());
create policy require_aal2 on public.source_snapshots
  as restrictive for all to authenticated using (public.is_aal2()) with check (public.is_aal2());
create policy require_aal2 on public.criteria_versions
  as restrictive for all to authenticated using (public.is_aal2()) with check (public.is_aal2());
create policy require_aal2 on public.criteria_reasons
  as restrictive for all to authenticated using (public.is_aal2()) with check (public.is_aal2());
create policy require_aal2 on public.ai_proposals
  as restrictive for all to authenticated using (public.is_aal2()) with check (public.is_aal2());
create policy require_aal2 on public.ai_runs
  as restrictive for all to authenticated using (public.is_aal2()) with check (public.is_aal2());

-- 4. The criteria functions authorize by reading user_roles directly (not through the gated helpers)
--    and are security definer, so they bypass the RLS above. Triggers are not bypassed, so a write
--    trigger blocks an aal1 session from creating, approving, locking or editing criteria. The AI
--    pipeline (service_role) never writes these tables, so it is unaffected.
create function public.require_aal2_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not public.is_aal2() then
    raise exception 'This action needs the authenticator step' using errcode = 'insufficient_privilege';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

create trigger criteria_versions_require_aal2
  before insert or update on public.criteria_versions
  for each row execute function public.require_aal2_write();
create trigger criteria_reasons_require_aal2
  before insert or update on public.criteria_reasons
  for each row execute function public.require_aal2_write();

-- 5. Read functions that authorize another way (not through the gated helpers) and so are not covered
--    above. Each gets an aal2 guard.

-- batch_member_details: inline membership check. Add the aal2 requirement to the WHERE.
create or replace function public.batch_member_details(p_batch_id uuid)
returns table (
  user_id uuid,
  email text,
  user_type text,
  permission_level text,
  is_creator boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select bm.user_id, u.email::text, ur.user_type, ur.permission_level, bm.user_id = b.created_by
  from public.batch_members bm
  join public.batches b on b.id = bm.batch_id
  join auth.users u on u.id = bm.user_id
  left join public.user_roles ur on ur.user_id = bm.user_id
  where bm.batch_id = p_batch_id
    and public.is_aal2()
    and exists (
      select 1 from public.batch_members me
      where me.batch_id = p_batch_id and me.user_id = auth.uid()
    )
  order by bm.user_id = b.created_by desc, u.email;
$$;

-- find_decisions: authorizes via the inline "mine" CTE. Add the aal2 requirement there, so an aal1
-- session matches no batches and gets no rows.
create or replace function public.find_decisions(
  p_query text default null,
  p_batch_id uuid default null,
  p_outcome text default null,
  p_reviewer_id uuid default null,
  p_reason_code text default null,
  p_limit integer default 100
)
returns table (
  batch_id uuid,
  batch_name text,
  pmid text,
  title text,
  authors text,
  journal text,
  year integer,
  outcome text,
  reason_code text,
  reason_label text,
  decided_by_id uuid,
  decided_by text,
  decided_at timestamptz,
  corrections integer
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  insert into public.audit_events (actor_id, action, target, allowed)
  values (auth.uid(), 'decision.search', coalesce(p_batch_id::text, 'all batches'), true);

  return query
  with mine as (
    -- The batches the caller can open: a membership and a role, with the authenticator step completed.
    select bm.batch_id
    from public.batch_members bm
    join public.user_roles ur on ur.user_id = bm.user_id
    where bm.user_id = auth.uid()
      and public.is_aal2()
  ),
  search as (
    -- The text as typed, and the same text with LIKE's wildcards escaped.
    select
      nullif(trim(p_query), '') as exact,
      '%' || replace(replace(replace(trim(p_query), '\', '\\'), '%', '\%'), '_', '\_') || '%' as pattern
  )
  select
    r.batch_id,
    b.name,
    r.pmid,
    r.title,
    r.authors,
    r.journal,
    r.year,
    c.outcome,
    c.reason_code,
    cr.label,
    c.actor_id,
    u.email::text,
    c.recorded_at,
    (
      select count(*)::integer from public.decision_events e
      where e.batch_id = r.batch_id and e.record_pmid = r.pmid and e.kind = 'correction'
    )
  from public.records r
  join mine on mine.batch_id = r.batch_id
  join public.batches b on b.id = r.batch_id
  cross join search s
  left join public.current_screening_outcomes c on c.batch_id = r.batch_id and c.record_pmid = r.pmid
  left join public.criteria_reasons cr on cr.criteria_version_id = c.criteria_version_id and cr.code = c.reason_code
  left join auth.users u on u.id = c.actor_id
  where (p_batch_id is null or r.batch_id = p_batch_id)
    and (
      s.exact is null
      or r.pmid = s.exact
      or r.title ilike s.pattern
      or r.authors ilike s.pattern
    )
    and (
      p_outcome is null
      or (p_outcome = 'undecided' and c.event_id is null)
      or c.outcome = p_outcome
    )
    and (p_reviewer_id is null or c.actor_id = p_reviewer_id)
    and (p_reason_code is null or c.reason_code = p_reason_code)
  order by c.recorded_at desc nulls last, b.name, r.pmid
  limit least(greatest(coalesce(p_limit, 100), 1), 500);
end;
$$;

-- review_log_access: the single chokepoint for the review log and the record detail, including the
-- share-token path a non-member can use. Require aal2 at the top, which denies both the member path
-- and the token path; the callers still record the view attempt (they audit on result <> 'ok').
create or replace function public.review_log_access(p_batch_id uuid, p_token_hash text)
returns table (result text, batch_id uuid, share_id uuid, expires_at timestamptz, named boolean)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_share public.review_log_shares%rowtype;
  v_email text;
begin
  if not public.is_aal2() then
    return query select 'denied', p_batch_id, null::uuid, null::timestamptz, null::boolean;
    return;
  end if;

  if p_token_hash is null then
    if p_batch_id is not null and public.permission_on_batch(p_batch_id) is not null then
      return query select 'ok', p_batch_id, null::uuid, null::timestamptz, null::boolean;
    else
      return query select 'denied', p_batch_id, null::uuid, null::timestamptz, null::boolean;
    end if;
    return;
  end if;

  select * into v_share from public.review_log_shares s where s.token_hash = p_token_hash;
  if not found or (p_batch_id is not null and v_share.batch_id <> p_batch_id) then
    return query select 'not_found', p_batch_id, null::uuid, null::timestamptz, null::boolean;
    return;
  end if;
  if v_share.revoked_at is not null then
    return query select 'revoked', v_share.batch_id, v_share.id, v_share.expires_at, v_share.recipient_email is not null;
    return;
  end if;
  if v_share.expires_at <= now() then
    return query select 'expired', v_share.batch_id, v_share.id, v_share.expires_at, v_share.recipient_email is not null;
    return;
  end if;
  if not exists (select 1 from public.user_roles ur where ur.user_id = auth.uid()) then
    return query select 'no_role', v_share.batch_id, v_share.id, v_share.expires_at, v_share.recipient_email is not null;
    return;
  end if;
  if v_share.recipient_email is not null then
    select lower(u.email) into v_email from auth.users u where u.id = auth.uid();
    if v_email is distinct from v_share.recipient_email then
      return query select 'wrong_person', v_share.batch_id, v_share.id, v_share.expires_at, true;
      return;
    end if;
  end if;
  return query select 'ok', v_share.batch_id, v_share.id, v_share.expires_at, v_share.recipient_email is not null;
end;
$$;
