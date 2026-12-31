import assert from "node:assert/strict";
import { test } from "node:test";
import { isolate } from "../io/harness";

test("a password login verified before a password change cannot issue a session after it", async () => {
  const { restore } = await isolate("lg-session-race-");
  try {
    const store = await import("../../services/productStore");
    const email = "login-race@example.test", old = "before-change", next = "after-change";
    const user = await store.registerUser({ email, password: old });
    await store.verifyEmailToken(await store.issueEmailVerificationToken(user.id));
    const checked = await store.authenticateUser(email, old);
    const first = await store.createSession(user.id);
    await store.updateUserProfile({ userId: user.id, locale: "en-GB", nickname: "Reader", currentPassword: old, newPassword: next });
    assert.equal(await store.getUserBySessionToken(first.token), null);
    // Interleave the two real login steps deterministically, without clocks.
    const delayed = { passwordIdentity: checked, replaceExisting: true };
    await assert.rejects(store.createSession(user.id, delayed), /incorrect/);
    assert.equal((await store.ensureProductData()).sessions.length, 0);
    const current = await store.authenticateUser(email, next);
    const fresh = await store.createSession(user.id, { passwordIdentity: current });
    assert.equal((await store.getUserBySessionToken(fresh.token))?.id, user.id);
    await store.editProductData(data => { data.users.find(u => u.id === user.id)!.deactivatedAt = new Date().toISOString(); });
    await assert.rejects(store.createSession(user.id, { passwordIdentity: current }), /incorrect/);
    assert.equal((await store.ensureProductData()).sessions.length, 1);
  } finally { await restore(); }
});
