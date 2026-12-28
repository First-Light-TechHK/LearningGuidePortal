import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { HELPDESK_LIMITS } from "../../contracts/helpdesk";
import { helpdeskService } from "../../modules/helpdesk/runtime";
import { createHelpdeskService } from "../../modules/helpdesk/service";
import { createLocalHelpdeskRepository, createPostgresHelpdeskRepository } from "../../repositories/helpdeskRepository";
import { readBinary, removeDir, systemRoot, writeBinary } from "../../services/fileStore";
import { ensureSchema, getPool } from "../../services/persistence/db";

const usePostgres = process.env.M23_TEST_BACKEND === "postgres";
const hour = 3_600_000;
const ticketLimit = HELPDESK_LIMITS.ticketsPerHour;
const messageLimit = HELPDESK_LIMITS.learnerMessagesPerHour;
const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const firstFile = { fileName: "first.png", declaredType: "image/png", bytes: png };
const secondFile = { ...firstFile, fileName: "second.png", bytes: Buffer.concat([png, Buffer.from("second")]) };
const enquiry = { category: "technical_support" as const, subject: "M23 attachment retry", body: "Evidence attached.", locale: "en-GB" as const, files: [firstFile] };

if (usePostgres) after(() => getPool().end());

async function fixture(t: TestContext) {
  const cwd = process.cwd();
  const backend = process.env.STORAGE_BACKEND;
  const environment = process.env.APP_ENV;
  process.env.STORAGE_BACKEND = "local";
  process.env.APP_ENV = "DEV";
  process.chdir(await mkdtemp(path.join(tmpdir(), "m23-attachments-")));
  t.after(() => {
    process.chdir(cwd);
    if (backend === undefined) delete process.env.STORAGE_BACKEND;
    else process.env.STORAGE_BACKEND = backend;
    if (environment === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = environment;
  });
  const base = systemRoot();
  const storeRoot = path.join(base, "helpdesk");
  const storeFile = path.join(storeRoot, "store.json");
  const blobsRoot = path.join(base, "learning_guide", "helpdesk_attachments");
  const repository = usePostgres ? createPostgresHelpdeskRepository() : createLocalHelpdeskRepository(storeRoot);
  if (usePostgres) await ensureSchema();
  const client = () => usePostgres ? createHelpdeskService({
    repository: createPostgresHelpdeskRepository(),
    blobs: {
      put: (key, bytes) => writeBinary(path.join(base, key), Buffer.from(bytes)),
      get: (key) => readBinary(path.join(base, key)),
      remove: (key) => removeDir(path.join(base, key))
    },
    log: () => undefined
  }) : helpdeskService();

  const learner = { id: randomUUID(), name: "Attachment learner", email: "m23-learner@example.test" };
  const other = { id: randomUUID(), name: "Unrelated learner", email: "m23-other@example.test" };
  type Budget = "tickets" | "messages";
  const rateKey = (kind: Budget) => kind + ":" + learner.id;
  const localRows = async () => JSON.parse(await readFile(storeFile, "utf8")) as { rateHits?: { key: string; at: string }[] };
  async function seed(kind: Budget, count: number) {
    const key = rateKey(kind);
    const at = new Date().toISOString();
    if (usePostgres) {
      await getPool().query("INSERT INTO helpdesk_rate_hits (key, hit_at) SELECT $1, $2 FROM generate_series(1, $3::int)", [key, at, count]);
      return;
    }
    await repository.tryRateHit("m23:fixture", 1, hour, at);
    const store = await localRows();
    store.rateHits = [...(store.rateHits ?? []), ...Array.from({ length: count }, () => ({ key, at }))];
    await writeFile(storeFile, JSON.stringify(store));
  }
  async function rateCount(kind: Budget) {
    const key = rateKey(kind);
    if (!usePostgres) return (await localRows()).rateHits?.filter((hit) => hit.key === key).length ?? 0;
    const { rows } = await getPool().query<{ count: number }>("SELECT count(*)::int AS count FROM helpdesk_rate_hits WHERE key = $1", [key]);
    return rows[0].count;
  }
  async function files() {
    await mkdir(blobsRoot, { recursive: true });
    const entries = await readdir(blobsRoot, { recursive: true, withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort();
  }
  // Observe only the actual file writes, including the case where a write fails after touching disk.
  function observeWrites(onWrite: () => Promise<void>) {
    const original = fs.writeFile;
    fs.writeFile = (async (...args: Parameters<typeof original>) => {
      await original(...args);
      const file = args[0];
      if (typeof file === "string" && file.startsWith(blobsRoot + path.sep)) await onWrite();
    }) as typeof original;
    syncBuiltinESMExports();
    t.after(() => {
      fs.writeFile = original;
      syncBuiltinESMExports();
    });
  }
  return { client, repository, learner, other, seed, rateCount, files, observeWrites };
}

test("M23 failed second blob write removes both paths and the same request can retry at quota", async t => {
  const f = await fixture(t);
  const client = f.client();
  const key = randomUUID();
  await f.seed("tickets", ticketLimit - 1);
  await f.seed("messages", messageLimit - 1);
  let writes = 0;
  f.observeWrites(async () => {
    if (++writes === 2) throw Object.assign(new Error("file write completed before failure was reported"), { code: "EIO" });
  });
  const payload = { ...enquiry, files: [firstFile, secondFile] };
  await assert.rejects(client.createTicket(f.learner, payload, key), { code: "EIO" });
  assert.deepEqual((await client.listLearnerTickets(f.learner)).tickets, []);
  assert.deepEqual(await f.files(), []);
  assert.equal(await f.rateCount("tickets"), ticketLimit);
  assert.equal(await f.rateCount("messages"), messageLimit);

  await assert.rejects(f.client().createTicket(f.learner, { ...payload, body: "Different before commit" }, key),
    { code: "rate_limited", status: 429 });
  assert.equal(writes, 2);
  const retried = await f.client().createTicket(f.learner, payload, key);
  assert.equal(retried.replayed, false);
  const attachment = retried.ticket.messages[0].attachments[1];
  const aggregate = await f.repository.findTicket(retried.ticket.id);
  assert.ok(aggregate);
  assert.deepEqual(await f.files(), aggregate.attachments.map(({ storageKey }) => path.join(systemRoot(), storageKey)).sort());
  assert.deepEqual(Buffer.from((await f.client().readLearnerAttachment(f.learner, attachment.id)).bytes), secondFile.bytes);
  await assert.rejects(f.client().readLearnerAttachment(f.other, attachment.id), { code: "not_found" });
  await assert.rejects(f.client().createTicket(f.learner, { ...payload, body: "Changed" }, key), { code: "idempotency_conflict" });
  assert.equal(await f.rateCount("tickets"), ticketLimit);
  assert.equal(await f.rateCount("messages"), messageLimit);
});

test("M23 duplicate reply at the last message admission replays with one durable file", async t => {
  const f = await fixture(t);
  const firstClient = f.client();
  const secondClient = f.client();
  const { ticket } = await firstClient.createTicket(f.learner, { ...enquiry, files: [] }, randomUUID());
  await f.seed("messages", messageLimit - 2);
  const arrived = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let writes = 0;
  f.observeWrites(async () => {
    if (++writes > 1) return;
    arrived.resolve();
    await proceed.promise;
  });
  const key = randomUUID();
  const payload = { body: "One last reply", files: [firstFile], expectedSequence: ticket.sequence };
  const initial = firstClient.learnerMessage(f.learner, ticket.id, payload, key);
  let competing;
  try {
    await Promise.race([arrived.promise, initial]);
    competing = await secondClient.learnerMessage(f.learner, ticket.id, payload, key);
  } finally {
    proceed.resolve();
    await initial;
  }
  assert.deepEqual([(await initial).replayed, competing.replayed].sort(), [false, true]);
  const history = await secondClient.getLearnerTicket(f.learner, ticket.id);
  assert.equal(history.sequence, ticket.sequence + 1);
  assert.deepEqual(history.messages.map(({ body }) => body), ["Evidence attached.", "One last reply"]);
  const [attachment] = history.messages[1].attachments;
  const aggregate = await f.repository.findTicket(ticket.id);
  assert.equal(aggregate?.attachments.length, 1);
  assert.deepEqual(await f.files(), [path.join(systemRoot(), aggregate!.attachments[0].storageKey)]);
  assert.deepEqual(Buffer.from((await firstClient.readLearnerAttachment(f.learner, attachment.id)).bytes), png);
  await assert.rejects(secondClient.readLearnerAttachment(f.other, attachment.id), { code: "not_found" });
  const written = writes;
  await assert.rejects(secondClient.learnerMessage(f.learner, ticket.id, { ...payload, expectedSequence: history.sequence }, randomUUID()),
    { code: "rate_limited", status: 429 });
  assert.equal(writes, written);
  assert.equal(await f.rateCount("messages"), messageLimit);
});

test("M23 racing distinct enquiries spend both quotas only for an admitted request", async t => {
  const f = await fixture(t);
  await f.seed("messages", messageLimit - 1);
  const results = await Promise.allSettled([
    f.client().createTicket(f.learner, enquiry, randomUUID()),
    f.client().createTicket(f.learner, enquiry, randomUUID())
  ]);
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
  const denied = results.find((item) => item.status === "rejected");
  assert.equal((denied?.reason as { code: string } | undefined)?.code, "rate_limited");
  assert.equal(await f.rateCount("tickets"), 1);
  assert.equal(await f.rateCount("messages"), messageLimit);
  assert.equal((await f.client().listLearnerTickets(f.learner)).tickets.length, 1);
  assert.equal((await f.files()).length, 1);
});
