# ADR-0022: Require the authenticator step (aal2) in the database

## Date and status
2026-12-01. Accepted. Fixes a High penetration-test finding (F-07). Builds on ADR-0009 (authenticator-app MFA) and the database's row-level security and security-definer model (ADR-0003, ADR-0008, ADR-0011, ADR-0015, ADR-0016, ADR-0020).

## Context
The app requires every user to complete an authenticator (TOTP) step. That requirement was enforced only in the web proxy (`src/proxy.ts`), which routes a password-only session (assurance level `aal1`) to the enrollment/verify pages. The Supabase Data API (PostgREST) is exposed to the internet with the publishable key, and the database authorized on the `authenticated` role without ever checking the assurance level. The penetration test proved that a session that had completed only the password step could call the Data API directly and read the user's data, and (before ADR-0021) fabricate evidence. The second factor was, in effect, optional for anyone willing to use the API instead of the website.

Constraints:
- Row-level security applies to direct table access, but `security definer` functions run as their owner and **bypass** RLS, so RLS alone cannot gate the RPCs.
- The MFA enrollment and verify flow runs while the session is still `aal1`. It must keep working. It touches: reading one's own `user_roles` row, inserting one's own `audit_events` row, `is_owner()` (the site header), and `complete_authenticator_reset()`.

## Options
- Option 1: Add an `aal2` check to every data function and policy by hand.
  - Bad: ~25 functions, error-prone, easy to miss one.
- Option 2: A PostgREST `db_pre_request` hook that blocks all `aal1` API calls except an allowlist.
  - Bad: one global chokepoint, but path/method matching is brittle and version-dependent, it cannot be exercised by the PGlite test suite, and a mistake takes the whole API down.
- Option 3 (chosen): Gate the few central authorization helpers, add belt-and-suspenders restrictive RLS, and guard only the functions that authorize another way.
  - Good: most policies and functions already authorize through a small set of helpers, so gating those cascades; the restrictive RLS is a second layer for direct access; only a handful of functions need an explicit guard. All of it is exercised by the PGlite tests, and a mistake fails one function, not the whole API.

## Decision
- **`public.is_aal2()`** returns `auth.jwt() ->> 'aal' = 'aal2'`.
- **Gate the central helpers** so an `aal1` session is treated as having no access: `permission_on_batch`, `can_manage_batch`, `current_user_type`, and `is_owner`. Every RLS policy and RPC that authorizes through them now denies `aal1`. Gating `is_owner` also covers `admin_set_role` / `admin_request_reset` and the owner-reads-all `user_roles` policy; `is_owner` stays callable at `aal1` and simply returns false, so the site header still renders during MFA.
- **Restrictive aal2 RLS** on every application-data table (`batches`, `batch_members`, `decision_events`, `records`, `source_snapshots`, `criteria_versions`, `criteria_reasons`, `ai_proposals`, `ai_runs`): a restrictive policy requiring `is_aal2()`. This denies all direct table access at `aal1` regardless of the permissive policies, and does not change `aal2` behaviour. `user_roles` and `audit_events` are intentionally exempt (the MFA flow needs them at `aal1`); `review_log_shares` has no policies or grants.
- **A write trigger** on `criteria_versions` and `criteria_reasons`, which the criteria functions write to via `security definer` (bypassing RLS). Triggers are not bypassed, so `require_aal2_write()` blocks an `aal1` session from creating, approving, locking or editing criteria. The AI pipeline (`service_role`) never writes these tables.
- **Explicit guards** on the read functions that authorize another way and are not covered above: `batch_member_details`, `find_decisions`, and `review_log_access` (the single chokepoint for the review log and the record detail, including the share-token path a non-member can use — `aal2` is required for both the member and token paths, since a share recipient is still a signed-in user).

## Consequences
- A password-only session is refused all application data, reads and writes, at the database. The proxy is no longer the only thing enforcing MFA. This closes F-07.
- The MFA enrollment/verify flow is unaffected: its `aal1` calls (own-row `user_roles` read, own `audit_events` insert, `is_owner`, `complete_authenticator_reset`) do not route through the gated helpers and are exempt from the restrictive policies.
- Tests: a new `tests/db/aal2-enforcement.test.ts` asserts that an `aal1` session is denied every table and data RPC, that the criteria write trigger fires, and that the MFA allowlist still works; a mutation check (forcing `is_aal2()` true) makes those denials fail. The existing ~250 tests default to `aal2` in the shim, so they are unchanged.
- The assurance level comes from the JWT `aal` claim, which Supabase sets after the authenticator step. If a future auth change stops populating that claim, `is_aal2()` would deny everyone; the enforcement fails closed, which is the safe direction.
- Combined with ADR-0021, the two together remove the Critical password-only evidence-fabrication path end to end.
