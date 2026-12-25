import type { Locale } from "@/lib/i18n/config";
import * as adminCatalogue from "@/services/adminCatalogue";
import type { AdminDiscoveryBanner, AdminDiscoveryBannerCopy } from "@/services/adminCatalogue";

/**
 * Course catalogue Discovery Banner selection.
 *
 * Admin owns the published banner while Portal owns the course mirrors. `admin`
 * mode never falls back to the legacy static hero: unpublished, hidden, invalid
 * or unavailable configurations all resolve to `{ kind: "admin", banner: null }`.
 * Only store mode keeps the legacy hero (`kind: "legacy"`).
 */

export type DiscoveryBannerCourse = { adminCourseId?: string };

export type DiscoveryBannerContent<T extends DiscoveryBannerCourse = DiscoveryBannerCourse> = {
  course: T;
  headline: string;
  subheading: string;
  buttonLabel: string;
};

export type ResolvedDiscoveryBanner<T extends DiscoveryBannerCourse = DiscoveryBannerCourse> =
  | { kind: "legacy" }
  | { kind: "admin"; banner: DiscoveryBannerContent<T> | null };

const HIDDEN = { kind: "admin", banner: null } as const;

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function localizedCopy(config: AdminDiscoveryBanner, locale: Locale): AdminDiscoveryBannerCopy | null {
  const localized = config.banner?.localized as Partial<Record<string, unknown>> | undefined;
  const source = localized?.[locale];
  if (!source || typeof source !== "object" || Array.isArray(source)) return null;
  const record = source as Record<string, unknown>;
  const headline = text(record.headline);
  const subheading = text(record.subheading);
  const buttonLabel = text(record.buttonLabel);
  if (!headline || !subheading || !buttonLabel) return null;
  return { headline, subheading, buttonLabel };
}

/**
 * Pure selection over Portal's published courses and one Admin projection.
 * Matches only Admin mirrors by `adminCourseId`; unknown courses and missing
 * current-locale copy hide the banner.
 */
export function selectDiscoveryBanner<T extends DiscoveryBannerCourse>(
  courses: readonly T[],
  locale: Locale,
  config: AdminDiscoveryBanner | null | undefined,
): ResolvedDiscoveryBanner<T> {
  if (!config?.published || !config.banner) return HIDDEN;
  const adminCourseId = text(config.banner.courseId);
  if (!adminCourseId) return HIDDEN;
  const course = courses.find(candidate => candidate.adminCourseId === adminCourseId);
  if (!course) return HIDDEN;
  const copy = localizedCopy(config, locale);
  if (!copy) return HIDDEN;
  return { kind: "admin", banner: { course, ...copy } };
}

/**
 * Resolve the catalogue page's Discovery Banner. Store mode never calls Admin.
 * Any Admin failure (404, 401, timeout, malformed projection) hides the banner
 * instead of failing the page.
 */
export async function resolveDiscoveryBanner<T extends DiscoveryBannerCourse>(
  courses: readonly T[],
  locale: Locale,
  signal?: AbortSignal,
): Promise<ResolvedDiscoveryBanner<T>> {
  if (!adminCatalogue.adminCatalogueEnabled()) return { kind: "legacy" };
  try {
    return selectDiscoveryBanner(courses, locale, await adminCatalogue.getDiscoveryBanner(signal));
  } catch {
    return HIDDEN;
  }
}
