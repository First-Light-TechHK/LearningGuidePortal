import type { LessonContent, LessonNode } from "@/contracts/lesson-content";
import type { ExplorationDisplay } from "@/contracts/exploration";
import { signCourseMediaUrl } from "@/services/persistence/s3";
import { mediaDeadline } from "./mediaDeadline";

// The caller projects the authorized lesson first. Deduplicate only within
// this projection. Never reuse signed URLs across learners or releases.
function mediaResolver() {
  const pending = new Map<string, Promise<string | undefined>>();
  const resolve = (src?: string): Promise<string | undefined> => {
    if (!src || typeof src !== "string") return Promise.resolve(undefined);
    const existing = pending.get(src);
    if (existing) return existing;
    const task = mediaDeadline(() => signCourseMediaUrl(src), 3000).catch(error => {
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

export async function signCourseMediaReferences(contents: readonly LessonContent[]): Promise<LessonContent[]> {
  const { resolve, exhibit } = mediaResolver();
  return Promise.all(contents.map(async content => {
    const [url, nodes] = await Promise.all([resolve(content.url), Promise.all(content.nodes.map(exhibit))]);
    // Keep the learning point and its position. A missing signature is not
    // a subscription lock and never authorizes the original object URL.
    if (content.url && !url) return { ...content, url: undefined, mediaUnavailable: true as const, nodes: [] };
    return { ...content, ...(url ? { url } : {}), nodes: nodes.filter(node => node !== null) };
  }));
}

export async function signExplorationMedia(display?: ExplorationDisplay): Promise<ExplorationDisplay | undefined> {
  if (!display) return undefined;
  const { resolve, exhibit } = mediaResolver();
  const exhibits = await Promise.all(display.exhibits.map(async item => {
    const [node, thumbnail] = await Promise.all([exhibit(item.node), resolve(item.thumbnail)]);
    return node && { ...item, node, thumbnail: thumbnail ?? "" };
  }));
  return { readings: display.readings, exhibits: exhibits.filter(item => item !== null) };
}
