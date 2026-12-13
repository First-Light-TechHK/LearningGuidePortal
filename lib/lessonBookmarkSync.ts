import type { LessonBookmarkInput } from "@/contracts/lesson-bookmark";

export type LessonBookmarkPosition = Pick<LessonBookmarkInput, "contentId" | "positionMs" | "paragraphId">;
export type StoredLessonBookmarkSync = { request?: LessonBookmarkInput; latest?: LessonBookmarkPosition; contentVersion?: string; language?: string; latestRevision?: number; latestLessonRevision?: number };
type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Owns the page-local durable queue. Every sampled position is persisted before a network flush. */
export function createLessonBookmarkSyncStorage(key: string, getStorage: () => StorageLike = () => sessionStorage) {
  let cached: StoredLessonBookmarkSync | null | undefined;
  const read = (): StoredLessonBookmarkSync | null => {
    try {
      const value = JSON.parse(getStorage().getItem(key) || "null") as StoredLessonBookmarkSync | null;
      cached = value && (value.request || value.latest) ? value : null;
      return cached;
    } catch { cached = null; return null; }
  };
  const write = (value: StoredLessonBookmarkSync) => { cached = value; try { getStorage().setItem(key, JSON.stringify(value)); } catch { /* Optional recovery cache. */ } };
  const clear = () => { cached = null; try { getStorage().removeItem(key); } catch { /* Optional recovery cache. */ } };
  return {
    read,
    rememberLatest(latest: LessonBookmarkPosition, contentVersion: string, language: string, latestRevision: number, latestLessonRevision: number) {
      const current = cached === undefined ? read() : cached;
      write({ ...current, latest, contentVersion, language, latestRevision, latestLessonRevision });
    },
    rememberRequest(request: LessonBookmarkInput, latest?: LessonBookmarkPosition, latestRevision = request.expectedRevision, latestLessonRevision = request.expectedLessonRevision) {
      write({ request, latest, contentVersion: request.contentVersion, language: request.language, latestRevision, latestLessonRevision });
    },
    clearIfRequest(request: LessonBookmarkInput) {
      const current = read();
      const sameLatest = current?.latest?.contentId === request.contentId && current.latest?.positionMs === request.positionMs
        && current.latest?.paragraphId === request.paragraphId;
      if (current?.request?.clientEventId !== request.clientEventId || current.latest && !sameLatest) return false;
      clear();
      return true;
    },
    // A loss of access rejects the entire pending event, including any newer
    // sample attached to it. A replacement event belongs to a different write.
    discardDeniedRequest(request: LessonBookmarkInput) {
      if (read()?.request?.clientEventId === request.clientEventId) clear();
    },
    clear,
  };
}
