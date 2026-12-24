import type { Locale } from "@/lib/i18n/config";

export type LessonBookmarkInput = {
  courseId: string; lessonId: string; mode: "video" | "text"; contentId: string | null; language?: Locale;
  contentVersion: string; expectedRevision: number; expectedLessonRevision: number; clientEventId: string;
  positionMs?: number; paragraphId?: string; textOffset?: number; lineOffsetPx?: number; anchorVersion?: 2;
};
export type LessonBookmarkPosition = Pick<LessonBookmarkInput, "contentId" | "positionMs" | "paragraphId" | "textOffset" | "lineOffsetPx" | "anchorVersion">;
export const maxReadingLineOffsetPx = 256;
export const maxReadingTextOffset = 2_000_000;

export function sameLessonBookmarkPosition(a: LessonBookmarkPosition | undefined, b: LessonBookmarkPosition | undefined) {
  return a?.contentId === b?.contentId && a?.positionMs === b?.positionMs && a?.paragraphId === b?.paragraphId
    && a?.textOffset === b?.textOffset && a?.lineOffsetPx === b?.lineOffsetPx && a?.anchorVersion === b?.anchorVersion;
}

const allowedKeys = new Set(["courseId", "lessonId", "mode", "contentId", "language", "contentVersion", "expectedRevision", "expectedLessonRevision", "clientEventId", "positionMs", "paragraphId", "textOffset", "lineOffsetPx", "anchorVersion"]);
const boundedString = (value: unknown, limit: number): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= limit;
const boundedInteger = (value: unknown, min: number, max: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
export const lessonBookmarkInput = {
  safeParse(value: unknown): { success: true; data: LessonBookmarkInput } | { success: false } {
    if (!value || typeof value !== "object" || Array.isArray(value)) return { success: false };
    const input = value as Record<string, unknown>;
    if (Object.keys(input).some(key => !allowedKeys.has(key))
      || !boundedString(input.courseId, 255) || !boundedString(input.lessonId, 255)
      || !["video", "text"].includes(String(input.mode))
      || (input.language !== undefined && !["en-GB", "zh-CN"].includes(String(input.language)))
      || !(input.contentId === null || boundedString(input.contentId, 255))
      || !boundedString(input.contentVersion, 128) || !boundedString(input.clientEventId, 128)
      || typeof input.expectedRevision !== "number" || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0
      || typeof input.expectedLessonRevision !== "number" || !Number.isSafeInteger(input.expectedLessonRevision) || input.expectedLessonRevision < 0
      || (input.anchorVersion !== undefined && input.anchorVersion !== 2)
      || (input.mode === "video"
        ? !boundedInteger(input.positionMs, 0, 86_400_000) || input.paragraphId !== undefined || input.textOffset !== undefined || input.lineOffsetPx !== undefined || input.anchorVersion !== undefined
        : !boundedString(input.paragraphId, 512) || input.positionMs !== undefined
          || (input.textOffset !== undefined && !boundedInteger(input.textOffset, 0, maxReadingTextOffset))
          || (input.lineOffsetPx !== undefined && (input.textOffset === undefined || !boundedInteger(input.lineOffsetPx, -maxReadingLineOffsetPx, maxReadingLineOffsetPx))))) return { success: false };
    return { success: true, data: input as LessonBookmarkInput };
  },
};

export type LessonBookmark = Omit<LessonBookmarkInput, "courseId" | "lessonId" | "expectedRevision" | "expectedLessonRevision"> & {
  revision: number;
  updatedAt: string;
  /** Server-derived LP number, never a display time. */
  lpNumber: string;
};
export type LessonBookmarks = Record<string, Partial<Record<"video" | "text", LessonBookmark>>>;
export type LessonBookmarksByLanguage = Partial<Record<Locale, LessonBookmarks>>;
export class LessonBookmarkError extends Error {
  constructor(public code: string, public status: number) { super(code); }
}

export type LessonBookmarkSnapshot = {
  bookmarks: LessonBookmarks;
  versions: Record<string, Partial<Record<"video" | "text", string>>>;
};

export type LessonBookmarkRestore = "position" | "lp" | "start";
export type LessonEntry = {
  preferredMode: "video" | "text" | null;
  initialContentId: string | null;
  bookmarkRestore: LessonBookmarkRestore;
};
