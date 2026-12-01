-- Project CLR: only the server-side pipeline may write AI proposals (ADR-0021).
-- Fixes penetration-test finding F-08: a user session (any role, any assurance level) could call
-- the proposal-writing functions directly and fabricate AI proposals the database accepted as
-- genuine. Writing a proposal now requires the service principal (the secret key), which a user
-- session cannot assume. The per-run key (ADR-0018) is kept as scoping and defence in depth.
-- Depends on 20261113000000_ai_first_pass_proposals.sql and 20261118000000_ai_first_pass_runs.sql.

-- 1. The direct path. store_ai_proposal was retired in ADR-0018 (the app no longer calls it) and was
--    a forgery vector. Remove it.
drop function if exists public.store_ai_proposal(
  uuid, text, text, text, jsonb, text, text, text, text, text, text, text, boolean, text, text
);

-- 2. The per-run step functions. They key off the run's key, not auth.uid(), so moving them to the
--    service principal needs no change to their logic. Revoke from anon and authenticated; grant to
--    service_role. The background workflow now calls them with the secret key.
revoke execute on function public.ai_run_pending_records(uuid, text) from anon, authenticated;
revoke execute on function public.ai_run_work_item(uuid, text, text) from anon, authenticated;
revoke execute on function public.store_ai_run_proposal(
  uuid, text, text, jsonb, text, text, text, text, text, text, text, boolean, text, text
) from anon, authenticated;
revoke execute on function public.record_ai_run_failure(uuid, text, text) from anon, authenticated;
-- finish_ai_run is also called by the start action's error path (a user session), so it keeps
-- authenticated; it only ends a run and cannot write a proposal. It no longer needs anon.
revoke execute on function public.finish_ai_run(uuid, text, boolean, text) from anon;

grant execute on function public.ai_run_pending_records(uuid, text) to service_role;
grant execute on function public.ai_run_work_item(uuid, text, text) to service_role;
grant execute on function public.store_ai_run_proposal(
  uuid, text, text, jsonb, text, text, text, text, text, text, text, boolean, text, text
) to service_role;
grant execute on function public.record_ai_run_failure(uuid, text, text) to service_role;
grant execute on function public.finish_ai_run(uuid, text, boolean, text) to service_role;

-- start_ai_run is unchanged: a reviewer starts a run from their own session (granted to
-- authenticated in 20261118000000). It records the run and writes no proposal, so a caller-supplied
-- key hash is now harmless.
