import type { PoolClient } from "pg";
import { absorption, appendQuote, checkpointQuotes, pendingQuotes, quoteDeltaLab, type QuoteProbe } from "./quoteDeltaRepository";
import type { CheckoutDelta, PaymentWriteTiming } from "./paymentWriteTiming";
import type { ProductData, ProductOrder } from "@/contracts/product";
import { appendStudentAccessAudit, hasStudentAccess } from "./studentAccessRows";
import { ensureSchema, getPool, type query } from "@/services/persistence/db";
import { persistenceEnabled } from "@/services/persistence/config";
import { persistProductSnapshot, publishProductRows, serializeProductBase } from "@/services/ormRuntime";

type PaymentData = Pick<ProductData, "featureAccess" | "studentAdminEvents"> & {
  users?: Array<{ email: string | null }>;
  accounts?: Array<{ provider: string; providerSubject: string }>;
  emailBindingTokens?: Array<{ tokenHash: string }>;
  orders: Array<{ id: string; paymentMode: string; quoteId: string; stripeCheckoutSessionId?: string | null; stripeInvoiceId?: string | null }>;
  stripeEvents: Array<{ id: string }>;
};

// The existing product aggregate lives in app_files. Serialize its read/modify/write
// across App Runner instances and commit the aggregate and unique payment keys together.
export async function productTransaction<T, D extends PaymentData>(operation: (read?: typeof query) => Promise<{ data: D; result: T; changed?: boolean; delta?: CheckoutDelta; attachment?: ProductOrder; probe?: QuoteProbe }>, localSave: (data: D) => Promise<void>, timing?: PaymentWriteTiming) {
  if (!persistenceEnabled()) {
    const { data, result, changed } = await operation();
    if (changed === false) return result;
    assertIdentityKeys(data);
    const keys = paymentKeys(data);
    if (new Set(keys.map(item => item[0] + ":" + item[1])).size !== keys.length) throw new Error("Duplicate payment identity.");
    await localSave(data);
    return result;
  }
  await ensureSchema();
  timing?.mark("schemaMs");
  const client = await getPool().connect();
  timing?.mark("poolAcquireMs");
  const stats = timing?.quote?.metrics;
  const transaction = stats ? { query: ((text: string, values?: unknown[]) => {
    stats.sqlCount++;
    return client.query(text, values);
  }) as PoolClient["query"] } : client;
  let discard = false;
  try {
    // Take a fresh statement snapshot after waiting for an earlier writer.
    await transaction.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    timing?.mark("beginMs");
    await transaction.query("SELECT pg_advisory_xact_lock(719301, 1)");
    timing?.mark("advisoryLockWaitMs");
    // The aggregate and its ORM overlays must use the connection already
    // holding the lock. Borrowing again can starve even a single writer.
    const { data, result, changed, delta, attachment, probe } = await operation((text, values) => transaction.query(text, values));
    if (changed !== false) await writeProductSnapshot(transaction, data, timing, delta, attachment, probe);
    await transaction.query("COMMIT");
    timing?.mark("commitMs");
    return result;
  } catch (error) {
    await transaction.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
  }
}

// The caller holds the exclusive product barrier and owns commit/rollback.
export async function writeProductSnapshot(client: Pick<PoolClient, "query">, data: PaymentData, timing?: PaymentWriteTiming,
  delta?: CheckoutDelta, attachment?: ProductOrder, probe?: QuoteProbe) {
  assertIdentityKeys(data);
  const keys = paymentKeys(data);
  timing?.keys(keys.length);
  const read: typeof query = (text, values) => client.query(text, values);
  const state = quoteDeltaLab() ? probe?.state ?? await pendingQuotes(read) : undefined;
  const merged = state && await absorption(read, data as ProductData, state, probe);
  const access = state && probe ? await hasStudentAccess(read) : undefined;
  if (state && probe && delta?.reason === "eligible" &&
      await appendQuote(read, data as ProductData, probe, state, keys, Boolean(access), timing)) {
    timing?.serialized(performance.now(), 0);
    timing?.mark("snapshotMs");
    timing?.mark("publishMs");
    return;
  }
  await persistPaymentKeys(client, keys);
  timing?.mark("paymentKeysMs");
  const snapshot = { ...data };
  if (access ?? await hasStudentAccess(read)) {
    await appendStudentAccessAudit(read, data.studentAdminEvents ?? []);
    delete snapshot.featureAccess;
    delete snapshot.studentAdminEvents;
  }
  timing?.mark("accessAuditMs");
  const complete = await persistProductSnapshot(snapshot, client, delta, attachment, timing?.quote);
  if (delta) timing?.snapshot(delta);
  timing?.mark("ormMs");
  const start = timing && performance.now();
  const content = serializeProductBase(snapshot, complete);
  const bytes = Buffer.byteLength(content);
  if (start !== undefined) timing?.serialized(start, bytes);
  const writing = timing?.quote ? performance.now() : 0;
  await client.query(`INSERT INTO app_files(path, storage, content, byte_size, content_type) VALUES ($1, 'db', $2, $3, 'application/json')
    ON CONFLICT (path) DO UPDATE SET storage = 'db', content = EXCLUDED.content, s3_key = NULL,
    byte_size = EXCLUDED.byte_size, content_type = 'application/json', updated_at = NOW()`, ["learning_guide/product.json", content, bytes]);
  timing?.quote?.elapsed("baseWriteMs", writing);
  timing?.mark("snapshotMs");
  if (complete) await publishProductRows(data, client);
  if (state && merged?.length) {
    if (!complete) throw new Error("Incomplete quote checkpoint");
    await checkpointQuotes(read, state, merged, content);
  }
  timing?.mark("publishMs");
}

function assertIdentityKeys(data: PaymentData) {
  const groups = [
    (data.users || []).flatMap(user => user.email?.trim() ? [user.email.trim().toLowerCase()] : []),
    (data.accounts || []).map(account => JSON.stringify([account.provider, account.providerSubject])),
    (data.emailBindingTokens || []).map(token => token.tokenHash),
  ];
  if (groups.some(keys => new Set(keys).size !== keys.length)) throw new Error("Duplicate authentication identity.");
}

type PaymentKey = [kind: string, externalId: string, ownerId: string];

// Called under the existing product barrier. One INSERT cannot update a target twice.
async function persistPaymentKeys(client: Pick<PoolClient, "query">, keys: PaymentKey[]) {
  const distinct = new Map<string, PaymentKey>();
  for (const key of keys) {
    const name = key[0] + ":" + key[1];
    const previous = distinct.get(name);
    if (previous && previous[2] !== key[2]) throw new Error("Duplicate payment identity.");
    distinct.set(name, key);
  }
  const rows = [...distinct.values()];
  for (let offset = 0; offset < rows.length; offset += 1000) {
    const batch = rows.slice(offset, offset + 1000);
    const saved = await client.query<{ kind: string; external_id: string; owner_id: string }>(`
      INSERT INTO product_payment_keys(kind, external_id, owner_id)
      SELECT * FROM unnest($1::text[], $2::text[], $3::text[])
      ON CONFLICT (kind, external_id) DO UPDATE SET owner_id = product_payment_keys.owner_id
      WHERE product_payment_keys.owner_id = EXCLUDED.owner_id
      RETURNING kind, external_id, owner_id`,
    [batch.map(k => k[0]), batch.map(k => k[1]), batch.map(k => k[2])]);
    // A mismatched owner is excluded by WHERE and therefore missing from RETURNING.
    if (saved.rowCount !== batch.length) throw new Error("Duplicate payment identity.");
    for (const row of saved.rows) {
      const name = row.kind + ":" + row.external_id;
      if (distinct.get(name)?.[2] !== row.owner_id) throw new Error("Duplicate payment identity.");
      distinct.delete(name);
    }
  }
  if (distinct.size) throw new Error("Duplicate payment identity.");
}

function paymentKeys(data: PaymentData) {
  const keys: PaymentKey[] = data.stripeEvents.map(event => ["event", event.id, event.id]);
  for (const order of data.orders.filter(item => item.paymentMode === "stripe")) {
    keys.push(["quote", order.quoteId, order.id]);
    if (order.stripeCheckoutSessionId) keys.push(["checkout", order.stripeCheckoutSessionId, order.id]);
    if (order.stripeInvoiceId) keys.push(["invoice", order.stripeInvoiceId, order.id]);
  }
  return keys;
}
