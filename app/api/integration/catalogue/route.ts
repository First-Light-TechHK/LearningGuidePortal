import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { refreshVerifiedCourseDetail } from "@/services/adminCourseMirror";
import { getLearnerCatalogue, readProductData, type ProductCourse } from "@/services/productStore";
import { hasCurrentSyllabus } from "@/lib/courseSyllabus";

export const dynamic = "force-dynamic";
const DETAIL_CONCURRENCY = 4;
const CATALOGUE_DEADLINE_MS = 12_000;
const responseHeaders = { "Cache-Control": "no-store" };

function authorised(request: Request) {
  const expected = process.env.PORTAL_INTEGRATION_TOKEN?.trim();
  if (!expected) return false;
  const provided = request.headers.get("x-api-key")?.trim() || "";
  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);
  if (expectedBuffer.length !== providedBuffer.length) return false;
  return timingSafeEqual(expectedBuffer, providedBuffer);
}

function lessonsOf(course: ProductCourse) {
  return course.sections.filter(section => !section.archivedAt)
    .flatMap(section => section.lessons)
    .map(lesson => ({ externalId: lesson.id, title: lesson.title }));
}

function unavailableCatalogue() {
  return NextResponse.json(
    { ok: false, code: "CATALOGUE_UNAVAILABLE", error: "Could not verify the complete course catalogue." },
    { status: 503, headers: responseHeaders },
  );
}

/**
 * Portal → KnowledgeSystem 课程目录（2026-10-22）。
 * 仅返回已发布课程与课时标题；不返回正文、媒体或会员数据。
 */
export async function GET(request: Request) {
  const expected = process.env.PORTAL_INTEGRATION_TOKEN?.trim();
  if (!expected) {
    return NextResponse.json(
      { ok: false, code: "INTEGRATION_DISABLED", error: "Portal integration token is not configured." },
      { status: 503 },
    );
  }
  if (!authorised(request)) {
    return NextResponse.json(
      { ok: false, code: "UNAUTHORIZED", error: "Invalid integration token." },
      { status: 401 },
    );
  }

  const deadline = AbortSignal.any([request.signal, AbortSignal.timeout(CATALOGUE_DEADLINE_MS)]);
  const stopped = Promise.withResolvers<null>();
  const stop = () => stopped.resolve(null);
  if (deadline.aborted) return unavailableCatalogue();
  deadline.addEventListener("abort", stop, { once: true });
  try {
    return await catalogueResponse(request, deadline, stopped.promise);
  } finally {
    deadline.removeEventListener("abort", stop);
  }
}

async function catalogueResponse(request: Request, signal: AbortSignal, deadline: Promise<null>) {
  const initial = await Promise.race([getLearnerCatalogue(), deadline]);
  if (!initial?.catalogueVerified) return unavailableCatalogue();
  const snapshot = new URL(request.url).searchParams.get("snapshot") === "1";
  const sourcePartial = initial.adminMode && initial.data.adminCatalogueSnapshot?.completeness === "partial";
  if (!snapshot && sourcePartial) return unavailableCatalogue();
  const published = initial.courses.filter(course => course.status === "published" && !course.archivedAt);
  const unavailableIds = new Set(initial.adminMode
    ? initial.data.courses.filter(course => course.adminCatalogueUnavailable && !course.adminHidden).map(course => course.slug)
    : []);
  const seenSlugs = new Set<string>();
  for (const { slug } of published) {
    if (seenSlugs.has(slug)) unavailableIds.add(slug);
    seenSlugs.add(slug);
  }
  if (!snapshot && unavailableIds.size) return unavailableCatalogue();
  const eligible = published.filter(course => !unavailableIds.has(course.slug));
  const needsDetail = eligible.filter(course => !hasCurrentSyllabus(course));
  for (let start = 0; start < needsDetail.length; start += DETAIL_CONCURRENCY) {
    if (signal.aborted) return unavailableCatalogue();
    const batch = needsDetail.slice(start, start + DETAIL_CONCURRENCY);
    const finished = await Promise.race([Promise.all(batch.map(course => refreshVerifiedCourseDetail(course, true))), deadline]);
    if (!finished) return unavailableCatalogue();
  }

  const latest = needsDetail.length ? await Promise.race([readProductData(), deadline]) : initial.data;
  if (!latest || latest.adminCatalogueSnapshot?.revision !== initial.data.adminCatalogueSnapshot?.revision) return unavailableCatalogue();
  const rowsById = new Map(latest.courses.map(course => [course.id, course]));
  const courses = eligible.flatMap(course => {
    const row = rowsById.get(course.id);
    if (!row || row.status !== "published" || row.archivedAt || row.adminCatalogueUnavailable
      || row.adminAccessRevision !== course.adminAccessRevision || !hasCurrentSyllabus(row)) {
      unavailableIds.add(course.slug);
      return [];
    }
    return [{ externalId: row.slug, title: row.title, lessons: lessonsOf(row) }];
  });
  const completeness = sourcePartial || unavailableIds.size ? "partial" : "complete";
  if (!snapshot && completeness === "partial") return unavailableCatalogue();
  return NextResponse.json(
    snapshot ? { courses, completeness, unavailableIds: [...unavailableIds] } : { courses },
    { headers: responseHeaders },
  );
}
