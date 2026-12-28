"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { sameLessonBookmarkPosition, type LessonBookmark, type LessonBookmarkInput, type LessonBookmarkPosition, type LessonBookmarkSnapshot, type LessonBookmarkRestore } from "@/contracts/lesson-bookmark";
import type { LessonContent } from "@/contracts/lesson-content";
import { bookmarkLessonRevision } from "@/lib/lessonBookmarkDisplay";
import { expectedUserHeaders } from "@/lib/expectedUser";
import { createClientEventId } from "@/lib/clientEventId";
import { readingViewportTop } from "@/lib/readingViewport";
import { readingLineRect, sampleReadingLine } from "@/lib/readingTextPosition";
import { blockTextAnchor, collectTextAnchorBlocks } from "@/lib/textReadingAnchor";
import { sameVideoSource } from "@/lib/videoLessonPoint";
import { createLessonBookmarkSyncStorage } from "@/lib/lessonBookmarkSync";

type Position = LessonBookmarkPosition;
const legacyBlocks = "p,h1,h2,h3,h4,h5,h6,li,blockquote";
// Bound both response headers and body consumption, including conflict refreshes.
// A 1.5 s server write plus the response must finish before navigation.
// Retain unsent events for replay when the request actually stalls.
const bookmarkSignal = () => AbortSignal.timeout(3000);
const validVideoPosition = (value: Position | undefined, contents: LessonContent[]) => Boolean(value && value.contentId
  && value.positionMs !== undefined && Number.isFinite(value.positionMs) && value.positionMs >= 0
  && (!contents.length || contents.some(content => content.id === value.contentId && content.type === "video" && content.active !== false)));

// A reflow can scroll without any reader action. After another device wins a
// conflict, only an explicit chapter selection or reading input can take over.
const scrollKeys = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
function isReadingInput(event: Event) {
  const target = event.target instanceof Element ? event.target : null;
  if (event.type === "click") return Boolean(target?.closest("button[data-reading-point]:enabled"));
  if (target?.closest("[data-reading-outline], [role=dialog], input, textarea, select, [contenteditable=true]")) return false;
  if (event.type === "touchmove") return true;
  if (event instanceof WheelEvent) return !event.ctrlKey && event.deltaY !== 0;
  return event instanceof KeyboardEvent && !event.altKey && !event.ctrlKey && !event.metaKey
    && !target?.closest("button, [role=combobox]") && scrollKeys.has(event.key);
}

/** Reading position is independent of completion. Preview never activates this hook. */
export function useLessonBookmarks({ root, courseId, lessonId, mode, enabled, ownerId, initial, contents, language, onRestoreContent, restorePolicy = "position", initialContentId, selectedContentId }: {
  root: RefObject<HTMLDivElement | null>; courseId: string; lessonId: string; mode: "video" | "text";
  enabled: boolean; ownerId?: string; initial?: LessonBookmarkSnapshot; contents: LessonContent[];
  language: "en-GB" | "zh-CN";
  onRestoreContent: (id: string) => void;
  restorePolicy?: LessonBookmarkRestore;
  initialContentId?: string | null; selectedContentId?: string | null;
}) {
  const [bookmarks, setBookmarks] = useState(initial?.bookmarks || {});
  const [error, setError] = useState(false), [reloadRequired, setReloadRequired] = useState(false);
  const [accountChanged, setAccountChanged] = useState(false);
  const snapshot = useRef(initial), mounted = useRef(true);
  const edition = initial?.versions[lessonId];
  const nextScope = JSON.stringify([ownerId, courseId, lessonId, language, edition?.video, edition?.text]);
  const scope = useRef(nextScope);
  const flushRef = useRef<() => Promise<void>>(async () => {});
  const saveBeforeUnmount = useRef<() => void>(() => {});
  const restoreContent = useRef(onRestoreContent);
  const selectedContent = useRef(selectedContentId);
  const initialEntryTarget = useRef(initialContentId);
  const requestedRestoreTarget = useRef<string | null>(null);
  const restoreWasCancelled = useRef(false);
  const previousMode = useRef(mode);
  restoreContent.current = onRestoreContent;
  selectedContent.current = selectedContentId;
  const modeChanged = previousMode.current !== mode;
  if (modeChanged) {
    // An in-Lesson mode switch replaces the selected content with the other
    // mode's checkpoint. That change belongs to the new mode's restore, not to
    // a user cancelling the previous mode's pending restore.
    previousMode.current = mode;
    requestedRestoreTarget.current = null;
    restoreWasCancelled.current = false;
  }
  if (requestedRestoreTarget.current && selectedContentId && selectedContentId !== requestedRestoreTarget.current) restoreWasCancelled.current = true;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // Layout cleanups run before React detaches the DOM, so text block geometry is
  // still measurable for browser Back/Forward unmounts (passive cleanup is not).
  useLayoutEffect(() => () => { saveBeforeUnmount.current(); }, []);

  useEffect(() => {
    if (scope.current !== nextScope) {
      scope.current = nextScope;
      snapshot.current = initial;
      initialEntryTarget.current = initialContentId;
      requestedRestoreTarget.current = null;
      restoreWasCancelled.current = false;
      setBookmarks(initial?.bookmarks || {});
      setAccountChanged(false);
      setError(false);
      setReloadRequired(false);
    }
    const version = snapshot.current?.versions[lessonId]?.[mode];
    const surface = root.current;
    saveBeforeUnmount.current = () => {};
    if (!enabled || !ownerId || !version || !surface) { flushRef.current = async () => {}; return; }
    const ownerHeaders = expectedUserHeaders(ownerId);
    const key = `learning-guide:bookmark:${ownerId}:${courseId}:${lessonId}:${mode}:${language}`;
    const persistence = createLessonBookmarkSyncStorage(key, undefined, version);
    let active = true, blocked = false, dirty = false, awaitingInteraction = false, needsRefresh = false;
    let originRejected = false;
    let latest: Position | undefined, inFlight: Promise<void> | undefined, pending: LessonBookmarkInput | undefined, lastRequestSucceeded = false;
    let restore: Position | undefined;
    const server = snapshot.current?.bookmarks[lessonId]?.[mode];
    // A mode switch reads the target mode's checkpoint even when the previous
    // entry policy was "start"; no checkpoint simply starts the new mode.
    const effectivePolicy: LessonBookmarkRestore = modeChanged ? "position" : restorePolicy;
    if (effectivePolicy !== "start" && server?.contentVersion === version && (mode !== "video" || validVideoPosition(server, contents))) restore = server;
    try {
      const stored = persistence.read();
      const value = stored?.request;
      if (stored && !value && stored.contentVersion === version && stored.language === language && stored.latest
        && stored.latestRevision === (server?.revision || 0)
        && stored.latestLessonRevision === bookmarkLessonRevision(snapshot.current!.bookmarks, lessonId)
        && (mode !== "video" || validVideoPosition(stored.latest, contents))) {
        latest = stored.latest;
        restore = latest;
        dirty = true;
      } else if (stored && value?.courseId === courseId && value.lessonId === lessonId && value.mode === mode && value.language === language
        && value.contentVersion === version && (mode !== "video" || validVideoPosition(value, contents))
        && (!stored.latest || mode !== "video" || validVideoPosition(stored.latest, contents))) {
        const revision = bookmarkLessonRevision(snapshot.current!.bookmarks, lessonId);
        const newer = stored.latest && !sameLessonBookmarkPosition(stored.latest, value);
        if (value.expectedRevision === (server?.revision || 0) && value.expectedLessonRevision === revision) {
          pending = value; latest = stored.latest || value; restore = latest; dirty = Boolean(newer);
        } else if (server?.clientEventId === value.clientEventId && newer && revision === value.expectedLessonRevision + 1) {
          latest = stored.latest; restore = latest; dirty = true;
        } else persistence.clear();
      } else if (stored) persistence.clear();
    } catch { /* Storage may be disabled; server checkpoints still work. */ }
    if (mode === "text" && !latest) latest = restore;
    if (restore?.contentId) {
      requestedRestoreTarget.current = restore.contentId;
      restoreContent.current(restore.contentId);
    } else if (!selectedContent.current && initialEntryTarget.current && contents.some(content => content.id === initialEntryTarget.current && content.active !== false)) {
      restoreContent.current(initialEntryTarget.current);
    }
    let cacheTimer: ReturnType<typeof setTimeout> | undefined, lastCacheWrite = 0;
    const remember = () => {
      clearTimeout(cacheTimer); cacheTimer = undefined; lastCacheWrite = Date.now();
      if (pending) persistence.rememberRequest(pending, latest, snapshot.current?.bookmarks[lessonId]?.[mode]?.revision || 0,
        bookmarkLessonRevision(snapshot.current!.bookmarks, lessonId));
      else if (latest) persistence.rememberLatest(latest, version, language, snapshot.current?.bookmarks[lessonId]?.[mode]?.revision || 0,
        bookmarkLessonRevision(snapshot.current!.bookmarks, lessonId));
    };
    const clearRemembered = (request: LessonBookmarkInput) => { persistence.clearIfRequest(request); };
    const persistSampleSoon = () => {
      if (cacheTimer) return;
      const delay = Math.max(0, 500 - (Date.now() - lastCacheWrite));
      if (delay === 0) remember();
      else cacheTimer = setTimeout(remember, delay);
    };
    // Only a fresh interaction after the conflict can produce this sample.
    // Keep it local to this effect until we know the edition and revisions.
    let afterConflict: Position | undefined, refreshing: Promise<boolean> | undefined;
    const capture = (position: Position) => {
      if (awaitingInteraction) return;
      if (blocked) {
        if (needsRefresh) afterConflict = position;
        return;
      }
      if (!sameLessonBookmarkPosition(latest, position)) { latest = position; dirty = true; persistSampleSoon(); }
    };
    const refreshRevision = async () => {
      const response = await fetch(`/api/study/bookmarks?courseId=${encodeURIComponent(courseId)}&language=${encodeURIComponent(language)}`, { headers: ownerHeaders, cache: "no-store", signal: bookmarkSignal() });
      if (!active) return false;
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          needsRefresh = false;
          afterConflict = undefined;
          const failure = await response.json().catch(() => null);
          if (active && mounted.current && response.status === 403 && failure?.error === "account_changed") setAccountChanged(true);
        }
        return false;
      }
      const result = await response.json() as { ok?: boolean; data?: LessonBookmarkSnapshot };
      if (!active || !result.ok || result.data?.versions[lessonId]?.[mode] !== version) return false;
      const current = snapshot.current!;
      if (bookmarkLessonRevision(result.data.bookmarks, lessonId) < bookmarkLessonRevision(current.bookmarks, lessonId)) return false;
      const next = { ...current.bookmarks, [lessonId]: result.data.bookmarks[lessonId] || {} };
      snapshot.current = { ...current, bookmarks: next };
      needsRefresh = false;
      blocked = false;
      if (afterConflict) { capture(afterConflict); afterConflict = undefined; }
      if (mounted.current) { setBookmarks(next); setError(false); setReloadRequired(false); }
      return true;
    };
    const revalidate = () => refreshing ??= refreshRevision().catch(() => false).finally(() => { refreshing = undefined; });
    const flush = (): Promise<void> => {
      if (afterConflict && refreshing) return refreshing.then(ok => { if (active && ok) return flush(); });
      if (inFlight) { remember(); return inFlight.then(() => { if (active && lastRequestSucceeded && !blocked && !pending && dirty) return flush(); }); }
      if (blocked || awaitingInteraction || !pending && (!dirty || !latest)) return Promise.resolve();
      // A rejected origin will not change with each media event. Keep sampling
      // locally and resume on a new page or network, using the same event id.
      if (originRejected) { remember(); return Promise.resolve(); }
      const retryingExisting = Boolean(pending);
      if (!pending) {
        const data = snapshot.current!;
        pending = { courseId, lessonId, mode, language, contentVersion: version, ...latest!, expectedRevision: data.bookmarks[lessonId]?.[mode]?.revision || 0,
          expectedLessonRevision: bookmarkLessonRevision(data.bookmarks, lessonId), clientEventId: createClientEventId() };
        dirty = false;
      }
      remember();
      const request = pending;
      lastRequestSucceeded = false;
      inFlight = (async () => {
        try {
          const response = await fetch("/api/study/bookmarks", { method: "POST", keepalive: true, signal: bookmarkSignal(), headers: { ...ownerHeaders, "Content-Type": "application/json" }, body: JSON.stringify(request) });
          if (!active) return;
          if (!response.ok) {
            if ([400, 401, 403, 409].includes(response.status)) {
              const failure = response.status === 403 || response.status === 409
                ? await response.json().catch(() => null) as { error?: string } | null : null;
              if (!active) return;
              if (response.status === 403 && failure?.error === "account_changed" && mounted.current) setAccountChanged(true);
              if (response.status === 403 && failure?.error === "forbidden_origin") {
                originRejected = true;
                if (active && mounted.current) setError(true);
                return;
              }
              blocked = true;
              clearTimeout(cacheTimer);
              cacheTimer = undefined;
              if (response.status === 409 && failure?.error === "content_changed") {
                // Stop this edition's writes until it is opened with a matching
                // server snapshot. Never rebase its position onto different media.
                if (dirty && persistence.read()?.request?.clientEventId === request.clientEventId) remember();
                if (mounted.current) { setError(true); setReloadRequired(true); }
                return;
              }
              pending = undefined;
              dirty = false;
              if (response.status === 401 || response.status === 403 || response.status === 409) persistence.discardRejectedRequest(request);
              else clearRemembered(request);
              if (response.status === 409 && active) {
                // Discard the rejected position. Only new interaction may write after revalidation.
                awaitingInteraction = true;
                needsRefresh = failure?.error === "stale_bookmark";
                latest = undefined;
                if (needsRefresh && await revalidate()) return;
              }
              if (active && mounted.current) setReloadRequired(true);
            }
            throw new Error("bookmark-save");
          }
          const result = await response.json() as { ok: boolean; data: LessonBookmark };
          if (!active) return;
          if (!result.ok || result.data?.clientEventId !== request.clientEventId) throw new Error("bookmark-response");
          lastRequestSucceeded = true;
          const next = { ...snapshot.current!.bookmarks, [lessonId]: { ...snapshot.current!.bookmarks[lessonId], [mode]: result.data } };
          snapshot.current = { ...snapshot.current!, bookmarks: next };
          pending = undefined;
          if (!dirty) clearRemembered(request);
          if (mounted.current) { setBookmarks(next); setError(false); }
        } catch { if (active && mounted.current) setError(true); }
        finally { inFlight = undefined; }
      })();
      return inFlight.then(() => { if (active && retryingExisting && lastRequestSucceeded && !blocked && !pending && dirty) return flush(); });
    };

    let media: HTMLVideoElement | null = null, detachMedia: (() => void) | undefined, applyVideoRestore: () => void = () => {};
    let sampleVideo: (() => void) | undefined;
    let restored = false, restoring = false, restoredVideoTarget: string | null = null;
    let restoreFrame = 0, lastTextScroll: number | undefined;
    let restoredTextAnchor: { element: HTMLElement; top: number } | undefined;
    const textScrollOffset = (reader: HTMLElement) => getComputedStyle(reader).overflowY === "visible" ? window.scrollY : reader.scrollTop;
    const textPositions = (anchorVersion?: 2) => {
      const reader = surface.querySelector<HTMLElement>("[data-text-reader]");
      if (!reader || reader.dataset.bookmarkReady !== "true") return [];
      const result: { element: HTMLElement; position: Position }[] = [];
      reader.querySelectorAll<HTMLElement>("[data-text-point-id]").forEach(point => {
        const id = point.dataset.textPointId || "body";
        const contentId = id === "body" ? null : id;
        if (anchorVersion === 2) {
          const blocks = collectTextAnchorBlocks(point);
          if (blocks.length) {
            blocks.forEach(({ element, index }) => result.push({ element: element as HTMLElement, position: { contentId, ...blockTextAnchor(contentId, index) } }));
          } else {
            // PDFs and legacy points without rich HTML keep one content-level anchor.
            result.push({ element: point, position: { contentId, ...blockTextAnchor(contentId, 0) } });
          }
          return;
        }
        const paragraphs = Array.from(point.querySelectorAll<HTMLElement>(`.la-prose :is(${legacyBlocks})`)).filter(element => !element.querySelector(legacyBlocks));
        (paragraphs.length ? paragraphs : [point]).forEach((element, index) => result.push({ element, position: {
          contentId, paragraphId: `${id}:paragraph:${index}`,
        } }));
      });
      return result;
    };
    const sampleText = (settled = true) => {
      if (!restored || restoring) return;
      const reader = surface.querySelector<HTMLElement>("[data-text-reader]");
      if (!reader) return;
      const scrollOffset = textScrollOffset(reader);
      if (restoredTextAnchor?.element.isConnected && Math.abs(restoredTextAnchor.element.getBoundingClientRect().top - restoredTextAnchor.top) < 2) {
        // Late images/fonts can move scrollY while the browser keeps the restored anchor
        // in the same visible place. That is layout recovery, not a new reading position.
        lastTextScroll = scrollOffset;
        return;
      }
      restoredTextAnchor = undefined;
      if (scrollOffset === lastTextScroll || (!settled && lastTextScroll !== undefined && scrollOffset < lastTextScroll)) return;
      lastTextScroll = scrollOffset;
      const bounds = reader.getBoundingClientRect();
      const header = (document.querySelector<HTMLElement>("[data-learning-header]") ?? document.querySelector<HTMLElement>(".portal-header"))?.getBoundingClientRect();
      const headerTop = Math.max(0, header && header.top <= 0 ? header.bottom : 0);
      const viewportTop = Math.max(readingViewportTop(surface), headerTop);
      const breadcrumb = surface.querySelector<HTMLElement>("[data-lesson-breadcrumb]")?.getBoundingClientRect();
      // Returning to the original navigation should retain the last reading position.
      if (breadcrumb && breadcrumb.bottom > headerTop && breadcrumb.top < innerHeight) return;
      const top = Math.max(viewportTop, bounds.top);
      const bottom = Math.min(innerHeight, bounds.bottom);
      if (bottom <= top) return;
      let fallback: Position | undefined;
      for (const { element, position } of textPositions(2)) {
        const rect = element.getBoundingClientRect();
        if (rect.height <= 0 || rect.bottom <= top || rect.top >= bottom) continue;
        fallback ??= position;
        const line = sampleReadingLine(element, top, bottom);
        if (line) { capture({ ...position, ...line }); return; }
        if (!element.textContent?.trim()) break;
      }
      if (fallback) capture(fallback);
    };
    const scan = () => {
      if (!active) return;
      if (mode === "text") {
        if (restored) return;
        const entries = textPositions(restore?.anchorVersion === 2 ? 2 : undefined);
        if (!entries.length) return;
        restoring = true;
        // Let the reader's initial LP navigation finish before restoring its paragraph.
        cancelAnimationFrame(restoreFrame);
        restoreFrame = requestAnimationFrame(() => { restoreFrame = requestAnimationFrame(() => {
          if (!active) return;
          const target = effectivePolicy === "lp" ? surface.querySelector<HTMLElement>("[data-text-reader]")?.querySelector<HTMLElement>(`[data-text-point-id="${CSS.escape(restore?.contentId || "body")}"]`)
            : entries.find(entry => entry.position.paragraphId === restore?.paragraphId)?.element;
          const reader = surface.querySelector<HTMLElement>("[data-text-reader]");
          if (target && reader) {
            const line = effectivePolicy === "position" ? readingLineRect(target, restore?.textOffset) : undefined;
            const targetTop = (line || target.getBoundingClientRect()).top;
            const gap = line ? -Math.min(restore?.lineOffsetPx ?? 0, Math.max(0, line.height - 1)) : 12;
            if (getComputedStyle(reader).overflowY === "visible") window.scrollBy(0, targetTop - readingViewportTop(surface) - gap);
            else reader.scrollTop += targetTop - reader.getBoundingClientRect().top - gap;
          }
          restored = true;
          // Sticky sidebar limits settle after layout. Ignore that layout
          // adjustment just like the initial programmatic LP/paragraph restoration.
          restoreFrame = requestAnimationFrame(() => {
            if (!active) return;
            if (reader) lastTextScroll = textScrollOffset(reader);
            if (target) restoredTextAnchor = { element: target, top: target.getBoundingClientRect().top };
            restoring = false;
          });
        }); });
        return;
      }
      const next = surface.querySelector<HTMLVideoElement>("video.la-lesson-video");
      if (next === media) { applyVideoRestore(); return; }
      if (media) { sampleVideo?.(); void flush(); detachMedia?.(); }
      media = next;
      applyVideoRestore = () => {};
      if (!media) return;
      const element = media;
      let used = false, timer: ReturnType<typeof setInterval> | undefined;
      const sample = () => {
        if (restoring || element.seeking || !Number.isFinite(element.currentTime) || element.currentTime < 0) return;
        const contentId = element.dataset.bookmarkContentId;
        // An untouched video has no position to save yet.
        if (!used) return;
        if (contentId) capture({ contentId, positionMs: Math.round(element.currentTime * 1000) });
      };
      sampleVideo = sample;
      const interaction = (event: Event) => {
        if (event.target instanceof Element && event.target.closest(".la-controlled-video, [data-reading-outline] button")) {
          used = true;
          deliberateInput(event);
        }
      };
      surface.addEventListener("pointerdown", interaction, true); surface.addEventListener("keydown", interaction, true);
      const stop = () => { clearInterval(timer); timer = undefined; };
      const play = () => { if (!awaitingInteraction) used = true; stop(); timer = setInterval(() => { if (!element.paused && !element.seeking && element.readyState >= 3) { sample(); void flush(); } }, 10_000); };
      const save = () => { sample(); void flush(); };
      const pause = () => { stop(); save(); };
      const seeked = () => { if (restoring || !used) return; save(); };
      const tryRestoreVideo = () => {
        const selectedId = selectedContent.current || element.dataset.bookmarkContentId || null;
        if (restoredVideoTarget || restoreWasCancelled.current || !Number.isFinite(element.duration) || element.duration <= 0) return;
        const mediaId = element.dataset.bookmarkContentId || null;
        if (!restore && effectivePolicy === "start" && !pending && !initialEntryTarget.current && selectedId && mediaId === selectedId) {
          restoredVideoTarget = selectedId;
          restored = true;
          element.currentTime = 0;
          return;
        }
        if (!restore) return;
        const target = restore.contentId;
        const targetContent = contents.find(content => content.id === target && content.active !== false);
        const mediaContent = contents.find(content => content.id === mediaId && content.active !== false);
        const exact = mediaId === target && selectedId === target;
        const matches = Boolean(selectedId === target && (exact && (!contents.length || targetContent?.type === "video")
          || targetContent?.type === "video" && mediaContent?.type === "video" && sameVideoSource(targetContent, mediaContent)));
        if (!matches || restore.positionMs === undefined || !Number.isFinite(restore.positionMs) || restore.positionMs < 0) return;
        restoredVideoTarget = target;
        restored = true;
        restoring = true;
        element.currentTime = Math.min(restore.positionMs / 1000, element.duration);
        latest = { contentId: target, positionMs: Math.round(element.currentTime * 1000) };
        // Once the requested source has actually restored, a paused seek
        // can be captured by the breadcrumb even before a play event.
        used = true;
        requestAnimationFrame(() => { restoring = false; });
      };
      applyVideoRestore = tryRestoreVideo;
      const ready = () => { tryRestoreVideo(); };
      element.addEventListener("loadedmetadata", ready);
      element.addEventListener("playing", play); element.addEventListener("waiting", stop);
      element.addEventListener("pause", pause); element.addEventListener("seeked", seeked);
      element.addEventListener("timeupdate", sample); element.addEventListener("ended", pause);
      if (element.readyState >= 1) ready();
      detachMedia = () => {
        applyVideoRestore = () => {};
        stop(); surface.removeEventListener("pointerdown", interaction, true); surface.removeEventListener("keydown", interaction, true); element.removeEventListener("loadedmetadata", ready); element.removeEventListener("playing", play);
        element.removeEventListener("waiting", stop); element.removeEventListener("pause", pause);
        element.removeEventListener("seeked", seeked); element.removeEventListener("timeupdate", sample); element.removeEventListener("ended", pause);
      };
    };
    const sampleAndFlush = () => {
      if (mode === "text") sampleText();
      else sampleVideo?.();
      return flush();
    };
    flushRef.current = () => sampleAndFlush();
    saveBeforeUnmount.current = () => {
      if (mode !== "text") return;
      if (pending && !inFlight) {
        sampleText();
        if (dirty && !blocked) remember();
        return;
      }
      sampleText();
      void flush();
    };
    const scroll = () => {
      if (mode !== "text" || !restored || restoring) return;
      // Track a newly reached reading position in memory so a quick trip up to
      // the header or breadcrumb still saves where the reader stopped. Text no
      // longer writes on scroll; it saves on leave, mode/Lesson switches,
      // visibility changes, pagehide and the 3-minute fallback below.
      sampleText(false);
    };
    const deliberateInput = (event: Event) => {
      // A temporary refresh failure must not consume the next user action.
      if (!event.isTrusted || (!awaitingInteraction && !(needsRefresh && !refreshing))) return;
      if (mode === "text" && !isReadingInput(event)) return;
      if (mode === "video" && event instanceof KeyboardEvent && ![" ", "Enter", "ArrowLeft", "ArrowRight", "Home", "End", "k"].includes(event.key)) return;
      awaitingInteraction = false;
      if (needsRefresh) void revalidate();
    };
    const visibility = () => { if (document.visibilityState === "hidden") void sampleAndFlush(); };
    const leave = () => { void sampleAndFlush(); };
    const online = () => {
      originRejected = false;
      if (needsRefresh) void revalidate().then(ok => { if (active && ok) void flush(); });
      else void flush();
    };
    const observer = new MutationObserver(scan);
    observer.observe(surface, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-bookmark-ready", "data-bookmark-content-id"] });
    scan(); if (pending || dirty) void flush();
    window.addEventListener("scroll", scroll, true); window.addEventListener("pagehide", leave);
    const textFallback = mode === "text"
      ? setInterval(() => { if (document.visibilityState === "visible") void sampleAndFlush(); }, 180_000)
      : undefined;
    if (mode === "text") {
      window.addEventListener("wheel", deliberateInput, true);
      window.addEventListener("touchmove", deliberateInput, true);
      surface.addEventListener("click", deliberateInput, true);
      window.addEventListener("keydown", deliberateInput, true);
    }
    window.addEventListener("online", online); document.addEventListener("visibilitychange", visibility);
    return () => {
      saveBeforeUnmount.current = () => {};
      // A remount will replay an unacknowledged request. Don't submit it a
      // second time from this effect's cleanup while the new page starts.
      if (pending && !inFlight) {
        if (dirty && !blocked) remember();
      } else void sampleAndFlush();
      active = false; observer.disconnect(); detachMedia?.(); clearInterval(textFallback); clearTimeout(cacheTimer); cancelAnimationFrame(restoreFrame);
      window.removeEventListener("scroll", scroll, true); window.removeEventListener("pagehide", leave);
      window.removeEventListener("wheel", deliberateInput, true);
      window.removeEventListener("touchmove", deliberateInput, true);
      surface.removeEventListener("click", deliberateInput, true);
      window.removeEventListener("keydown", deliberateInput, true);
      window.removeEventListener("online", online); document.removeEventListener("visibilitychange", visibility);
    };
  }, [courseId, lessonId, mode, enabled, ownerId, root, restorePolicy, language, nextScope]);

  const flush = useCallback(() => flushRef.current(), []);
  // An explicit click can target the same id before metadata arrives.
  // Its newer seek must win even when selection identity does not change.
  const cancelRestore = useCallback(() => { restoreWasCancelled.current = true; }, []);
  return { bookmarks, error, reloadRequired, accountChanged, flush, cancelRestore };
}
