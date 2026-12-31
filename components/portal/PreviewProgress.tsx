"use client";

import { expectedUserJsonHeaders } from "@/lib/expectedUser";
import { useEffect, useRef, useState } from "react";
import type { CourseLearningMode } from "@/contracts/course-learning-mode";
import { useRouter } from "next/navigation";

export function PreviewProgress({ courseId, ownerId, lessonId, contentId, learningMode, contentLanguage, seconds, initialCompleted, copy, canComplete = true, enabled = true, showError = true, endpoint = "/api/study/preview" }: {
  courseId: string; ownerId?: string; lessonId: string; seconds: number; initialCompleted: boolean;
  contentId?: string | null; learningMode?: CourseLearningMode;
  contentLanguage?: "en-GB" | "zh-CN";
  copy: { completeLesson: string; completed: string; saveError: string };
  canComplete?: boolean;
  enabled?: boolean;
  showError?: boolean;
  endpoint?: "/api/study/preview" | "/api/study/events";
}) {
  const router = useRouter();
  const [completed, setCompleted] = useState(initialCompleted);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const openRequest = useRef<{ key: string; id: string } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const key = `${ownerId ?? ""}:${courseId}:${lessonId}:${contentLanguage || ""}:${learningMode || ""}:${contentId || ""}`;
    if (openRequest.current?.key !== key) openRequest.current = { key, id: learningMode ? `open_${Array.from(crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16)).join("_")}` : `open_${courseId}_${lessonId}` };
    void fetch(endpoint, { method: "POST", keepalive: true, headers: expectedUserJsonHeaders(ownerId), body: JSON.stringify({ courseId, lessonId, ...(contentLanguage ? {contentLanguage} : {}), ...(learningMode ? {contentId:contentId || null,learningMode} : {}), event: "open", seconds:0, clientEventId:openRequest.current.id }) })
      .catch(() => undefined);
  }, [courseId, ownerId, lessonId, contentId, learningMode, contentLanguage, endpoint, enabled]);


  async function complete() {
    setBusy(true); setError("");
    try {
      const response = await fetch(endpoint, { method: "POST", headers: expectedUserJsonHeaders(ownerId), body: JSON.stringify({ courseId, lessonId, ...(contentLanguage ? {contentLanguage} : {}), ...(learningMode ? {contentId:contentId || null,learningMode} : {}), event: "complete", seconds, clientEventId:`complete_${courseId}_${lessonId}_${contentLanguage || "legacy"}_${contentId || "legacy"}` }) });
      if (!response.ok) throw new Error(copy.saveError);
      setCompleted(true); router.refresh();
    } catch { setError(copy.saveError); }
    finally { setBusy(false); }
  }
  // Video progress is background-only regardless of the caller's display defaults.
  if (learningMode === "video" || (!canComplete && !showError)) return null;
  return <div className="preview-progress">{canComplete && <button type="button" className="portal-button portal-button-primary" disabled={completed || busy} onClick={complete}>{completed ? copy.completed : copy.completeLesson}</button>}{showError && error ? <p role="alert" className="portal-form-error">{error}</p> : null}</div>;
}
