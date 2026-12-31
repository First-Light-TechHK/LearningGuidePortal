// Server-side helpers shared by the learner Helpdesk pages
// (app/[locale]/account/my-learning/support/**). Same identity mapping as the
// learner Route Handlers (modules/helpdesk/http.ts requireLearner).
import { parseOrderIdParam, type AssistantSessionResponse, type OrderProjection, type SituationChip } from "@/contracts/helpdesk";
import { isLearnerPaymentRecord } from "@/contracts/order-management";
import type { LearnerIdentity } from "./service";

export function learnerIdentity(user: { id: string; email?: string | null; nickname?: string | null }): LearnerIdentity {
  return { id: user.id, email: user.email || "", name: user.nickname || "" };
}

export function supportPaths(locale: string) {
  const root = `/${locale}/account/my-learning/support`;
  return { form: root, enquiries: `${root}/enquiries`, ticket: (id: string) => `${root}/${id}` };
}

/**
 * v4 Part A: where a signed-out learner goes to sign in, and back. Opened for
 * an order (?orderId= from a payment record), they come back to the same
 * order; the plain form's returnTo is exactly as before v4.
 */
export function supportSignInPath(locale: string, rawOrderId: string | string[] | undefined): string {
  const form = supportPaths(locale).form;
  const orderId = parseOrderIdParam(rawOrderId);
  return `/${locale}/portal/sign-in?returnTo=${orderId ? encodeURIComponent(`${form}?orderId=${orderId}`) : form}`;
}

/**
 * v4 Part A: the order Contact Support was opened for (?orderId=), when it is
 * the signed-in learner's own payment record. An unpaid checkout opens the
 * ordinary form without attaching an order or showing a notice. An
 * orderId that cannot be attached (malformed, someone else's, unknown, or the
 * order store failed) opens the plain form with orderUnavailable, so the page
 * says so instead of dropping it silently; it never says which of these it was.
 * POST /api/helpdesk/tickets checks ownership again.
 */
export async function supportOrder(raw: string | string[] | undefined, lookup: (orderId: string) => Promise<Pick<OrderProjection, "id" | "status"> | null>): Promise<{ order: { id: string } | null; orderUnavailable: boolean }> {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value.trim() === "") return { order: null, orderUnavailable: false };
  const orderId = parseOrderIdParam(value);
  if (!orderId) return { order: null, orderUnavailable: true };
  try {
    const found = await lookup(orderId);
    if (!found || found.id !== orderId) return { order: null, orderUnavailable: true };
    return { order: isLearnerPaymentRecord(found) ? { id: found.id } : null, orderUnavailable: false };
  } catch {
    return { order: null, orderUnavailable: true };
  }
}

export type SupportAssistant = { session: AssistantSessionResponse | null; chips: SituationChip[] };

/** Start once per visit. A failed feature check is form-only. After an enabled
 * check, a failed session can still show the popular starters, without any
 * learner signals or fields from the FAQ answers. */
export async function supportAssistant(load: {
  enabled(): Promise<boolean>;
  startSession(): Promise<AssistantSessionResponse>;
  popular(): Promise<{ id: string; question: string }[] | null>;
}): Promise<SupportAssistant | null> {
  if (!(await load.enabled().catch(() => false))) return null;
  const started = await load.startSession().catch(() => null);
  if (started?.chips.length) return { session: started, chips: started.chips };
  const faqs = await load.popular().catch(() => null);
  const chips = (faqs ?? []).slice(0, 3).map(({ id, question }) => ({ id, question, reason: "popular" as const }));
  return { session: started ? { ...started, chips, situational: false } : null, chips };
}
