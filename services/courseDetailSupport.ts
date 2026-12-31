import type { ProductCourse } from "@/contracts/product";
import type { Locale } from "@/lib/i18n/config";
import { courseCategoryPlan } from "@/lib/courseDetailPresentation";
import { readCourseDetailPlanRows } from "@/repositories/courseDetailPlanRows";
import { defaultData } from "./productDefaults";
import { listPlans, readLessonSession } from "./productStore";
import { paymentMode } from "./runtimeConfig";
import { configuredStripePrice } from "./stripePrices";
import { resolveSubscriptionPrice } from "./stripePriceService";

/** Resolve only the price a course detail card can display. */
export async function getCourseDetailPlan(category: string) {
  const defaults = defaultData().plans.filter(plan => courseCategoryPlan([plan], category));
  const indexed = await readCourseDetailPlanRows(category, defaults.map(plan => plan.id));
  if (!indexed) return courseCategoryPlan(await listPlans(), category);
  // A stored row with the same ID replaces its default, even if that row
  // belongs to a different category or is no longer a six-month PC plan.
  const storedIds = new Set(indexed.map(plan => plan.id));
  const candidates = [...indexed, ...defaults.filter(plan => !storedIds.has(plan.id))];
  if (paymentMode() !== "stripe") return courseCategoryPlan(candidates, category);
  for (const plan of candidates) {
    if (!courseCategoryPlan([{ ...plan, available: true }], category)
      || process.env.STRIPE_SANDBOX === "1" && !configuredStripePrice(plan.id)) continue;
    try {
      const price = await resolveSubscriptionPrice(plan.id);
      return { ...plan, amountMinor: price.amountMinor, currency: price.currency, price, available: true };
    } catch { continue; }
  }
}

/** Never decorate one published edition with another edition's learning data. */
export async function getCourseDetailLearning(course: ProductCourse, userId: string, locale: Locale, lessonId?: string) {
  const live = await readLessonSession(course.id, userId, locale, lessonId);
  if (live.status !== "available") return { status: live.status, mode: null } as const;
  const current = live.course;
  if (current.id !== course.id || current.origin !== course.origin || current.adminCourseId !== course.adminCourseId
      || Boolean(current.adminHidden) !== Boolean(course.adminHidden)
      || current.adminPublishedVersionId !== course.adminPublishedVersionId
      || course.origin !== "admin" && current.updatedAt !== course.updatedAt) {
    return { status: "superseded", mode: null, entitled: live.entitled } as const;
  }
  return { status: "available", mode: live.mode, entitled: live.entitled, bookmarks: live.bookmarkSnapshot } as const;
}
