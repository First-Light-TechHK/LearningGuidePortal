import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { ProductData } from "../../contracts/product";
import { withdrawStudyGroupReminders } from "../../services/productStore";
import { editProductData, productDir } from "../../repositories/productRepository";

async function readLocalSnapshot(): Promise<ProductData> {
  return JSON.parse(await readFile(path.join(productDir(), "product.json"), "utf8"));
}

test("replayed withdrawal keeps the next booking, the other learner and newer move state", async () => {
  const original = process.cwd();
  const directory = await mkdtemp(path.join(tmpdir(), "lg-withdraw-"));
  const backend = process.env.STORAGE_BACKEND;
  process.chdir(directory);
  process.env.STORAGE_BACKEND = "local";
  try {
    const centre = Date.now();
    const old = new Date(centre - 1000).toISOString();
    const cutoff = new Date(centre).toISOString();
    const newer = new Date(centre + 1).toISOString();
    const future = new Date(centre + 600_000).toISOString();
    const move = { id: "later-move", movedAt: newer, startsAt: future };
    const card = { userId: "reader", title: "Live Session reminder", readAt: null, sessionId: "a", body: "test", createdAt: old };
    await editProductData(data => {
      data.studyGroupMoves = { a: move, unrelated: { ...move, startsAt: old } };
      data.notifications = [
        { ...card, id: "old" },
        { ...card, id: "exact-cancellation", createdAt: cutoff, templateId: "LIVE_SESSION_RESCHEDULED", title: "Custom" },
        { ...card, id: "rebook", createdAt: newer },
        { ...card, id: "peer", userId: "peer" },
        { ...card, id: "other", sessionId: "b" },
        { ...card, id: "booking", templateId: "LIVE_SESSION_BOOKED" },
        { ...card, id: "unlinked", sessionId: undefined },
      ];
    });

    const input = { userId: "reader", sessionIds: ["a", "a"], through: { a: cutoff } };
    const before = await readLocalSnapshot();
    assert.deepEqual((await Promise.all([withdrawStudyGroupReminders(input), withdrawStudyGroupReminders(input)])).sort(), [0, 2]);
    const after = await readLocalSnapshot();
    assert.deepEqual(after.notifications, before.notifications.filter(row => row.id !== "old" && row.id !== "exact-cancellation"));
    assert.deepEqual(after.studyGroupMoves, before.studyGroupMoves);
    assert.deepEqual(after.notificationLog, before.notificationLog);
  } finally {
    process.chdir(original);
    if (backend === undefined) delete process.env.STORAGE_BACKEND;
    else process.env.STORAGE_BACKEND = backend;
    await rm(directory, { recursive: true, force: true });
  }
});
