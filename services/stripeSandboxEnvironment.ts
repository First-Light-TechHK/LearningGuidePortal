import type { StripeSandboxEnvironment } from "@/contracts/product";

export function stripeSandboxEnvironment(): StripeSandboxEnvironment | undefined {
  if (process.env.STRIPE_SANDBOX !== "1") return;
  const env = process.env.APP_ENV?.trim().toUpperCase();
  if (env === "DEV" && process.env.STORAGE_BACKEND === "local") return "LOCAL";
  if (env === "DEV" || env === "SIT" || env === "UAT" || env === "SANDBOX") return env;
  throw new Error("Stripe sandbox environment unavailable.");
}

// Optional annotations must not introduce a new failure path for historical requests.
export function optionalStripeSandboxEnvironment() {
  try { return stripeSandboxEnvironment(); }
  catch { return undefined; }
}

const origins = new Map<string, StripeSandboxEnvironment>([
  ["https://www.ilovelearningguide.com", "DEV"], ["https://ilovelearningguide.com", "DEV"],
  ["https://sit.ilovelearningguide.com", "SIT"], ["https://uat.ilovelearningguide.com", "UAT"],
  ["https://sandbox.ilovelearningguide.com", "SANDBOX"],
]);

function returnEnvironment(value: string | null | undefined, key: "orderId" | "quoteId", id?: string) {
  if (!value || !id || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.username || url.password) return;
  const route = key === "orderId" ? "/account/my-learning/subscription" : "/portal/subscription/confirmation";
  if (!["/en-GB", "/zh-CN"].some(locale => url.pathname === locale + route)) return;
  const environment = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ? "LOCAL" : origins.get(url.origin);
  if (environment && (url.searchParams.getAll(key).length !== 1 || url.searchParams.get(key) !== id)) throw new Error("Checkout return identity mismatch.");
  return environment;
}

type Reference = string | { id: string; metadata?: Record<string, string> | null } | null;
type Details = { metadata?: Record<string, string> | null; subscription?: Reference };
type StripeObject = Details & {
  id: string; livemode?: boolean; success_url?: string | null; cancel_url?: string | null;
  parent?: { subscription_details?: Details | null } | null; subscription_details?: Details | null;
  invoice?: Reference; payment_intent?: Reference; latest_invoice?: Reference;
};

function metadataSource(id: string) {
  if (id?.startsWith("cs_")) return "checkout_metadata";
  if (id?.startsWith("sub_")) return "subscription_metadata";
  if (id?.startsWith("pi_")) return "payment_intent_metadata";
  if (id?.startsWith("in_")) return "invoice_metadata";
  if (id?.startsWith("re_")) return "refund_metadata";
  return "object_metadata";
}

// Collect evidence across the signed snapshot and any Stripe objects read during reconciliation.
export function stripeEnvironmentEvidence(onSource?: (source: StripeSandboxEnvironment, basis: string) => void) {
  const receiver = stripeSandboxEnvironment();
  const references = new Set<string>();
  let source: StripeSandboxEnvironment | undefined;
  function record(value: string | undefined, basis: string) {
    if (value === undefined) return;
    if (value !== "LOCAL" && value !== "DEV" && value !== "SIT" && value !== "UAT" && value !== "SANDBOX") throw new Error("Stripe environment mismatch.");
    if (source && source !== value) throw new Error("Stripe environment mismatch.");
    if (!source) onSource?.(value, basis);
    source = value;
  }
  function metadata(meta?: Record<string, string> | null, current?: StripeObject, basis = "subscription_metadata") {
    if (!meta) return;
    const legacy = !meta.app && meta.orderId && meta.userId && meta.planId;
    if (meta.app !== "learning_guide" && !legacy) return;
    if (meta.orderId) references.add(meta.orderId);
    if (!legacy) record(meta.environment, basis);
    record(returnEnvironment(current?.success_url, "orderId", meta.orderId), "checkout_return_url");
    record(returnEnvironment(current?.cancel_url, "quoteId", meta.quoteId), "checkout_return_url");
  }
  function inspect(object: object) {
    if (!receiver) return;
    const item = object as StripeObject;
    if (item.livemode) throw new Error("Live events are not allowed in this sandbox.");
    references.add(item.id);
    metadata(item.metadata, item, metadataSource(item.id));
    const details = item.parent?.subscription_details;
    metadata(details?.metadata);
    metadata(item.subscription_details?.metadata);
    for (const ref of [item.subscription, details?.subscription, item.subscription_details?.subscription, item.invoice, item.latest_invoice, item.payment_intent]) {
      if (!ref) continue;
      references.add(typeof ref === "string" ? ref : ref.id);
      if (typeof ref === "object") metadata(ref.metadata, undefined, metadataSource(ref.id));
    }
    return source;
  }
  return { receiver, references, inspect };
}

export function assertStripeEnvironment(object: object) {
  const evidence = stripeEnvironmentEvidence();
  const source = evidence.inspect(object);
  if (source && source !== evidence.receiver) throw new Error("Stripe environment mismatch.");
}
