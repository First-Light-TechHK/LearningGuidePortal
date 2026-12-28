// Drift guard (design §4.5): db/migrations/012_study_group_persistence.sql and
// the inline ensureSchema copy in services/persistence/db.ts must declare the
// same Study Group tables, table bodies and indexes. A statement changed in
// one source without the other fails here before it can diverge in boot order.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATION_PATH = path.join(ROOT, "db", "migrations", "012_study_group_persistence.sql");
const BOOTSTRAP_PATH = path.join(ROOT, "services", "persistence", "db.ts");

const EXPECTED_TABLES = [
  "live_sessions",
  "study_group_attendance_intents",
  "study_group_meetings",
  "study_group_memberships",
  "study_group_outbox",
  "study_group_presences",
  "study_group_reminders",
  "study_group_token_log",
  "study_group_tutor_requests",
  "study_group_webhook_receipts",
  "study_groups"
];

function stripComments(sql: string) {
  return sql.replace(/--[^\n]*/g, " ");
}

function collapse(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

function extractTables(source: string) {
  const tables = new Map<string, string>();
  for (const match of stripComments(source).matchAll(/CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(([\s\S]*?)\);/g)) {
    tables.set(match[1], collapse(match[2]));
  }
  return tables;
}

function extractIndexes(source: string) {
  const indexes = new Map<string, string>();
  for (const match of stripComments(source).matchAll(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS\s+(\w+)\s+ON\s+[\s\S]*?;/g)) {
    const statement = collapse(match[0]);
    indexes.set(match[1], statement);
  }
  return indexes;
}

function isStudyGroupName(name: string) {
  return name.startsWith("study_group") || name === "live_sessions" || name.startsWith("live_sessions_");
}

test("012 and the ensureSchema bootstrap declare the same Study Group tables", () => {
  const migration = extractTables(readFileSync(MIGRATION_PATH, "utf8"));
  const bootstrap = extractTables(readFileSync(BOOTSTRAP_PATH, "utf8"));
  const migrationNames = [...migration.keys()].filter(isStudyGroupName).sort();
  const bootstrapNames = [...bootstrap.keys()].filter(isStudyGroupName).sort();
  assert.deepEqual(migrationNames, EXPECTED_TABLES, "012 must declare exactly the eleven Study Group tables");
  assert.deepEqual(bootstrapNames, EXPECTED_TABLES, "db.ts ensureSchema must declare exactly the eleven Study Group tables");
  for (const name of EXPECTED_TABLES) {
    assert.equal(bootstrap.get(name), migration.get(name), `table ${name} drifted between 012 and db.ts ensureSchema`);
  }
});

test("012 + 027 + 033 + 035 and the ensureSchema bootstrap declare the same Study Group indexes", () => {
  // 027 (review 2026-11-03 H2) adds the two indexes the scoped reads need.
  const migration = new Map([
    ...extractIndexes(readFileSync(MIGRATION_PATH, "utf8")),
    ...extractIndexes(readFileSync(path.join(ROOT, "db", "migrations", "027_study_group_scope_indexes.sql"), "utf8")),
    ...extractIndexes(readFileSync(path.join(ROOT, "db", "migrations", "033_live_session_reschedules.sql"), "utf8")),
    ...extractIndexes(readFileSync(path.join(ROOT, "db", "migrations", "035_learner_read_indexes.sql"), "utf8"))
  ]);
  const bootstrap = extractIndexes(readFileSync(BOOTSTRAP_PATH, "utf8"));
  const migrationNames = [...migration.keys()].filter(isStudyGroupName).sort();
  const bootstrapNames = [...bootstrap.keys()].filter(isStudyGroupName).sort();
  assert.ok(migrationNames.includes("study_groups_active_host_course_idx"));
  assert.ok(migrationNames.includes("live_sessions_status_start_idx"));
  assert.ok(migrationNames.includes("live_sessions_pending_reschedule_idx"));
  assert.ok(migrationNames.includes("study_group_outbox_session_idx") && migrationNames.includes("study_group_presences_open_user_idx"));
  assert.deepEqual(bootstrapNames, migrationNames, "db.ts ensureSchema must declare the same Study Group indexes as 012 + 027 + 033 + 035");
  for (const name of migrationNames) {
    assert.equal(bootstrap.get(name), migration.get(name), `index ${name} drifted between 012 and db.ts ensureSchema`);
  }
});

test("the bootstrap creates every Study Group table before an index on it: an empty database must come up", () => {
  const source = stripComments(readFileSync(BOOTSTRAP_PATH, "utf8"));
  for (const match of source.matchAll(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)\s+ON (study_group\w+)/g)) {
    const table = source.indexOf(`CREATE TABLE IF NOT EXISTS ${match[2]} (`);
    assert.ok(table >= 0 && table < match.index, `${match[1]} comes before the table ${match[2]}`);
  }
});

test("021 and the ensureSchema bootstrap swap in the same 10/20/30/40-minute duration constraint, and the probe checks it", () => {
  // Owner 2026-10-29: Sessions are scheduled for 10, 20, 30 or 40 minutes; stored 45/60/90 stay valid.
  const migration = collapse(stripComments(readFileSync(path.join(ROOT, "db", "migrations", "021_live_session_short_durations.sql"), "utf8")));
  const bootstrap = collapse(stripComments(readFileSync(BOOTSTRAP_PATH, "utf8")));
  const statements = migration.split(";").map((item) => item.trim()).filter(Boolean);
  assert.equal(statements.length, 3);
  for (const statement of statements) assert.ok(bootstrap.includes(`${statement};`), statement);
  assert.match(migration, /CHECK \(duration_seconds IN \(600, 1200, 1800, 2400, 2700, 3600, 5400\)\)/);
  assert.match(bootstrap, /conname = 'live_sessions_duration_seconds_v2_check'/);
});

test("every bootstrap index and ALTER follows the CREATE TABLE of its table (fresh-database order)", () => {
  // Regression: upstream overlay-check 2026-11-03 bootstrapped an empty
  // database and failed with 'relation "study_group_outbox" does not exist'
  // because the 027 outbox index was placed before the outbox table. The
  // batch runs top to bottom in one transaction, so position is behaviour.
  const source = stripComments(readFileSync(BOOTSTRAP_PATH, "utf8"));
  const created = new Map<string, number>();
  for (const match of source.matchAll(/CREATE TABLE IF NOT EXISTS\s+(\w+)/g)) {
    if (!created.has(match[1])) created.set(match[1], match.index ?? 0);
  }
  const references = [
    ...source.matchAll(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS\s+(\w+)\s+ON\s+(\w+)/g),
    ...source.matchAll(/ALTER TABLE\s+(?:IF EXISTS\s+)?()(\w+)/g)
  ];
  assert.ok(references.length >= 9, "the bootstrap declares the Study Group indexes");
  for (const match of references) {
    const table = match[2];
    const createdAt = created.get(table);
    if (createdAt === undefined) continue; // tables owned by migrations only (not bootstrapped here)
    assert.ok((match.index ?? 0) > createdAt, `${collapse(match[0])} runs before CREATE TABLE ${table} in db.ts ensureSchema`);
  }
});

test("032 and bootstrap support schedule replay keys on pre-existing sessions", () => {
  const sql = collapse(stripComments(readFileSync(path.join(ROOT, "db", "migrations", "032_live_session_schedule_aliases.sql"), "utf8")));
  const source = collapse(stripComments(readFileSync(BOOTSTRAP_PATH, "utf8")));
  assert.equal(sql, "ALTER TABLE live_sessions ADD COLUMN IF NOT EXISTS schedule_aliases TEXT[] NOT NULL DEFAULT '{}';");
  assert.ok(source.includes(sql));
  assert.ok(source.includes("attrelid = to_regclass('live_sessions') AND attname = 'schedule_aliases' AND NOT attisdropped"));
});
