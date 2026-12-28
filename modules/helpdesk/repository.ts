// Storage port for Helpdesk tickets. Implementations live in
// repositories/helpdeskRepository.ts (PostgreSQL, and a DEV-only local file
// fallback). Every write is atomic: the ticket row, the optional message and
// attachments, and exactly one event commit together or not at all.
import type { AgentIdentity, AgentListQuery, AssistFeedback, AssistSource, AssistVia, AssistantTurn, ChatEndReason, CloseReason, FaqNodeType, HelpdeskAlternative, HelpdeskJob, HelpdeskLocale, JobStatus, JobTrigger, SituationSignal, SuggestIntent, SuggestKind, TicketCounts, TicketStatus } from "@/contracts/helpdesk";
import type { AttachmentRecord, EventRecord, MessageRecord, TicketAggregate, TicketRecord } from "./domain";

export type IdempotencyRecord = { ticketId: string; payloadHash: string };

export type NewTicket = {
  /** number is assigned by the repository from the per-day counter. */
  ticket: Omit<TicketRecord, "number">;
  message: MessageRecord;
  attachments: AttachmentRecord[];
  /** created (sequence 1), then suggestion_declined (sequence 2) when the learner declined an AI suggestion. */
  events: EventRecord[];
  /**
   * v2 §4a: link these helpdesk_assist_log rows to the new ticket in the same
   * transaction — only rows of learnerId, created after sinceIso and not yet
   * linked; any other id is skipped silently. declinedId (the submit-time
   * suggestion the learner declined by submitting) also gets feedback
   * 'declined' when it is one of those rows, from source submit, with no
   * feedback yet (first wins). v5: the open chat sessions of the linked rows
   * end with reason ticket.
   */
  assistLinks?: { ids: string[]; learnerId: string; sinceIso: string; declinedId?: string | null };
};

/** One AI Support Assistant answer as shown to the learner (helpdesk_assist_log, v2 §4a). */
export type AssistRecord = {
  /** The run id Portal sent Admin (a UUIDv7); Admin answers with it as the suggestion id. */
  id: string;
  learnerId: string;
  source: AssistSource;
  locale: HelpdeskLocale;
  /** What the learner typed (chat), the chip question, or the enquiry subject (submit); at most 500 code points. */
  question: string;
  faqId: string | null;
  faqQuestion: string | null;
  /** The verbatim answer shown, or null for the fallback. */
  answer: string | null;
  feedback: AssistFeedback | null;
  ticketId: string | null;
  /** Idempotency-Key of the chat request (null for submit checks). */
  clientEventId: string | null;
  payloadHash: string | null;
  createdAt: string;
  /** When Admin confirmed the feedback (null: not yet told; the sweep retries). */
  feedbackDeliveredAt: string | null;
  /** The last attempt to tell Admin (the sweep tries the least recently tried first). */
  feedbackAttemptedAt: string | null;
  /** v3 §1: the "You might be asking" questions shown with a missing answer ([] when none), so a replay shows the same. */
  alternatives: HelpdeskAlternative[];
} & Partial<AssistTurnColumns>;

/**
 * v5 (migration 023, spec Part G1 and graph design §3): the turn's place in the chat session and what it was, enum
 * names only. Left out (or null) on rows written before v5 and on submit-time checks.
 */
export type AssistTurnColumns = {
  sessionId: string | null;
  /** 1, 2, 3 ... within the session, assigned when the row is recorded. */
  turnIndex: number | null;
  /** The node shown this turn (the answer, the choice node, or the card a clarify explained). */
  nodeId: string | null;
  /** The node on screen before it (the card a follow-up or option was clicked on). */
  parentNodeId: string | null;
  via: AssistVia | null;
  kind: SuggestKind | "handover" | null;
  intent: SuggestIntent | null;
  /** "passed", "fallback" or a guard reason code (Admin's, or Portal's own check when it refused a string). */
  guard: string | null;
  releaseVersion: number | null;
  traceId: string | null;
  /** The session's situation signals (enum names) when the turn was shown. */
  signals: SituationSignal[] | null;
  /** The excerpt's block ids shown ([] or null = the whole answer). */
  blocks: string[] | null;
  /** The learner opened "show the full answer". */
  expanded: boolean | null;
  /** clarify: whether the card covered the follow-up. */
  covered: boolean | null;
  /** The short strings shown with the card (so an Idempotency-Key replay shows the same) and the node type. */
  texts: AssistTexts | null;
};

/**
 * What a v5 turn showed beside the card. v8: more = the further cards of a several-asks answer as shown (the FAQ text
 * verbatim and the excerpt's block ids, [] = the whole answer), in the order the user asked; missed = asks with no card.
 * Both are left out when there are none (and on every row written before v8).
 */
export type AssistNavigation = { version: number; source: string | null; next: AssistantTurn["next"] };
export type AssistTexts = { graphStamp?: string | null; navigation?: AssistNavigation; opening: string | null; closing: string | null; reply: string | null; explanation: string | null; nodeType: FaqNodeType | null; more?: AssistMoreCard[]; missed?: number };
export type AssistMoreCard = { faqId: string; question: string; answer: string; blocks: string[] };

/**
 * v5: a click answered from the cached release (never sent to Admin): its feedback stays in Portal, so the
 * outcome sweep never forwards it (Admin would not know the run). Typed turns and chips asked through Admin's
 * per-FAQ path (no release version on the row) are Admin's runs.
 */
export function answeredByPortal(row: Pick<AssistRecord, "via" | "releaseVersion">): boolean {
  return Boolean(row.via && row.via !== "typed" && row.releaseVersion);
}

/** v5 (graph design §3): one chat session of the learner (helpdesk_chat_sessions); Portal is its only writer. */
export type ChatSessionRecord = {
  id: string;
  learnerId: string;
  locale: HelpdeskLocale;
  releaseVersion: number | null;
  startedAt: string;
  lastTurnAt: string;
  endedAt: string | null;
  endReason: ChatEndReason | null;
  turns: number;
  unsolvedStreak: number;
  /** The card on screen (the last node shown). */
  currentNodeId: string | null;
  signals: SituationSignal[];
};

/**
 * v5 Part G1 (migration 024 helpdesk_assist_outcomes): the enquiry an assist row led to, read from the tickets (no copy):
 * the linked ticket, otherwise the learner's next enquiry within 24 hours. agentReply is the body of the agent's last
 * public reply (raw: the caller scrubs it before it leaves Portal).
 */
export type AssistOutcome = {
  ticketId: string; linked: boolean; createdAt: string; status: TicketStatus; closeReason: CloseReason | null; closedAt: string | null;
  resolvedByAgent: boolean; agentReplyId: string | null; agentReplyAt: string | null; agentReply: string | null;
};

/** What the scrubber must also remove for a learner: the names and emails on their own enquiries (the account's come from the product store). */
export type LearnerContacts = { names: string[]; emails: string[] };

/** v5 Part G2: one assist row with what the insights feed labels it with (never sent as is: the service scrubs and maps it). */
/** The daily ticket numbers' input: times and the close reason only. */
export type TicketTiming = { createdAt: string; closedAt: string | null; closeReason: CloseReason | null; firstReplyAt: string | null };

export type InsightRow = AssistRecord & {
  rating: number | null;
  scrubbedAt: string | null;
  sessionTurns: number | null;
  sessionEndReason: ChatEndReason | null;
  outcome: AssistOutcome | null;
  contacts: LearnerContacts;
};

/** v5 Part G1 retention: a row whose raw text is due to be replaced, and what replaces it. */
export type RetentionRow = Pick<AssistRecord, "id" | "learnerId" | "question" | "answer" | "kind" | "texts"> & { contacts: LearnerContacts };
export type RetentionUpdate = { id: string; question: string; answer: string | null; texts: AssistTexts | null };

/** v5 Part G (helpdesk_job_runs): one run of a Portal background job. */
export type JobRunRecord = {
  id: string; job: HelpdeskJob; day: string; trigger: JobTrigger; status: JobStatus; attempts: number;
  startedAt: string; finishedAt: string | null; cutoff: string; rowsScrubbed: number; moreDue: boolean;
  instance: string | null; requestedBy: AgentIdentity | null; clientEventId: string | null; errorCode: string | null;
};

/** How a recorded turn changes the session's unsolved streak (v4 rules: smalltalk keeps it, an answer resets it). */
export type TurnUpdate = { unsolved: "reset" | "increment" | "keep"; currentNodeId?: string | null };

/** v3 §2: the learner's rating of one answer they were shown (helpdesk_ai_ratings); runId is the assist log row. */
export type AiRatingRecord = { runId: string; learnerId: string; source: AssistSource; rating: number; createdAt: string };

export type TicketChange = {
  /** The full row after the change; its sequence must equal expectedSequence + 1. */
  ticket: TicketRecord;
  expectedSequence: number;
  message?: MessageRecord;
  attachments: AttachmentRecord[];
  event: EventRecord;
  /** A tag change that commits with the event (add_tag / remove_tag). */
  tag?: { op: "add" | "remove"; tag: string; at: string };
  /**
   * The learner posted a public message or said "Not yet": set unread_by_agent. The stored flag
   * is only ever raised here and only cleared by markRead (which, given the
   * agent's seen sequence, skips a ticket that moved on), so a stale snapshot
   * can never undo an agent's mark_read or a learner's new message.
   */
  markUnread?: boolean;
};

/** A list row: the ticket plus its one-line preview source and tags. */
export type TicketListItem = TicketRecord & { firstMessage: string; tags: string[] };

export type TicketWriteRateInput = {
  learnerId: string;
  requestFingerprint: string;
  atIso: string;
  windowMs: number;
  messageLimit: number;
  /** Opening a ticket spends from both budgets. */
  ticketLimit?: number;
};

export type TicketWriteRateResult =
  | { allowed: true; reused: boolean }
  | { allowed: false; kind: "messages" | "tickets"; oldestAt: string };

export type HelpdeskRepository = {
  findTicket(id: string, ownerId?: string): Promise<TicketAggregate | null>;
  /** Idempotency lookup for ticket creation (helpdesk_tickets.client_event_id). */
  findTicketByKey(clientEventId: string): Promise<IdempotencyRecord | null>;
  /** Idempotency lookup for commands on an existing ticket (helpdesk_ticket_events.client_event_id). */
  findCommandByKey(clientEventId: string): Promise<IdempotencyRecord | null>;
  insertTicket(input: NewTicket): Promise<{ status: "created"; number: string } | { status: "duplicate" }>;
  /** Optimistic concurrency: "stale" when the stored sequence is no longer expectedSequence. */
  appendChange(input: TicketChange): Promise<"applied" | "stale" | "duplicate">;
  listTicketsByUser(userId: string): Promise<TicketRecord[]>;
  /** Newest activity first (updated_at DESC, id DESC); returns at most limit + 1 rows so the caller can tell whether more exist. */
  listTickets(query: AgentListQuery): Promise<{ tickets: TicketListItem[]; counts: TicketCounts }>;
  countTicketsByUser(userId: string): Promise<number>;
  /**
   * Clears unread_by_agent; not an event, never changes the sequence. With
   * seenSequence (the sequence the agent's snapshot showed) it clears only
   * while the ticket is still at or below it, so a learner message that
   * arrived after that snapshot keeps its unread dot.
   */
  markRead(ticketId: string, seenSequence: number | null): Promise<void>;
  listAutoConfirmDue(nowIso: string, userId?: string): Promise<TicketRecord[]>;
  /**
   * Rate limiting: createdAt of the n-th newest ticket this learner created
   * after sinceIso, or null when there are fewer than n. Once that ticket is
   * an hour old the learner is under the limit again.
   */
  nthRecentTicketAt(userId: string, sinceIso: string, n: number): Promise<string | null>;
  /** Rate limiting: the same for public messages this learner wrote on their own tickets (a ticket's first message included). */
  nthRecentLearnerMessageAt(userId: string, sinceIso: string, n: number): Promise<string | null>;
  /**
   * Exact rate limiting (review 2026-11-03 M2): records one hit for key when
   * fewer than limit hits are newer than atIso - windowMs, else refuses with
   * the oldest hit still in the window (the limit lifts an hour after it).
   * Count and insert happen under one lock per key, so racing requests can
   * never pass the limit together. Hits outside the window are dropped.
   */
  tryRateHit(key: string, limit: number, windowMs: number, atIso: string): Promise<{ allowed: true } | { allowed: false; oldestAt: string }>;
  /** Admit a logical ticket write once within the current window. Any missing charges are checked together. */
  tryTicketWriteRateHit(input: TicketWriteRateInput): Promise<TicketWriteRateResult>;
  /** The same decision as tryRateHit without recording a hit: whether the next attempt would be admitted right now. */
  peekRateHit(key: string, limit: number, windowMs: number, atIso: string): Promise<{ allowed: true } | { allowed: false; oldestAt: string }>;
  /** Resolve an attachment on its own message. With ownerId, require a public message on that learner's ticket. */
  findAttachment(id: string, ownerId?: string): Promise<AttachmentRecord | null>;
  // ---- v2 §4a AI assist log
  /** "duplicate" when the id or the Idempotency-Key is already stored. */
  insertAssist(record: AssistRecord): Promise<"inserted" | "duplicate">;
  findAssist(id: string): Promise<AssistRecord | null>;
  /** The learner's own row for this Idempotency-Key (a key is scoped to the learner who used it). */
  findAssistByKey(clientEventId: string, learnerId: string): Promise<AssistRecord | null>;
  /** Who used this Idempotency-Key (keys are unique across learners), or null when nobody has. */
  assistKeyOwner(clientEventId: string): Promise<string | null>;
  /** Sets feedback only while it is null and the row belongs to learnerId; returns the row as stored afterwards (null: no such row for this learner). */
  setAssistFeedback(id: string, learnerId: string, feedback: AssistFeedback): Promise<AssistRecord | null>;
  /** Rate limiting: createdAt of the n-th newest row of this learner from these sources after sinceIso, or null. */
  nthRecentAssistAt(learnerId: string, sinceIso: string, n: number, sources: readonly AssistSource[]): Promise<string | null>;
  /** Records one attempt to forward the row's feedback to Admin; delivered sets feedbackDeliveredAt. */
  recordAssistDelivery(id: string, atIso: string, delivered: boolean): Promise<void>;
  /** The learner's current conversation: id of their oldest row after sinceIso not yet linked to a ticket (Admin's parentRunId), or null. */
  conversationRootAssist(learnerId: string, sinceIso: string): Promise<string | null>;
  /** v3: the FAQs that conversation already showed: distinct faqIds of the learner's answered rows after sinceIso not yet linked to a ticket, newest first, at most limit (Admin's shownFaqIds). */
  conversationShownFaqIds(learnerId: string, sinceIso: string, limit: number): Promise<string[]>;
  /** Rows with feedback Admin has not confirmed, created after sinceIso: never tried first, then least recently tried, then oldest. */
  listUndeliveredAssists(sinceIso: string, limit: number): Promise<AssistRecord[]>;
  /** Rows linked to a ticket, oldest first, each with the learner's rating (v3 §2) or null. */
  listAssistsByTicket(ticketId: string): Promise<Array<AssistRecord & { rating: number | null }>>;
  // ---- v3 §2 AI service rating
  /** Stores the rating unless that run already has one (first wins); returns the rating stored afterwards. */
  insertAiRating(record: AiRatingRecord): Promise<number>;
  findAiRating(runId: string): Promise<number | null>;
  // ---- v5 chat sessions (migration 023)
  createChatSession(record: ChatSessionRecord): Promise<void>;
  findChatSession(id: string): Promise<ChatSessionRecord | null>;
  /**
   * Records one turn of a session (record.sessionId) atomically: the row gets the next turn index, and the session its
   * turn count, last turn time, unsolved streak and card on screen. "duplicate" (nothing changed) when the id or the
   * Idempotency-Key is already stored; "no_session" when the session does not exist or belongs to someone else.
   */
  recordTurn(record: AssistRecord, update: TurnUpdate): Promise<{ status: "inserted"; turnIndex: number } | { status: "duplicate" } | { status: "no_session" }>;
  /** The first end wins; returns the session as stored afterwards (null: no such session of this learner). */
  endChatSession(id: string, learnerId: string, reason: ChatEndReason, atIso: string): Promise<ChatSessionRecord | null>;
  /**
   * The learner's newest session in this locale that is still open, has no turns and was started at or after sinceIso
   * (null: none). Starting the chat again while that one is unused hands it out again instead of a new row per call.
   */
  openEmptyChatSession(learnerId: string, locale: HelpdeskLocale, sinceIso: string): Promise<ChatSessionRecord | null>;
  /** Whether one of these sessions of this learner already showed this card (graph design §4: a step is clicked on a card the chat showed). */
  sessionShowedNode(sessionIds: readonly string[], learnerId: string, nodeId: string): Promise<boolean>;
  /** What the learner typed in this session (via typed), oldest first, the newest limit. */
  sessionLearnerTurns(sessionId: string, limit: number): Promise<string[]>;
  /** Marks that the learner opened the full answer of their own row; returns the row (null: not theirs). */
  setAssistExpanded(id: string, learnerId: string): Promise<AssistRecord | null>;
  // ---- v5 Part G: the flywheel feed, retention and job runs (migration 024)
  /**
   * Assist rows created at or after sinceIso and before untilIso, after the (createdAt, id) position when given, oldest
   * first, at most limit, each with its rating, session end, ticket outcome and the learner's enquiry contacts.
   */
  listInsightRows(query: { sinceIso: string; untilIso: string; after: { createdAt: string; id: string } | null; limit: number }): Promise<InsightRow[]>;
  /** Rows created before cutoffIso whose raw text was not yet replaced, oldest first, at most limit. */
  listRetentionDue(cutoffIso: string, limit: number): Promise<RetentionRow[]>;
  /**
   * Enquiries opened before createdBeforeIso and not closed before openAtOrAfterIso (everything the daily numbers of that
   * window can count), each with its first public staff message time; no learner data.
   */
  listTicketTimings(window: { createdBeforeIso: string; openAtOrAfterIso: string }): Promise<TicketTiming[]>;
  /** Writes the scrubbed text of each row still not replaced and marks it (scrubbed_at = atIso); returns how many changed. */
  applyRetention(updates: readonly RetentionUpdate[], atIso: string): Promise<number>;
  /**
   * Deletes at most `limit` rate-limit hits recorded before olderThanIso, oldest first (tryRateHit prunes a key only on
   * that key's next attempt, so hits of a learner who never returns would stay forever); returns how many were deleted.
   */
  sweepRateHits(olderThanIso: string, limit: number): Promise<number>;
  /**
   * Runs work while holding the job's lock (PostgreSQL: a session advisory lock, so one instance at a time across the
   * fleet, released if the process dies); locked false, without running it, when another holder has it.
   */
  withJobLock<T>(job: HelpdeskJob, work: () => Promise<T>): Promise<{ locked: true; value: T } | { locked: false }>;
  findScheduledRun(job: HelpdeskJob, day: string): Promise<JobRunRecord | null>;
  findJobRunByKey(clientEventId: string): Promise<JobRunRecord | null>;
  /** Inserts the run or replaces the stored one with the same id; duplicate when another run already has its day (scheduled) or key. */
  saveJobRun(record: JobRunRecord): Promise<"saved" | "duplicate">;
  /** The newest runs of a job first. */
  listJobRuns(job: HelpdeskJob, limit: number): Promise<JobRunRecord[]>;
};
