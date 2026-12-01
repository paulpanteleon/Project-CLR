-- Test-only stand-in for the parts of Supabase the migration depends on:
-- the anon, authenticated and service_role roles, the auth schema, auth.users, and auth.uid().
-- Supabase provides these in production. This file never runs against Supabase.
-- auth.uid() reads the same request.jwt.claim.sub setting Supabase uses.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  -- The server-side service principal. In Supabase it bypasses RLS; here it only needs to exist and
  -- hold the function grants, since the functions it calls are SECURITY DEFINER (ADR-0021).
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin;
  end if;
end
$$;

create schema if not exists auth;

create table auth.users (
  id uuid primary key,
  email text
);

create function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

-- Stand-in for Supabase's auth.jwt(). In production it returns the request's real JWT claims. Here
-- it builds a claims object from the individual request.jwt.claim.* settings the tests use.
-- public.is_aal2() reads the 'aal' claim. Test convenience: when a test does not set an assurance
-- level, it defaults to 'aal2' (fully authenticated), so the existing tests keep representing an
-- authenticator-completed session; a test that wants to check the aal1 case sets
-- request.jwt.claim.aal to 'aal1' explicitly. This default is test-only and never runs in production.
create function auth.jwt()
returns jsonb
language sql
stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb,
    jsonb_strip_nulls(jsonb_build_object(
      'sub', nullif(current_setting('request.jwt.claim.sub', true), ''),
      'aal', coalesce(nullif(current_setting('request.jwt.claim.aal', true), ''), 'aal2')
    ))
  )
$$;

grant usage on schema auth to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant execute on function auth.jwt() to anon, authenticated, service_role;
