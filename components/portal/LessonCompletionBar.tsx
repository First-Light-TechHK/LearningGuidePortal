"use client";

import { expectedUserJsonHeaders } from "@/lib/expectedUser";
import Image from "next/image";
import { useCallback, useEffect, useRef, useState } from "react";
import { LessonCompletedDialog } from "./LessonCompletedDialog";
import { useRouter } from "next/navigation";
import type { AssessmentAvailability } from "@/contracts/lesson-resources";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import styles from "./lesson-completion.module.css";
import { completeLessonOutline } from "@/lib/completeLessonOutline";
import { createClientEventId } from "@/lib/clientEventId";

export function LessonCompletionBar({ onCompleted, locale, courseId, ownerId, lessonId, lessonNumber, lessonTitle, nextLesson, percentage, seconds, initialCompleted, assessmentAvailability, actionOnly = false, visible = true, contentId, endedRequest = 0, nextHref = null, endpoint = "/api/study/events", learningLanguage, beforeComplete }: {
  onCompleted?: () => void;
  actionOnly?: boolean;
  assessmentAvailability?: AssessmentAvailability;
  nextLesson?: { number: string; title: string };
  locale: Locale; courseId: string; ownerId?: string; lessonId: string; lessonNumber: string; lessonTitle?: string; percentage: number; seconds: number; initialCompleted: boolean;
  endpoint?: "/api/study/events" | "/api/study/preview";
  visible?: boolean; contentId?: string; endedRequest?: number;
  nextHref?: string | null;
  learningLanguage?: Locale;
  beforeComplete?: () => Promise<void>;
}) {
  const router = useRouter(), messages = getMessages(locale), copy = messages.videoCompletion;
  const completionLanguage = learningLanguage ?? locale;
  const [completed, setCompleted] = useState(initialCompleted), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const inFlight = useRef(false), saved = useRef(initialCompleted), handledEnd = useRef(0), navigating = useRef(false);
  const dialogAfterSave = useRef(false), navigateAfterSave = useRef(false);
  const nextHrefRef = useRef(nextHref); nextHrefRef.current = nextHref;
  const continueRequest = useRef<string | null>(null), continueLock = useRef(false);
  const [continuationFailed, setContinuationFailed] = useState(false);
  const goNext = useCallback(() => {
    if (navigating.current || !nextHrefRef.current) return;
    navigating.current = true;
    setDialogOpen(false);
    router.push(nextHrefRef.current);
  }, [router]);
  async function continueLesson() {
    if (continueLock.current) return;
    continueLock.current = true; setBusy(true); setError(""); setContinuationFailed(false);
    continueRequest.current ||= createClientEventId();
    try {
      await completeLessonOutline(endpoint, courseId, lessonId, "video", continueRequest.current, completionLanguage, ownerId);
      setDialogOpen(false); router.push(nextHref || `/${locale}/account/my-learning`);
    } catch {
      continueLock.current = false; setDialogOpen(false); setContinuationFailed(true); setError(messages.overviewDesign.previewSaveError);
    } finally { setBusy(false); }
  }
  useEffect(() => {
    if (dialogOpen && document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  }, [dialogOpen]);
  const percent = String(Math.floor(Math.min(100, percentage)));
  const complete = useCallback(async (showDialog = true, navigateAfter = false) => {
    if (inFlight.current) {
      if (navigateAfter) navigateAfterSave.current = true;
      if (showDialog) dialogAfterSave.current = true;
      return;
    }
    if (saved.current || initialCompleted) {
      if (navigateAfter && nextHrefRef.current) goNext();
      else if (showDialog) setDialogOpen(true);
      return;
    }
    inFlight.current = true;
    navigateAfterSave.current = navigateAfter;
    dialogAfterSave.current = showDialog && !navigateAfter;
    setBusy(true); setError("");
    try {
      // Save the current checkpoint before recording completion; a checkpoint
      // failure must not block completion itself.
      await beforeComplete?.().catch(() => undefined);
      const response = await fetch(endpoint, { method: "POST", headers: expectedUserJsonHeaders(ownerId), body: JSON.stringify({ courseId, lessonId, contentLanguage: completionLanguage, ...(contentId ? {contentId,learningMode:"video"} : {}), event: "complete", seconds, clientEventId: `complete_${courseId}_${lessonId}_${completionLanguage}_${contentId || "legacy"}` }) });
      if (!response.ok) throw new Error();
      saved.current = true; onCompleted?.(); setCompleted(true); router.refresh();
      const shouldNavigate = navigateAfterSave.current, shouldDialog = dialogAfterSave.current;
      navigateAfterSave.current = false; dialogAfterSave.current = false;
      if (shouldNavigate && nextHrefRef.current) goNext();
      else if (shouldDialog) setDialogOpen(true);
    } catch {
      navigateAfterSave.current = false; dialogAfterSave.current = false;
      setError(messages.overviewDesign.previewSaveError);
    }
    finally { inFlight.current = false; setBusy(false); }
  }, [onCompleted, completionLanguage, courseId, ownerId, lessonId, contentId, seconds, endpoint, initialCompleted, messages.overviewDesign.previewSaveError, router, beforeComplete, goNext]);
  useEffect(() => {
    if (endedRequest <= handledEnd.current) return;
    handledEnd.current = endedRequest;
    if (nextHref === null) {
      // The last Lesson keeps the existing Complete Course dialog.
      void complete(true);
    } else {
      // Finishing a Lesson advances to the next visible Lesson without a dialog.
      void complete(false, true);
    }
  }, [endedRequest, nextHref, complete]);
  const autoAttempted = useRef(false);
  useEffect(() => {
    if (percentage >= 98 && !autoAttempted.current && !saved.current && !initialCompleted) {
      autoAttempted.current = true;
      void complete(false);
    }
  }, [percentage, initialCompleted, complete]);
  const showBar = visible || completed || initialCompleted;
  return <>{showBar && <section className={`${styles.bar} ${actionOnly ? styles.actionOnly : ""}`} aria-label={copy.label} data-completed={completed || initialCompleted}>
    {completed || initialCompleted ? <span className={styles.completed}><Image src="/portal/lesson-complete/check-filled.svg" width={16} height={16} alt=""/>{messages.learning.completed}</span> : <>
      {!actionOnly && <><span className={styles.percent}>{percent}%</span><span className={styles.divider} aria-hidden="true"/></>}
      <button type="button" className={styles.complete} disabled={busy} onClick={() => void complete()}>{busy ? messages.learning.processing : copy.markComplete}</button>
    </>}
    {error && <p className={styles.error} role="alert">{error}{continuationFailed && <button type="button" disabled={busy} onClick={() => void continueLesson()}>{messages.assessmentRecords.retry}</button>}</p>}
  </section>}{!showBar && error && <div role="alert"><p>{error}</p><button type="button" className={styles.complete} disabled={busy} onClick={() => void complete()}>{busy ? messages.learning.processing : copy.markComplete}</button></div>}{dialogOpen && <LessonCompletedDialog ownerId={ownerId} nextLesson={nextLesson} isLastLesson={nextHref === null} assessmentAvailability={assessmentAvailability} courseId={courseId} lessonId={lessonId} lessonTitle={lessonTitle} locale={locale} learningLanguage={completionLanguage} lessonNumber={lessonNumber} onClose={() => setDialogOpen(false)} onContinue={() => void continueLesson()}/>}</>;
}
