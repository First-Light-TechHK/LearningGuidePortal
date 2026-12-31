import { createHash } from "node:crypto";
import type { AdminCataloguePage, AdminCourseDetail, AdminCourseSummary, AdminProjectionEnvelope } from "@/contracts/admin-portal-catalogue";

/**
 * Read-only client for the Admin Portal projection (`/api/portal/v1/**`).
 *
 * This is the only place Portal talks to Admin about courses. It never logs the
 * service token and never throws the raw upstream body. Failures are classified
 * so the caller can degrade instead of crashing a page (see `services/courseSource.ts`).
 */

export type AdminCatalogueErrorKind =
  | "disabled"
  | "unauthorized"
  | "timeout"
  | "network"
  | "http"
  | "invalid";

export class AdminCatalogueError extends Error {
  constructor(
    message: string,
    readonly kind: AdminCatalogueErrorKind,
    readonly status?: number,
  ) {
    super(message);
    this.name = "AdminCatalogueError";
  }
}

export type AdminCatalogueConfig = {
  /** The requested course source. Configuration failures do not switch sources. */
  mode: "admin" | "store";
  configured: boolean;
  baseUrlConfigured: boolean;
  tokenConfigured: boolean;
  timeoutMs: number;
};

const DEFAULT_TIMEOUT_MS = 5_000;
// Admin's ApiKeyGuard returns 401 for an invalid service credential. A 403
// can be specific to one resource and must not block other courses.
const UNAUTHORIZED_COOLDOWN_MS = 30_000;
const LIST_LIMIT = 200;

let credential: { key: string; retryAt: number; probing: boolean } | undefined;

function positiveNumber(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function adminCatalogueConfig(): AdminCatalogueConfig {
  const baseUrl = process.env.ADMIN_PORTAL_BASE_URL?.trim();
  const token = process.env.ADMIN_PORTAL_API_TOKEN?.trim();
  const requested = (process.env.PORTAL_COURSE_SOURCE || "store").trim().toLowerCase() === "admin";
  const configured = Boolean(baseUrl && token);
  return {
    mode: requested ? "admin" : "store",
    configured,
    baseUrlConfigured: Boolean(baseUrl),
    tokenConfigured: Boolean(token),
    timeoutMs: positiveNumber(process.env.ADMIN_PORTAL_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
  };
}

/** True when Admin owns catalogue decisions, including during a configuration failure. */
export function adminCatalogueEnabled() {
  return adminCatalogueConfig().mode === "admin";
}

/** Test seam: clears the authentication cooldown between cases. */
export function resetAdminCatalogueForTests() {
  credential = undefined;
}

function logDegraded(kind: AdminCatalogueErrorKind, status?: number) {
  // Deliberately excludes the token, headers and URL: only the failure class.
  console.warn(JSON.stringify({ type: "admin-catalogue", event: "degraded", kind, ...(status ? { status } : {}) }));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// Private to the complete, enrolled, single-page snapshot protocol. Never
// forward a validator to a different Admin origin or credential generation.
export type CatalogueValidator = { source: string; etag: string };
export type CatalogueCheck = { previous?: CatalogueValidator; received?: CatalogueValidator };
const catalogueTag = /^"lg-catalogue-v1-[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}"$/;
const unchanged = Symbol("catalogue unchanged");

async function request(path: string, signal?: AbortSignal, check?: CatalogueCheck): Promise<unknown> {
  const config = adminCatalogueConfig();
  if (config.mode !== "admin" || !config.configured) throw new AdminCatalogueError("Admin catalogue is not configured.", "disabled");
  const baseUrl = process.env.ADMIN_PORTAL_BASE_URL?.trim().replace(/\/+$/, "") || "";
  const token = process.env.ADMIN_PORTAL_API_TOKEN?.trim() || "";
  const key = createHash("sha256").update(JSON.stringify([baseUrl, token])).digest("hex");
  if (credential?.key !== key) credential = { key, retryAt: 0, probing: false };
  const state = credential;
  if (state.probing || Date.now() < state.retryAt) {
    throw new AdminCatalogueError("Admin catalogue is cooling down after an authentication error.", "unauthorized", 401);
  }
  const probe = state.retryAt !== 0;
  if (probe) state.probing = true;

  const prior = check?.previous;
  const tag = prior?.source === key && catalogueTag.test(prior.etag) ? prior.etag : undefined;
  let response: Response;
  try {
    const timeout = AbortSignal.timeout(config.timeoutMs);
    response = await fetch(`${baseUrl}${path}`, {
      headers: { Accept: "application/json", "X-API-Key": token, ...(tag ? { "If-None-Match": tag } : {}) },
      cache: "no-store",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 401 && credential === state) {
      // A late response from an earlier generation cannot trip a recovered circuit.
      credential = { key, retryAt: Date.now() + UNAUTHORIZED_COOLDOWN_MS, probing: false };
    }
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    const kind: AdminCatalogueErrorKind = name === "AbortError" || name === "TimeoutError" ? "timeout" : "network";
    logDegraded(kind);
    throw new AdminCatalogueError(
      kind === "timeout" ? "Admin catalogue request timed out." : "Admin catalogue is unreachable.",
      kind,
    );
  } finally {
    if (probe && credential === state) credential = { key, retryAt: 0, probing: false };
  }

  const etag = check && !response.redirected ? response.headers?.get("etag") : null;
  if (response.status === 304) {
    if (tag && etag === tag) return unchanged;
    throw new AdminCatalogueError("Admin catalogue returned an unverified validator.", "invalid");
  }
  if (!response.ok) {
    const kind: AdminCatalogueErrorKind = response.status === 401 ? "unauthorized" : "http";
    logDegraded(kind, response.status);
    throw new AdminCatalogueError(`Admin catalogue returned HTTP ${response.status}.`, kind, response.status);
  }

  let body: AdminProjectionEnvelope<unknown>;
  try {
    body = (await response.json()) as AdminProjectionEnvelope<unknown>;
  } catch {
    logDegraded("invalid");
    throw new AdminCatalogueError("Admin catalogue returned invalid JSON.", "invalid");
  }
  if (!isObject(body) || body.success !== true) {
    logDegraded("invalid");
    throw new AdminCatalogueError("Admin catalogue returned an unsuccessful envelope.", "invalid");
  }
  if (check && response.status === 200 && etag && catalogueTag.test(etag)) {
    check.received = { source: key, etag };
  }
  return body.data;
}

type CatalogueSnapshot = Omit<AdminCataloguePage, "nextAfterId"> & {
  authoritative: boolean; interruptedAfterId?: string;
};

async function cataloguePages(includeHidden: boolean, requestSnapshot: boolean, check?: CatalogueCheck): Promise<CatalogueSnapshot | null> {
  const rows: AdminCourseSummary[] = [];
  const seen = new Set<string>();
  const unavailableIds: string[] = [];
  let completeness: AdminCataloguePage["completeness"] = "complete";
  let format: "legacy" | "snapshot" | undefined;
  let afterId: string | undefined;
  for (;;) {
    const cursor = afterId ? `&afterId=${encodeURIComponent(afterId)}` : "";
    const first = !afterId && includeHidden && requestSnapshot ? check : undefined;
    let data: unknown;
    try {
      data = await request(`/api/portal/v1/courses?limit=${LIST_LIMIT}&paged=1${cursor}${includeHidden ? "&audience=enrolled" : ""}${requestSnapshot ? "&snapshot=1" : ""}`, undefined, first);
      if (data === unchanged) return null;
    } catch (error) {
      // Only the snapshot protocol proves the boundary of a validated prefix.
      // Never downgrade an authentication, identity or protocol error to absence.
      if (requestSnapshot && format === "snapshot" && afterId && error instanceof AdminCatalogueError
        && (error.kind === "network" || error.kind === "timeout" || (error.status ?? 0) >= 500)) {
        return { courses: rows, unavailableIds, completeness: "partial", authoritative: false, interruptedAfterId: afterId };
      }
      throw error;
    }
    const legacy = Array.isArray(data);
    const pageFormat = legacy ? "legacy" : "snapshot";
    if (format && pageFormat !== format) throw new AdminCatalogueError("Admin catalogue changed pagination format.", "invalid");
    format = pageFormat;
    const pageRows = legacy ? data : isObject(data) ? data.courses : undefined;
    if (!Array.isArray(pageRows) || pageRows.length > LIST_LIMIT) throw new AdminCatalogueError("Admin catalogue page is malformed.", "invalid");
    const pageIds: string[] = [];
    const claimId = (id: unknown) => {
      if (typeof id !== "string" || !id.trim() || seen.has(id) || !legacy && afterId && id <= afterId) {
        throw new AdminCatalogueError("Admin catalogue page contains invalid or duplicate IDs.", "invalid");
      }
      seen.add(id);
      pageIds.push(id);
      return id;
    };
    for (const item of pageRows) {
      claimId(isObject(item) ? item.id : undefined);
      rows.push(item as AdminCourseSummary);
    }
    let next: string | null;
    if (legacy) {
      next = pageRows.length < LIST_LIMIT ? null : pageRows[pageRows.length - 1].id;
    } else {
      if (!isObject(data) || !["complete", "partial"].includes(data.completeness as string)
        || !Array.isArray(data.unavailableIds) || pageRows.length + data.unavailableIds.length > LIST_LIMIT
        || data.completeness === "complete" && data.unavailableIds.length > 0
        || data.nextAfterId !== null && (typeof data.nextAfterId !== "string" || !data.nextAfterId.trim())) {
        throw new AdminCatalogueError("Admin catalogue snapshot page is malformed.", "invalid");
      }
      if (data.completeness === "partial") completeness = "partial";
      for (const id of data.unavailableIds) unavailableIds.push(claimId(id));
      next = data.nextAfterId as string | null;
      if (next !== null && next !== pageIds.sort().at(-1)) {
        throw new AdminCatalogueError("Admin catalogue cursor does not identify the last scanned row.", "invalid");
      }
    }
    if (first && (legacy || next !== null || completeness !== "complete")) first.received = undefined;
    if (next === null) return { courses: rows, completeness, unavailableIds, authoritative: !legacy };
    afterId = next;
  }
}

/** Old consumers expect an array and must not mistake a partial scan for a full one. */
export function readDeliveryHeads() {
  return request("/api/portal/v1/course-delivery-heads");
}

export async function listCourses(includeHidden = false): Promise<AdminCourseSummary[]> {
  const result = await cataloguePages(includeHidden, false);
  if (!result || result.completeness !== "complete") throw new AdminCatalogueError("Admin catalogue is incomplete.", "invalid");
  return result.courses;
}

export function readCatalogueSnapshot(includeHidden?: boolean): Promise<CatalogueSnapshot>;
export function readCatalogueSnapshot(includeHidden: boolean, check: CatalogueCheck): Promise<CatalogueSnapshot | null>;
export function readCatalogueSnapshot(includeHidden = false, check?: CatalogueCheck) {
  return cataloguePages(includeHidden, true, check);
}

function hasPublishedLessonMapping(sections: unknown, lessonCount: unknown): boolean {
  if (!Array.isArray(sections)) return false;
  const lessonIds = new Set<string>();
  for (const section of sections) {
    if (!isObject(section) || !Array.isArray(section.lessons)) return false;
    for (const lesson of section.lessons) {
      if (!isObject(lesson) || typeof lesson.id !== "string") return false;
      // Match the adapter's trimming so two rows cannot map to one Portal lesson.
      const id = lesson.id.trim();
      if (!id || lessonIds.has(id)) return false;
      lessonIds.add(id);
    }
  }
  // Older projections can omit the count. Admin calculates a supplied count
  // from the same published lessons it returns in the detail.
  if (typeof lessonCount === "number" && Number.isInteger(lessonCount) && lessonCount >= 0) {
    return lessonIds.size === lessonCount;
  }
  return true;
}

export async function getCourse(id: string, enrolled = false, signal?: AbortSignal): Promise<AdminCourseDetail> {
  if (!id) throw new AdminCatalogueError("A course id is required.", "invalid");
  const data = await request(`/api/portal/v1/courses/${encodeURIComponent(id)}${enrolled ? "?audience=enrolled" : ""}`, signal);
  return validateCourseDetail(id, data);
}

export function validateCourseDetail(id: string, data: unknown): AdminCourseDetail {
  if (!isObject(data) || data.id !== id || data.liveStatus !== undefined && data.liveStatus !== "ONLINE" && data.liveStatus !== "HIDDEN") {
    throw new AdminCatalogueError("Admin catalogue course is malformed.", "invalid");
  }
  const { publishedVersionId, sections } = data;
  const versioned = publishedVersionId !== undefined;
  // Legacy detail may lack both fields. A versioned projection must include
  // the syllabus of that publication, even when it has no sections.
  if ((versioned && (typeof publishedVersionId !== "string" || !publishedVersionId.trim()))
    || ((versioned || sections !== undefined) && !Array.isArray(sections))) {
    throw new AdminCatalogueError("Admin catalogue course publication is malformed.", "invalid");
  }
  if (versioned && !hasPublishedLessonMapping(sections, data.lessonCount)) {
    throw new AdminCatalogueError("Admin catalogue course lessons are malformed.", "invalid");
  }
  return data as AdminCourseDetail;
}

export type AdminPopularCourses = {
  /** False until Admin has published an operational Popular Courses selection. */
  published: boolean;
  /** Admin course UUIDs in operational `sortOrder`. */
  courseIds: string[];
};

/** Read the published Popular Courses selection; callers fall back when it is unavailable. */
export async function getPopularCourseIds(signal?: AbortSignal): Promise<AdminPopularCourses> {
  const data = await request("/api/portal/v1/popular-courses", signal);
  if (!isObject(data) || typeof data.published !== "boolean") {
    throw new AdminCatalogueError("Admin popular courses are malformed.", "invalid");
  }
  if (!data.published) return { published: false, courseIds: [] };
  if (!Array.isArray(data.courses)) {
    throw new AdminCatalogueError("Admin popular courses are malformed.", "invalid");
  }
  const courseIds: string[] = [];
  for (const course of data.courses) {
    if (!isObject(course) || typeof course.id !== "string" || !course.id.trim()) {
      throw new AdminCatalogueError("Admin popular courses are malformed.", "invalid");
    }
    courseIds.push(course.id);
  }
  return { published: true, courseIds };
}

export type AdminDiscoveryBannerCopy = {
  headline: string;
  subheading: string;
  buttonLabel: string;
};

export type AdminDiscoveryBannerLocalization = {
  "en-GB": AdminDiscoveryBannerCopy;
  "zh-CN": AdminDiscoveryBannerCopy;
};

export type AdminDiscoveryBannerContent = {
  /** Admin commerce course UUID; Portal resolves it to its mirror by `adminCourseId`. */
  courseId: string;
  localized: AdminDiscoveryBannerLocalization;
};

export type AdminDiscoveryBanner = {
  /** False until Admin has published a Discovery Banner configuration. */
  published: boolean;
  /** Null when Show banner is off, the selected course is unavailable, or copy is incomplete. */
  banner: AdminDiscoveryBannerContent | null;
};

const DISCOVERY_BANNER_LOCALES = ["en-GB", "zh-CN"] as const;
const DISCOVERY_BANNER_FIELDS = ["headline", "subheading", "buttonLabel"] as const;

function discoveryBannerError() {
  return new AdminCatalogueError("Admin discovery banner is malformed.", "invalid");
}

function nonEmptyText(value: unknown) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseDiscoveryBanner(data: unknown): AdminDiscoveryBanner {
  if (!isObject(data) || typeof data.published !== "boolean") throw discoveryBannerError();
  if (!data.published) return { published: false, banner: null };
  if (data.banner === null) return { published: true, banner: null };
  if (!isObject(data.banner) || Array.isArray(data.banner)) throw discoveryBannerError();
  const courseId = nonEmptyText(data.banner.courseId);
  if (!courseId) throw discoveryBannerError();
  if (!isObject(data.banner.localized) || Array.isArray(data.banner.localized)) throw discoveryBannerError();
  const localized = {} as AdminDiscoveryBannerLocalization;
  for (const locale of DISCOVERY_BANNER_LOCALES) {
    const source = data.banner.localized[locale];
    if (!isObject(source) || Array.isArray(source)) throw discoveryBannerError();
    const copy = {} as AdminDiscoveryBannerCopy;
    for (const field of DISCOVERY_BANNER_FIELDS) {
      const value = nonEmptyText(source[field]);
      if (!value) throw discoveryBannerError();
      copy[field] = value;
    }
    localized[locale] = copy;
  }
  return { published: true, banner: { courseId, localized } };
}

/** Read the published Discovery Banner; callers hide the banner when it is unavailable. */
export async function getDiscoveryBanner(signal?: AbortSignal): Promise<AdminDiscoveryBanner> {
  return parseDiscoveryBanner(await request("/api/portal/v1/discovery-banner", signal));
}

export type AdminHomeBannerSlide = {
  title: string;
  text: string;
  cta: string;
  href: string;
};

export type AdminHomeBannerLocalization = {
  "en-GB": AdminHomeBannerSlide[];
  "zh-CN": AdminHomeBannerSlide[];
};

export type AdminHomeBanners = {
  /** False until Admin has published a Homepage Banner configuration. */
  published: boolean;
  /** Null when Show homepage banner is off, data is invalid, or the configuration is incomplete. */
  slides: AdminHomeBannerLocalization | null;
};

const HOME_BANNER_LOCALES = ["en-GB", "zh-CN"] as const;
const HOME_BANNER_FIELDS = ["title", "text", "cta", "href"] as const;
const HOME_BANNER_IMAGE_COUNT = 3;

function homeBannerError() {
  return new AdminCatalogueError("Admin home banners are malformed.", "invalid");
}

function isHref(value: string) {
  return value.startsWith("/") || value.startsWith("https://");
}

function parseHomeBanners(data: unknown): AdminHomeBanners {
  if (!isObject(data) || typeof data.published !== "boolean") throw homeBannerError();
  if (!data.published) return { published: false, slides: null };
  if (data.slides === null) return { published: true, slides: null };
  if (!isObject(data.slides) || Array.isArray(data.slides)) throw homeBannerError();
  const localized = {} as AdminHomeBannerLocalization;
  for (const locale of HOME_BANNER_LOCALES) {
    if (!Object.prototype.hasOwnProperty.call(data.slides, locale)) throw homeBannerError();
    const source = data.slides[locale];
    if (!Array.isArray(source) || source.length !== HOME_BANNER_IMAGE_COUNT) throw homeBannerError();
    localized[locale] = source.map(item => {
      if (!isObject(item) || Array.isArray(item)) throw homeBannerError();
      const slide = {} as AdminHomeBannerSlide;
      for (const field of HOME_BANNER_FIELDS) {
        const value = nonEmptyText(item[field]);
        if (!value) throw homeBannerError();
        if (field === "href" && !isHref(value)) throw homeBannerError();
        slide[field] = value;
      }
      return slide;
    });
  }
  return { published: true, slides: localized };
}

/** Read the published Homepage Banners; callers hide the carousel when it is unavailable. */
export async function getHomeBanners(signal?: AbortSignal): Promise<AdminHomeBanners> {
  return parseHomeBanners(await request("/api/portal/v1/home-banners", signal));
}
