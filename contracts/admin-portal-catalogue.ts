/**
 * Tolerant types for the Admin Portal projection API (v1.3, `docs/Portal_Projection_API.md`).
 *
 * Admin is the single writer for course content and Portal only consumes the
 * read-only projection. Every field except the course id is therefore optional:
 * Portal must keep rendering when Admin adds, renames or omits a field, and must
 * never crash on a shape it does not recognise.
 */

export type AdminProjectionEnvelope<T> = {
  success?: boolean;
  data?: T;
  error?: { code?: string; message?: string } | null;
  message?: string;
};

export type AdminCourseSummary = {
  id: string;
  slug?: string;
  code?: string;
  /** Opaque identity for the published snapshot. Omitted by older Admin versions. */
  publishedVersionId?: string;
  liveStatus?: "ONLINE" | "HIDDEN";
  title?: string;
  /** Published title per content language; older projections may omit it. */
  titlesByLanguage?: Record<string, string>;
  shortDescriptionsByLanguage?: Record<string, string>;
  subtitle?: string | null;
  shortDescription?: string | null;
  description?: string | null;
  category?: string | null;
  level?: string | null;
  tags?: unknown;
  referencePrice?: number | null;
  discount?: number | null;
  coverUrl?: string | null;
  lessonCount?: number;
  totalDurationSeconds?: number;
  learningMode?: string | null;
  learningLanguages?: unknown;
};

export type AdminCataloguePage = {
  courses: AdminCourseSummary[];
  completeness: "complete" | "partial";
  unavailableIds: string[];
  nextAfterId: string | null;
};

export type AdminProjectionTrial = {
  videoCutoffSeconds?: number | null;
  textCutoffLearningPointId?: string | null;
  textCutoffCode?: string | null;
};

export type AdminProjectionNode = {
  id?: string;
  title?: string;
  type?: string;
  url?: string;
  triggerTime?: number;
};

export type AdminProjectionContent = {
  videoSegment?: unknown;
  id?: string;
  title?: string;
  type?: string;
  mode?: string;
  url?: string;
  startSeconds?: number | null;
  html?: string;
  previewHtml?: string;
  nodes?: unknown;
};

export type AdminProjectionLesson = {
  id?: string;
  /** Custom Lesson Number from Admin (Sandbox); older projections omit it. */
  lessonNumber?: number;
  title?: string;
  titlesByLanguage?: Record<string, string>;
  /** Descriptive introductions per content language, independent of learningLanguages. */
  summariesByLanguage?: Record<string, string>;
  summary?: string | null;
  durationSeconds?: number | null;
  isPublic?: boolean;
  trial?: AdminProjectionTrial | null;
  contents?: unknown;
  assessmentByLanguage?: Record<string, unknown>;
  mediaByLanguage?: Record<string, {
    summary?: string | null;
    resources?: unknown;
    contents?: unknown;
    durationSeconds?: number | null;
    videoCutoffSeconds?: number | null;
    textCutoffLearningPointId?: string | null;
    textCutoffCode?: string | null;
  }>;
};

export type AdminProjectionSection = {
  id?: string;
  title?: string;
  lessons?: unknown;
};

export type AdminCourseDetail = AdminCourseSummary & {
  defaultContentLanguage?: string;
  whatYouLearn?: unknown;
  provides?: unknown;
  detailByLanguage?: Record<string, {
    licensor?: string | null;
    professorName?: string | null;
    shortDescription?: string | null;
    overview?: string | null;
    whatYouLearn?: unknown;
    provides?: unknown;
  }>;
  professor?: string | null;
  teacherName?: string | null;
  trial?: { enabled?: boolean; lessonIds?: unknown } | null;
  plans?: unknown;
  sections?: unknown;
};
