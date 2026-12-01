# ADR-0021: AI proposals are written only by the server-side pipeline

## Date and status
2026-12-01. Accepted. Fixes a Critical penetration-test finding (F-08) and revisits part of ADR-0018 (per-run keys) and ADR-0012 (the secret key's uses). Builds on ADR-0015 (first-pass proposals on a pinned route) and ADR-0004 (append-only evidence).

## Context
The product's integrity claim is that an AI proposal is the model's output and a decision is the human's, each separately attributable and append-only, so the evidence can be audited. The penetration test (2026-12-01) disproved this at the database layer:

- `store_ai_proposal` (the direct path from ADR-0015) and `store_ai_run_proposal` (the per-run path from ADR-0018) were both granted to `authenticated` (and the run-step functions also to `anon`).
- A reviewer who is a member of a batch could call them directly and insert a proposal with content they chose. The table's CHECK constraints only force the routing fields (`route_tag`, `zdr_enforced`) to valid values; they cannot tell whether a model produced the proposal.
- Proven on dev: a fully-authenticated reviewer forged two believable proposals (`store_ai_proposal` and the run path), and a **password-only** session (no authenticator) passed the role gate on the same path. Combined with F-07 (the authenticator step is enforced only in the proxy), a stolen password alone was enough to fabricate permanent, genuine-looking AI evidence.

Root cause: the per-run key from ADR-0018 scopes the background steps, but it does not separate "written by the pipeline" from "written by a user", because a user can start their own run and therefore holds a valid key. The Data API cannot tell the app's server from a malicious client, since both use the publishable (anon/authenticated) key.

`store_ai_proposal` is already unused by the app (ADR-0018 retired it); only `store_ai_run_proposal` is on the live path.

## Options
For how proposals are written so a user session cannot forge them:
- Option 1: Require the authenticator step (aal2) on the write functions.
  - Bad: does not help. A reviewer who completed MFA can still forge; the issue is the principal, not the assurance level. (F-07 is fixed separately.)
- Option 2: Keep the per-run key as the only control, but stop users from starting runs with a known key.
  - Bad: the server action is the user's own session, so a malicious client can replay exactly what it does. There is no way to distinguish them with the publishable key alone.
- Option 3 (chosen): Writing proposals requires the service principal (the secret key), which a user session cannot assume. The background workflow, which already runs server-side, uses the secret key for its steps. The per-run key is kept as scoping and defence in depth.
  - Good: no user session (any assurance level, any role) can write a proposal. Forgery is structurally impossible from the Data API.
  - Cost: the background steps now use the secret key, which ADR-0018 deliberately avoided and ADR-0012 limited. This is an accepted, documented reversal: the per-run key could not meet the integrity requirement on its own.

## Decision
- **`store_ai_proposal` (the direct, unused path) is dropped.** It was retired in ADR-0018 and was a forgery vector.
- **The per-run step functions are granted to `service_role` only**, and revoked from `anon` and `authenticated`: `ai_run_pending_records`, `ai_run_work_item`, `store_ai_run_proposal`, `record_ai_run_failure`. `finish_ai_run` is granted to `service_role` and kept for `authenticated` (the start action's error path ends a run; it cannot write a proposal), and revoked from `anon`.
- **The workflow (`src/workflows/ai-first-pass.ts`) calls these functions with the secret key** (a service client), not the publishable key. The steps still pass only ids, the run key and short status words between them; record text and model output still move only between the database and the model inside a step.
- **`start_ai_run` is unchanged** (granted to `authenticated`). A reviewer still starts a run from their session; the function only records the run and writes no proposal. A caller-supplied key hash is now harmless, because writing a proposal needs the service principal.
- **The per-run key is retained.** The step functions still require it, so a leaked secret key alone cannot write proposals for an arbitrary run without also knowing that run's key; and the key still scopes a step to one run, while it runs, for at most two hours.
- The secret key's uses (ADR-0012) now include the background first-pass steps, server-side only. The secret key is never sent to the browser and the workflow carries the `server-only` boundary rules from ADR-0018 (no `server-only`-marked import; it builds the client inline).

## Consequences
- A user session cannot create an `ai_proposals` row by any route. The Critical finding (F-08), including the password-only path, is closed at the database.
- The background steps hold more privilege than before (the secret key rather than a per-run key). This is mitigated by: the steps run only server-side; they call a fixed, small set of functions; and the per-run key still gates each call. A review of the workflow code's trust boundary is warranted when it changes.
- Tests: the database tests call the step functions as `service_role`; new tests assert that `authenticated` and `anon` are refused on `store_ai_run_proposal` and the other step functions, and that `store_ai_proposal` no longer exists.
- F-07 (the authenticator step is not enforced in the database) is a separate, broader change and is handled in its own ADR and migration. This ADR already removes the most serious consequence of F-07 (password-only evidence fabrication).
- This does not change what a confidential batch is allowed to do; confidential batches remain refused (ADR-0015).
