import { deliveryIssue, deliverySizeIssue, fitPublishedCopy, LESSON_COPY_LIMITS, type LessonCopyField } from "@/contracts/lesson-delivery";
import { COURSE_FONT_TAGS, isCourseFontValue } from "@/contracts/course-fonts";
import { isLocale } from "@/lib/i18n/config";
import { parseVideoSegmentIdentity } from "@/lib/lessonVideoSegments";
import sanitizeHtml from "sanitize-html";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { LESSON_CONTENT_LIMITS as LIMITS, type CourseMediaAsset, type LessonContent, type LessonNode, type VideoSegmentIdentity } from "@/contracts/lesson-content";
import { isCourseStaticImage } from "@/lib/courseStaticMedia";

export type { LessonContent, LessonNode } from "@/contracts/lesson-content";

export class LessonContentError extends Error {
  readonly code = "invalid";
  constructor(message = "Invalid lesson content.") { super(message); }
}

export function isContentId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value);
}

type VideoExhibitReference = { segment: VideoSegmentIdentity; mediaUrl: string; entry: "segment" | "learningPoint" };

/** A lesson owns its content and exhibit IDs. The Admin video projection references
 * a timed exhibit twice: once in its segment timeline and once under its learning
 * point. These two entries refer to the same trigger regardless of arrival order. */
export class LessonContentIdentities {
  private readonly entries = new Map<string, { reference?: VideoExhibitReference; exhibit: Record<string, unknown>; paired: boolean; content: number } | null>();
  private content = 0;

  private reserve(id: unknown): string {
    if (!isContentId(id) || this.entries.has(id)) throw new LessonContentError("Content and node IDs must be unique.");
    this.entries.set(id, null);
    return id;
  }

  claimContent(id: unknown): string {
    const unique = this.reserve(id);
    this.content++;
    return unique;
  }

  claimExhibit(exhibit: Record<string, unknown>, reference?: VideoExhibitReference): string {
    const id = exhibit.id;
    if (!isContentId(id)) throw new LessonContentError("Content and node IDs must be unique.");
    const previous = this.entries.get(id);
    if (previous) {
      if (previous.reference) {
        if (reference && !previous.paired && previous.reference.entry !== reference.entry
          && previous.reference.mediaUrl === reference.mediaUrl && isDeepStrictEqual(previous.reference.segment, reference.segment)
          && isDeepStrictEqual(previous.exhibit, exhibit)) {
          previous.paired = true;
          return id;
        }
      } else if (!reference && previous.content !== this.content && isDeepStrictEqual(previous.exhibit, exhibit)) {
        // Split text points may legitimately share the same authored exhibit or
        // inline image node; only an identical, unreferenced repeat across
        // contents reuses its ID. Bind the entry to the current content so the
        // same ID cannot appear twice inside it.
        previous.content = this.content;
        return id;
      }
    }
    const unique = this.reserve(id);
    this.entries.set(unique, { ...(reference ? { reference } : {}), exhibit, paired: false, content: this.content });
    return unique;
  }
}

export function courseMediaAssetId(value: unknown, courseId: string): string | null {
  if (!isContentId(courseId) || typeof value !== "string") return null;
  const prefix = `/api/course-media/${courseId}/`;
  if (!value.startsWith(prefix)) return null;
  const id = value.slice(prefix.length);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) ? id : null;
}

function safeHref(value: string, courseId: string): boolean {
  if (courseMediaAssetId(value, courseId) || isCourseStaticImage(value, courseId)) return true;
  // Navigation links are not media embeds. Do not allow alternate asset paths,
  // encoded API URLs or credentials disguised as external links.
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password &&
      !/\/api\/course-media(?:\/|$)/i.test(decodeURIComponent(url.pathname));
  } catch { return false; }
}

function safeExternalMediaUrl(value: unknown): value is string {
  if (typeof value !== "string" || /[\u0000-\u0020\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      !/\/api\/course-media(?:\/|$)/i.test(decodeURIComponent(url.pathname));
  } catch { return false; }
}

/** Apply again on the server before rendering historical or imported HTML. */
export function sanitiseRichHtml(value: unknown, courseId: string, nodeIds: Iterable<string> = [], images?: ReadonlySet<string>): string {
  if (typeof value !== "string" || value.length > LIMITS.htmlCharacters || !isContentId(courseId)) return "";
  const nodes = new Set(nodeIds);
  return sanitizeHtml(value, {
    allowedTags: ["p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "strong", "b", "em", "i", "u", "s", "del", "mark", "sub", "sup", "blockquote", "pre", "code", "ul", "ol", "li", "span", "a", "img", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "label", "input", "div"],
    allowedAttributes: {
      ...Object.fromEntries([...COURSE_FONT_TAGS].map(tag => [tag, ["data-font"]])),
      a: ["href", "title", "rel", "data-node-id", "data-font"],
      span: ["data-exhibit-card", "data-node-id", "style", "data-image-align", "data-image-inline", "data-caption", "class", "data-instance-type", "data-instance-answer-type", "data-instance-answer-result", "data-font"],
      img: ["data-exhibit-card", "src", "alt", "title", "width", "height", "data-align", "data-inline", "data-image-align", "data-image-inline", "data-caption"],
      ul: ["data-type"], li: ["data-type", "data-checked", "data-font"], input: ["type", "checked", "disabled"],
      p: ["style", "data-font"], h1: ["style", "data-font"], h2: ["style", "data-font"], h3: ["style", "data-font"], h4: ["style", "data-font"], h5: ["style", "data-font"], h6: ["style", "data-font"], mark: ["style", "data-font"],
      div: ["data-exhibit-card", "data-font"],
      th: ["colspan", "rowspan", "data-font"], td: ["colspan", "rowspan", "data-font"], ol: ["start"],
    },
    allowedStyles: { "*": { "text-align": [/^(left|right|center|justify)$/], color: [/^#[0-9a-f]{3,8}$/i], "background-color": [/^#[0-9a-f]{3,8}$/i] } },
    allowedSchemes: ["https", "http"],
    allowProtocolRelative: false,
    disallowedTagsMode: "discard",
    // These containers do not contribute readable lesson content. Discard
    // their contents as well as their tags before resolving exhibit links.
    nonTextTags: ["script", "style", "textarea", "option", "template", "noscript", "svg", "math", "iframe", "object", "head"],
    enforceHtmlBoundary: true,
    transformTags: {
      "*": (tagName, attributes) => {
        const attribs = { ...attributes };
        if (tagName === "input") {
          if (attribs.type !== "checkbox") return { tagName: "span", attribs: {} };
          attribs.disabled = "";
        }
        if (attribs["data-type"] !== (tagName === "ul" ? "taskList" : tagName === "li" ? "taskItem" : "")) delete attribs["data-type"];
        for (const key of ["data-checked", "data-inline", "data-image-inline"]) {
          if (key in attribs && !["true", "false"].includes(attribs[key])) delete attribs[key];
        }
        for (const key of ["data-align", "data-image-align"]) {
          if (key in attribs && !["left", "center", "right"].includes(attribs[key])) delete attribs[key];
        }
        if (attribs["data-caption"] && attribs["data-caption"].length > 2000) delete attribs["data-caption"];
        if ("data-font" in attribs && !isCourseFontValue(attribs["data-font"])) delete attribs["data-font"];
        if (tagName === "span" && attribs["class"] !== "instance-node") delete attribs["class"];
        if (tagName === "span" && "data-instance-type" in attribs) {
          if (!/^[1-6]$/.test(attribs["data-instance-type"])) delete attribs["data-instance-type"];
          if (attribs["data-instance-answer-type"] && !["input", "single", "multiple"].includes(attribs["data-instance-answer-type"])) delete attribs["data-instance-answer-type"];
          if (attribs["data-instance-answer-result"] && attribs["data-instance-answer-result"].length > 10000) delete attribs["data-instance-answer-result"];
        } else {
          delete attribs["data-instance-type"];
          delete attribs["data-instance-answer-type"];
          delete attribs["data-instance-answer-result"];
        }
        delete attribs["data-instance-content"];
        const nodeId = attribs["data-node-id"];
        if (!nodes.has(nodeId)) delete attribs["data-node-id"];
        if (!["div", "span", "img"].includes(tagName) || !nodes.has(attribs["data-exhibit-card"])) delete attribs["data-exhibit-card"];
        if (tagName === "a") {
          if (nodes.has(nodeId)) attribs.href = `#node-${nodeId}`;
          else if (!safeHref(attribs.href || "", courseId)) delete attribs.href;
          attribs.rel = "noopener noreferrer";
        }
        if (tagName === "img" && !courseMediaAssetId(attribs.src, courseId) && !isCourseStaticImage(attribs.src, courseId) && !images?.has(attribs.src)) delete attribs.src;
        for (const name of ["width", "height", "colspan", "rowspan", "start"]) {
          if (name in attribs && !/^[1-9][0-9]{0,3}$/.test(attribs[name])) delete attribs[name];
        }
        return { tagName, attribs };
      },
    },
    exclusiveFilter: frame => frame.tag === "img" && !frame.attribs.src,
  });
}

export const sanitizeRichHtml = sanitiseRichHtml;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new LessonContentError();
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number, required = true): string {
  if (typeof value !== "string" || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value) || (required && !value.trim())) throw new LessonContentError();
  return value.trim();
}

type ReadMirror = { origin?: string; adminCourseId?: string };

function isAdminMirrorMedia(value: unknown, mirror?: ReadMirror): boolean {
  if (mirror?.origin !== "admin" || !mirror.adminCourseId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(mirror.adminCourseId) || typeof value !== "string") return false;
  const prefix = `/api/admin-course-media/${mirror.adminCourseId}/assets/`;
  if (!value.startsWith(prefix)) return false;
  const [assetId, ...queryParts] = value.slice(prefix.length).split("?");
  if (!/^[a-zA-Z0-9_-]+$/.test(assetId || "") || queryParts.length > 1) return false;
  if (!queryParts.length) return true;
  const query = new URLSearchParams(queryParts[0]);
  return [...query.keys()].length === 1 &&
    query.getAll("language").length === 1 &&
    isLocale(query.get("language") || "");
}

export function validateLessonContents(value: unknown, courseId: string, options: { allowExternalMedia?: boolean } = {}): LessonContent[] {
  return validateLessonContentsInternal(value, courseId, { allowExternalMedia: options.allowExternalMedia });
}

type HistoricalRead = { omittedExhibits: number; missingFields: number };

function validateLessonContentsInternal(value: unknown, courseId: string, options: { allowExternalMedia?: boolean; mirror?: ReadMirror; history?: HistoricalRead }): LessonContent[] {
  if (!isContentId(courseId) || !Array.isArray(value) || value.length > LIMITS.contents) throw new LessonContentError();
  try {
    if (deliverySizeIssue(value)) throw new LessonContentError("Lesson content is too large.");
  } catch { throw new LessonContentError("Lesson content is too large or invalid."); }
  const identities = new LessonContentIdentities();
  // A historical Admin projection can contain oversized labels. Fit them only
  // for display after checking the original payload size and node identity.
  // A new write and all non-display fields still use the strict validator.
  const displayText = (field: LessonCopyField, value: unknown) => {
    const copy = options.mirror?.origin === "admin" && typeof value === "string"
      ? fitPublishedCopy(field, value) : value;
    return text(copy, LESSON_COPY_LIMITS[field], field === "title");
  };
  let nodeCount = 0;
  const url = (value: unknown, image = false) => {
    if (!courseMediaAssetId(value, courseId) && !isAdminMirrorMedia(value, options.mirror) && !(image && isCourseStaticImage(value, courseId)) && !(options.allowExternalMedia && safeExternalMediaUrl(value))) throw new LessonContentError("Media must belong to this course.");
    return value as string;
  };
  const html = (value: unknown, nodes: string[]) => sanitiseRichHtml(text(value, LIMITS.htmlCharacters, false), courseId, nodes);
  const active = (value: unknown) => {
    if (value !== undefined && typeof value !== "boolean") throw new LessonContentError("Active must be a boolean.");
    return value !== false;
  };
  return value.map(item => {
    const input = record(item);
    if (!["text", "video", "pdf"].includes(input.type as string) || !["lecture", "interactive"].includes(input.mode as string) || !Array.isArray(input.nodes) || input.nodes.length > LIMITS.nodesPerContent) throw new LessonContentError();
    const id = identities.claimContent(input.id);
    const segment = options.mirror?.origin === "admin" ? parseVideoSegmentIdentity(input.videoSegment) : undefined;
    if (options.mirror?.origin === "admin" && input.videoSegment !== undefined && (input.type !== "video" || !segment)) {
      throw new LessonContentError("Invalid video segment.");
    }
    const reference: VideoExhibitReference | undefined = segment && typeof input.url === "string"
      ? { segment, mediaUrl: input.url, entry: input.startSeconds === undefined ? "segment" : "learningPoint" }
      : undefined;
    const checked = input.nodes.map((item): LessonNode | null => {
      const node = record(item);
      if (++nodeCount > LIMITS.nodesPerLesson || !["text", "video", "image", "audio", "model3d", "exercise"].includes(node.type as string)) throw new LessonContentError();
      // Claim the original object (including paired video references) and verify
      // media before deciding which historical display fields are usable.
      const nodeId = identities.claimExhibit(node, reference);
      const enabled = active(node.active);
      const type = node.type as LessonNode["type"];
      const hasMedia = ["video", "image", "audio", "model3d"].includes(type);
      if (!hasMedia && node.url) throw new LessonContentError();
      const media = hasMedia ? url(node.url, type === "image") : undefined;
      const history = options.history;
      const emptyThumbnail = node.thumbnail === null || (typeof node.thumbnail === "string" && !node.thumbnail.trim());
      const thumbnail = node.thumbnail === undefined || (history && emptyThumbnail) ? undefined : url(node.thumbnail, true);
      if (history) {
        if (typeof node.html === "string" && node.html.length > LIMITS.htmlCharacters) throw new LessonContentError();
        if (!enabled) return null;
        // A nameless exhibit has no usable label. Keep the learning point
        // and all its siblings, but remove this exhibit and its markup links.
        if (typeof node.title !== "string" || !node.title.trim()) {
          history.omittedExhibits++;
          return null;
        }
        if (emptyThumbnail) history.missingFields++;
        if (node.description === null) history.missingFields++;
        if (node.source === null) history.missingFields++;
      }
      if (typeof node.triggerTime !== "number" || !Number.isFinite(node.triggerTime) || node.triggerTime < 0 || node.triggerTime > LIMITS.triggerSeconds) throw new LessonContentError();
      if (node.triggerEndTime != null && (typeof node.triggerEndTime !== "number" || !Number.isFinite(node.triggerEndTime) || node.triggerEndTime <= node.triggerTime || node.triggerEndTime > LIMITS.triggerSeconds)) throw new LessonContentError();
      const result: LessonNode = { id: nodeId, title: displayText("title", node.title), type, active: enabled, triggerTime: node.triggerTime, ...(typeof node.triggerEndTime === "number" ? { triggerEndTime: node.triggerEndTime } : {}) };
      if (media) result.url = media;
      if (thumbnail) result.thumbnail = thumbnail;
      if (node.description !== undefined && !(history && node.description === null)) result.description = displayText("description", node.description);
      if (node.source !== undefined && !(history && node.source === null)) result.source = displayText("source", node.source);
      if (result.type === "exercise") {
        result.question = text(node.question, 10_000);
        if (node.options !== undefined) {
          if (!Array.isArray(node.options) || node.options.length < 2 || node.options.length > LIMITS.options) throw new LessonContentError();
          result.options = node.options.map(option => text(option, 2000));
          if (new Set(result.options.map(option => option.toLowerCase())).size !== result.options.length) throw new LessonContentError("Quiz options must be distinct.");
          if (!Array.isArray(node.correctOptions) || !node.correctOptions.length || node.correctOptions.length > result.options.length || new Set(node.correctOptions).size !== node.correctOptions.length || node.correctOptions.some(index => !Number.isInteger(index) || index < 0 || index >= result.options!.length)) throw new LessonContentError("Quiz answer indexes must identify valid options.");
          result.correctOptions = [...node.correctOptions].sort((a, b) => a - b);
          if (node.answer !== undefined) result.answer = text(node.answer, 10_000, false);
        } else {
          if (node.correctOptions !== undefined) throw new LessonContentError();
          result.answer = text(node.answer, 10_000);
        }
      } else if (node.question !== undefined || node.answer !== undefined || node.options !== undefined || node.correctOptions !== undefined) throw new LessonContentError();
      return result;
    });
    const nodes = checked.filter(node => node !== null);
    const nodeIds = nodes.map(node => node.id);
    // Keep raw indexes aligned even if a previous exhibit was withheld.
    checked.forEach((node, index) => {
      if (!node) return;
      const raw = input.nodes as Record<string, unknown>[];
      if (raw[index].html !== undefined) node.html = html(raw[index].html, nodeIds);
    });
    const result: LessonContent = { id, title: displayText("title", input.title), type: input.type as LessonContent["type"], mode: input.mode as LessonContent["mode"], active: active(input.active), nodes };
    if (input.startSeconds !== undefined) {
      if (result.type !== "video" || typeof input.startSeconds !== "number" || !Number.isFinite(input.startSeconds) || input.startSeconds < 0 || input.startSeconds > LIMITS.triggerSeconds) throw new LessonContentError("Invalid video start position.");
      result.startSeconds = input.startSeconds;
    }
    if (segment) result.videoSegment = segment;
    if (input.exhibitMode !== undefined) {
      if (input.exhibitMode !== "authored" && input.exhibitMode !== "samples") throw new LessonContentError("Invalid exhibit mode.");
      result.exhibitMode = input.exhibitMode;
    }
    if (result.type !== "text") result.url = url(input.url);
    else if (input.url) throw new LessonContentError();
    if (input.html !== undefined) {
      const images = new Set(nodes.flatMap(node => node.active !== false && node.type === "image" && node.url &&
        isAdminMirrorMedia(node.url, options.mirror) ? [node.url] : []));
      result.html = sanitiseRichHtml(text(input.html, LIMITS.htmlCharacters, false), courseId, nodeIds, images);
    }
    return result;
  });
}

/** Sanitise one text content item's HTML with the same active node IDs and mirror
 * images that the learning routes pass to sanitiseRichHtml(). */
export function sanitiseLessonContentHtml(value: unknown, content: Pick<LessonContent, "nodes"> | undefined, courseId: string, mirror?: ReadMirror): string {
  const nodes = (content?.nodes || []).filter(node => node && node.active !== false);
  const ids = nodes.map(node => node.id);
  const images = new Set(nodes.flatMap(node => node.type === "image" && node.url && isAdminMirrorMedia(node.url, mirror) ? [node.url] : []));
  return sanitiseRichHtml(value, courseId, ids, images);
}

/** Read defence: malformed stored content is withheld, never returned unsanitised. */
export function sanitiseLessonContents(value: unknown, courseId: string, mirror?: ReadMirror): LessonContent[] {
  try {
    // Existing Admin pages may have valid media beside an oversized Word article.
    // Only isolate a size/inline failure. Keep all remaining identity and URL checks.
    if (mirror?.origin === "admin" && Array.isArray(value) && value.length <= LIMITS.contents) {
      // Bound old inline images before the sanitizer. Keep the authored words.
      value = value.map(row => {
        if (row?.type !== "text") return row;
        const strip = (html: unknown) => typeof html === "string" && html.length <= LIMITS.lessonBytes
          ? html.replace(/<img\b[^>]*\bsrc\s*=\s*["']?data:[^>]*>/gi, "") : html;
        return { ...row, html: strip(row.html), previewHtml: strip(row.previewHtml) };
      });
      const issue = deliveryIssue(value as unknown[]);
      if (issue === "html" || issue === "bytes" || issue === "inline") {
        value = (value as {type?:string}[]).filter(row => row?.type !== "text");
      }
    }
    const history: HistoricalRead = { omittedExhibits: 0, missingFields: 0 };
    const clean = validateLessonContentsInternal(restoreLegacyLessonNodes(value, courseId), courseId, { allowExternalMedia: true, mirror, history });
    if (history.omittedExhibits || history.missingFields) console.warn("lesson_exhibits_degraded", history);
    return clean.filter(content => content.active !== false).map(content => {
      const nodes = content.nodes.filter(node => node.active !== false);
      const ids = nodes.map(node => node.id);
      const images = new Set(nodes.flatMap(node => node.type === "image" && node.url && isAdminMirrorMedia(node.url, mirror) ? [node.url] : []));
      return { ...content, ...(content.html !== undefined ? { html: sanitiseRichHtml(content.html, courseId, ids, images) } : {}), nodes: nodes.map(node => ({ ...node, ...(node.html !== undefined ? { html: sanitiseRichHtml(node.html, courseId, ids) } : {}) })) };
    });
  } catch { return []; }
}

// Convert supported legacy payloads before sanitisation removes raw HTML attributes.
// The normal node validator and media signer still govern everything sent to a learner.
function restoreLegacyLessonNodes(value: unknown, courseId: string): unknown {
  if (!Array.isArray(value) || value.length > LIMITS.contents) return value;
  if (deliverySizeIssue(value)) throw new LessonContentError();
  return value.map(content => {
    if (!content || typeof content !== 'object' || typeof content.html !== 'string' || !Array.isArray(content.nodes)) return content;
    if (content.html.length > LIMITS.htmlCharacters || content.nodes.length > LIMITS.nodesPerContent) throw new LessonContentError();
    if (!content.html.includes('data-instance-content')) return content;
    const nodes = [...content.nodes];
    const restored = new Map<string, LessonNode>();
    let index = 0;
    const html = sanitizeHtml(content.html, {
      allowedTags: false, allowedAttributes: false, allowVulnerableTags: true,
      transformTags: {
        span: (tagName, attributes) => {
          const attribs = { ...attributes }, raw = attribs['data-instance-content'];
          if (!raw || attribs['data-node-id']) return { tagName, attribs };
          const audio = attribs['data-instance-type'] === '6' && (courseMediaAssetId(raw, courseId) || safeExternalMediaUrl(raw));
          const question = attribs['data-instance-type'] === '3' && attribs['data-instance-answer-type'] === 'input' && attribs['data-instance-answer-result'];
          if (!audio && !question) return { tagName, attribs };
          if (nodes.length >= LIMITS.nodesPerContent) throw new LessonContentError();
          const id = `legacy-${createHash('sha256').update(`${content.id}:${index++}:${raw}`).digest('hex').slice(0, 24)}`;
          const node: LessonNode = { id, title: audio ? 'Audio exhibit' : 'Question', type: audio ? 'audio' : 'exercise', triggerTime: 0, active: true };
          if (audio) node.url = raw;
          else { node.question = raw; node.answer = attribs['data-instance-answer-result']; }
          restored.set(id, node); nodes.push(node);
          attribs['data-node-id'] = id;
          for (const key of ['data-instance-type', 'data-instance-content', 'data-instance-answer-type', 'data-instance-answer-result']) delete attribs[key];
          return { tagName, attribs };
        }
      },
      exclusiveFilter: frame => {
        const node = restored.get(frame.attribs['data-node-id']);
        if (node && frame.text.trim()) node.title = frame.text.trim().slice(0, LIMITS.titleCharacters);
        return false;
      }
    });
    return { ...content, html, nodes };
  });
}

export const sanitizeLessonContents = sanitiseLessonContents;

export function lessonContentsText(contents: LessonContent[]): string {
  const plain = (html: string) => sanitizeHtml(html, {
    allowedTags: [], allowedAttributes: {},
    transformTags: { br: () => ({ tagName: "br", text: "\n", attribs: {} }) },
  }).replace(/&#(x[\da-f]+|\d+);|&(amp|lt|gt|quot|apos|nbsp);/gi, (match, code: string | undefined, name: string | undefined) => {
    if (code) {
      const point = code[0].toLowerCase() === "x" ? parseInt(code.slice(1), 16) : Number(code);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : "";
    }
    return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " } as Record<string, string>)[name!.toLowerCase()] || match;
  }).trim();
  return contents.filter(content => content.active !== false).flatMap(content => [content.title, plain(content.html || ""), ...content.nodes.filter(node => node.active !== false).flatMap(node => [node.title, plain(node.html || ""), node.question || "", ...(node.options || [])])]).filter(Boolean).join("\n");
}

/** Extract only renderable references, not raw string matches inside scripts or comments. */
export function lessonContentAssetReferences(value: unknown, courseId: string, includeInactive = false, assumeSanitised = false): Array<{ assetId: string; fileType?: CourseMediaAsset["fileType"] }> {
  const references: Array<{ assetId: string; fileType?: CourseMediaAsset["fileType"] }> = [];
  const add = (url: unknown, fileType?: CourseMediaAsset["fileType"]) => { const assetId = courseMediaAssetId(url, courseId); if (assetId) references.push({ assetId, fileType }); };
  // Preview projections may intentionally omit the url of a withheld video.
  // They have already passed the strict sanitiser, so callers that hold one
  // must not run it again: a missing url is invalid input, but is expected here.
  const contents = assumeSanitised
    ? value as LessonContent[]
    : includeInactive ? validateLessonContents(value, courseId) : sanitiseLessonContents(value, courseId);
  for (const content of contents) {
    for (const item of [content, ...content.nodes]) {
      if (item.type !== "text" && item.type !== "exercise") add(item.url, item.type);
      // Exhibit thumbnails are rendered media and inherit the owning node's access.
      if ("thumbnail" in item) add(item.thumbnail, "image");
      if (item.html) sanitizeHtml(item.html, {
        allowedTags: ["img", "a"], allowedAttributes: { img: ["src"], a: ["href"] },
        transformTags: { "*": (tagName, attribs) => { if (tagName === "img") add(attribs.src, "image"); if (tagName === "a") add(attribs.href); return { tagName, attribs }; } },
      });
    }
  }
  return references;
}

export function lessonContentAssetIds(value: unknown, courseId: string): Set<string> {
  return new Set(lessonContentAssetReferences(value, courseId).map(reference => reference.assetId));
}
