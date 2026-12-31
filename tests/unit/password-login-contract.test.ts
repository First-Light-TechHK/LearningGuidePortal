import assert from "node:assert/strict";
import { test } from "node:test";
import { PASSWORD, isolate, jsonRequest } from "../io/harness";

test("password login normalises the input, enforces account state and never exposes a private credential", async () => {
  const { restore } = await isolate("login-account-");
  try {
    const store = await import("../../services/productStore");
    const { POST } = await import("../../app/api/auth/login/route");
    const email = "learner@example.test";
    const account = await store.registerUser({ email, password: PASSWORD });
    const login = (address: string, password = PASSWORD) =>
      POST(jsonRequest("POST", "http://localhost/api/auth/login", { email: address, password }));

    async function denied(response: Response) {
      assert.equal(response.status, 401);
      assert.equal(response.headers.has("set-cookie"), false);
      assert.equal((await response.json()).code, "AUTHENTICATION_FAILED");
    }

    await denied(await login(email));
    const link = await store.issueEmailVerificationToken(account.id);
    await store.verifyEmailToken(link);
    await denied(await login("missing@example.test"));
    await denied(await login(email, PASSWORD + "x"));
    await denied(await login("not-an-email"));
    assert.equal((await store.ensureProductData()).sessions.length, 0);

    const signedIn = await login("  LEARNER@example.TEST ");
    assert.equal(signedIn.status, 200);
    assert.ok(signedIn.headers.get("set-cookie")?.includes("HttpOnly"));
    assert.equal(signedIn.headers.get("cache-control"), "private, no-store");
    const { user } = (await signedIn.json()).data;
    assert.equal(user.id, account.id);
    assert.equal(user.email, email);
    assert.equal("passwordHash" in user, false);
    assert.deepEqual((await store.ensureProductData()).sessions.map(entry => entry.userId), [account.id]);

    await store.editProductData(data => {
      data.users.find(item => item.id === account.id)!.deactivatedAt = new Date().toISOString();
    });
    await denied(await login(email));
    assert.equal((await store.ensureProductData()).sessions.length, 1);
  } finally { await restore(); }
});
