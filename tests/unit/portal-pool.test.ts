import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { portalPoolLimit } from "../../services/persistence/db";

const budget = { PORTAL_DB_CONNECTION_BUDGET: "47", PORTAL_DB_MAX_PROCESSES: "2", PORTAL_API_WORKERS: "4" };

test("the deployment budget covers the Next process and every API worker, including scaled replicas", () => {
  assert.equal(portalPoolLimit({}), 10);
  assert.equal(portalPoolLimit({ PORTAL_API_WORKERS: "4" }), 10);
  assert.equal(portalPoolLimit(budget), 4);
  assert.equal(portalPoolLimit({ ...budget, PORTAL_DB_MAX_PROCESSES: "4" }), 2);
  assert.equal(portalPoolLimit({ ...budget, PORTAL_API_WORKERS: undefined }), 10);
  assert.equal(portalPoolLimit({ ...budget, PORTAL_API_WORKERS: "", PORTAL_DB_CONNECTION_BUDGET: "9" }), 4);
  for (let processes = 1; processes <= 8; processes++) {
    for (let workers = 1; workers <= 8; workers++) {
      const max = portalPoolLimit({ PORTAL_DB_CONNECTION_BUDGET: "171", PORTAL_DB_MAX_PROCESSES: String(processes), PORTAL_API_WORKERS: String(workers) });
      assert.ok(max >= 2 && max <= 10 && max * processes * (workers + 1) <= 171);
    }
  }
});

test("invalid or incomplete limits cannot silently select the driver's default or starve job locks", () => {
  for (const key of Object.keys(budget)) {
    for (const value of ["0", "-1", "2.5", "0x2", "3e0", " 2", "3abc", "9007199254740992"]) {
      assert.throws(() => portalPoolLimit({ ...budget, [key]: value }), new RegExp(key));
    }
  }
  for (const key of ["PORTAL_DB_CONNECTION_BUDGET", "PORTAL_DB_MAX_PROCESSES"]) {
    assert.throws(() => portalPoolLimit({ ...budget, [key]: undefined }), new RegExp(key));
    assert.throws(() => portalPoolLimit({ ...budget, [key]: "" }), new RegExp(key));
  }
  assert.throws(() => portalPoolLimit({ ...budget, PORTAL_DB_CONNECTION_BUDGET: "19" }), /PORTAL_DB_CONNECTION_BUDGET/);
  assert.equal(portalPoolLimit({ ...budget, PORTAL_DB_CONNECTION_BUDGET: "20" }), 2);
});

test("independent Next module copies share the budgeted pool without pre-connecting or changing timeouts", async () => {
  const load = createRequire(import.meta.url);
  const id = load.resolve("../../services/persistence/db.ts");
  const original = process.env;
  process.env = { ...original, ...budget, DATABASE_URL: "postgresql://localhost/pool_test", DATABASE_SSL: "0" };
  const freshPool = () => {
    delete load.cache[id];
    return (load(id) as typeof import("../../services/persistence/db")).getPool();
  };
  try {
    const pool = freshPool();
    try {
      assert.equal(pool.options.max, 4);
      assert.equal(pool.options.idleTimeoutMillis, 30_000);
      assert.equal(pool.options.connectionTimeoutMillis, 10_000);
      assert.equal(freshPool(), pool);
      assert.equal(pool.totalCount, 0);
      process.env.DATABASE_URL = "postgresql://localhost/different";
      assert.throws(freshPool, /pool configuration/);
    } finally { await pool.end(); }
  } finally { process.env = original; }
});

test("a pair has two shared runtime pools, counted again for each overlapping instance", () => {
  const pair = {
    PG_APP_CONNECTION_BUDGET: "50", ADMIN_DB_CONNECTION_BUDGET: "20", PORTAL_DB_CONNECTION_BUDGET: "30",
    PORTAL_HTTP_PROCESSES: "2", PORTAL_DB_MAX_PROCESSES: "1"
  };
  assert.equal(portalPoolLimit(pair), 10);
  assert.equal(portalPoolLimit({ ...pair, PORTAL_DB_MAX_PROCESSES: "2" }), 7);
  assert.equal(portalPoolLimit({ ...pair, PORTAL_DB_MAX_PROCESSES: "3" }), 5);
  assert.throws(() => portalPoolLimit({ ...pair, PORTAL_API_WORKERS: "1" }));
  assert.throws(() => portalPoolLimit({ ...pair, PORTAL_HTTP_PROCESSES: "3" }));
  assert.throws(() => portalPoolLimit({ PORTAL_HTTP_PROCESSES: "2" }));
});

test("a downgrade reserves legacy connections, both applications and simultaneous replacements", () => {
  const shared = {
    PG_APP_CONNECTION_BUDGET: "62", PG_APP_LEGACY_CONNECTIONS: "12",
    ADMIN_DB_CONNECTION_BUDGET: "20", PORTAL_DB_CONNECTION_BUDGET: "30",
    PORTAL_DB_MAX_PROCESSES: "2", PORTAL_API_WORKERS: "2"
  };
  assert.equal(portalPoolLimit(shared), 5);
  assert.equal(portalPoolLimit({ ...shared, PORTAL_DB_MAX_PROCESSES: "3" }), 3);
  assert.equal(portalPoolLimit({ ...shared, ADMIN_DB_CONNECTION_BUDGET: "0" }), 5);
  for (const invalid of [
    { PG_APP_CONNECTION_BUDGET: "61" }, { PG_APP_CONNECTION_BUDGET: undefined },
    { ADMIN_DB_CONNECTION_BUDGET: undefined }, { PG_APP_LEGACY_CONNECTIONS: "-1" },
    { PORTAL_DB_CONNECTION_BUDGET: undefined, PORTAL_DB_MAX_PROCESSES: undefined }
  ]) assert.throws(() => portalPoolLimit({ ...shared, ...invalid }));
});
