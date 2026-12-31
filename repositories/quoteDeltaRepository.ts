import { createHash } from "node:crypto";
import type { PaymentWriteTiming } from "./paymentWriteTiming";
import { channel } from "node:diagnostics_channel";
import { isDeepStrictEqual } from "node:util";
import { PaymentError } from "@/contracts/payment";
import type { ProductData, ProductQuote } from "@/contracts/product";
import type { query } from "@/services/persistence/db";
import { PRODUCT_TABLES } from "@/services/migrationOrm";
import { assertVerificationOrder, serializeProductBase } from "@/services/ormRuntime";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

// No application migration or production switch. Only isolated fixture databases
// created with tests/io/postgres/quote-delta-fixture.sql implement this protocol.
export function quoteDeltaLab() {
  const url = process.env.DATABASE_URL?.trim();
  if (!url || !url.includes("/lgqa_quote_")) return false;
  const db = new URL(url);
  if (!/^\/lgqa_quote_[a-z0-9]+$/.test(db.pathname)) return false;
  if (process.env.NODE_ENV !== "test" || db.hostname !== "127.0.0.1" || db.search) unavailable();
  return true;
}

function unavailable(): never {
  throw new PaymentError("payment_unavailable", 503);
}

const stream = channel("learningguide.payment.quoteStorage");
const revision = "(SELECT xmin::text || ':' || ctid::text FROM app_files WHERE path='learning_guide/product.json' AND storage='db')";
const advance = (head: string, seq: string, payload: string) =>
  createHash("sha256").update(head + ":" + seq + ":" + payload).digest("hex");

function ordinary(q: ProductQuote) {
  return q.kind === "purchase" && !q.replacesQuoteId && !q.sourceSubscriptionId && q.id && q.userId && q.planId &&
    q.planSnapshot?.id === q.planId && q.price && q.price.amountMinor === q.amountMinor &&
    q.planSnapshot.amountMinor === q.amountMinor && Number.isSafeInteger(q.amountMinor) &&
    q.currency === "usd" && q.price.currency === q.currency && q.planSnapshot.currency === q.currency;
}

type State = { quotes: ProductQuote[]; published: string; head: string; revision: string | null; legacy: boolean };
export type QuoteProbe = { raw?: string; state?: State; omitted?: string };

// Use only the caller's snapshot. Never infer an empty log from missing rows.
export async function pendingQuotes(read: typeof query): Promise<State> {
  const start = performance.now();
  const { rows } = await read<{
    format_version: number; published_sequence: string; checkpoint_sequence: string; pending_count: number;
    base_revision: string | null; revision: string | null; head_digest: string; sequence_no: string | null;
    payload: string; collision: boolean; legacy_quotes: boolean; db: string;
  }>(`SELECT s.*, d.sequence_no, d.payload, current_database() AS db, ${revision} AS revision,
    EXISTS (SELECT FROM orm_rows WHERE table_name='doc:quotes') AS legacy_quotes,
    (EXISTS (SELECT FROM orm_rows WHERE table_name='doc:orders')
      OR EXISTS (SELECT FROM product_quote_deltas p JOIN orm_rows r
        ON r.table_name='quotes' AND (r.id=p.quote_id OR r.payload->>'id'=p.quote_id))
      OR EXISTS (SELECT FROM product_quote_deltas p JOIN orm_rows r
        ON r.table_name='orders' AND r.payload->>'quoteId'=p.quote_id)
      OR EXISTS (SELECT FROM product_quote_deltas p JOIN product_payment_keys k
        ON k.kind='quote' AND k.external_id=p.quote_id)) AS collision
    FROM product_quote_state s LEFT JOIN product_quote_deltas d ON true
    WHERE singleton ORDER BY d.sequence_no DESC`);
  const fetched = performance.now();
  const s = rows[0];
  if (!s || !/^lgqa_quote_[a-z0-9]+$/.test(s.db) || s.format_version !== 1 ||
      BigInt(s.published_sequence) - BigInt(s.checkpoint_sequence) !== BigInt(s.pending_count) ||
      (s.sequence_no === null ? 0 : rows.length) !== s.pending_count ||
      (s.pending_count && (!s.revision || s.revision !== s.base_revision))) unavailable();
  let head = "";
  const quotes: ProductQuote[] = [];
  for (let i = s.pending_count - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.collision || r.legacy_quotes || r.sequence_no !== String(BigInt(s.published_sequence) - BigInt(i))) unavailable();
    head = advance(head, r.sequence_no, r.payload);
    const q = JSON.parse(r.payload) as ProductQuote;
    if (!ordinary(q)) unavailable();
    quotes.push(q);
  }
  if (head !== s.head_digest) unavailable();
  if (stream.hasSubscribers) stream.publish({ quoteDeltaReadMs: fetched - start,
    quoteIntegrityCheckMs: performance.now() - fetched, quotePendingCount: quotes.length,
    quoteOldestPendingMs: quotes.length ? Date.now() - Date.parse(quotes[0].createdAt) : 0 });
  return { quotes: quotes.reverse(), published: s.published_sequence, revision: s.revision, head, legacy: s.legacy_quotes };
}

export async function overlayQuotes(read: typeof query, data: ProductData, raw: string, probe?: QuoteProbe) {
  const state = await pendingQuotes(read);
  if (probe && state.legacy) unavailable(); // An old document would hide even a newly checkpointed purchase.
  if (state.quotes.length) {
    const ids = new Set(state.quotes.map(q => q.id));
    if (!Array.isArray(data.quotes) || new Set(data.quotes.map(q => q.id)).size !== data.quotes.length ||
        data.quotes.some(q => ids.has(q.id)) ||
        data.orders?.some(o => ids.has(o.quoteId))) unavailable();
    data.quotes.unshift(...structuredClone(state.quotes));
  }
  if (probe) Object.assign(probe, { state, raw });
}

// These fields may be stripped from the base document during a normal save.
export function omittedFields(data: ProductData) {
  return JSON.stringify([data.notifications, data.notificationLog, data.featureAccess, data.studentAdminEvents]);
}

export async function absorption(read: typeof query, data: ProductData, state: State, probe?: QuoteProbe) {
  if (!state.quotes.length) return [];
  const items = data.quotes;
  const offset = items.findIndex(q => q.id === state.quotes[0].id);
  const merged = items.slice(offset, offset + state.quotes.length);
  // Cloud catalogue maintenance is excluded from this isolated protocol.
  if (offset < 0 || new Set(items.map(q => q.id)).size !== items.length ||
      !isDeepStrictEqual(merged, state.quotes)) unavailable();
  // Only new quotes may precede the log. The ordinary insertion path already
  // checked the ID against the hydrated list, including the earlier base.
  if (offset && !(probe && offset === 1)) {
    const old = await read(`SELECT FROM orm_rows WHERE table_name='quotes' AND id=ANY($1::text[])
      UNION ALL SELECT FROM app_files f, jsonb_array_elements(f.content::jsonb->'quotes') q
      WHERE f.path='learning_guide/product.json' AND q->>'id'=ANY($1::text[]) LIMIT 1`,
    [items.slice(0, offset).map(q => q.id)]);
    if (old.rows.length) unavailable();
  }
  return merged;
}

export async function checkpointQuotes(read: typeof query, state: State, merged: ProductQuote[], content: string) {
  const start = performance.now();
  const result = await read(`WITH verified AS (
    SELECT FROM product_quote_state WHERE singleton AND published_sequence=$1 AND head_digest=$2
      AND pending_count=$3 AND EXISTS (SELECT FROM app_files WHERE path='learning_guide/product.json' AND content=$4)
      AND NOT EXISTS (SELECT FROM jsonb_array_elements($5::jsonb) q
        WHERE NOT EXISTS (SELECT FROM orm_rows WHERE table_name='quotes' AND id=q->>'id' AND payload=q))
    ), removed AS (
      DELETE FROM product_quote_deltas WHERE sequence_no <= $1 AND EXISTS (SELECT FROM verified) RETURNING sequence_no
    ) UPDATE product_quote_state SET checkpoint_sequence=published_sequence, pending_count=0,
      head_digest='', base_revision=NULL, updated_at=now() WHERE singleton AND (SELECT count(*) FROM removed)=$3`,
    [state.published, state.head, merged.length, content, JSON.stringify(merged)]);
  if (result.rowCount !== 1) unavailable();
  if (stream.hasSubscribers) stream.publish({ quoteMergeMs: performance.now() - start, quoteMergedCount: merged.length });
}

export async function appendQuote(read: typeof query, data: ProductData, probe: QuoteProbe, state: State,
  keys: string[][], access: boolean, timing?: PaymentWriteTiming) {
  const start = performance.now();
  const fallback = (quoteFallbackReason: string) => {
    if (stream.hasSubscribers) stream.publish({ quotePersistMode: "full", quoteFallbackReason, quoteEligibilityMs: performance.now() - start });
    return false;
  };
  if (state.quotes.length >= 100) return fallback("capacity");
  const q = data.quotes[0];
  if (!state.revision || !probe.raw || !q || !ordinary(q) || state.quotes.some(item => item.id === q.id) ||
      data.orders.some(o => o.quoteId === q.id) || data.quotes.some((item,i) => i > 0 && item.id === q.id)) return fallback("scope");
  const snapshot = { ...data, quotes: data.quotes.slice(1 + state.quotes.length) };
  if (access) {
    if (data.studentAdminEvents?.length) return fallback("audit");
    delete snapshot.featureAccess;
    delete snapshot.studentAdminEvents;
  }
  if (omittedFields(data) !== probe.omitted || !isDeepStrictEqual(data.quotes.slice(1, 1 + state.quotes.length), state.quotes))
    return fallback("mutation");
  const encoding = performance.now();
  const encoded = serializeProductBase(snapshot, true);
  const encodeMs = performance.now() - encoding;
  if (encoded !== probe.raw && !isDeepStrictEqual(JSON.parse(encoded), JSON.parse(probe.raw))) return fallback("base");
  const plan = data.plans.find(p => p.id === q.planId);
  if (!plan || plan.amountMinor !== q.amountMinor || plan.currency !== q.currency) return fallback("plan");

  // Missing keys require the original upsert. A different owner is rejected
  // there. A new quote never claims the quote -> order mapping.
  const tables = PRODUCT_TABLES.filter(t => !access || t !== "studentAdminEvents");
  const names: string[] = [], ids: string[] = [];
  for (const table of tables) {
    const list = snapshot[table] ?? [];
    if (!Array.isArray(list) || new Set(list.map(item => item.id)).size !== list.length) return fallback("identity");
    for (const item of list) { names.push(table); ids.push(item.id); }
  }
  const { rows } = await read(`WITH expected AS (SELECT * FROM unnest($8::text[], $9::text[]) v(table_name,id)),
    actual AS (SELECT table_name,id,payload->>'id' AS embedded FROM orm_rows WHERE table_name=ANY($10::text[]))
    SELECT FROM product_row_state WHERE ${rowCoverage(PRODUCT_TABLES)}
    AND auth_ready AND auth_reset_ready AND provider_identities_ready
    AND registration_rows AND reset_rows AND conversation_rows AND notice_rows
    AND NOT EXISTS (SELECT FROM auth_changes)
    AND NOT EXISTS (SELECT FROM auth_provider_identities WHERE legacy_dirty)
    AND NOT EXISTS (SELECT * FROM unnest($2::text[], $3::text[], $4::text[])
      EXCEPT SELECT kind,external_id,owner_id FROM product_payment_keys)
    AND NOT EXISTS (SELECT FROM product_payment_keys WHERE kind='quote' AND external_id=$5)
    AND EXISTS (SELECT FROM orm_rows WHERE table_name='plans' AND id=$6 AND payload=$7::jsonb)
    AND NOT EXISTS (SELECT FROM expected e FULL JOIN actual a USING (table_name,id)
      WHERE e.id IS NULL OR a.id IS NULL OR a.embedded IS DISTINCT FROM a.id)`,
    [[...new Set([...requiredMigrations, ...data.dataMigrations ?? [], ...data.catalogueMigrations ?? []])],
      keys.map(k => k[0]), keys.map(k => k[1]), keys.map(k => k[2]), q.id, q.planId, JSON.stringify(plan),
      names, ids, tables]);
  if (!rows.length) return fallback("coverage");
  await assertVerificationOrder({ query: read });
  const payload = JSON.stringify(q);
  const next = String(BigInt(state.published) + BigInt(1));
  const head = advance(state.head, next, payload);
  timing?.mark("quoteEligibilityMs");
  timing?.mark("paymentKeysMs");
  timing?.mark("accessAuditMs");
  timing?.mark("ormMs");
  const eligible = performance.now();
  const updated = await read(`UPDATE product_quote_state SET published_sequence=published_sequence+1,
    pending_count=pending_count+1, base_revision=$1, head_digest=$2, updated_at=now()
    WHERE singleton AND published_sequence=$3 AND head_digest=$4 AND ${revision}=$1 RETURNING published_sequence`,
    [state.revision, head, state.published, state.head]);
  if (updated.rows[0]?.published_sequence !== next) unavailable();
  const allocated = performance.now();
  const inserted = await read(`INSERT INTO product_quote_deltas
    (quote_id,user_id,plan_id,sequence_no,payload,payload_digest,created_at,expires_at)
    VALUES ($1,$2,$3,$4,$5,sha256(convert_to($5,'UTF8')),$6,$7) RETURNING payload`,
    [q.id, q.userId, q.planId, next, payload, q.createdAt, q.expiresAt]);
  if (inserted.rows[0]?.payload !== payload) unavailable();
  if (stream.hasSubscribers) stream.publish({ quotePersistMode: "local", quoteEligibilityMs: eligible - start,
    quoteBaseEncodeMs: encodeMs,
    quoteStateUpdateMs: allocated - eligible, quoteDeltaWriteMs: performance.now() - allocated,
    quotePendingCount: state.quotes.length + 1, quoteDeltaBytes: Buffer.byteLength(payload) });
  return true;
}
