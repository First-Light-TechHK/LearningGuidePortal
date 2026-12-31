import { BackofficeOrderProblem, type BackofficeOrder, type BackofficeOrderDetail, type BackofficeOrderQuery, type BackofficeOrdersPage } from "@/contracts/backoffice-orders";
import { ADMIN_COURSE_CATEGORIES } from "@/lib/adminCourseAdapter";
import { hktDayKey } from "@/lib/hktDate";
import { stripeOrderReceipt } from "@/services/paymentService";
import { readProductData, type ProductOrder, type ProductPlan } from "@/services/productStore";
import { executeOrderRefund } from "./backofficeRefund";
import { activationPending, lifecycle, lifecycleDetail, matchesOrder, visibleStripeOrder } from "./backofficeLifecycle";

function paymentSynchronising(order: ProductOrder) {
  const attempt = order.checkoutPaymentAttempt;
  return attempt?.state === "synchronising" || (order.paymentReview?.state === "synchronising"
    && (!attempt || order.paymentReview.checkedAt > attempt.attemptedAt));
}

function paymentStatus(order: ProductOrder): BackofficeOrder["status"] | undefined {
  if (order.paymentMode !== "stripe" || order.kind === "trial_activation" || order.amountMinor <= 0) return undefined;
  if (order.status === "paid" || order.status === "refunded" || order.status === "failed") return order.status;
  if (order.status === "canceled" && order.checkoutPaymentAttempt?.state === "failed") return "failed";
  if (order.status === "pending") {
    if (paymentSynchronising(order)) return "processing";
    if (order.checkoutPaymentAttempt?.state === "failed") return "failed";
    if (order.checkoutPaymentAttempt?.state === "processing" || order.lastStripeStatus === "processing" ||
      order.paymentReview?.state === "processing") return "processing";
  }
}

function project(order: ProductOrder, status: BackofficeOrder["status"], email: string | null, plan?: ProductPlan): BackofficeOrder {
  const paid = status === "paid" || status === "refunded";
  return {
    id: order.id, studentEmail: email, product: plan?.name || order.planId,
    productScope: plan?.scope === "category" ? plan.scopeId || plan.category || null : null,
    paymentDate: paid ? order.paidAt || null : null,
    paymentAttemptAt: paid ? order.paidAt || null : order.checkoutPaymentAttempt?.attemptedAt || order.lastSyncedAt ||
      (status === "failed" ? order.createdAt : null),
    amountMinor: order.amountMinor, currency: order.currency, status,
    validFrom: paid ? order.servicePeriodStart || null : null,
    validTo: paid ? order.servicePeriodEnd || null : null,
  };
}

function filterDate(order: BackofficeOrder, dateBasis: BackofficeOrderQuery["dateBasis"]) {
  if (dateBasis === "created") return order.createdAt || "";
  return (dateBasis === "attempt" ? order.paymentAttemptAt : order.paymentDate) || "";
}

function purchaseScope(plan: ProductPlan | undefined, courseCategories: ReadonlyMap<string, string | undefined>): BackofficeOrder["purchaseScope"] {
  if (!plan) return null;
  const scopeId = plan.scopeId === "*" ? null : plan.scopeId;
  const allCourses = !plan.scope && plan.courseId === "*";
  if (plan.scope === "everything" || (allCourses && !scopeId && !plan.category)) return { kind: "everything" };
  const raw = plan.scope === "category" || allCourses
    ? scopeId || plan.category
    : plan.category || courseCategories.get(plan.scopeId || plan.courseId);
  const name = ADMIN_COURSE_CATEGORIES.find(category => category.toLowerCase() === raw?.trim().toLowerCase());
  return name ? { kind: "category", name } : null;
}

export async function listBackofficeOrderRecords(query: BackofficeOrderQuery): Promise<BackofficeOrdersPage> {
  const data = await readProductData({ defaultMissingCategories: false });
  const users = new Map(data.users.map(user => [user.id, user.email]));
  const plans = new Map(data.plans.map(plan => [plan.id, plan]));
  const courseCategories = new Map(data.courses.map(course => [course.id, course.categoryUnmapped ? undefined : course.category]));
  const products = new Map<string, BackofficeOrdersPage["products"][number]>();
  const matches: BackofficeOrder[] = [];
  const pendingAccess = query.version === 2 ? activationPending(data) : undefined;
  for (const order of data.orders) {
    const status = paymentStatus(order);
    if (query.version === 2 ? !visibleStripeOrder(order) : !status) continue;
    const plan = order.planSnapshot ?? plans.get(order.planId);
    const summary = project(order, status || null, users.get(order.userId) || null, plan);
    const row = pendingAccess ? lifecycle(order, summary, pendingAccess(order)) : summary;
    row.purchaseScope = purchaseScope(plan, courseCategories);
    products.set(order.planId, { id: order.planId, name: row.product });
    const categoryId = row.productScope ? `category:${row.productScope}` : null;
    if (categoryId && row.productScope) products.set(categoryId, { id: categoryId, name: row.productScope, category: true });
    if (!matchesOrder(query, order, row)) continue;
    const purchaseCategoryId = row.purchaseScope?.kind === "category" ? `category:${row.purchaseScope.name}` : null;
    const matchesProduct = query.product === "scope:everything"
      ? row.purchaseScope?.kind === "everything"
      : !query.product || order.planId === query.product || categoryId === query.product || purchaseCategoryId === query.product;
    if ((query.status && row.status !== query.status) || !matchesProduct) continue;
    if (query.version === 2 && query.dateBasis === "paid" && !row.paymentDate) continue;
    if (query.from || query.to) {
      const day = hktDayKey(filterDate(row, query.dateBasis));
      if (!day || (query.from && day < query.from) || (query.to && day > query.to)) continue;
    }
    matches.push(row);
  }
  matches.sort((left, right) => filterDate(right, query.dateBasis).localeCompare(filterDate(left, query.dateBasis)) || right.id.localeCompare(left.id));
  const page = Math.min(query.page, Math.max(1, Math.ceil(matches.length / query.pageSize)));
  const start = (page - 1) * query.pageSize;
  return {
    items: matches.slice(start, start + query.pageSize), page, pageSize: query.pageSize, total: matches.length,
    products: [...products.values()].sort((left, right) => left.name.localeCompare(right.name)),
  };
}

async function findOrder(id: string, version: 1 | 2 = 1) {
  const data = await readProductData();
  const order = data.orders.find(item => item.id === id);
  const status = order && paymentStatus(order);
  if (!order || (version === 2 ? !visibleStripeOrder(order) : !status)) throw new BackofficeOrderProblem("order_not_found");
  return { data, order, status: status || null };
}

export async function backofficeOrderDetail(id: string, version: 1 | 2 = 1): Promise<BackofficeOrderDetail> {
  const { data, order, status: legacyStatus } = await findOrder(id, version);
  const summary = project(order, legacyStatus, data.users.find(user => user.id === order.userId)?.email || null,
    order.planSnapshot ?? data.plans.find(plan => plan.id === order.planId));
  const row = version === 2 ? lifecycle(order, summary, activationPending(data)(order)) : summary;
  const status = row.status;
  const attempt = order.checkoutPaymentAttempt;
  return {
    ...row, ...(version === 2 ? lifecycleDetail(data, order) : {}),
    stripeInvoiceId: order.stripeInvoiceId || (version === 2 && order.reconciliation?.actualInvoiceId) || null,
    refundFollowUp: order.historicalResolution ? undefined : order.refundOperation ? (order.refundOperation.completedAt ? undefined : "retry")
      : order.refundConfirmedAt && order.stripeSubscriptionId ? "check" : undefined,
    stripePaymentIntentId: order.stripePaymentIntentId || (version === 2 && order.reconciliation?.actualPaymentIntentId) ||
      (status === "failed" || status === "processing" ? attempt?.paymentIntentId : null) || null,
    ...(status === "failed" || status === "processing" ? { paymentAttempt: {
      reason: status === "failed" ? attempt?.failureReason || null : null,
      canRetry: status === "processing" ? false : attempt ? row.canRetryPayment ?? (order.status === "pending" && attempt.canRetry) : null,
      processingStage: status === "processing" ? paymentSynchronising(order) ? "synchronising" : "provider" : null,
    } as const } : {}),
    receiptAvailable: !order.historicalResolution && (legacyStatus === "paid" || legacyStatus === "refunded")
      && Boolean(order.stripeInvoiceId || order.stripePaymentIntentId || order.stripeCheckoutSessionId),
  };
}

export async function backofficeOrderReceipt(id: string) {
  const { order } = await findOrder(id);
  const receipt = await stripeOrderReceipt(order, { includeRefunded: true });
  if (!receipt) throw new BackofficeOrderProblem("receipt_unavailable");
  return receipt;
}

export async function confirmOrderRefund(id: string, operatorId: string, revision: string) {
  const result = await executeOrderRefund(id, operatorId, revision);
  return { order: await backofficeOrderDetail(id), ...result };
}
