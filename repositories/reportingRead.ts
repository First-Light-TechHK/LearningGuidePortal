import type { QueryResultRow } from "pg";
import { ensureSchema, getPool } from "@/services/persistence/db";

// BackOffice stops waiting at 8 s. Keep the existing 6.5 s data budget for
// queueing, SQL and optional enrichment together, leaving time for transport.
export const REPORT_READ_MS = 6_500;
export class ReportReadTimeout extends Error {}

export type ReportQuery = <Row extends QueryResultRow>(text: string, params: unknown[]) => Promise<{ rows: Row[] }>;

export async function reportRead<T>(
  read: (query: ReportQuery, signal: AbortSignal) => Promise<T>,
  budgetMs = REPORT_READ_MS,
  parent?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal;
  signal.throwIfAborted();
  const deadline = performance.now() + budgetMs;
  const timeout = new ReportReadTimeout("Reporting read deadline reached");
  const timer = setTimeout(() => controller.abort(timeout), budgetMs);
  const expired = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

  // A pg-pool waiter cannot be removed through the public API. A late
  // checkout must release its client without issuing the expired statement.
  const query: ReportQuery = async <Row extends QueryResultRow>(text: string, params: unknown[]) => {
    await ensureSchema();
    signal.throwIfAborted();
    const client = await getPool().connect();
    if (signal.aborted) {
      client.release();
      throw signal.reason;
    }
    let released = false;
    const discard = () => {
      if (released) return;
      released = true;
      client.release(true);
    };
    // A checked-out pg client emits an error as well as rejecting the active
    // query on disconnect. The pool only listens while the client is idle.
    const onConnectionError = (error: Error) => controller.abort(error);
    client.once("error", onConnectionError);
    signal.addEventListener("abort", discard, { once: true });
    try {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw timeout;
      // Bound the server-side lock/statement as well as the HTTP caller.
      // SET LOCAL never changes the next pool borrower's timeout.
      await client.query(`BEGIN READ ONLY; SET LOCAL statement_timeout = ${remaining}`);
      signal.throwIfAborted();
      const result = await client.query<Row>(text, params);
      signal.throwIfAborted();
      await client.query("COMMIT");
      return result;
    } catch (error) {
      discard();
      signal.throwIfAborted();
      if ((error as { code?: string })?.code === "57014") throw timeout;
      throw error;
    } finally {
      client.removeListener("error", onConnectionError);
      signal.removeEventListener("abort", discard);
      if (!released) client.release();
    }
  };
  try {
    return await Promise.race([read(query, signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}
