import assert from "node:assert/strict";
import { test } from "node:test";
import { localStripeMetadata } from "../../scripts/local-stripe-metadata.mjs";

test("only the local Stripe test launcher adds LOCAL and preserves the probe identity", () => {
  const origin = "http://127.0.0.1:3014";
  const env = { APP_ENV: "DEV", STORAGE_BACKEND: "local", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fixture",
    NEXT_PUBLIC_APP_URL: origin, PAYMENT_MODE: "stripe" };
  const probe = { app: "local_webhook_transport_probe" };
  assert.deepEqual(localStripeMetadata(origin, probe, env), { ...probe, environment: "LOCAL" });
  assert.deepEqual(localStripeMetadata(origin, {}, env), { environment: "LOCAL" });
  for (const other of [{ STORAGE_BACKEND: "fs" }, { STRIPE_SANDBOX: "0" }, { STRIPE_SECRET_KEY: "" },
    { APP_ENV: "SIT" }, { APP_ENV: "UAT" }, { APP_ENV: "SANDBOX" }, { NEXT_PUBLIC_APP_URL: "https://example.test" }]) {
    assert.deepEqual(localStripeMetadata(origin, probe, { ...env, ...other }), probe);
  }
});
