"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ApplicationAssessmentResult } from "@/contracts/application-assessment";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { createClientEventId } from "@/lib/clientEventId";
import { APPLICATION_EVALUATION_LEASE_MS, type AssessmentAttempt, type AssessmentFailureReason, type AssessmentKind, type SavedAssessment } from "@/contracts/lesson-assessment";
import { APPLICATION_TEST_ANSWER_LIMIT, APPLICATION_TEST_LEGACY_EVALUATION_LIMIT, type ApplicationTestAttempt, type ApplicationTestEntrySource } from "@/contracts/application-test";
import { KnowledgeTestDialog } from "./KnowledgeTestDialog";
import { ApplicationTestDialog } from "./ApplicationTestDialog";
import { PortalDialog } from "./PortalDialog";
import type { LessonAssessments } from "@/contracts/lesson-resources";

export function PersistedAssessmentDialog({ locale, courseId, lessonId, lessonNumber, lessonTitle, kind, onExit, onApplicationTest, onKnowledgeTest, knowledgeCompleted = false, onNextLesson, entrySource = "overview" }: {
  locale: Locale; courseId: string; lessonId: string; lessonNumber: string; lessonTitle?: string; kind: AssessmentKind;
  onExit: () => void; onApplicationTest?: () => void; onKnowledgeTest?: () => void; knowledgeCompleted?: boolean; onNextLesson?: () => void; entrySource?: ApplicationTestEntrySource;
}) {
  const flow = getMessages(locale).assessmentFlow;
  const copy = {...getMessages(locale).assessmentRecords,saveError:flow.draftError};
  const submitting = useRef(false);
  const endpoint = `/api/courses/${encodeURIComponent(courseId)}/lessons/${encodeURIComponent(lessonId)}/assessments/${kind}`;
  const [loaded, setLoaded] = useState(false), [record, setRecord] = useState<SavedAssessment | null>(null);
  const recordRef=useRef(record);recordRef.current=record;
  const [definition, setDefinition] = useState<LessonAssessments>();
  const [message, setMessage] = useState(copy.loading), [failed, setFailed] = useState(false);
  const [hasKnowledgeCompleted, setKnowledgeCompleted] = useState(knowledgeCompleted);
  const version = useRef(0), pending = useRef<AssessmentAttempt | null>(null), last = useRef("");
  const running = useRef<Promise<boolean> | null>(null), timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryBody = useRef<{ clientEventId: string; expectedVersion: number; attempt: AssessmentAttempt } | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [requestReference, setRequestReference] = useState<string>();
  const [draftConflict, setDraftConflict] = useState<{ server: SavedAssessment | null }>();
  const [draftReload, setDraftReload] = useState(0);
  const conflictDetected = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const readRecord = useCallback(async () => {
    const response = await fetch(endpoint, { cache: "no-store", headers: { "x-learning-content-language": locale } });
    const body = await response.json() as { ok?: boolean; data?: SavedAssessment | null; definition?: LessonAssessments };
    if (!response.ok || !body.ok) throw new Error();
    return { data: body.data ?? null, definition: body.definition };
  }, [endpoint, locale]);
  const acceptRecord = useCallback((data: SavedAssessment | null) => {
    const incomingVersion = data?.version ?? 0;
    if (incomingVersion < version.current) return false;
    version.current = incomingVersion;
    last.current = data ? JSON.stringify(data.evaluation?.status === "pending" ? { ...data.attempt, phase: "answer" } : data.attempt) : "";
    setRecord(data);
    setMessage(data ? copy.saved : flow.clean);
    return true;
  }, [copy.saved, flow.clean]);
  const load = useCallback(async () => {
    setFailed(false);
    setMessage(copy.loading);
    try {
      const { data, definition } = await readRecord();
      if (!mounted.current) return;
      acceptRecord(data);
      setDefinition(definition);
      setLoaded(true);
    } catch {
      if (mounted.current) { setFailed(true); setMessage(copy.loadError); }
    }
  }, [acceptRecord, copy.loading, copy.loadError, readRecord]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (kind !== "application" || knowledgeCompleted) return;
    const controller = new AbortController();
    void fetch(endpoint.replace(/application$/, "knowledge"), { cache: "no-store", signal: controller.signal, headers: { "x-learning-content-language": locale } })
      .then(async response => {
        if (!response.ok) return;
        const { data } = await response.json();
        if (!controller.signal.aborted) setKnowledgeCompleted(Boolean(data?.completedAt || data?.latestResult));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [endpoint, kind, knowledgeCompleted, locale]);

  const readStatus = useCallback(async () => {
    try {
      const { data } = await readRecord();
      if (mounted.current && acceptRecord(data)) setUncertain(false);
      return data;
    } catch {
      if (mounted.current) setUncertain(true);
      return undefined;
    }
  }, [acceptRecord, readRecord]);
  useEffect(() => {
    if (record?.evaluation?.status !== "pending" && !uncertain) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await readStatus();
      if (active) timer = setTimeout(() => void poll(), 2000);
    };
    timer = setTimeout(() => void poll(), 2000);
    return () => { active = false; clearTimeout(timer); };
  }, [record?.evaluation?.status, uncertain, readStatus]);

  const readDraftConflict = useCallback(async () => {
    conflictDetected.current = true;
    try {
      const { data } = await readRecord();
      if (mounted.current) setDraftConflict({ server: data });
    } catch {
      if (mounted.current) setMessage(copy.conflict);
    }
  }, [copy.conflict, readRecord]);
  const flush = useCallback((): Promise<boolean> => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (submitting.current || draftConflict) return Promise.resolve(false);
    if (conflictDetected.current) return readDraftConflict().then(() => false);
    if (running.current) return running.current;
    running.current = (async () => {
      while (retryBody.current || pending.current) {
        const attempt = retryBody.current?.attempt || pending.current!;
        if (!retryBody.current) {
          pending.current = null;
          if (JSON.stringify(attempt) === last.current) continue;
        }
        const body = retryBody.current || { clientEventId: createClientEventId(), expectedVersion: version.current, attempt };
        retryBody.current = body;
        if (mounted.current) { setFailed(false); setMessage(copy.saving); }
        try {
          const response = await fetch(endpoint, { method: "PUT", headers: { "Content-Type": "application/json", "x-learning-content-language": locale }, body: JSON.stringify(body), keepalive: true });
          const result = await response.json();
          if (response.status === 409 && kind === "application") {
            if (mounted.current) { setFailed(true); setMessage(copy.conflict); }
            await readDraftConflict();
            return false;
          }
          if (!response.ok || !result.ok) throw new Error(response.status === 409 ? copy.conflict : copy.saveError);
          version.current = result.data.version; last.current = JSON.stringify(attempt); retryBody.current = null;
          if (mounted.current) {setFailed(false);setMessage(pending.current ? flow.dirty : copy.saved);}
        } catch (error) {
          if (mounted.current) { setFailed(true); setMessage(error instanceof Error && error.message === copy.conflict ? copy.conflict : copy.saveError); }
          return false;
        }
      }
      return true;
    })().finally(() => { running.current = null; });
    return running.current;
  }, [endpoint, copy.saving, copy.saved, copy.conflict, copy.saveError, flow.dirty, draftConflict, kind, locale, readDraftConflict]);
  const update = useCallback((attempt: AssessmentAttempt, force = false) => {
    if (attempt.kind === "application" && attempt.answer.length > APPLICATION_TEST_ANSWER_LIMIT) return;
    if (!force && JSON.stringify(attempt) === last.current && !pending.current) return;
    if (!force && !last.current && !pending.current && attempt.kind === "application" && !attempt.answer) {last.current=JSON.stringify(attempt);return;}
    pending.current = attempt;
    if (mounted.current) {setFailed(false);setMessage(flow.dirty);}
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { void flush(); }, 3000);
  }, [flow.dirty, flush]);
  useEffect(() => {
    const save = () => { void flush(); };
    const hidden = () => { if (document.visibilityState === "hidden") save(); };
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", hidden);
    return () => { window.removeEventListener("pagehide", save); document.removeEventListener("visibilitychange", hidden); save(); };
  }, [flush]);
  const updateApplication = useCallback((attempt: ApplicationTestAttempt) => update({ kind: "application", answer: attempt.answer, phase: attempt.phase === "result" ? "submitted" : attempt.phase }), [update]);
  const evaluationEvent = useRef<{answer: string; id: string} | null>(null);
  const resolveDraftConflict = (keepLocal: boolean) => {
    if (!draftConflict) return;
    const local = pending.current ?? retryBody.current?.attempt;
    const server = draftConflict.server;
    retryBody.current = null;
    pending.current = null;
    conflictDetected.current = false;
    acceptRecord(server);
    setDraftConflict(undefined);
    setFailed(false);
    if (keepLocal && local) {
      setRecord(server ? { ...server, attempt: local, evaluation: undefined } : null);
      evaluationEvent.current = null;
      update(local);
    }
    else setDraftReload(value => value + 1);
  };

  const evaluate = useCallback(async (answer: string): Promise<ApplicationAssessmentResult | null> => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (submitting.current || conflictDetected.current) throw new Error(copy.conflict);
    submitting.current = true;
    try {
      if (running.current) await running.current;
      if (conflictDetected.current) throw new Error(copy.conflict);
      if (retryBody.current) {
        const state = await readStatus();
        if (state === undefined) return null;
        retryBody.current = null;
      }
      const current = recordRef.current;
      setFailed(false);
      setRequestReference(undefined);
      setMessage(flow.submitting);
      if (!evaluationEvent.current || evaluationEvent.current.answer !== answer) {
        const sameAnswer = current?.attempt.kind === "application" && current.attempt.answer === answer;
        const previous = sameAnswer && current?.evaluation?.status !== "done" ? current?.evaluation : undefined;
        evaluationEvent.current = { answer, id: previous?.eventId ?? createClientEventId() };
      }
      const eventId = evaluationEvent.current.id;
      const evaluationLocale = current?.evaluation?.eventId === eventId ? current.evaluation.locale ?? locale : locale;
      let response: Response | undefined;
      let body: { ok?: boolean; code?: string; reason?: AssessmentFailureReason; data?: SavedAssessment; requestId?: string; showRequestReference?: boolean } | undefined;
      try {
        response = await fetch(`${endpoint}/evaluate`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientEventId: eventId, expectedVersion: version.current, attempt: { kind: "application", answer, phase: "answer" }, locale: evaluationLocale }),
        });
        body = await response.json();
      } catch {
        // A dropped response can still correspond to a saved evaluation.
      }
      if (response?.ok && body?.ok && body.data?.evaluation?.result) {
        pending.current = null;
        if (mounted.current) acceptRecord(body.data);
        evaluationEvent.current = null;
        return body.data.evaluation.result;
      }
      if (mounted.current && body?.showRequestReference === true && typeof body.requestId === "string") setRequestReference(body.requestId);
      const state = await readStatus();
      if (response?.status === 422 && body?.code === "ASSESSMENT_EVALUATION_LIMIT") {
        evaluationEvent.current = null;
        if (state?.attempt.kind === "application" && state.attempt.answer === answer) pending.current = null;
        throw new Error(flow.legacyEvaluationLimit.replace("{limit}", APPLICATION_TEST_LEGACY_EVALUATION_LIMIT.toLocaleString(locale)));
      }
      if (state === undefined) return null;
      const reason = body?.reason ?? (state?.evaluation?.eventId === eventId ? state.evaluation.failureReason : undefined);
      const failureMessage = typeof reason === "string" && Object.hasOwn(flow.evaluationFailures, reason) ? flow.evaluationFailures[reason] : undefined;
      if (state?.evaluation?.eventId === eventId) {
        pending.current = null;
        if (state.evaluation.result) {
          evaluationEvent.current = null;
          return state.evaluation.result;
        }
        if (state.evaluation.status === "pending" && Date.now() - Date.parse(state.evaluation.startedAt) < APPLICATION_EVALUATION_LEASE_MS) return null;
        throw new Error(failureMessage ?? flow.evaluationError);
      }
      if (response?.status === 409) {
        pending.current = { kind: "application", answer, phase: "answer" };
        conflictDetected.current = true;
        setDraftConflict({ server: state });
        throw new Error(copy.conflict);
      }
      if (state?.attempt?.kind !== "application" || state.attempt.answer !== answer) setMessage(flow.dirty);
      throw new Error(failureMessage ?? flow.submissionError);
    } finally {
      submitting.current = false;
    }
  }, [acceptRecord, copy.conflict, endpoint, flow, locale, readStatus]);
  const leave = async (action = onExit) => { if (submitting.current || record?.evaluation?.status === "pending" || uncertain || await flush()) action(); };
  const persistence = { saveMessage: message, saveFailed: failed, onRetrySave: () => { void flush(); } };
  if (!loaded) return <PortalDialog labelledBy="assessment-loading" onClose={onExit}><h2 id="assessment-loading">{copy.loading}</h2>{failed ? <p role="alert">{message}</p> : <div role="status" aria-label={copy.loading}><span aria-hidden="true" className="portal-dialog-spinner"/></div>}<footer>{failed && <button onClick={() => void load()}>{copy.retry}</button>}<button onClick={onExit}>{getMessages(locale).learning.close}</button></footer></PortalDialog>;
  if (kind === "knowledge") return <KnowledgeTestDialog questions={definition?.knowledge} locale={locale} lessonNumber={lessonNumber} lessonTitle={lessonTitle} entrySource={entrySource}
    initialAttempt={record?.attempt.kind === "knowledge" ? { ...record.attempt, phase: record.completedAt ? "result" : record.attempt.phase } : undefined} onAttemptChange={update} {...persistence}
    onExit={() => void leave()} onApplicationTest={onApplicationTest ? () => void leave(onApplicationTest) : undefined} onNextLesson={onNextLesson ? () => void leave(onNextLesson) : undefined}/>;
  const application = record?.attempt.kind === "application" ? record.attempt : null;
  const conflictingEvaluation = draftConflict?.server?.evaluation;
  const conflictPending = conflictingEvaluation?.status === "pending" && Date.now() - Date.parse(conflictingEvaluation.startedAt) < APPLICATION_EVALUATION_LEASE_MS;
  const boundQuestion = record?.evaluation?.questionParagraphs;
  const question = boundQuestion ? { id: definition?.application?.id ?? lessonId, paragraphs: boundQuestion, reference: [] } : definition?.application ?? undefined;
  const evaluation = record?.evaluation;
  const evaluationStatus = evaluation?.status;
  const evaluationExpired = evaluation?.status === "pending" && !(Date.now() - Date.parse(evaluation.startedAt) < APPLICATION_EVALUATION_LEASE_MS);
  return <ApplicationTestDialog key={draftReload} question={question} locale={locale} lessonNumber={lessonNumber} lessonTitle={lessonTitle} entrySource={entrySource} knowledgeCompleted={hasKnowledgeCompleted}
    initialAttempt={application ? { answer: application.answer, phase: application.phase === "submitted" ? "result" : "answer", startedAt: record?.evaluationStartedAt ? Date.parse(record.evaluationStartedAt) : null } : undefined}
    onAttemptChange={updateApplication}
    onEvaluateAnswer={evaluate} requestReference={requestReference} onCheckStatus={() => { void readStatus(); }}
    evaluationFailureReason={evaluationExpired ? "timedOut" : evaluation?.failureReason}
    draftConflict={draftConflict ? { pending: conflictPending, onRefresh: () => { void readDraftConflict(); }, serverAnswer: draftConflict.server?.attempt.kind === "application" ? draftConflict.server.attempt.answer : "", onKeepLocal: () => resolveDraftConflict(true), onUseSaved: () => resolveDraftConflict(false) } : undefined} initialResult={application?.phase === "submitted" ? record?.evaluation?.result || record?.submissions?.findLast(item=>item.result)?.result : undefined}
    submissionState={uncertain ? "unknown" : evaluationExpired ? "failed" : evaluationStatus === "pending" || evaluationStatus === "failed" ? evaluationStatus : undefined}
    onRevise={answer => {
      if (!record) return;
      const draft: AssessmentAttempt = { kind: "application", answer, phase: "answer" };
      evaluationEvent.current = null;
      last.current = "";
      setRequestReference(undefined);
      setRecord({ ...record, evaluation: undefined, attempt: draft });
      update(draft, true);
    }}
    {...persistence} onBack={() => void leave()} onDone={() => void leave()} onNextLesson={onNextLesson ? () => void leave(onNextLesson) : undefined} onKnowledgeTest={onKnowledgeTest ? () => void leave(onKnowledgeTest) : undefined}/>;
}
