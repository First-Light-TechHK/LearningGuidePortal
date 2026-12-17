import { courseImage, mapImageSources } from './inline-images';

/** Shared by the publisher and reader. Contract parity is checked in the paired suite. */
export const LESSON_CONTENT_LIMITS = {
  contents: 100,
  nodesPerContent: 200,
  nodesPerLesson: 1000,
  htmlCharacters: 5 * 1024 * 1024,
  lessonBytes: 16 * 1024 * 1024,
  titleCharacters: 255,
  descriptionCharacters: 5000,
  sourceCharacters: 2000,
  triggerSeconds: 36_000,
  options: 20,
} as const;

type Row = {
  title?: unknown;
  html?: unknown;
  previewHtml?: unknown;
  nodes?: unknown;
  type?: unknown;
};
const limits = LESSON_CONTENT_LIMITS;
export const LESSON_COPY_LIMITS = {
  title: limits.titleCharacters,
  description: limits.descriptionCharacters,
  source: limits.sourceCharacters,
} as const;
export type LessonCopyField = keyof typeof LESSON_COPY_LIMITS;

/** The reader counts UTF-16 code units before trimming. Required fields are checked separately. */
export function lessonCopyIssue(field: LessonCopyField, value: unknown) {
  if (typeof value !== 'string') return;
  if (value.length > LESSON_COPY_LIMITS[field]) return 'DELIVERY_TEXT_TOO_LONG';
  for (const character of value) {
    if (character.charCodeAt(0) < 32 && !'\n\r\t'.includes(character)) {
      return 'DELIVERY_TEXT_INVALID';
    }
  }
}

/** Historical display copy only. Do not change IDs, URLs, timing or authored HTML. */
export function fitPublishedCopy(field: LessonCopyField, value: string) {
  const max = LESSON_COPY_LIMITS[field];
  if (value.length <= max) return value;
  const prefix = value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '');
  return prefix + '…';
}

export function oversizedHtml(value: unknown) {
  return typeof value === 'string' && value.length > limits.htmlCharacters;
}

/** Check large strings before serializing. Uploaded images must have been extracted already. */
export function deliverySizeIssue(
  rows: readonly unknown[],
): 'html' | 'bytes' | 'count' | 'inline' | undefined {
  if (rows.length > limits.contents) return 'count';
  let nodes = 0;
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Row;
    for (const field of [row.html, row.previewHtml]) {
      if (oversizedHtml(field)) return 'html';
      if (
        typeof field === 'string' &&
        /<img\b[^>]*\bsrc\s*=\s*["']?data:/i.test(field)
      )
        return 'inline';
    }
    if (Array.isArray(row.nodes)) {
      nodes += row.nodes.length;
      if (
        row.nodes.length > limits.nodesPerContent ||
        nodes > limits.nodesPerLesson
      )
        return 'count';
    }
  }
  if (Buffer.byteLength(JSON.stringify(rows), 'utf8') > limits.lessonBytes)
    return 'bytes';
}

export function deliveryIssue(rows: readonly unknown[]) {
  const size = deliverySizeIssue(rows);
  if (size) return size;
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Row;
    if (lessonCopyIssue('title', row.title)) return 'metadata';
    if (!Array.isArray(row.nodes)) continue;
    for (const node of row.nodes as Record<string, unknown>[]) {
      if (
        lessonCopyIssue('title', node?.title) ||
        lessonCopyIssue('description', node?.description) ||
        lessonCopyIssue('source', node?.source)
      )
        return 'metadata';
    }
  }
}

/** Preserve only media explicitly projected by this course. */
export function rewriteInlineImages(
  html: string,
  course: string,
  urls: ReadonlyMap<string, string | undefined>,
) {
  return mapImageSources(html, (src) => {
    const image = courseImage(src);
    return image && image.owner === course ? (urls.get(image.id) ?? src) : src;
  });
}
