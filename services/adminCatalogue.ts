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
// A 401/403 means the token is wrong or has been rotated. Retrying on every page
// would turn one bad config into an upstream request storm, so keep a short cooldown.
const UNAUTHORIZED_COOLDOWN_MS = 30_000;
const LIST_LIMIT = 200;

let cooldownUntil = 0;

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
  cooldownUntil = 0;
}

function logDegraded(kind: AdminCatalogueErrorKind, status?: number) {
  // Deliberately excludes the token, headers and URL: only the failure class.
  console.warn(JSON.stringify({ type: "admin-catalogue", event: "degraded", kind, ...(status ? { status } : {}) }));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function request(path: string): Promise<unknown> {
  const config = adminCatalogueConfig();
  if (config.mode !== "admin" || !config.configured) throw new AdminCatalogueError("Admin catalogue is not configured.", "disabled");
  if (Date.now() < cooldownUntil) {
    throw new AdminCatalogueError("Admin catalogue is cooling down after an authentication error.", "unauthorized", 401);
  }
  const baseUrl = process.env.ADMIN_PORTAL_BASE_URL?.trim().replace(/\/+$/, "") || "";
  const token = process.env.ADMIN_PORTAL_API_TOKEN?.trim() || "";

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      headers: { Accept: "application/json", "X-API-Key": token },
      cache: "no-store",
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    const kind: AdminCatalogueErrorKind = name === "AbortError" || name === "TimeoutError" ? "timeout" : "network";
    logDegraded(kind);
    throw new AdminCatalogueError(
      kind === "timeout" ? "Admin catalogue request timed out." : "Admin catalogue is unreachable.",
      kind,
    );
  }

  if (!response.ok) {
    const kind: AdminCatalogueErrorKind = response.status === 401 || response.status === 403 ? "unauthorized" : "http";
    if (kind === "unauthorized") cooldownUntil = Date.now() + UNAUTHORIZED_COOLDOWN_MS;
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
  return body.data;
}

async function cataloguePages(includeHidden: boolean, requestSnapshot: boolean): Promise<Omit<AdminCataloguePage, "nextAfterId"> & { authoritative: boolean }> {
  const rows: AdminCourseSummary[] = [];
  const seen = new Set<string>();
  const unavailableIds: string[] = [];
  let completeness: AdminCataloguePage["completeness"] = "complete";
  let format: "legacy" | "snapshot" | undefined;
  let afterId: string | undefined;
  for (;;) {
    const cursor = afterId ? `&afterId=${encodeURIComponent(afterId)}` : "";
    const data = await request(`/api/portal/v1/courses?limit=${LIST_LIMIT}&paged=1${cursor}${includeHidden ? "&audience=enrolled" : ""}${requestSnapshot ? "&snapshot=1" : ""}`);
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
    if (next === null) return { courses: rows, completeness, unavailableIds, authoritative: !legacy };
    afterId = next;
  }
}

/** Old consumers expect an array and must not mistake a partial scan for a full one. */
export async function listCourses(includeHidden = false): Promise<AdminCourseSummary[]> {
  const result = await cataloguePages(includeHidden, false);
  if (result.completeness !== "complete") throw new AdminCatalogueError("Admin catalogue is incomplete.", "invalid");
  return result.courses;
}

export function readCatalogueSnapshot(includeHidden = false) {
  return cataloguePages(includeHidden, true);
}

export async function getCourse(id: string, enrolled = false): Promise<AdminCourseDetail> {
  if (!id) throw new AdminCatalogueError("A course id is required.", "invalid");
  const data = await request(`/api/portal/v1/courses/${encodeURIComponent(id)}${enrolled ? "?audience=enrolled" : ""}`);
  if (!isObject(data) || data.id !== id || data.liveStatus !== undefined && data.liveStatus !== "ONLINE" && data.liveStatus !== "HIDDEN") {
    throw new AdminCatalogueError("Admin catalogue course is malformed.", "invalid");
  }
  return data as AdminCourseDetail;
}
