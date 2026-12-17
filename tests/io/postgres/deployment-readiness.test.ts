import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { Client } from "pg";
import { GET as health } from "@/app/api/health/route";
import { GET as healthConfig } from "@/app/api/health/config/route";
import { GET as persistence } from "@/app/api/health/persistence/route";
import { subscriptionPrices } from "@/contracts/payment";
import { getPool, postgresSsl, schemaIsCurrent } from "@/services/persistence/db";

test("deployment probes stay read-only and require both payment migrations and the runtime role's grants", async t => {
  const previous = process.env;
  const database = previous.DATABASE_URL;
  assert.ok(database, "Set DATABASE_URL to a disposable PostgreSQL instance with role creation rights");
  const schema = "probe_" + randomUUID().replaceAll("-", "");
  const role = schema + "_app";
  const control = new Client({ connectionString: database, ssl: postgresSsl(database) });
  await control.connect();
  t.after(async () => {
    process.env = previous;
    try {
      await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await control.query(`DROP ROLE IF EXISTS ${role}`);
    } finally { await control.end(); }
  });
  await control.query(`CREATE ROLE ${role} NOLOGIN`);
  await control.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${role}`);
  await control.query(`SET search_path TO ${schema}`);
  const url = new URL(database);
  url.searchParams.set("options", `-c search_path=${schema} -c role=${role}`);
  process.env = {
    NODE_ENV: "production", APP_ENV: "SANDBOX", DATABASE_URL: url.toString(),
    DATABASE_SSL: previous.DATABASE_SSL, DATABASE_CA_FILE: previous.DATABASE_CA_FILE,
    DATA_S3_BUCKET: "probe.invalid", AWS_EC2_METADATA_DISABLED: "true",
    PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fixture",
    STRIPE_WEBHOOK_SECRET: "whsec_fixture", NEXT_PUBLIC_APP_URL: "https://probe.invalid",
    LOCAL_SOCIAL_LOGIN: "0", SESSION_SECRET: "s".repeat(40),
    GOOGLE_CLIENT_ID: "fixture", GOOGLE_CLIENT_SECRET: "fixture",
    WECHAT_APP_ID: "fixture", WECHAT_APP_SECRET: "fixture",
    SMTP_HOST: "mail.invalid", SMTP_USER: "fixture", SMTP_PASS: "fixture",
    ...Object.fromEntries(subscriptionPrices.map(price => [price.env, "fixture"])),
  };
  // The only remote service is storage. The real health routes, pool, bootstrap,
  // migration SQL, privilege changes and cache expiry all run against this schema.
  t.mock.method(S3Client.prototype, "send", async () => ({}));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const pool = getPool();
  try {
    assert.deepEqual((await pool.query("SELECT current_schema(), current_user")).rows[0],
      { current_schema: schema, current_user: role });
    async function check(database: boolean, paymentMigration: boolean, reason: string) {
      t.mock.timers.tick(16_000);
      const ready = database && paymentMigration;
      for (const get of [health, healthConfig]) {
        const response = await get();
        const body = await response.json();
        assert.deepEqual(body.missing, []);
        assert.equal(response.status, ready ? 200 : 503, reason);
        assert.equal(body.ready, ready, reason);
        assert.equal(body.checks.database, database, reason);
        assert.equal(body.checks.paymentMigration, paymentMigration, reason);
        if (process.env.APP_ENV !== "DEV") assert.equal(body.checks.storage, true);
      }
      const response = await persistence();
      assert.equal(response.status, ready ? 200 : 503, reason);
      assert.equal("rowCount" in await response.json(), false);
    }
    const migrate = (name: string) => pool.query(readFileSync(`db/migrations/${name}.sql`, "utf8"));
    await check(false, false, "empty schema");
    assert.equal((await pool.query("SELECT to_regclass('app_files') AS files")).rows[0].files, null);
    await migrate("028_app_files");
    await migrate("009_product_payment_keys");
    await check(true, false, "prior deployment with 009 but no 034");
    assert.equal(await schemaIsCurrent(), false);
    const { prepareDeploymentDatabase } = await import("@/services/deploymentDatabase");
    process.env.NEXT_PHASE = "phase-production-build";
    await prepareDeploymentDatabase();
    delete process.env.NEXT_PHASE;
    process.env.STORAGE_BACKEND = "local";
    await prepareDeploymentDatabase();
    delete process.env.STORAGE_BACKEND;
    assert.equal(await schemaIsCurrent(), false, "build and local file mode must not bootstrap");
    // The pool only has one connection here. A read-only startup must not
    // poison ensureSchema's memo or send connection details to public probes.
    await pool.query("SET default_transaction_read_only = on");
    await prepareDeploymentDatabase();
    assert.equal(await schemaIsCurrent(), false);
    await pool.query("SET default_transaction_read_only = off");
    await prepareDeploymentDatabase();
    assert.equal(await schemaIsCurrent(), true, "Node startup bootstraps without a healthy request");
    await check(true, true, "existing database upgraded");
    await pool.query("SET default_transaction_read_only = on");
    await check(false, false, "read-only connection with valid grants cannot settle payments");
    await pool.query("SET default_transaction_read_only = off");
    await check(true, true, "writable primary restored");

    for (const [table, grants] of [
      ["stripe_payment_receipts", ["SELECT", "INSERT"]],
      ["product_payment_keys", ["SELECT", "INSERT", "UPDATE"]],
      ["app_files", ["SELECT", "INSERT", "UPDATE"]]
    ] as const) {
      for (const grant of grants) {
        await control.query(`REVOKE ${grant} ON ${table} FROM ${role}`);
        await check(table !== "app_files", table === "app_files", `${table} missing ${grant}`);
        await control.query(`GRANT ${grant} ON ${table} TO ${role}`);
        await check(true, true, `${table} restored ${grant}`);
      }
    }
    await control.query("DROP TABLE product_payment_keys");
    await check(true, false, "009 is still required");
    await migrate("009_product_payment_keys");
    await control.query("DROP TABLE stripe_payment_receipts");
    await check(true, false, "034 removed after bootstrap");
    assert.equal(await schemaIsCurrent(), false, "health requests never repair the schema");
    process.env.APP_ENV = "DEV";
    await check(true, false, "DEV with persistent Stripe storage");
    await migrate("034_stripe_payment_receipts");
    await control.query(`REVOKE UPDATE, DELETE ON stripe_payment_receipts FROM ${role}`);
    await check(true, true, "append-only receipt access is sufficient");
    assert.equal((await pool.query("SELECT 1 FROM stripe_payment_receipts")).rowCount, 0);
  } finally { await pool.end(); }
});
