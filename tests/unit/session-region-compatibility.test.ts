import assert from "node:assert/strict";
import { test } from "node:test";
import { hydrateOrmFromSql } from "../../services/ormRuntime";

const time = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const identity = {
  id: "session-a", userId: "learner-a", tokenHash: "a".repeat(64),
  createdAt: time(-1), expiresAt: time(1),
};
const labels = { type: "pc", system: "Windows", browser: "Chrome" };
const missing = { ...identity, device: labels };
const saved = { ...identity, device: { ...labels, countryCode: "CN" } };
type Row = { id: string } & Record<string, unknown>;

async function hydrated(snapshot: Row[], payload: Row, id = payload.id, table = "sessions") {
  const data = { [table]: structuredClone(snapshot) };
  const original = structuredClone(payload);
  await hydrateOrmFromSql(data, {
    query: async sql => ({ rows: sql.includes("FROM orm_rows") ? [{ table_name: table, id, payload }] : [] }),
  });
  assert.deepEqual(payload, original, "SQL input must stay immutable");
  return data[table];
}

test("hydration supplies only an omitted country on a matching login", async () => {
  assert.deepEqual(await hydrated([saved], missing), [saved]);
  assert.deepEqual(await hydrated([saved], missing, missing.id, "users"), [missing]);
  assert.deepEqual(await hydrated([], missing), [missing]);
  const other = { ...saved, id: "other" };
  assert.deepEqual(await hydrated([other], missing), [other, missing]);
  assert.deepEqual(await hydrated([saved], missing, "wrong-row-key"), [missing]);
  const duplicate = { ...saved, device: { ...labels, countryCode: "JP" } };
  assert.deepEqual(await hydrated([saved, duplicate], missing), [missing, duplicate]);
});

test("SQL wins for explicit clears, existing regions, absent devices and conflicting identities", async () => {
  const authoritative = [
    identity, { ...identity, device: null },
    ...[null, "", "ZZ", "JP"].map(countryCode => ({ ...identity, device: { ...labels, countryCode } })),
    { ...missing, userId: "learner-b" }, { ...missing, tokenHash: "b".repeat(64) },
    { ...missing, createdAt: time(-2) }, { ...missing, expiresAt: time(2) },
    { ...missing, device: { ...labels, browser: "Firefox" } },
    { ...missing, browserDevice: labels }, { ...missing, revision: 2 },
  ];
  for (const row of authoritative) assert.deepEqual(await hydrated([saved], row), [row]);
});

test("a proxy login can have a trusted region even when all server device labels are null", async () => {
  const unknown = { type: null, system: null, browser: null };
  for (const reported of [{}, { browserDevice: labels }]) {
    const row = { ...identity, device: unknown, ...reported };
    const snapshot = { ...row, device: { ...unknown, countryCode: "HK" } };
    assert.deepEqual(await hydrated([snapshot], row), [snapshot]);
    const cleared = { ...row, device: { ...unknown, countryCode: null } };
    assert.deepEqual(await hydrated([snapshot], cleared), [cleared]);
  }
});

test("a region needs an unambiguous, active login and valid stored country", async () => {
  for (const countryCode of [null, "cn", "EU", "ZZ", "XX", "CN,JP", ["CN"]]) {
    const invalid = { ...identity, device: { ...labels, countryCode } };
    assert.deepEqual(await hydrated([invalid], missing), [missing]);
  }
  for (const patch of [
    { userId: "" }, { tokenHash: "" }, { tokenHash: "invalid" },
    { createdAt: "bad" }, { createdAt: time(1) }, { expiresAt: time(-1) }, { expiresAt: "bad" },
  ]) {
    const row = { ...missing, ...patch };
    assert.deepEqual(await hydrated([{ ...saved, ...patch }], row), [row]);
  }
  const noLabels = { ...identity, device: {} };
  assert.deepEqual(await hydrated([{ ...identity, device: { countryCode: "CN" } }], noLabels), [noLabels]);
});
