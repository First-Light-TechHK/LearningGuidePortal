import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createHelpdeskService } from "../../../modules/helpdesk/service";
import { createPostgresHelpdeskRepository } from "../../../repositories/helpdeskRepository";
import { ensureSchema, getPool } from "../../../services/persistence/db";
import { closePool, requireDatabaseUrl, rows } from "./harness";

before(async () => {
  requireDatabaseUrl();
  await ensureSchema();
});
after(closePool);

test("M23 ticket handoff, duplicate delivery, and scoped history and downloads", async () => {
  const learner = { id: randomUUID(), name: "M23 Learner", email: "m23-learner@example.test" };
  const other = { id: randomUUID(), name: "M23 Other", email: "m23-other@example.test" };
  const agent = { id: "m23-agent", name: "M23 Agent" };
  const repository = createPostgresHelpdeskRepository();
  const bytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const blobs = new Map<string, Buffer>();
  const blobReads: string[] = [];
  const blobStore = {
    async put(key: string, content: Uint8Array) { blobs.set(key, Buffer.from(content)); },
    async get(key: string) {
      blobReads.push(key);
      const content = blobs.get(key);
      assert.ok(content, "authorized reads resolve a stored blob");
      return content;
    },
    async remove(key: string) { blobs.delete(key); }
  };
  let at = Date.parse("2026-10-30T09:00:00.000Z");
  const openClient = (repo = createPostgresHelpdeskRepository()) =>
    createHelpdeskService({ repository: repo, blobs: blobStore, now: () => new Date(at), log: () => undefined });
  const sender = openClient();
  const secondDevice = openClient();
  const staff = openClient();

  async function seedHandoff(learnerId: string) {
    const sessionId = randomUUID();
    const assistId = randomUUID();
    const timestamp = new Date(at).toISOString();
    await repository.createChatSession({
      id: sessionId, learnerId, locale: "en-GB", releaseVersion: null, startedAt: timestamp, lastTurnAt: timestamp,
      endedAt: null, endReason: null, turns: 1, unsolvedStreak: 1, currentNodeId: null, signals: []
    });
    await repository.insertAssist({
      id: assistId, learnerId, sessionId, turnIndex: 1, source: "chat", locale: "en-GB", question: "M23 synthetic handoff",
      faqId: null, faqQuestion: null, answer: null, feedback: null, ticketId: null,
      clientEventId: null, payloadHash: null, createdAt: timestamp, feedbackDeliveredAt: null, feedbackAttemptedAt: null,
      alternatives: [], kind: "handover"
    });
    return { sessionId, assistId };
  }

  const ownChat = await seedHandoff(learner.id);
  const otherChat = await seedHandoff(other.id);
  at += 1000;
  const file = { fileName: "screen.png", declaredType: "image/png", bytes };
  const payload = {
    category: "technical_support" as const, subject: "M23 scoped handoff", body: "First evidence.", locale: "en-GB" as const,
    files: [file], assistIds: [ownChat.assistId, otherChat.assistId]
  };
  const createKey = randomUUID();
  const creation = await Promise.all([
    sender.createTicket(learner, payload, createKey),
    secondDevice.createTicket(learner, payload, createKey)
  ]);
  assert.deepEqual(creation.map((entry) => entry.replayed).sort(), [false, true]);
  const ticket = creation[0].ticket;
  assert.equal(creation[1].ticket.id, ticket.id);
  assert.equal(ticket.messages.length, 1);
  assert.equal(blobs.size, 1);
  const attachment = ticket.messages[0].attachments[0];

  const otherTicket = await secondDevice.createTicket(other, {
    ...payload, subject: "M23 unrelated", body: "Unrelated evidence.", files: [], assistIds: []
  }, randomUUID());
  const otherBefore = otherTicket.ticket;
  assert.deepEqual((await sender.listLearnerTickets(learner)).tickets.map(({ id }) => id), [ticket.id]);
  assert.deepEqual((await secondDevice.listLearnerTickets(other)).tickets.map(({ id }) => id), [otherBefore.id]);
  assert.equal(await repository.findTicket(ticket.id, other.id), null);
  await assert.rejects(secondDevice.getLearnerTicket(other, ticket.id), { code: "not_found" });
  assert.equal((await repository.findChatSession(ownChat.sessionId))?.endReason, "ticket");
  assert.equal((await repository.findChatSession(otherChat.sessionId))?.endedAt, null);
  assert.equal((await repository.findAssist(ownChat.assistId))?.ticketId, ticket.id);
  assert.equal((await repository.findAssist(otherChat.assistId))?.ticketId, null);

  at += 1000;
  const claimed = await staff.agentAction(ticket.id, { action: "claim", agent, expectedSequence: ticket.sequence }, randomUUID());
  assert.equal(claimed.ticket.status, "ASSIGNED");
  assert.deepEqual(claimed.ticket.assignee, agent);
  at += 1000;
  const note = await staff.postAgentMessage(ticket.id, {
    agent, body: "Internal handoff note.", internal: true, expectedSequence: claimed.ticket.sequence
  }, randomUUID());
  at += 1000;
  const reply = await staff.postAgentMessage(ticket.id, {
    agent, body: "Public support reply.", internal: false, expectedSequence: note.ticket.sequence
  }, randomUUID());
  const internalMessage = note.ticket.messages.find((message) => message.internal);
  assert.ok(internalMessage);
  const internalAttachment = randomUUID();
  const internalKey = "m23/internal-note";
  blobs.set(internalKey, bytes);
  await getPool().query(
    `INSERT INTO helpdesk_attachments
       (id, ticket_id, message_id, uploader_kind, file_name, content_type, size_bytes, storage_key, created_at)
     VALUES ($1, $2, $3, 'agent', 'staff.png', 'image/png', $4, $5, $6)`,
    [internalAttachment, ticket.id, internalMessage.id, bytes.length, internalKey, new Date(at).toISOString()]
  );

  const attachmentReader = openClient({
    ...createPostgresHelpdeskRepository(),
    async findTicket() { throw new Error("attachment download queried the ticket aggregate"); }
  });
  assert.equal(await repository.findAttachment(attachment.id, other.id), null);
  assert.equal(await repository.findAttachment(internalAttachment, learner.id), null);
  await assert.rejects(attachmentReader.readLearnerAttachment(other, attachment.id), { code: "not_found" });
  await assert.rejects(attachmentReader.readLearnerAttachment(learner, internalAttachment), { code: "not_found" });
  assert.deepEqual(blobReads, []);
  assert.deepEqual((await attachmentReader.readLearnerAttachment(learner, attachment.id)).bytes, bytes);
  assert.deepEqual((await attachmentReader.readAgentAttachment(attachment.id)).bytes, bytes);
  assert.deepEqual((await attachmentReader.readAgentAttachment(internalAttachment)).bytes, bytes);
  assert.equal(blobReads.length, 3);

  at += 1000;
  const sendKey = randomUUID();
  const message = { body: "Second evidence.", files: [file], expectedSequence: reply.ticket.sequence };
  const delivery = await Promise.all([
    sender.learnerMessage(learner, ticket.id, message, sendKey),
    secondDevice.learnerMessage(learner, ticket.id, message, sendKey)
  ]);
  assert.deepEqual(delivery.map((entry) => entry.replayed).sort(), [false, true]);
  assert.deepEqual(delivery[0].ticket.messages, delivery[1].ticket.messages);
  await assert.rejects(sender.learnerMessage(learner, ticket.id, { ...message, body: "Different payload." }, sendKey), { code: "idempotency_conflict" });
  const learnerHistory = await secondDevice.getLearnerTicket(learner, ticket.id);
  assert.deepEqual(learnerHistory.messages.map(({ body }) => body), ["First evidence.", "Public support reply.", "Second evidence."]);
  assert.ok(!learnerHistory.timeline.some(({ type }) => type === "internal_note_added"));
  assert.deepEqual(learnerHistory.messages.map(({ attachments }) => attachments.length), [1, 0, 1]);
  const staffHistory = await staff.getAgentTicket(ticket.id);
  assert.deepEqual(staffHistory.messages.map(({ body }) => body), ["First evidence.", "Internal handoff note.", "Public support reply.", "Second evidence."]);
  assert.equal(blobs.size, 3);
  assert.deepEqual(await secondDevice.getLearnerTicket(other, otherBefore.id), otherBefore);

  const persisted = await rows(
    `SELECT m.body, m.internal, count(a.id)::int AS attachments
       FROM helpdesk_ticket_messages m
       LEFT JOIN helpdesk_attachments a ON a.message_id = m.id AND a.ticket_id = m.ticket_id
      WHERE m.ticket_id = $1 GROUP BY m.id ORDER BY m.created_at, m.id`,
    [ticket.id]
  );
  assert.deepEqual(persisted, [
    { body: "First evidence.", internal: false, attachments: 1 },
    { body: "Internal handoff note.", internal: true, attachments: 1 },
    { body: "Public support reply.", internal: false, attachments: 0 },
    { body: "Second evidence.", internal: false, attachments: 1 }
  ]);
  assert.deepEqual(await rows(
    "SELECT sequence FROM helpdesk_ticket_events WHERE subject = $1 ORDER BY sequence", [ticket.id]
  ), [{ sequence: 1 }, { sequence: 2 }, { sequence: 3 }, { sequence: 4 }, { sequence: 5 }]);
});
