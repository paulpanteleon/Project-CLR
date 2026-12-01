import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Tests that application data needs the authenticator step (aal2) at the database, not only in the
// web proxy (finding F-07, ADR-0022). An aal1 session (password only) must be refused everywhere,
// while the MFA enrollment/verify flow, which runs at aal1, must keep working.

const ROOT = process.cwd();
const shim = readFileSync(path.join(ROOT, "tests/db/supabase-shim.sql"), "utf8");
const migrationDir = path.join(ROOT, "supabase/migrations");
const migrations = readdirSync(migrationDir)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(path.join(migrationDir, f), "utf8"));

const OWNER = "00000000-0000-0000-0000-00000000000a";
const WRITER = "00000000-0000-0000-0000-00000000000b"; // reviewer, member, created the batch
const BATCH = "10000000-0000-0000-0000-000000000001";
const SNAPSHOT = "40000000-0000-0000-0000-000000000001";
const VERSION = "50000000-0000-0000-0000-00000000000a";
const DRAFT_VERSION = "50000000-0000-0000-0000-00000000000b";
const PMID = "70000001";
const ROUTE = "amazon-bedrock/us-east-1";

let db: PGlite;

// aal defaults to aal2 (a fully authenticated session); pass "aal1" for a password-only session.
async function asUser<T>(userId: string, fn: () => Promise<T>, aal = "aal2"): Promise<T> {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId]);
  await db.query("select set_config('request.jwt.claim.aal', $1, false)", [aal]);
  await db.exec("set role authenticated");
  try {
    return await fn();
  } finally {
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claim.sub', '', false)");
    await db.query("select set_config('request.jwt.claim.aal', '', false)");
  }
}
const aal1 = <T>(userId: string, fn: () => Promise<T>) => asUser(userId, fn, "aal1");

beforeAll(async () => {
  db = new PGlite();
  await db.exec(shim);
  for (const sql of migrations) {
    await db.exec(sql);
  }
  await db.exec(`
    insert into auth.users (id, email) values ('${OWNER}', 'lead@example.com'), ('${WRITER}', 'writer@example.com');
    insert into public.user_roles (user_id, user_type, permission_level) values
      ('${OWNER}', 'clinical_affairs_lead', 'owner'),
      ('${WRITER}', 'medical_writer', 'reviewer');
    insert into public.batches (id, name, source_label, created_by) values ('${BATCH}', 'Public batch', 'public', '${WRITER}');
    insert into public.source_snapshots (id, batch_id, file_name, file_text, checksum, uploaded_by)
      values ('${SNAPSHOT}', '${BATCH}', 'export.txt', 'PMID- 70000001', '${"a".repeat(64)}', '${WRITER}');
    insert into public.records (batch_id, source_snapshot_id, pmid, title, abstract) values
      ('${BATCH}', '${SNAPSHOT}', '${PMID}', 'First record', 'An abstract.');
  `);
  await asUser(WRITER, () =>
    db.query(
      "select public.create_criteria_version($1, 'Review', 'Topic', 'Pop', 'Int', 'Comp', 'Out', 'Design', 'Dates', $2::jsonb)",
      [VERSION, JSON.stringify([{ code: "R-TOPIC-OK", label: "Describes the topic." }])],
    ),
  );
  await asUser(OWNER, () => db.query("select public.approve_criteria_version($1)", [VERSION]));
  await asUser(WRITER, () => db.query("select public.set_batch_criteria($1, $2)", [BATCH, VERSION]));
  await asUser(WRITER, () =>
    db.query("select public.record_screening_decision($1, $2, 'include', 'R-TOPIC-OK', 'Fits.')", [BATCH, PMID]),
  );
  // A separate draft version (not approved) so the aal1 approve test actually attempts a write.
  await asUser(WRITER, () =>
    db.query(
      "select public.create_criteria_version($1, 'Draft review', 'Topic', 'Pop', 'Int', 'Comp', 'Out', 'Design', 'Dates', $2::jsonb)",
      [DRAFT_VERSION, JSON.stringify([{ code: "R-TOPIC-OK", label: "Describes the topic." }])],
    ),
  );
  // A proposal, written directly (standing in for the service pipeline) so the aal1 read test has one.
  await db.exec(`
    insert into public.ai_proposals
      (batch_id, record_pmid, criteria_version_id, prompt_version, model_id, settings, raw_output, status,
       outcome, reason_code, rationale, upstream_provider, route_tag, zdr_enforced, generation_id, actor_id)
    values ('${BATCH}', '${PMID}', '${VERSION}', 'first-pass-v1', 'anthropic/claude-haiku-5.5', '{}', 'raw',
       'proposed', 'include', 'R-TOPIC-OK', 'Matches.', 'Amazon Bedrock', '${ROUTE}', true, 'gen-seed', '${WRITER}');
  `);
});

afterAll(async () => {
  await db?.close();
});

describe("an aal2 session (control) can reach its data", () => {
  it("reads its batch, records, decisions and proposals", async () => {
    for (const table of ["batches", "records", "decision_events", "ai_proposals", "criteria_versions"]) {
      const { rows } = await asUser(WRITER, () => db.query(`select 1 from public.${table} limit 1`));
      expect(rows.length, table).toBe(1);
    }
    expect(await asUser(WRITER, () => db.query("select public.permission_on_batch($1) as p", [BATCH]))).toMatchObject({
      rows: [{ p: "reviewer" }],
    });
    expect(await asUser(OWNER, () => db.query<{ o: boolean }>("select public.is_owner() as o"))).toMatchObject({
      rows: [{ o: true }],
    });
  });
});

describe("a password-only (aal1) session is denied application data", () => {
  it("reads no rows directly from any data table", async () => {
    for (const table of ["batches", "batch_members", "records", "source_snapshots", "decision_events", "ai_proposals", "ai_runs", "criteria_versions", "criteria_reasons"]) {
      const { rows } = await aal1(WRITER, () => db.query(`select 1 from public.${table}`));
      expect(rows.length, table).toBe(0);
    }
  });

  it("gets nothing from the authorization helpers", async () => {
    expect((await aal1(WRITER, () => db.query<{ p: string | null }>("select public.permission_on_batch($1) as p", [BATCH]))).rows[0].p).toBeNull();
    expect((await aal1(OWNER, () => db.query<{ o: boolean }>("select public.is_owner() as o"))).rows[0].o).toBe(false);
    expect((await aal1(WRITER, () => db.query<{ m: boolean }>("select public.can_manage_batch($1) as m", [BATCH]))).rows[0].m).toBe(false);
    expect((await aal1(WRITER, () => db.query<{ t: string | null }>("select public.current_user_type() as t"))).rows[0].t).toBeNull();
  });

  it("gets nothing from the read RPCs", async () => {
    expect((await aal1(WRITER, () => db.query("select * from public.find_decisions()"))).rows).toEqual([]);
    expect((await aal1(WRITER, () => db.query("select * from public.batch_member_details($1)", [BATCH]))).rows).toEqual([]);
    expect((await aal1(WRITER, () => db.query("select * from public.batch_decision_export($1)", [BATCH]))).rows).toEqual([]);
    expect((await aal1(WRITER, () => db.query<{ result: string }>("select (public.review_log($1, null)->>'result') as result", [BATCH]))).rows[0].result).toBe("denied");
    expect((await aal1(WRITER, () => db.query<{ result: string }>("select (public.record_decision_detail($1, $2, null)->>'result') as result", [BATCH, PMID]))).rows[0].result).toBe("denied");
  });

  it("is refused the write RPCs", async () => {
    expect((await aal1(WRITER, () => db.query<{ r: string }>("select public.record_screening_decision($1, $2, 'exclude', 'R-TOPIC-OK', 'x') as r", [BATCH, PMID]))).rows[0].r).toBe("denied");
    expect((await aal1(WRITER, () => db.query<{ r: string }>("select public.set_batch_criteria($1, $2) as r", [BATCH, VERSION]))).rows[0].r).toBe("denied");
    expect((await aal1(OWNER, () => db.query<{ r: string }>("select public.admin_set_role($1, 'medical_writer', 'owner') as r", [WRITER]))).rows[0].r).toBe("denied");
    expect((await aal1(WRITER, () => db.query<{ r: string }>("select public.add_batch_member($1, 'lead@example.com') as r", [BATCH]))).rows[0].r).toBe("denied");
  });

  it("is refused criteria writes by the aal2 write trigger", async () => {
    await expect(
      aal1(WRITER, () =>
        db.query(
          "select public.create_criteria_version($1, 'New', 'T', 'P', 'I', 'C', 'O', 'D', 'Dt', $2::jsonb)",
          ["50000000-0000-0000-0000-0000000000ff", JSON.stringify([{ code: "R-X", label: "x" }])],
        ),
      ),
    ).rejects.toThrow(/authenticator step/);
    await expect(
      aal1(OWNER, () => db.query("select public.approve_criteria_version($1)", [DRAFT_VERSION])),
    ).rejects.toThrow(/authenticator step/);
  });
});

describe("the MFA flow still works at aal1 (allowlist)", () => {
  it("lets a user read their own role row", async () => {
    const { rows } = await aal1(WRITER, () =>
      db.query("select reset_requested_at from public.user_roles where user_id = $1", [WRITER]),
    );
    expect(rows.length).toBe(1);
  });

  it("lets a user insert their own audit event", async () => {
    await expect(
      aal1(WRITER, () =>
        db.query("insert into public.audit_events (actor_id, action, target, allowed) values ($1, 'mfa.verify.success', 'mfa', true)", [WRITER]),
      ),
    ).resolves.toBeTruthy();
  });

  it("keeps is_owner and complete_authenticator_reset callable at aal1", async () => {
    await expect(aal1(WRITER, () => db.query("select public.is_owner()"))).resolves.toBeTruthy();
    await expect(aal1(WRITER, () => db.query("select public.complete_authenticator_reset()"))).resolves.toBeTruthy();
  });
});
