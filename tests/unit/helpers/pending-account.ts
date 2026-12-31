import assert from "node:assert/strict";

// Exercise stale records from before issuance required an active account.
// Keep these distinct from an anonymous request or a newly issued session.
export async function seedLegacyPendingSession(userId: string) {
  assert.equal(process.env.STORAGE_BACKEND, "local");
  const { createSession, prepareSession } = await import("../../../services/loginSessions");
  const { editProductData } = await import("../../../repositories/productRepository");
  await assert.rejects(createSession(userId), /account is not available/);
  const { session, token } = prepareSession(userId);
  await editProductData(data => {
    assert.equal(data.users.find(user => user.id === userId)?.status, "pending");
    assert.ok(!data.sessions.some(row => row.userId === userId));
    data.sessions.push(session);
  });
  return { id: session.id, token };
}
