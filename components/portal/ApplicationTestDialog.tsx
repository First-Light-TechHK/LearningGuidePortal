"use client";

import Image from "next/image";
import { normaliseApplicationResponseBand, type ApplicationAssessmentResult } from "@/contracts/application-assessment";
import { AssessmentAnswerInput, AssessmentText } from "./AssessmentAnswerInput";
import { useCallback, useEffect, useRef, useState } from "react";
import { APPLICATION_TEST_ANSWER_LIMIT, type ApplicationTestAttempt, type ApplicationTestEntrySource } from "@/contracts/application-test";
import type { AssessmentFailureReason, AssessmentProgress } from "@/contracts/lesson-assessment";
import type { ApplicationQuestion } from "@/contracts/lesson-resources";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { applicationEvaluationProgress, canSubmitApplicationAnswer, getApplicationTestSample, resolveApplicationAttempt } from "@/services/applicationTestSample";
import { PortalDialog } from "./PortalDialog";
import styles from "./application-test-dialog.module.css";

import { ApplicationReport } from "./ApplicationReport";
import { ApplicationTutor } from "./ApplicationTutor";

export function ApplicationTestDialog({ ownerId, courseId, lessonId, progressReport, reportNotice, onResume, resumeDisabled, resuming, tutorEndpoint, locale, learningLanguage, lessonNumber, lessonTitle, onBack, onDone, onNextLesson, onKnowledgeTest, knowledgeCompleted = false, entrySource = "lesson", initialAnswer = "", initialView = "answer", initialAttempt, onAttemptChange, onSubmitAnswer, onEvaluationComplete, saveMessage, saveFailed, onRetrySave, question, onEvaluateAnswer, initialResult, submissionState, onRevise, onCheckStatus, requestReference, draftConflict, evaluationFailureReason }: { question?: ApplicationQuestion; ownerId?: string; tutorEndpoint?: string; courseId?: string; lessonId?: string;
  progressReport?: AssessmentProgress & {evaluationId:string};
  reportNotice?: string; onResume?: () => void; resumeDisabled?: boolean; resuming?: boolean;
  evaluationFailureReason?: AssessmentFailureReason;
  submissionState?: "pending" | "failed" | "unknown"; onRevise?: (answer: string) => void;
  onCheckStatus?: () => void;
  requestReference?: string;
  draftConflict?: { serverAnswer: string; pending: boolean; onRefresh: () => void; onKeepLocal: () => void; onUseSaved: () => void };
  onEvaluateAnswer?: (answer: string) => Promise<ApplicationAssessmentResult | null>; initialResult?: ApplicationAssessmentResult;
  locale: Locale; learningLanguage?: Locale; lessonNumber: string; lessonTitle?: string; onBack: () => void; onDone: () => void;
  onNextLesson?: () => void; onKnowledgeTest?: () => void; knowledgeCompleted?: boolean;
  entrySource?: ApplicationTestEntrySource;
  initialAnswer?: string; initialView?: "answer" | "result"; initialAttempt?: ApplicationTestAttempt;
  onAttemptChange?: (attempt: ApplicationTestAttempt) => void;
  onSubmitAnswer?: (answer: string) => Promise<void>; onEvaluationComplete?: (answer: string) => Promise<void>; saveMessage?: string; saveFailed?: boolean; onRetrySave?: () => void;
}) {
  const copy = getMessages(locale).applicationTest, common = getMessages(locale).knowledgeTest;
  const sample = question ? { ...question, strengths: "", improvement: "" } : getApplicationTestSample(learningLanguage ?? locale);
  const [attempt, setAttempt] = useState<ApplicationTestAttempt>(() => {
    const initial = initialAttempt || { answer: initialAnswer, phase: initialView, startedAt: null };
    return onEvaluateAnswer || onEvaluationComplete ? initial : resolveApplicationAttempt(initial, Date.now());
  });
  const [evaluation, setEvaluation] = useState(initialResult);
  const { assessmentFlow: flow, assessmentRecords: records, learning } = getMessages(locale);
  const [confirmation,setConfirmation]=useState<"submit"|"clear"|null>(null);
  const [showSavedDraft, setShowSavedDraft] = useState(false);
  const cancelButton=useRef<HTMLButtonElement>(null);
  useEffect(()=>{if(confirmation)cancelButton.current?.focus();},[confirmation]);
  useEffect(()=>{if(initialResult){setEvaluation(initialResult);setAttempt(current=>({...current,answer:initialResult.yourAnswer,phase:"result"}));}},[initialResult]);
  const assessmentCopy = getMessages(locale).applicationAssessment;
  const [progress, setProgress] = useState(0);
  const [submitting, setSubmitting] = useState(false), [submitError, setSubmitError] = useState("");
  const title = useRef<HTMLHeadingElement>(null);
  const submitLock = useRef(false), finishLock = useRef(false), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const answer=attempt.answer;
  const phase=progressReport || initialResult ? "result" : attempt.phase;
  const currentResult=initialResult??evaluation;
  const reference=progressReport ? progressReport.referenceAnswer : currentResult?.referenceAnswer;
  const chatId=!progressReport && reference?.status==="available" ? currentResult?.evaluationId : undefined;
  const finish = useCallback(async () => {
    if (finishLock.current) return;
    finishLock.current = true; setSubmitError("");
    try {
      await onEvaluationComplete?.(answer);
      if (mounted.current) setAttempt(current => ({ ...current, phase: "result" }));
    } catch { if (mounted.current) setSubmitError(getMessages(locale).assessmentRecords.saveError); }
  }, [answer, locale, onEvaluationComplete]);
  useEffect(() => { title.current?.focus(); }, [phase]);
  useEffect(() => {
    // Only the non-persisted sample mirrors every phase. Restoring a record is never an edit.
    if (!onEvaluateAnswer) onAttemptChange?.(attempt);
  }, [attempt, onAttemptChange, onEvaluateAnswer]);
  function editAnswer(value: string) {
    const next = { ...attempt, answer: value };
    setSubmitError("");
    setAttempt(next);
    if (onEvaluateAnswer) onAttemptChange?.(next);
  }
  useEffect(() => {
    if (onEvaluateAnswer || phase !== "evaluating" || attempt.startedAt === null) return;
    const tick = () => {
      const now = Date.now();
      setProgress(applicationEvaluationProgress(now - attempt.startedAt!));
      if (applicationEvaluationProgress(now - attempt.startedAt!) >= 100) void finish();
    };
    tick();
    const interval = window.setInterval(tick, 30);
    return () => window.clearInterval(interval);
  }, [phase, attempt.startedAt, finish, onEvaluateAnswer]);
  async function submit() {
    if (phase !== "answer" || submitLock.current || !canSubmitApplicationAnswer(answer)) return;
    submitLock.current = true; setSubmitting(true); setSubmitError("");
    try {
      if (onEvaluateAnswer) {
        const result = await onEvaluateAnswer(answer);
        if (mounted.current && result) { setEvaluation(result); setAttempt(current => ({ ...current, phase: "result" })); }
        return;
      }
      await onSubmitAnswer?.(answer);
      if (!mounted.current) return;
      finishLock.current = false; setProgress(0);
      setAttempt(current => ({ ...current, phase: "evaluating", startedAt: Date.now() }));
    } catch (error) { if (mounted.current) { submitLock.current = false; setSubmitError(error instanceof Error ? error.message : flow.submissionError); } }
    finally { submitLock.current = false; if (mounted.current) setSubmitting(false); }
  }
  function beginRevision(nextAnswer: string) {
    onRevise?.(nextAnswer);
    setEvaluation(undefined);
    setAttempt({ answer: nextAnswer, phase: "answer", startedAt: null });
    setProgress(0);
    setSubmitError("");
    submitLock.current = false;
    finishLock.current = false;
  }
  const evaluationFailed = !submitting && submissionState === "failed";
  const statusUnknown = !submitting && submissionState === "unknown";
  const pendingEvaluation = submissionState === "pending";
  const busy = phase === "evaluating" || submitting || pendingEvaluation;
  const overLimit = answer.length > APPLICATION_TEST_ANSWER_LIMIT;
  const formatCount = new Intl.NumberFormat(locale);
  const limit = formatCount.format(APPLICATION_TEST_ANSWER_LIMIT);
  const savedFailureMessage = typeof evaluationFailureReason === "string" && Object.hasOwn(flow.evaluationFailures, evaluationFailureReason)
    ? flow.evaluationFailures[evaluationFailureReason] : flow.evaluationError;
  const error = overLimit && !busy ? flow.shortenAnswer.replace("{limit}", limit)
    : evaluationFailed ? submitError || savedFailureMessage : submitError || (saveFailed ? flow.draftError : "");
  const noticeMessage = draftConflict ? flow.draftConflict
    : statusUnknown ? flow.submissionUnknown
    : pendingEvaluation || (phase === "evaluating" && !submitError) ? copy.evaluating
    : submitting ? flow.submitting
    : error;
  const tone = draftConflict || statusUnknown ? "warning" : (!busy || (phase === "evaluating" && submitError)) && error ? "error" : "neutral";
  const showRequest = requestReference && !busy && !draftConflict && (evaluationFailed || statusUnknown || submitError);
  const footerStatus = evaluationFailed || pendingEvaluation ? flow.answerSubmitted
    : busy || statusUnknown || draftConflict || saveFailed || overLimit ? ""
    : saveMessage === records.saved ? flow.draftSaved
    : saveMessage === records.saving ? flow.draftSaving
    : saveMessage === flow.dirty ? flow.dirty : "";
  const saved = !statusUnknown && !draftConflict && (evaluationFailed || pendingEvaluation || (!busy && !saveFailed && saveMessage === records.saved));
  const count = flow.characterCount.replace("{count}", formatCount.format(answer.length)).replace("{limit}", limit);
  const next = onNextLesson || onDone;
  const fromOverview = entrySource === "overview";
  return <>
  <PortalDialog className={`${styles.dialog} ${fromOverview ? styles.overview : ""}`} labelledBy="application-test-title" onClose={onBack}>
    {confirmation && <PortalDialog labelledBy="assessment-confirm-title" describedBy="assessment-confirm-text" onClose={()=>setConfirmation(null)}>
      <h2 id="assessment-confirm-title">{confirmation==="submit"?flow.confirmTitle:flow.clearTitle}</h2>
      <p id="assessment-confirm-text">{confirmation==="submit"?flow.confirmText:flow.clearText}</p>
      <footer><button ref={cancelButton} type="button" onClick={()=>setConfirmation(null)}>{flow.cancel}</button><button type="button" onClick={()=>{const action=confirmation;setConfirmation(null);if (action === "submit") void submit(); else if (evaluationFailed) beginRevision(""); else editAnswer("");}}>{confirmation==="submit"?flow.confirm:flow.clearConfirm}</button></footer>
    </PortalDialog>}
    <header className={styles.header}>
      <div className={styles.headerSide}><button type="button" className={styles.back} onClick={onBack}><Image src="/portal/application-test/back-v2.svg" width={18} height={18} alt=""/>{phase === "result" ? (fromOverview ? copy.back : copy.resultBack) : common.exit}</button></div>
      <div className={styles.heading}><h2 ref={title} id="application-test-title" tabIndex={-1}>{copy.title}</h2><p>{common.lesson.replace("{number}", String(Number(lessonNumber) || lessonNumber))}{lessonTitle ? ` · ${lessonTitle}` : ""}</p></div>
      <div className={styles.headerSide}/>
    </header>
    <div className={styles.body}>
      <div className={styles.columns}>
        <section className={styles.question} aria-labelledby="application-question-title">
          <span className={styles.aiTag}>{copy.aiTutor}</span><h3 id="application-question-title">{common.question}</h3>
          <div className={styles.questionScroll} tabIndex={0}>{sample.paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)}</div>
        </section>
        <div className={styles.right}>
          {phase === "result" ? <>
            <div className={styles.resultScroll} tabIndex={0} aria-label={copy.feedback}>
              {!onEvaluateAnswer && !question && <section className={styles.feedback}><h3>{copy.feedback}</h3><strong>{copy.strongResponse}</strong>
                <div className={styles.strengths}><h4>{copy.strengths}</h4><p>{sample.strengths}</p></div>
                <div className={styles.improvement}><h4>{copy.improvement}</h4><p>{sample.improvement}</p></div>
              </section>}
              {progressReport ? <ApplicationReport progress={progressReport} answer={answer} locale={locale} notice={reportNotice}/> : onEvaluateAnswer ? currentResult ? currentResult.feedback.dimensions?.length ?
                <ApplicationReport evaluation={currentResult} locale={locale}/> : <section className={styles.feedback}>
                <h3>{copy.feedback}</h3><strong>{assessmentCopy[normaliseApplicationResponseBand(currentResult.feedback.overallBand)]}</strong>
                {currentResult.feedback.needsReview && <p role="status">{currentResult.feedback.reviewReason || assessmentCopy.needsReview}</p>}
                <div className={styles.strengths}><h4>{copy.strengths}</h4>{currentResult.feedback.whatYouDidWell.length ? currentResult.feedback.whatYouDidWell.map((text,index)=><AssessmentText key={index} text={text} locale={locale}/>) : <p>{assessmentCopy.noStrengths}</p>}</div>
                <div className={styles.improvement}><h4>{copy.improvement}</h4>{currentResult.feedback.areasToImprove.length ? currentResult.feedback.areasToImprove.map((text,index)=><AssessmentText key={index} text={text} locale={locale}/>) : <p>{assessmentCopy.noImprovements}</p>}</div>
              </section> : <p role="status">{assessmentCopy.legacy}</p> : question && <p role="status">{getMessages(locale).assessmentRecords.submitted}</p>}
              {!progressReport && !currentResult?.feedback.dimensions?.length && <section className={styles.response}><h3>{copy.yourAnswer}</h3><AssessmentText text={answer} locale={locale}/></section>}
              {tutorEndpoint && chatId && <ApplicationTutor ownerId={ownerId} courseId={courseId} lessonId={lessonId} key={chatId} evaluationId={chatId} endpoint={tutorEndpoint} locale={locale}/>}
              <section className={styles.reference}><details key={progressReport?.evaluationId??currentResult?.evaluationId} open={!onEvaluateAnswer || undefined}><summary>{common.reference}</summary>{onEvaluateAnswer ? reference?.status === "available" ? <AssessmentText text={reference.contentMarkdown} locale={locale}/> : <p>{progressReport && !reference && progressReport.stage!=="unavailable"?assessmentCopy.report.waiting:assessmentCopy.referenceUnavailable}</p> : sample.reference.map((paragraph,index)=><AssessmentText key={index} text={paragraph} locale={locale}/>)}</details></section>
            </div>
            <footer className={styles.resultFooter}>
              {progressReport && statusUnknown && <button type="button" className={styles.secondary} onClick={onCheckStatus}>{flow.checkStatus}</button>}
              {progressReport && !statusUnknown && onResume && <button type="button" className={styles.secondary} disabled={resumeDisabled} onClick={onResume}>{flow.retryEvaluation}</button>}
              {!fromOverview && <button type="button" className={styles.secondary} disabled={resuming || statusUnknown} onClick={() => beginRevision(answer)}>{flow.revise}</button>}
              {fromOverview ? <button type="button" className={styles.primary} disabled={resuming || statusUnknown} onClick={() => beginRevision(answer)}>{copy.retake}</button> : !knowledgeCompleted && onKnowledgeTest ? <><button type="button" className={styles.secondary} onClick={next}>{onNextLesson ? copy.nextLesson : common.done}</button><button type="button" className={styles.primary} onClick={onKnowledgeTest}>{copy.tryKnowledge}</button></>
                : <button type="button" className={styles.primary} onClick={next}>{onNextLesson ? copy.nextLesson : common.done}</button>}
            </footer>
          </> : <>
            <label className={styles.label} htmlFor="application-answer">{copy.yourAnswer}</label>
            <AssessmentAnswerInput
              className={styles.inputBox}
              id="application-answer"
              locale={locale}
              placeholder={copy.placeholder}
              value={answer}
              maxLength={Math.max(APPLICATION_TEST_ANSWER_LIMIT, answer.length)}
              readOnly={busy || statusUnknown || evaluationFailed}
              onChange={editAnswer}
              footer={<div className={styles.editorFooter}>
                <span className={styles.characterCount}>{count}</span>
              </div>}
            />
            {(noticeMessage || showRequest) && <div className={styles.notice} data-tone={tone}>
              {noticeMessage && <p role={tone === "error" || draftConflict ? "alert" : "status"}>{noticeMessage}
                {saveFailed && !busy && !evaluationFailed && !statusUnknown && !draftConflict && onRetrySave && <button className={styles.inlineAction} type="button" onClick={onRetrySave}>{flow.retrySave}</button>}
              </p>}
              {showRequest && <p className={styles.requestReference}>{flow.requestReference} <code>{requestReference}</code></p>}
              {draftConflict && <button className={styles.previewAction} type="button" aria-haspopup="dialog" onClick={() => setShowSavedDraft(true)}>{flow.showSavedDraft}</button>}
            </div>}
            {phase === "answer" ? <footer className={styles.actions}>
              {footerStatus && <span className={styles.persistenceStatus} data-saved={saved} role="status">{footerStatus}</span>}
              <div className={styles.actionButtons}>
                {draftConflict ? <>
                  <button type="button" className={styles.secondary} onClick={() => { setSubmitError(""); draftConflict.onUseSaved(); }}>{flow.useSavedDraft}</button>
                  {draftConflict.pending
                    ? <button type="button" className={styles.primary} onClick={draftConflict.onRefresh}>{flow.checkStatus}</button>
                    : <button type="button" className={styles.primary} onClick={() => { setSubmitError(""); draftConflict.onKeepLocal(); }}>{flow.keepLocalDraft}</button>}
                </> : statusUnknown ? (
                  <button type="button" className={styles.primary} onClick={onCheckStatus}>{flow.checkStatus}</button>
                ) : <>
                  {evaluationFailed && <button type="button" className={styles.secondary} onClick={() => beginRevision(answer)}>{flow.revise}</button>}
                  <button type="button" className={styles.secondary} disabled={busy || !answer} onClick={() => setConfirmation("clear")}>{flow.clear}</button>
                  {!evaluationFailed && <button type="button" className={styles.primary} disabled={busy || !canSubmitApplicationAnswer(answer)} onClick={() => setConfirmation("submit")}>
                    {copy.submit}
                  </button>}
                </>}
              </div>
            </footer> : <div className={styles.evaluation}>
              <div className={styles.progress} role="progressbar" aria-label={copy.evaluating} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress)}><div style={{ width: `${progress}%` }}/></div>
              {submitError && <button type="button" className={styles.secondary} onClick={() => { finishLock.current = false; void finish(); }}>{flow.retrySave}</button>}
              <p>{copy.evaluationNote}</p>
            </div>}
          </>}
        </div>
      </div>
    </div>
  </PortalDialog>
    {showSavedDraft && draftConflict && <PortalDialog className={styles.draftPreview} portal labelledBy="saved-draft-title" onClose={() => setShowSavedDraft(false)}>
      <h2 id="saved-draft-title" className={styles.draftPreviewTitle}>{flow.savedDraftTitle}</h2>
      <div className={styles.draftPreviewBody} role="region" aria-labelledby="saved-draft-title" tabIndex={0}>
        <AssessmentText text={draftConflict.serverAnswer || flow.emptyDraft} locale={locale}/>
      </div>
      <footer className={styles.draftPreviewFooter}>
        <button type="button" onClick={() => setShowSavedDraft(false)}>{learning.close}</button>
      </footer>
    </PortalDialog>}
  </>;
}
