import { BackofficeOrderProblem, type BackofficeOrder, type BackofficeOrderDetail, type BackofficeOrderQuery, type BackofficeOrdersPage } from "@/contracts/backoffice-orders";
import { isLocalRenewalSubscription } from "@/contracts/subscription-records";
import { isProductionEnvironment } from "@/services/runtimeConfig";
import { ADMIN_COURSE_CATEGORIES } from "@/lib/adminCourseAdapter";
import { stripeOrderReceipt } from "@/services/paymentService";
import { confirmBackofficeOrderRefund, readProductData, type ProductOrder, type ProductPlan } from "@/services/productStore";

function paymentStatus(order: ProductOrder): BackofficeOrder["status"] | undefined {
  if (order.paymentMode !== "stripe" || isLocalRenewalSubscription(order.sourceSubscriptionId) || order.kind === "trial_activation" || order.amountMinor <= 0) return undefined;
  if (order.status === "paid" || order.status === "refunded" || order.status === "failed") return order.status;
  if (order.status === "pending" && (order.lastStripeStatus === "processing" ||
    order.paymentReview?.state === "processing" || order.paymentReview?.state === "synchronising")) return "processing";
}

function project(order: ProductOrder, status: BackofficeOrder["status"], email: string | null, plan?: ProductPlan): BackofficeOrder {
  const paid = status === "paid" || status === "refunded";
  return {
    id: order.id, studentEmail: email, product: plan?.name || order.planId,
    productScope: plan?.scope === "category" ? plan.scopeId || plan.category || null : null,
    paymentDate: paid && (!isProductionEnvironment() || order.settlement?.mode === "live") ? order.paidAt || null : null,
    ...(paid ? { paymentVerification: order.settlement?.mode === "live" ? "verified_live"
      : order.settlement?.mode === "test" ? "verified_test" : "unverified" } : {}),
    amountMinor: order.amountMinor, currency: order.currency, status,
    validFrom: paid ? order.servicePeriodStart || null : null,
    validTo: paid ? order.servicePeriodEnd || null : null,
  };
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
  for (const order of data.orders) {
    const status = paymentStatus(order);
    if (!status) continue;
    const plan = order.planSnapshot ?? plans.get(order.planId);
    const row = project(order, status, users.get(order.userId) || null, plan);
    row.purchaseScope = purchaseScope(plan, courseCategories);
    products.set(order.planId, { id: order.planId, name: row.product });
    const categoryId = row.productScope ? `category:${row.productScope}` : null;
    if (categoryId && row.productScope) products.set(categoryId, { id: categoryId, name: row.productScope, category: true });
    if (query.search && !order.id.toLowerCase().includes(query.search) && !row.studentEmail?.toLowerCase().includes(query.search)) continue;
    const purchaseCategoryId = row.purchaseScope?.kind === "category" ? `category:${row.purchaseScope.name}` : null;
    const matchesProduct = query.product === "scope:everything"
      ? row.purchaseScope?.kind === "everything"
      : !query.product || order.planId === query.product || categoryId === query.product || purchaseCategoryId === query.product;
    if ((query.status && status !== query.status) || !matchesProduct) continue;
    const day = row.paymentDate?.slice(0, 10);
    if ((query.from || query.to) && (!day || query.from && day < query.from || query.to && day > query.to)) continue;
    matches.push(row);
  }
  matches.sort((left, right) => (right.paymentDate || "").localeCompare(left.paymentDate || "") || right.id.localeCompare(left.id));
  const page = Math.min(query.page, Math.max(1, Math.ceil(matches.length / query.pageSize)));
  const start = (page - 1) * query.pageSize;
  return {
    items: matches.slice(start, start + query.pageSize), page, pageSize: query.pageSize, total: matches.length,
    products: [...products.values()].sort((left, right) => left.name.localeCompare(right.name)),
  };
}

async function findOrder(id: string) {
  const data = await readProductData();
  const order = data.orders.find(item => item.id === id);
  const status = order && paymentStatus(order);
  if (!order || !status) throw new BackofficeOrderProblem("order_not_found");
  return { data, order, status };
}

export async function backofficeOrderDetail(id: string): Promise<BackofficeOrderDetail> {
  const { data, order, status } = await findOrder(id);
  const row = project(order, status, data.users.find(user => user.id === order.userId)?.email || null,
    order.planSnapshot ?? data.plans.find(plan => plan.id === order.planId));
  return {
    ...row, stripeInvoiceId: order.stripeInvoiceId || null, stripePaymentIntentId: order.stripePaymentIntentId || null,
    receiptAvailable: (status === "paid" || status === "refunded")
      && Boolean(order.stripeInvoiceId || order.stripePaymentIntentId || order.stripeCheckoutSessionId),
  };
}

export async function backofficeOrderReceipt(id: string) {
  const { order } = await findOrder(id);
  const receipt = await stripeOrderReceipt(order, { includeRefunded: true });
  if (!receipt) throw new BackofficeOrderProblem("receipt_unavailable");
  return receipt;
}

export async function confirmOrderRefund(id: string, operatorId: string) {
  const { duplicate } = await confirmBackofficeOrderRefund(id, operatorId);
  return { order: await backofficeOrderDetail(id), duplicate };
}
