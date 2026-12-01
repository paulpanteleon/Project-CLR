import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Tests for AI first-pass proposals (US-03, FR-DR-05, FR-DR-11, FR-DR-12, T-3, ADR-0015). They run
// the real migrations against PGlite, with the Supabase stand-in from supabase-shim.sql.

const ROOT = process.cwd();
const shim = readFileSync(path.join(ROOT, "tests/db/supabase-shim.sql"), "utf8");
const migrationDir = path.join(ROOT, "supabase/migrations");
const migrations = readdirSync(migrationDir)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(path.join(migrationDir, f), "utf8"));

const OWNER = "00000000-0000-0000-0000-00000000000a";
const WRITER = "00000000-0000-0000-0000-00000000000b";
const READER = "00000000-0000-0000-0000-00000000000c";
const OUTSIDER = "00000000-0000-0000-0000-00000000000d";

const BATCH = "10000000-0000-0000-0000-000000000001";
const CONFIDENTIAL_BATCH = "10000000-0000-0000-0000-000000000002";
const SNAPSHOT = "40000000-0000-0000-0000-000000000001";
const CONFIDENTIAL_SNAPSHOT = "40000000-0000-0000-0000-000000000002";
const VERSION = "50000000-0000-0000-0000-00000000000a";
const OTHER_VERSION = "50000000-0000-0000-0000-00000000000b";
const PMID_1 = "70000001";
const PMID_2 = "70000002";
const CHECKSUM = "a".repeat(64);
const ROUTE = "amazon-bedrock/us-east-1";
const PROMPT = "first-pass-v1";

let db: PGlite;

async function asUser<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId]);
  await db.exec("set role authenticated");
  try {
    return await fn();
  } finally {
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claim.sub', '', false)");
  }
}

// The direct store_ai_proposal function was removed (ADR-0021 / finding F-08); proposals are written
// only by the server pipeline through store_ai_run_proposal, covered in ai-first-pass-runs.test.ts.
// This file now covers the ai_proposals table's own rules: read access by members, no direct writes,
// and append-only.

beforeAll(async () => {
  db = new PGlite();
  await db.exec(shim);
  for (const sql of migrations) {
    await db.exec(sql);
  }
  await db.exec(`
    insert into auth.users (id) values ('${OWNER}'), ('${WRITER}'), ('${READER}'), ('${OUTSIDER}');
    insert into public.user_roles (user_id, user_type, permission_level) values
      ('${OWNER}', 'clinical_affairs_lead', 'owner'),
      ('${WRITER}', 'medical_writer', 'reviewer'),
      ('${READER}', 'clinician_reviewer', 'read_only'),
      ('${OUTSIDER}', 'medical_writer', 'reviewer');
    insert into public.batches (id, name, source_label, created_by) values
      ('${BATCH}', 'Public batch', 'public', '${OWNER}'),
      ('${CONFIDENTIAL_BATCH}', 'Confidential batch', 'confidential', '${OWNER}');
    insert into public.batch_members (batch_id, user_id) values
      ('${BATCH}', '${WRITER}'), ('${BATCH}', '${READER}'), ('${CONFIDENTIAL_BATCH}', '${WRITER}');
    insert into public.source_snapshots (id, batch_id, file_name, file_text, checksum, uploaded_by) values
      ('${SNAPSHOT}', '${BATCH}', 'export.txt', 'PMID- 70000001', '${CHECKSUM}', '${OWNER}'),
      ('${CONFIDENTIAL_SNAPSHOT}', '${CONFIDENTIAL_BATCH}', 'export.txt', 'PMID- 70000001', '${CHECKSUM}', '${OWNER}');
    insert into public.records (batch_id, source_snapshot_id, pmid, title, abstract) values
      ('${BATCH}', '${SNAPSHOT}', '${PMID_1}', 'First record', 'An abstract.'),
      ('${BATCH}', '${SNAPSHOT}', '${PMID_2}', 'Second record', 'Another abstract.'),
      ('${CONFIDENTIAL_BATCH}', '${CONFIDENTIAL_SNAPSHOT}', '${PMID_1}', 'Confidential record', 'Private.');
  `);

  // Criteria: an approved version for the public batch, and a second version with its own reason.
  await asUser(WRITER, () =>
    db.query(
      "select public.create_criteria_version($1, 'First review', 'Topic', 'Pop', 'Int', 'Comp', 'Out', 'Design', 'Dates', $2::jsonb)",
      [VERSION, JSON.stringify([
        { code: "R-TOPIC-OK", label: "Describes the topic." },
        { code: "R-TOPIC-OUT", label: "Does not describe the topic." },
      ])],
    ),
  );
  await asUser(OWNER, () => db.query("select public.approve_criteria_version($1)", [VERSION]));
  await asUser(WRITER, () =>
    db.query(
      "select public.create_criteria_version($1, 'Other review', 'Topic', 'Pop', 'Int', 'Comp', 'Out', 'Design', 'Dates', $2::jsonb)",
      [OTHER_VERSION, JSON.stringify([{ code: "R-OTHER", label: "Only in the other review." }])],
    ),
  );
  await asUser(OWNER, () => db.query("select public.approve_criteria_version($1)", [OTHER_VERSION]));
  await asUser(WRITER, () => db.query("select public.set_batch_criteria($1, $2)", [BATCH, VERSION]));

  // Seed one proposal directly (as the test superuser, which the pipeline's service role stands in
  // for) so the read-access and append-only tests below have a row to act on. INSERT is allowed; the
  // append-only trigger only blocks UPDATE and DELETE.
  await db.exec(`
    insert into public.ai_proposals
      (batch_id, record_pmid, criteria_version_id, prompt_version, model_id, settings, raw_output, status,
       outcome, reason_code, rationale, upstream_provider, route_tag, zdr_enforced, generation_id, actor_id)
    values ('${BATCH}', '${PMID_1}', '${VERSION}', '${PROMPT}', 'anthropic/claude-haiku-5.5', '{}', 'raw',
       'proposed', 'include', 'R-TOPIC-OK', 'Matches the topic.', 'Amazon Bedrock', '${ROUTE}', true,
       'gen-seed', '${WRITER}');
  `);
});

afterAll(async () => {
  await db?.close();
});

describe("ai_proposals access and history", () => {
  it("lets members read the proposals, and keeps them from outsiders", async () => {
    const reader = await asUser(READER, () =>
      db.query("select id from public.ai_proposals where batch_id = $1", [BATCH]),
    );
    expect(reader.rows.length).toBeGreaterThan(0);

    const outsider = await asUser(OUTSIDER, () =>
      db.query("select id from public.ai_proposals where batch_id = $1", [BATCH]),
    );
    expect(outsider.rows).toEqual([]);
  });

  it("refuses a direct insert by a signed-in user", async () => {
    await expect(
      asUser(WRITER, () =>
        db.query(
          `insert into public.ai_proposals
             (batch_id, record_pmid, criteria_version_id, prompt_version, model_id, settings, raw_output, status,
              outcome, reason_code, rationale, upstream_provider, route_tag, zdr_enforced, generation_id)
           values ($1, $2, $3, $4, 'x/y', '{}', 'raw', 'invalid', null, null, null, 'Amazon Bedrock', $5, true, 'g')`,
          [BATCH, PMID_1, VERSION, PROMPT, ROUTE],
        ),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it("keeps proposals append-only", async () => {
    await expect(db.query("update public.ai_proposals set outcome = 'exclude'")).rejects.toThrow(/append-only/);
    await expect(db.query("delete from public.ai_proposals")).rejects.toThrow(/append-only/);
  });
});
