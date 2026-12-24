import { fitPublishedCopy, rewriteInlineImages } from "@/contracts/lesson-delivery";
import { isLocale, localeFrom } from "@/lib/i18n/config";
import { lessonPreviewLimit, parseVideoSegmentIdentity } from "@/lib/lessonVideoSegments";
import type { LessonAssessments } from "@/contracts/lesson-resources";
import type { LessonContent, LessonNode } from "@/contracts/lesson-content";
import type { ProductCourse, ProductCourseDetailCopy, ProductLesson, ProductSection } from "@/services/productStore";
import type {
  AdminCourseDetail,
  AdminCourseSummary,
  AdminProjectionContent,
  AdminProjectionLesson,
  AdminProjectionNode,
  AdminProjectionSection,
} from "@/contracts/admin-portal-catalogue";
import { localizedTitle } from "@/lib/courseTitles";
import { effectiveLessonNumber } from "@/lib/courseSyllabus";

/**
 * Maps the Admin projection onto Portal's local `ProductCourse` read model.
 *
 * Pure functions only: no network, no storage, no environment reads. The mirror
 * (`services/adminCourseMirror.ts`) and the media proxy own the side effects.
 */

export const ADMIN_COURSE_CATEGORIES = ["Chinese Humanities", "European Humanities", "Science", "Society"] as const;
export type AdminCourseCategory = (typeof ADMIN_COURSE_CATEGORIES)[number];

const FALLBACK_CATEGORY: AdminCourseCategory = "European Humanities";
const MEDIA_PROXY_BASE = "/api/admin-course-media";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  const text = stringValue(value)?.trim();
  return text ? text : undefined;
}

function nonBlankString(value: unknown): string | undefined {
  const text = stringValue(value);
  return text !== undefined && text.trim().length > 0 ? text : undefined;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringList(value: unknown): string[] {
  return list(value).filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function localizedTextMap(value: unknown): Record<string, string> | undefined {
  if (!isObject(value)) return undefined;
  const entries = Object.entries(value)
    .map(([language, text]) => [language, nonEmptyString(text)] as const)
    .filter((entry): entry is readonly [string, string] => Boolean(entry[1]));
  return entries.length ? Object.fromEntries(entries) : undefined;
}

let warnedCategory: string | null = null;

/**
 * Admin category is free text; Portal's catalogue filter and pricing tracks only
 * understand the supported names. Unknown values fall back to European Humanities and log
 * once, so a typo in Admin is visible without flooding the log.
 */
export function mapAdminCategory(raw: unknown): AdminCourseCategory {
  return adminAccessCategory(raw) ?? FALLBACK_CATEGORY;
}

/** Display fallbacks must never double as a subscription permission. */
export function adminAccessCategory(raw: unknown): AdminCourseCategory | null {
  const text = nonEmptyString(raw);
  if (text) {
    if (text.toLowerCase() === "社会") return "Society";
    const exact = ADMIN_COURSE_CATEGORIES.find(category => category.toLowerCase() === text.toLowerCase());
    if (exact) return exact;
    if (warnedCategory !== text) {
      warnedCategory = text;
      console.warn(JSON.stringify({ type: "admin-course-adapter", event: "unknown-category", category: text }));
    }
  }
  return null;
}

/**
 * The projection returns media as `/api/portal/v1/media/{courseId}/assets/{assetId}`.
 * The browser cannot send `X-API-Key`, so every URL is rewritten to Portal's own
 * same-origin proxy (`services/adminCourseMedia.ts`). Only the last path segment
 * is trusted, and the course id comes from our own record rather than the URL.
 */
export function adminAssetProxyUrl(adminCourseId: string, raw: unknown, language?: string): string | undefined {
  const text = nonEmptyString(raw);
  if (!text) return undefined;
  const path = text.split("?")[0]!.split("#")[0]!;
  const assetId = path.split("/").filter(Boolean).pop();
  if (!assetId || assetId === "cover") return undefined;
  const url = `${MEDIA_PROXY_BASE}/${encodeURIComponent(adminCourseId)}/assets/${encodeURIComponent(assetId)}`;
  return language ? `${url}?language=${encodeURIComponent(language)}` : url;
}

const NODE_TYPES = new Set<LessonNode["type"]>(["text", "video", "image", "audio", "model3d", "exercise"]);

function mapNode(adminCourseId: string, raw: unknown, index: number, language?: string): LessonNode | null {
  if (!isObject(raw)) return null;
  const type = raw.type;
  if (typeof type !== "string" || !NODE_TYPES.has(type as LessonNode["type"])) return null;
  const node: LessonNode = {
    id: nonEmptyString(raw.id) ?? `node-${index}`,
    title: nonEmptyString(raw.title) ?? `Exhibit ${index + 1}`,
    type: type as LessonNode["type"],
    ...(raw.active !== undefined && raw.active !== true ? { active: false } : {}),
    triggerTime: finiteNumber(raw.triggerTime) ?? 0,
    ...(finiteNumber(raw.triggerEndTime) != null ? { triggerEndTime: finiteNumber(raw.triggerEndTime)! } : {}),
  };
  const url = adminAssetProxyUrl(adminCourseId, raw.url, language);
  if (url) node.url = url;
  if (typeof raw.description === "string") node.description = raw.description;
  if (typeof raw.source === "string") node.source = raw.source;
  const thumbnail = nonEmptyString(raw.thumbnail);
  if (thumbnail) {
    node.thumbnail = thumbnail.startsWith("/api/portal/v1/media/")
      ? adminAssetProxyUrl(adminCourseId, thumbnail, language)
      : thumbnail;
  }
  return node;
}

function publishedResources(value: unknown, courseId: string, language: string) {
  if (!isObject(value)) return undefined;
  const readings = list(value.readings).flatMap(raw => {
    if (!isObject(raw) || !nonEmptyString(raw.title) || !nonEmptyString(raw.id)) return [];
    return [{id: String(raw.id), kind: raw.kind === "book" ? "book" as const : "article" as const,
      title: String(raw.title), author: stringValue(raw.author) ?? "", description: stringValue(raw.description) ?? "", lessonNumber: ""}];
  });
  const exhibits = list(value.exhibits).flatMap((raw, i) => {
    const node = mapNode(courseId, raw, i, language);
    if (!node?.url || node.active === false || !["image","video","model3d"].includes(node.type)) return [];
    node.title = fitPublishedCopy("title", node.title);
    if (node.description) node.description = fitPublishedCopy("description", node.description);
    if (node.source) node.source = fitPublishedCopy("source", node.source);
    return [{ node, lessonNumber:"", thumbnail: node.thumbnail || (node.type === "image" ? node.url : "") }];
  });
  return {readings, exhibits};
}

function mapContent(adminCourseId: string, raw: unknown, index: number, lessonTitle: string, language?: string): LessonContent | null {
  if (!isObject(raw)) return null;
  const payload = raw as AdminProjectionContent;
  if (payload.type !== "video" && payload.type !== "text" && payload.type !== "pdf") return null;
  const nodes = list(payload.nodes)
    .map((node, nodeIndex) => mapNode(adminCourseId, node, nodeIndex, language))
    .filter((node): node is LessonNode => Boolean(node));
  const base: LessonContent = {
    id: nonEmptyString(payload.id) ?? `content-${index}`,
    title: nonEmptyString(payload.title) ?? lessonTitle,
    type: payload.type,
    mode: payload.mode === "interactive" ? "interactive" : "lecture",
    nodes,
  };
  if (payload.type === "text") {
    // Only rewrite asset references for which this projection has an explicit node.
    const images = new Map(nodes.filter(n => n.type === "image" && n.id.startsWith("inline-"))
      .map(n => [n.id.slice(7), n.url]));
    const rewrite = (html: string) => rewriteInlineImages(html, adminCourseId, images);
    base.html = rewrite(stringValue(payload.html) ?? "");
    base.exhibitMode = "authored";
    if (Object.prototype.hasOwnProperty.call(payload, "previewHtml")) {
      base.previewHtml = typeof payload.previewHtml === "string" ? rewrite(payload.previewHtml) : "";
    }
    return base;
  }
  if (payload.type === "video") {
    const segment = parseVideoSegmentIdentity(payload.videoSegment);
    if (segment) base.videoSegment = segment;
    base.exhibitMode = "authored";
  }
  const url = adminAssetProxyUrl(adminCourseId, payload.url, language);
  if (url) base.url = url;
  if (payload.type === "video") {
    const startSeconds = finiteNumber(payload.startSeconds);
    if (startSeconds !== null && startSeconds >= 0) base.startSeconds = startSeconds;
  }
  return base;
}

function mapAssessment(value: unknown): LessonAssessments | undefined {
  if (!isObject(value)) return undefined;
  const knowledge = list(value.knowledge).flatMap(question => {
    if (!isObject(question)) return [];
    const id = nonEmptyString(question.id), prompt = nonEmptyString(question.prompt);
    return id && prompt ? [{ id, prompt, referenceAnswer: stringValue(question.referenceAnswer) ?? "" }] : [];
  });
  const application = isObject(value.application) ? value.application : null;
  const id = application ? nonEmptyString(application.id) : undefined;
  const paragraphs = application ? list(application.paragraphs).filter((item): item is string => typeof item === "string") : [];
  const reference = application ? list(application.reference).filter((item): item is string => typeof item === "string") : [];
  const revision = nonEmptyString(application?.revision);
  const questions = application ? list(application.questions).flatMap(q => {
    if (!isObject(q)) return [];
    const id = nonEmptyString(q.id);
    const paragraphs = list(q.paragraphs).filter((x): x is string => typeof x === "string");
    const reference = list(q.reference).filter((x): x is string => typeof x === "string");
    return id && paragraphs.length ? [{ id, paragraphs, reference }] : [];
  }) : [];
  return { knowledge, application: id && paragraphs.length ? { id, paragraphs, reference, ...(questions.length ? { questions } : {}), ...(revision ? {revision} : {}) } : null };
}

function mapLesson(adminCourseId: string, raw: unknown, index: number, selected?: ReadonlySet<string>): ProductLesson | null {
  if (!isObject(raw)) return null;
  const payload = raw as AdminProjectionLesson;
  const isPublic = payload.isPublic === true && (!selected || selected.has(nonEmptyString(payload.id) ?? ""));
  const trial = isPublic && isObject(payload.trial) ? payload.trial : null;
  const hasTextCutoffFields = trial && (
    Object.prototype.hasOwnProperty.call(trial, "textCutoffLearningPointId") ||
    Object.prototype.hasOwnProperty.call(trial, "textCutoffCode")
  );
  const hasTextCutoff = Boolean(
    trial && (nonEmptyString(trial.textCutoffLearningPointId) || nonEmptyString(trial.textCutoffCode)),
  );
  const preview = trial
    ? {
        // Keep the existing ten-minute default when older or sparse projections
        // omit a video cutoff; preserve zero if present in a legacy projection.
        videoLimitSeconds: nonNegativeInteger(trial.videoCutoffSeconds) ?? lessonPreviewLimit(),
        // Older projections omit both optional text fields, which must retain
        // Portal's existing first-point behavior. Newer projections send null
        // explicitly when no text cutoff is configured.
        textPointCount: !hasTextCutoffFields || hasTextCutoff ? 1 : 0,
      }
    : undefined;
  const assessmentByLanguage = Object.fromEntries(Object.entries(payload.assessmentByLanguage || {}).flatMap(([language, candidate]) => {
    const assessment = mapAssessment(candidate);
    return assessment ? [[language, assessment]] : [];
  }));
  const durationSeconds = finiteNumber(payload.durationSeconds);
  const lessonNumber = typeof payload.lessonNumber === "number" && Number.isSafeInteger(payload.lessonNumber) && payload.lessonNumber >= 1
    ? payload.lessonNumber : undefined;
  const lessonTitle = nonEmptyString(payload.title) ?? `Lesson ${effectiveLessonNumber(payload, index + 1)}`;
  const mapContents = (value: unknown, language?: string): { points: LessonContent[]; invalid: boolean } => {
    if (value === undefined) return { points: [], invalid: false };
    if (!Array.isArray(value)) return { points: [], invalid: true };
    const points: LessonContent[] = [];
    for (const [i, raw] of value.entries()) {
      const point = mapContent(adminCourseId, raw, i, lessonTitle, language);
      // Dropping a point shifts a positional preview boundary. Keep other
      // editions usable but never promote the next point into this preview.
      if (!point) return { points: [], invalid: true };
      points.push(point);
    }
    return { points, invalid: false };
  };
  const mediaByLanguage = Object.fromEntries(Object.entries(payload.mediaByLanguage || {}).map(([language, variant]) => {
    if (!isObject(variant) || Array.isArray(variant)) return [language, { contents: [], durationSeconds: null, contentsInvalid: true }];
    const hasVideoCutoff = Object.prototype.hasOwnProperty.call(variant, "videoCutoffSeconds");
    const hasTextCutoffFields = Object.prototype.hasOwnProperty.call(variant, "textCutoffLearningPointId") || Object.prototype.hasOwnProperty.call(variant, "textCutoffCode");
    const hasTextCutoff = Boolean(nonEmptyString(variant.textCutoffLearningPointId) || nonEmptyString(variant.textCutoffCode));
    const variantDuration = finiteNumber(variant.durationSeconds);
    const mappedContents = mapContents(variant.contents, language);
    return [language, {
      ...(typeof variant.summary === "string" ? { summary: variant.summary } : {}),
      ...(isObject(variant.resources) ? { exploration: publishedResources(variant.resources, adminCourseId, language) } : {}),
      contents: mappedContents.points,
      ...(mappedContents.invalid ? { contentsInvalid: true } : {}),
      durationSeconds: variantDuration,
      ...(isPublic && (hasVideoCutoff || hasTextCutoffFields) ? {
        ...(hasVideoCutoff ? { videoCutoffSeconds: variant.videoCutoffSeconds ?? null } : {}),
        ...(hasTextCutoffFields ? {
          textCutoffLearningPointId: variant.textCutoffLearningPointId ?? null,
          textCutoffCode: variant.textCutoffCode ?? null,
        } : {}),
        preview: {
          videoLimitSeconds: hasVideoCutoff ? nonNegativeInteger(variant.videoCutoffSeconds) ?? lessonPreviewLimit() : lessonPreviewLimit(preview),
          textPointCount: hasTextCutoffFields ? (hasTextCutoff ? 1 : 0) : preview?.textPointCount ?? 1,
        },
      } : {}),
    }];
  }));
  return {
    id: nonEmptyString(payload.id) ?? `lesson-${index}`,
    ...(lessonNumber !== undefined ? { lessonNumber } : {}),
    title: lessonTitle,
    titlesByLanguage: localizedTextMap(payload.titlesByLanguage),
    summariesByLanguage: localizedTextMap(payload.summariesByLanguage),
    // The projection carries protected text in `contents[].html`, not in `body`.
    body: "",
    summary: stringValue(payload.summary) ?? undefined,
    durationMinutes: durationSeconds === null ? 0 : Math.max(0, Math.ceil(durationSeconds / 60)),
    videoDurationSeconds: durationSeconds,
    isPublic,
    ...(preview ? { preview } : {}),
    contents: mapContents(payload.contents).points,
    ...(Object.keys(assessmentByLanguage).length ? { assessmentByLanguage } : {}),
    ...(Object.keys(mediaByLanguage).length ? { mediaByLanguage } : {}),
  };
}

/** Interface languages that fall back to the same authored media share its checkpoints. */
export function lessonEditionLanguage(lesson: ProductLesson | undefined, defaultLanguage?: string, requestedLanguage?: string) {
  return localeFrom(requestedLanguage && lesson?.mediaByLanguage?.[requestedLanguage] ? requestedLanguage : defaultLanguage);
}

type LessonMediaVariant = NonNullable<ProductLesson["mediaByLanguage"]>[string];

function usableMediaVariant(value: unknown): value is LessonMediaVariant {
  return isObject(value) && value.contentsInvalid !== true && Array.isArray(value.contents)
    && value.contents.every(item => Boolean(item) && typeof item === "object");
}

function hasOwn(value: object, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function variantHasTextCutoffFields(variant: LessonMediaVariant) {
  return hasOwn(variant, "textCutoffLearningPointId") || hasOwn(variant, "textCutoffCode");
}

/** Selects a language variant while retaining old default-only projections.
 * `displayLanguage` optionally separates translated lesson metadata (title and
 * summary) from the effective language used for study contents and previews. */
export function lessonForLanguage<T extends ProductLesson>(lesson: T, language: string, defaultLanguage?: string, displayLanguage?: string): T {
  const media = lesson.mediaByLanguage;
  const definitions = lesson.assessmentByLanguage;
  const assessmentLanguages = Array.from(new Set([language, defaultLanguage || "", "en-GB"].filter(Boolean)));
  const rawAssessments: unknown[] = [];
  for (const assessmentLanguage of assessmentLanguages) {
    if (definitions && hasOwn(definitions, assessmentLanguage) && definitions[assessmentLanguage] !== undefined) {
      rawAssessments.push(definitions[assessmentLanguage]);
    }
  }
  // Only an entirely absent definition denotes the legacy sample questions.
  if (!rawAssessments.length && lesson.assessments !== undefined) rawAssessments.push(lesson.assessments);
  const mappedAssessments = rawAssessments.map(raw => mapAssessment(raw) ?? { knowledge: [], application: null });
  const assessments = rawAssessments.length ? {
    knowledge: mappedAssessments.find(candidate => candidate.knowledge.length)?.knowledge ?? [],
    application: mappedAssessments.find(candidate => candidate.application)?.application ?? null,
  } : undefined;
  const metadataLanguage = displayLanguage || language;
  // The projection's per-language summary wins over the selected media variant
  // and the default-language lesson summary; blank strings fall through.
  const localizedSummary = nonEmptyString(lesson.summariesByLanguage?.[metadataLanguage]);
  const fallbackSummary = nonEmptyString(lesson.summary);
  const localizedLesson = {
    ...lesson,
    title: localizedTitle(lesson.title, lesson.titlesByLanguage, metadataLanguage),
    body: stringValue(lesson.body) ?? "",
    summary: localizedSummary ?? fallbackSummary,
    ...(assessments ? { assessments } : {}),
  };

  const mediaLanguages = Array.from(new Set([
    language,
    ...(defaultLanguage ? [defaultLanguage] : []),
    ...(isLocale(language) ? ["en-GB"] : []),
  ]));
  const requestedVariant = media && hasOwn(media, language) ? media[language] : undefined;
  const defaultVariant = defaultLanguage && media && hasOwn(media, defaultLanguage) ? media[defaultLanguage] : undefined;
  const primaryVariant = requestedVariant !== undefined ? requestedVariant : defaultVariant;
  // Never shift an authored preview boundary by dropping a malformed
  // learning point. Quarantine just this edition, including its body fallback.
  if (primaryVariant !== undefined && !usableMediaVariant(primaryVariant)) {
    return { ...localizedLesson, contents: [], body: "" };
  }
  const variantEntries = mediaLanguages.flatMap(mediaLanguage => {
    if (!media || !hasOwn(media, mediaLanguage)) return [];
    const variant = media[mediaLanguage];
    return usableMediaVariant(variant) ? [[mediaLanguage, variant] as const] : [];
  });
  if (!variantEntries.length) return localizedLesson;

  const metadataVariant = metadataLanguage !== language && media && hasOwn(media, metadataLanguage)
    ? media[metadataLanguage] : undefined;
  const metadataSummary = metadataVariant && usableMediaVariant(metadataVariant)
    ? nonBlankString(metadataVariant.summary) : undefined;
  const summary = metadataSummary ?? variantEntries.map(([, variant]) => nonBlankString(variant.summary)).find(Boolean)
    ?? localizedLesson.summary;
  const exploration = variantEntries.map(([, variant]) => variant.exploration).find(value => value !== undefined)
    ?? localizedLesson.exploration;
  const matchesCategory = (content: LessonContent, category: "video" | "text") =>
    category === "video" ? content.type === "video" : content.type === "text" || content.type === "pdf";
  const pickGroup = (category: "video" | "text") => {
    const candidates: { items: LessonContent[]; variant?: LessonMediaVariant }[] = variantEntries.map(([, variant]) => ({
      items: variant.contents.filter(content => matchesCategory(content, category)),
      variant,
    }));
    const legacyItems = Array.isArray(lesson.contents)
      ? lesson.contents.filter(content => matchesCategory(content, category)) : [];
    if (legacyItems.length) candidates.push({ items: legacyItems });
    return candidates.find(candidate => candidate.items.some(content => content.active !== false)) ?? { items: [] as LessonContent[] };
  };
  const videoGroup = pickGroup("video");
  const textGroup = pickGroup("text");
  const contents = [...videoGroup.items, ...textGroup.items];

  const firstNumericDuration = variantEntries.find(([, variant]) => typeof variant.durationSeconds === "number")?.[1].durationSeconds;
  const legacyDuration = typeof lesson.videoDurationSeconds === "number" ? lesson.videoDurationSeconds : null;
  const durationSeconds = videoGroup.variant
    ? videoGroup.variant.durationSeconds ?? firstNumericDuration ?? legacyDuration
    : videoGroup.items.length ? legacyDuration : firstNumericDuration ?? legacyDuration;
  const durationMinutes = durationSeconds === null ? 0 : Math.max(0, Math.ceil(durationSeconds / 60));

  const hasPreview = Boolean(lesson.preview) || variantEntries.some(([, variant]) =>
    Boolean(variant.preview) || hasOwn(variant, "videoCutoffSeconds") || variantHasTextCutoffFields(variant));
  let preview: ProductLesson["preview"];
  if (hasPreview) {
    const rawVideoLimit = variantEntries.reduce<number | undefined>((found, [, variant]) => {
      if (found !== undefined) return found;
      if (!hasOwn(variant, "videoCutoffSeconds")) return undefined;
      return nonNegativeInteger(variant.videoCutoffSeconds);
    }, undefined);
    const previewVideoLimit = variantEntries.reduce<number | undefined>((found, [, variant]) => {
      if (found !== undefined) return found;
      if (hasOwn(variant, "videoCutoffSeconds")) return undefined;
      return nonNegativeInteger(variant.preview?.videoLimitSeconds);
    }, undefined);
    const rawTextPointCount = variantEntries.reduce<number | undefined>((found, [, variant]) => {
      if (found !== undefined) return found;
      if (!variantHasTextCutoffFields(variant)) return undefined;
      return nonEmptyString(variant.textCutoffLearningPointId) || nonEmptyString(variant.textCutoffCode) ? 1 : undefined;
    }, undefined);
    const previewTextPointCount = variantEntries.reduce<number | undefined>((found, [, variant]) => {
      if (found !== undefined) return found;
      const count = nonNegativeInteger(variant.preview?.textPointCount);
      return count !== undefined && count > 0 ? count : undefined;
    }, undefined);
    const legacyVideoLimit = nonNegativeInteger(lesson.preview?.videoLimitSeconds);
    const legacyTextPointCount = nonNegativeInteger(lesson.preview?.textPointCount);
    const baseVariant = variantEntries[0]?.[1];
    const basePreview = baseVariant?.preview;
    const baseTextPointCount = baseVariant && !variantEntries.some(([, variant]) => variantHasTextCutoffFields(variant))
      ? nonNegativeInteger(basePreview?.textPointCount) : undefined;
    preview = {
      ...(lesson.preview || basePreview),
      videoLimitSeconds: rawVideoLimit ?? previewVideoLimit ?? legacyVideoLimit ?? lessonPreviewLimit(),
      textPointCount: rawTextPointCount ?? previewTextPointCount ?? legacyTextPointCount ?? baseTextPointCount ?? 1,
    };
  }
  return {
    ...localizedLesson,
    summary: localizedSummary ?? summary ?? localizedLesson.summary,
    ...(exploration !== undefined ? { exploration } : {}),
    contents,
    videoDurationSeconds: durationSeconds,
    durationMinutes,
    ...(preview ? { preview } : {}),
  } as T;
}

function mapSection(adminCourseId: string, raw: unknown, index: number, selected?: ReadonlySet<string>): ProductSection | null {
  // Do not turn a structurally incomplete upstream detail into an empty,
  // apparently current syllabus when the catalogue omitted its lesson count.
  if (!isObject(raw) || !Array.isArray(raw.lessons)) return null;
  const payload = raw as AdminProjectionSection;
  return {
    id: nonEmptyString(payload.id) ?? `section-${index}`,
    title: stringValue(payload.title) ?? "",
    lessons: list(payload.lessons)
      .map((lesson, lessonIndex) => mapLesson(adminCourseId, lesson, lessonIndex, selected))
      .filter((lesson): lesson is ProductLesson => Boolean(lesson)),
  };
}

function mapLevel(raw: unknown): ProductCourse["level"] {
  return raw === "beginner" || raw === "intermediate" || raw === "advanced" ? raw : undefined;
}

function provideTitles(raw: unknown): string[] {
  return list(raw)
    .map(item => {
      if (typeof item === "string") return nonEmptyString(item);
      if (isObject(item)) return nonEmptyString(item.title) ?? nonEmptyString(item.text);
      return undefined;
    })
    .filter((title): title is string => Boolean(title));
}

function localizedCourseDetail(raw: unknown): ProductCourse["detailByLanguage"] {
  if (!isObject(raw)) return undefined;
  const entries = Object.entries(raw).flatMap(([language, entry]) => {
    if (!isObject(entry)) return [];
    const licensor = nonEmptyString(entry.licensor);
    const professorName = nonEmptyString(entry.professorName);
    const copy: ProductCourseDetailCopy = {
      ...(licensor ? { licensor } : {}),
      ...(professorName ? { professorName } : {}),
      shortDescription: nonEmptyString(entry.shortDescription),
      overview: nonEmptyString(entry.overview),
      outcomes: Array.isArray(entry.whatYouLearn) ? stringList(entry.whatYouLearn) : undefined,
      features: Array.isArray(entry.provides) ? provideTitles(entry.provides) : undefined,
    };
    return [[language, copy] as const];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function baseCourse(adminCourseId: string, summary: AdminCourseSummary, now: string, previous?: ProductCourse): ProductCourse {
  // A published slug may change. Only the same upstream identity can retain this
  // Portal key, which is also referenced by grants, study records and bookmarks.
  const prior = previous?.origin === "admin" && previous.adminCourseId === adminCourseId ? previous : undefined;
  const slug = nonEmptyString(summary.slug) ?? prior?.slug ?? adminCourseId;
  const shortDescription = nonEmptyString(summary.shortDescription);
  const description = nonEmptyString(summary.description);
  const subtitle = nonEmptyString(summary.subtitle) ?? shortDescription;
  const category = adminAccessCategory(summary.category);
  return {
    id: prior?.id ?? slug,
    slug,
    origin: "admin",
    adminCourseId,
    adminPublishedVersionId: nonEmptyString(summary.publishedVersionId),
    title: nonEmptyString(summary.title) ?? slug,
    titlesByLanguage: localizedTextMap(summary.titlesByLanguage),
    ...(isObject(summary.shortDescriptionsByLanguage) ? {
      detailByLanguage: Object.fromEntries(Object.entries(summary.shortDescriptionsByLanguage)
        .filter(([, text]) => typeof text === "string").map(([language, text]) => [language, {shortDescription: text}])),
    } : {}),
    learningLanguages: summary.learningLanguages === undefined
      ? prior?.learningLanguages
      : Array.from(new Set(stringList(summary.learningLanguages).map(language => language.trim()))),
    description: shortDescription ?? description ?? "",
    shortDescription,
    subtitle,
    category: category ?? FALLBACK_CATEGORY,
    categoryUnmapped: category === null,
    // Older projections omitted coverUrl completely but still served the proxy.
    cover: summary.coverUrl !== undefined && !nonEmptyString(summary.coverUrl)
      ? null : `${MEDIA_PROXY_BASE}/${encodeURIComponent(adminCourseId)}/cover`,
    thumbnailPath: null,
    level: mapLevel(summary.level),
    tags: stringList(summary.tags),
    referencePrice: finiteNumber(summary.referencePrice),
    discount: finiteNumber(summary.discount),
    catalogueLessonCount: nonNegativeInteger(summary.lessonCount),
    catalogueDurationSeconds: finiteNumber(summary.totalDurationSeconds) !== null && summary.totalDurationSeconds! >= 0
      ? summary.totalDurationSeconds!
      : undefined,
    status: "published",
    adminHidden: summary.liveStatus === "HIDDEN" || undefined,
    sections: [],
    createdAt: prior?.createdAt ?? now,
    updatedAt: now,
    adminSyncedAt: now,
  };
}

/** List row: identity and card fields only; sections arrive with the detail fetch. */
export function toProductCourseSummary(summary: AdminCourseSummary, now: string, previous?: ProductCourse): ProductCourse {
  return baseCourse(summary.id, summary, now, previous);
}

/** Detail row: adds outcomes, features and the full syllabus. */
export function toProductCourseDetail(detail: AdminCourseDetail, now: string, previous?: ProductCourse): ProductCourse {
  const course = baseCourse(detail.id, detail, now, previous);
  course.overview = nonEmptyString(detail.description);
  course.detailByLanguage = localizedCourseDetail(detail.detailByLanguage) ?? course.detailByLanguage;
  course.outcomes = stringList(detail.whatYouLearn);
  course.features = provideTitles(detail.provides);
  course.professor = nonEmptyString(detail.professor);
  course.teacherName = nonEmptyString(detail.teacherName);
  // Only old projections without a course-level policy rely on isPublic alone.
  // An explicitly disabled, empty or malformed selection cannot grant a preview.
  const selected = detail.trial === undefined ? undefined
    : new Set(detail.trial?.enabled === true ? stringList(detail.trial.lessonIds) : []);
  if (!Array.isArray(detail.sections)) return course;
  const sections: ProductSection[] = [];
  let firstSlot: "pending" | "missing" | "resolved" = "pending";
  for (const [index, raw] of detail.sections.entries()) {
    const section = mapSection(detail.id, raw, index, selected);
    if (!section) return course;
    // The first projected slot owns the public boundary, even if damaged.
    const lessons = list(raw.lessons);
    if (firstSlot === "pending" && lessons.length) firstSlot = isObject(lessons[0]) ? "resolved" : "missing";
    if (firstSlot === "missing" && section.lessons.length) {
      section.lessons[0].isPublic = false;
      firstSlot = "resolved";
    }
    sections.push(section);
  }
  course.sections = sections;
  if (course.adminPublishedVersionId) {
    for (const section of course.sections) for (const lesson of section.lessons) {
      if (!lesson.assessmentByLanguage) lesson.assessments = { knowledge: [], application: null };
    }
  }
  course.defaultContentLanguage = nonEmptyString(detail.defaultContentLanguage);
  course.adminDetailSyncedAt = now;
  return course;
}
