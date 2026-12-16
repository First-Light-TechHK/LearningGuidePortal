import type { LessonContent, LessonNode } from "@/contracts/lesson-content";
import type { ExplorationDisplay } from "@/contracts/exploration";
import { signCourseMediaUrl } from "@/services/persistence/s3";
import { boundedMediaTask, createMediaScope } from "./mediaDeadline";

async function mapMediaLimited<T, R>(items: readonly T[], concurrency: number, map: (item: T, index: number) => Promise<R>) {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await map(items[index], index);
    }
  }));
  return results;
}

// The caller projects the authorized lesson first. Deduplicate only within
// this projection. Never reuse signed URLs across learners or releases.
function mediaResolver(signal?: AbortSignal, sign = signCourseMediaUrl) {
  const scope = createMediaScope(4);
  const pending = new Map<string, Promise<string | undefined>>();
  const primaryDeadline = AbortSignal.timeout(3000);
  let optionalDeadline: AbortSignal | undefined;
  const resolve = (src?: string, optional = true): Promise<string | undefined> => {
    if (!src || typeof src !== "string") return Promise.resolve(undefined);
    const existing = pending.get(src);
    if (existing) return existing;
    const deadline = optional ? (optionalDeadline ??= AbortSignal.timeout(500)) : primaryDeadline;
    if (deadline.aborted || signal?.aborted) return Promise.resolve(undefined);
    const parent = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const task = boundedMediaTask(() => sign(src), optional ? 500 : 3000, parent, scope, optional).catch(error => {
      // Avoid logging user text, object keys, signed URLs or credentials.
      console.warn("course_media_signing_failed", error?.name === "TimeoutError" ? "timeout" : "unavailable");
      return undefined;
    });
    pending.set(src, task);
    return task;
  };

  async function exhibit(node: LessonNode) {
    const [url, thumbnail] = await Promise.all([resolve(node.url), resolve(node.thumbnail)]);
    if (node.url && !url) return null;
    const result = { ...node };
    if (url) result.url = url;
    if (thumbnail) result.thumbnail = thumbnail;
    else delete result.thumbnail;
    return result;
  }
  return { resolve, exhibit };
}

export async function prepareCourseMediaReferences(contents: readonly LessonContent[], signal?: AbortSignal,
  sign = signCourseMediaUrl) {
  const { resolve, exhibit } = mediaResolver(signal, sign);
  const primary = await mapMediaLimited(contents, 4, content => resolve(content.url, false));
  const initial: LessonContent[] = contents.map((content, index) => {
    const url = primary[index];
    if (content.url && !url) return { ...content, url: undefined, mediaUnavailable: true as const, nodes: [] };
    // Never include an unsigned media address in the initial response.
    return { ...content, ...(url ? { url } : {}), nodes: content.nodes.filter(node => !node.url && !node.thumbnail) };
  });
  // React can stream this separately. The lesson body and primary video do
  // not wait for optional exhibit signatures.
  const work = contents.flatMap((content, index) => content.url && !primary[index] ? []
    : content.nodes.map(node => ({ node, index })));
  const enriched = mapMediaLimited(work, 2, item => exhibit(item.node)).then(nodes => {
    const result = initial.map(content => ({ ...content, nodes: [] as LessonNode[] }));
    nodes.forEach((node, index) => { if (node) result[work[index].index].nodes.push(node); });
    return result;
  });
  return { initial, enriched };
}

export async function signCourseMediaReferences(contents: readonly LessonContent[], signal?: AbortSignal,
  sign = signCourseMediaUrl): Promise<LessonContent[]> {
  return (await prepareCourseMediaReferences(contents, signal, sign)).enriched;
}

export async function signExplorationMedia(display?: ExplorationDisplay, signal?: AbortSignal): Promise<ExplorationDisplay | undefined> {
  if (!display) return undefined;
  const { resolve, exhibit } = mediaResolver(signal);
  const exhibits = await mapMediaLimited(display.exhibits, 2, async item => {
    const [node, thumbnail] = await Promise.all([exhibit(item.node), resolve(item.thumbnail)]);
    return node && { ...item, node, thumbnail: thumbnail ?? "" };
  });
  return { readings: display.readings, exhibits: exhibits.filter(item => item !== null) };
}
