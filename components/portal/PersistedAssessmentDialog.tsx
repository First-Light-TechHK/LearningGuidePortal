"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApplicationAssessmentResult } from "@/contracts/application-assessment";
import type { Locale } from "@/lib/i18n/config";
import { expectedUserHeaders, expectedUserJsonHeaders } from "@/lib/expectedUser";
import { getMessages } from "@/lib/i18n/messages";
import { pollAssessment } from "@/lib/assessmentPolling";
import { tutorErrorMessage } from "./tutorChatError";
import { createClientEventId } from "@/lib/clientEventId";
import { APPLICATION_EVALUATION_LEASE_MS, type AssessmentAttempt, type KnowledgeAttempt, type AssessmentFailureReason, type AssessmentKind, type SavedAssessment } from "@/contracts/lesson-assessment";
import { APPLICATION_TEST_ANSWER_LIMIT, APPLICATION_TEST_LEGACY_EVALUATION_LIMIT, type ApplicationTestAttempt, type ApplicationTestEntrySource } from "@/contracts/application-test";
import { KnowledgeTestDialog } from "./KnowledgeTestDialog";
import { ApplicationTestDialog } from "./ApplicationTestDialog";
import { PortalDialog } from "./PortalDialog";
import questionStyles from "./application-question-list.module.css";
import type { LessonAssessments } from "@/contracts/lesson-resources";
import { getKnowledgeTestSamples } from "@/lib/knowledgeTestSamples";
import { getApplicationTestSample } from "@/services/applicationTestSample";

function assessmentHeaders(locale: Locale, ownerId?: string, questionId?: string): Record<string, string> {
  return {
    "x-learning-content-language": locale,
    ...(ownerId === undefined ? {} : expectedUserHeaders(ownerId)),
    ...(questionId ? { "x-application-question-id": questionId } : {}),
  };
}

type SessionProps = React.ComponentProps<typeof AssessmentSessionBase>;
function reportedLocale(value: unknown): Locale | undefined {
  return value === "en-GB" || value === "zh-CN" ? value : undefined;
}

export function PersistedAssessmentDialog(props: SessionProps) {
  const identity = JSON.stringify([props.ownerId, props.courseId, props.lessonId, props.kind, props.locale]);
  return <AssessmentSession key={identity} {...props} />;
}

function AssessmentSession(props: SessionProps) {
  const { ownerId, courseId, lessonId, kind, locale, learningLanguage: learningLanguageProp, onExit } = props;
  const [definition, setDefinition] = useState<LessonAssessments>();
  const [initialRecord, setInitialRecord] = useState<SavedAssessment | null>(null);
  const [responseLearningLanguage, setResponseLearningLanguage] = useState<Locale>();
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<string>();
  const endpoint = `/api/courses/${encodeURIComponent(courseId)}/lessons/${encodeURIComponent(lessonId)}/assessments/application`;

  useEffect(() => {
    if (kind !== "application") return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 12000);
    let active = true;
    setState("loading");
    void (async () => {
      try {
        const response = await fetch(endpoint, {
          cache: "no-store", signal: controller.signal,
          headers: assessmentHeaders(locale, ownerId)
        });
        const body = await response.json() as { ok?: boolean; definition?: LessonAssessments; data?: SavedAssessment | null; learningLanguage?: string };
        // Older sample lessons have no authored definition. The API still
        // authorises their application assessment and the dialog supplies its sample.
        if (!response.ok || !body.ok || (body.definition && !body.definition.application)) throw new Error("Assessment unavailable");
        if (active) {
          const reported = reportedLocale(body.learningLanguage);
          if (reported) setResponseLearningLanguage(reported);
          setDefinition(body.definition); setInitialRecord(body.data ?? null); setState("ready");
        }
      } catch {
        if (active) setState("error");
      } finally {
        window.clearTimeout(timeout);
      }
    })();
    return () => { active = false; controller.abort(); window.clearTimeout(timeout); };
  }, [endpoint, kind, locale, ownerId, retry]);

  if (kind !== "application") return <AssessmentSessionBase {...props} />;
  const copy = getMessages(locale);
  if (state !== "ready") {
    return (
      <PortalDialog labelledBy="application-loading" onClose={onExit}>
        <p id="application-loading" role={state === "error" ? "alert" : "status"}>
          {state === "error" ? copy.assessmentRecords.loadError : copy.assessmentRecords.loading}
        </p>
        {state === "error" && <button type="button" onClick={() => setRetry(value => value + 1)}>{copy.assessmentRecords.retry}</button>}
        <button type="button" onClick={onExit}>{copy.knowledgeTest.exit}</button>
      </PortalDialog>
    );
  }
  const questions = definition?.application?.questions ?? [];
  if (questions.length > 1 && !selected) {
    return (
      <PortalDialog labelledBy="application-questions-title" onClose={onExit}>
        <h2 id="application-questions-title">{copy.applicationTest.title}</h2>
        <ol className={questionStyles.list}>
          {questions.map((question, index) => (
            <li key={question.id}>
              <button className={questionStyles.question} type="button" onClick={() => setSelected(question.id)}>
                {index + 1}. {question.paragraphs.join(" ")}
              </button>
            </li>
          ))}
        </ol>
        <button type="button" onClick={onExit}>{copy.knowledgeTest.exit}</button>
      </PortalDialog>
    );
  }
  const questionId = selected ?? questions[0]?.id;
  return (
    <AssessmentSessionBase key={questionId ?? "legacy"} {...props} questionId={questionId}
      initialLearningLanguage={learningLanguageProp ?? responseLearningLanguage}
      initialDefinition={definition} initialRecord={questionId ? undefined : initialRecord} onExit={selected ? () => setSelected(undefined) : onExit}/>
  );
}

function AssessmentSessionBase({ ownerId, questionId, initialDefinition, initialRecord, learningLanguage: learningLanguageProp, initialLearningLanguage, locale, courseId, lessonId, lessonNumber, lessonTitle, kind, onExit, onApplicationTest, onKnowledgeTest, knowledgeCompleted = false, onNextLesson, entrySource = "overview" }: { questionId?: string; initialDefinition?: LessonAssessments; initialRecord?: SavedAssessment | null; learningLanguage?: Locale; initialLearningLanguage?: Locale;
  locale: Locale; ownerId?: string; courseId: string; lessonId: string; lessonNumber: string; lessonTitle?: string; kind: AssessmentKind;
  onExit: () => void; onApplicationTest?: () => void; onKnowledgeTest?: () => void; knowledgeCompleted?: boolean; onNextLesson?: () => void; entrySource?: ApplicationTestEntrySource;
}) {
  const headers = useMemo(() => assessmentHeaders(locale, ownerId, questionId), [locale, ownerId, questionId]);
  const flow = getMessages(locale).assessmentFlow;
  const copy = {...getMessages(locale).assessmentRecords,saveError:flow.draftError};
  const submitting = useRef(false);
  const endpoint = `/api/courses/${encodeURIComponent(courseId)}/lessons/${encodeURIComponent(lessonId)}/assessments/${kind}`;
  const [responseLearningLanguage, setResponseLearningLanguage] = useState<Locale | undefined>(initialLearningLanguage);
  const learningLanguage = learningLanguageProp ?? responseLearningLanguage ?? locale;
  const [loaded, setLoaded] = useState(false), [record, setRecord] = useState<SavedAssessment | null>(null);
  const recordRef=useRef(record);recordRef.current=record;
  const [definition, setDefinition] = useState<LessonAssessments | undefined>(initialDefinition);
  const [knowledgeRevision, setKnowledgeRevision] = useState<string>();
  const [knowledgeAttempt, setKnowledgeAttempt] = useState<KnowledgeAttempt>();
  const [message, setMessage] = useState(copy.loading), [failed, setFailed] = useState(false);
  const [hasKnowledgeCompleted, setKnowledgeCompleted] = useState(knowledgeCompleted);
  const version = useRef(0), pending = useRef<AssessmentAttempt | null>(null), last = useRef("");
  const revising = useRef<string | undefined>(undefined);
  const running = useRef<Promise<boolean> | null>(null), timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryBody = useRef<{ clientEventId: string; expectedVersion: number; attempt: AssessmentAttempt; replacing?: string; knowledgeRevision?: string } | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [requestReference, setRequestReference] = useState<string>();
  const [draftConflict, setDraftConflict] = useState<{ server: SavedAssessment | null }>();
  const [draftReload, setDraftReload] = useState(0);
  const conflictDetected = useRef(false);
  const initialRecordUsed = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const readRecord = useCallback(async () => {
    const response = await fetch(endpoint, { cache: "no-store", headers: { ...headers, ...(initialDefinition ? { "x-assessment-record-only": "1" } : {}) }, signal: AbortSignal.timeout(12000) });
    const body = await response.json() as { ok?: boolean; data?: SavedAssessment | null; definition?: LessonAssessments; learningLanguage?: string; knowledgeRevision?: string };
    if (!response.ok || !body.ok) throw new Error();
    return { data: body.data ?? null, definition: body.definition,
      learningLanguage: reportedLocale(body.learningLanguage), knowledgeRevision: body.knowledgeRevision };
  }, [endpoint, headers, initialDefinition]);
  const acceptRecord = useCallback((data: SavedAssessment | null) => {
    if (revising.current && data?.evaluation?.id === revising.current) return false;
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
      if (initialRecord !== undefined && !initialRecordUsed.current) {
        initialRecordUsed.current = true;
        acceptRecord(initialRecord);
        setLoaded(true);
        return;
      }
      const { data, definition, learningLanguage: reported, knowledgeRevision: revision } = await readRecord();
      if (!mounted.current) return;
      if (reported) setResponseLearningLanguage(reported);
      acceptRecord(data);
      if (kind === "knowledge") {
        const questions = definition?.knowledge ?? getKnowledgeTestSamples(learningLanguageProp ?? reported ?? locale);
        const attempt = data?.attempt;
        const canResume = attempt?.kind === "knowledge" && attempt.responses.length === questions.length &&
          (!data?.knowledgeRevision || !revision || data.knowledgeRevision === revision);
        const initial: KnowledgeAttempt = {
          kind: "knowledge",
          responses: canResume ? attempt.responses.map(({ answer, rating }) => ({ answer, rating }))
            : questions.map(() => ({ answer: "", rating: null })),
          index: canResume ? attempt.index : 0,
          phase: canResume ? (data?.completedAt ? "result" : attempt.phase) : "question",
        };
        last.current = JSON.stringify(initial);
        setKnowledgeAttempt(initial);
        setKnowledgeRevision(revision);
      }
      if (definition) setDefinition(definition);
      setLoaded(true);
    } catch {
      if (mounted.current) { setFailed(true); setMessage(copy.loadError); }
    }
  }, [acceptRecord, copy.loading, copy.loadError, readRecord, initialRecord, kind, learningLanguageProp, locale]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (kind !== "application" || knowledgeCompleted) return;
    const controller = new AbortController();
    void fetch(endpoint.replace(/application$/, "knowledge"), { cache: "no-store", signal: controller.signal, headers })
      .then(async response => {
        if (!response.ok) return;
        const { data } = await response.json();
        if (!controller.signal.aborted) setKnowledgeCompleted(Boolean(data?.completedAt || data?.latestResult));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [endpoint, kind, knowledgeCompleted, headers]);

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
  const poller = useRef<ReturnType<typeof pollAssessment> | null>(null);
  const polling = record?.evaluation?.status === "pending" || uncertain;
  const evaluationId = record?.evaluation?.id;
  useEffect(() => {
    if (!polling) return;
    const active = pollAssessment({
      current: () => recordRef.current,
      read: (params, signal) => fetch(params ? endpoint + "?" + params.toString() : endpoint,
        { signal, cache: "no-store", headers }),
      accept: data => {
        if (!mounted.current || !acceptRecord(data)) return false;
        setUncertain(false);
        return true;
      },
      failed: () => { if (mounted.current) setUncertain(true); },
    });
    poller.current = active;
    return () => { active.stop(); poller.current = null; };
  }, [polling, evaluationId, acceptRecord, endpoint, headers]);

  const readDraftConflict = useCallback(async () => {
    conflictDetected.current = true;
    try {
      const { data } = await readRecord();
      if (mounted.current) setDraftConflict({ server: data });
    } catch {
      if (mounted.current) setMessage(copy.conflict);
    }
  }, [copy.conflict, readRecord]);
  const flush = useCallback((beforeSubmission=false): Promise<boolean> => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if ((!beforeSubmission && submitting.current) || draftConflict) return Promise.resolve(false);
    if (conflictDetected.current) return readDraftConflict().then(() => false);
    if (running.current) return running.current;
    running.current = (async () => {
      while (retryBody.current || pending.current) {
        const attempt = retryBody.current?.attempt || pending.current!;
        if (!retryBody.current) {
          pending.current = null;
          if (JSON.stringify(attempt) === last.current) continue;
        }
        const body = retryBody.current || { clientEventId: createClientEventId(),
          expectedVersion: version.current, attempt, replacing: revising.current, knowledgeRevision };
        retryBody.current = body;
        if (mounted.current) { setFailed(false); setMessage(copy.saving); }
        try {
          const response = await fetch(endpoint, { method: "PUT", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true });
          const result = await response.json();
          if (response.status === 409 && kind === "application") {
            if(revising.current){
              const {data}=await readRecord();
              if(data?.evaluation?.id===revising.current && data.version>body.expectedVersion){
                version.current=data.version;
                retryBody.current=null;
                pending.current??=attempt;
                continue;
              }
            }
            if (mounted.current) { setFailed(true); setMessage(copy.conflict); }
            await readDraftConflict();
            return false;
          }
          if (!response.ok || !result.ok) throw new Error(response.status === 409 ? copy.conflict : copy.saveError);
          version.current = result.data.version; last.current = JSON.stringify(attempt); retryBody.current = null;
          revising.current=undefined;
          if (mounted.current) {setFailed(false);setMessage(pending.current ? flow.dirty : copy.saved);}
        } catch (error) {
          if (mounted.current) { setFailed(true); setMessage(error instanceof Error && error.message === copy.conflict ? copy.conflict : copy.saveError); }
          return false;
        }
      }
      return true;
    })().finally(() => { running.current = null; });
    return running.current;
  }, [endpoint, copy.saving, copy.saved, copy.conflict, copy.saveError, flow.dirty, draftConflict, kind, headers, knowledgeRevision, readDraftConflict, readRecord]);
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
    revising.current=undefined;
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
      if(revising.current){
        const saved=await flush(true);
        if(!saved)throw new Error(copy.saveError);
      }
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
          method: "POST", headers: expectedUserJsonHeaders(ownerId),
          body: JSON.stringify({ background:true, clientEventId: eventId, expectedVersion: version.current, attempt: { kind: "application", answer, phase: "answer" }, locale: evaluationLocale,
            questionId, displayedRevision: definition?.application?.revision, displayedQuestion: record?.evaluation?.questionParagraphs ?? definition?.application?.questions?.find(q => q.id === questionId)?.paragraphs ?? definition?.application?.paragraphs ?? (definition?.application ? undefined : getApplicationTestSample(learningLanguage).paragraphs) }),
        });
        body = await response.json();
      } catch {
        // A dropped response can still correspond to a saved evaluation.
      }
      if (response?.status === 403 && body?.code === "account_changed") throw new Error(getMessages(locale).lessonBookmark.accountChanged);
      if (response?.status === 429) throw new Error(tutorErrorMessage(locale, 429, JSON.stringify(body) ?? ""));
      if (response?.status === 409 && body?.code === "ASSESSMENT_SOURCE_CHANGED") {
        evaluationEvent.current = null;
        throw new Error(locale === "zh-CN"
          ? "本题或评估依据已更新。请保留草稿，重新打开应用测试后再提交。"
          : "This test or its assessment criteria changed. Keep your draft and reopen the test before submitting.");
      }
      if(response?.ok && body?.ok && body.data?.evaluation?.progress){
        pending.current=null;
        evaluationEvent.current=null;
        if(mounted.current)acceptRecord(body.data);
        return null;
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
        if (state.evaluation.progress) return null;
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
  }, [acceptRecord, copy.conflict, copy.saveError, definition, endpoint, flow, learningLanguage, locale, ownerId, readStatus, record, flush]);
  const recovery=useRef<string | undefined>(undefined);
  useEffect(()=>{
    const old=record?.evaluation;
    if (!old || old.progress || old.result || !old.releaseId || !old.questionParagraphs?.length || record?.attempt.kind!=="application"
      || recovery.current===old.id || submitting.current || draftConflict) return;
    const expired=old.status==="pending" && Date.now()-Date.parse(old.startedAt)>=APPLICATION_EVALUATION_LEASE_MS;
    if(!expired && !(old.status==="failed" && ["invalidFeedback","timedOut","modelConnectionFailed","modelUnavailable","rateLimited"].includes(old.failureReason??"")))return;
    recovery.current=old.id;
    void evaluate(record.attempt.answer).catch(()=>{void readStatus();});
  },[record,evaluate,readStatus,draftConflict]);
  const leave = async (action = onExit) => { if (submitting.current || record?.evaluation?.status === "pending" || uncertain || await flush()) action(); };
  const persistence = { saveMessage: message, saveFailed: failed, onRetrySave: () => { void flush(); } };
  if (!loaded) return <PortalDialog labelledBy="assessment-loading" onClose={onExit}><h2 id="assessment-loading">{copy.loading}</h2>{failed ? <p role="alert">{message}</p> : <div role="status" aria-label={copy.loading}><span aria-hidden="true" className="portal-dialog-spinner"/></div>}<footer>{failed && <button onClick={() => void load()}>{copy.retry}</button>}<button onClick={onExit}>{getMessages(locale).learning.close}</button></footer></PortalDialog>;
  if (kind === "knowledge") return <KnowledgeTestDialog questions={definition?.knowledge} locale={locale} learningLanguage={learningLanguage} lessonNumber={lessonNumber} lessonTitle={lessonTitle} entrySource={entrySource}
    initialAttempt={knowledgeAttempt} onAttemptChange={update} {...persistence}
    onExit={() => void leave()} onApplicationTest={onApplicationTest ? () => void leave(onApplicationTest) : undefined} onNextLesson={onNextLesson ? () => void leave(onNextLesson) : undefined}/>;
  const application = record?.attempt.kind === "application" ? record.attempt : null;
  const conflictingEvaluation = draftConflict?.server?.evaluation;
  const conflictPending = conflictingEvaluation?.status === "pending" && (!!conflictingEvaluation.progress || Date.now() - Date.parse(conflictingEvaluation.startedAt) < APPLICATION_EVALUATION_LEASE_MS);
  const boundQuestion = record?.evaluation?.questionParagraphs;
  const selectedQuestion = definition?.application?.questions?.find(q => q.id === questionId) ?? definition?.application;
  const question = boundQuestion ? { id: definition?.application?.id ?? lessonId, paragraphs: boundQuestion, reference: [] } : selectedQuestion ?? undefined;
  const evaluation = record?.evaluation;
  const evaluationStatus = evaluation?.status;
  const evaluationExpired = evaluation?.status === "pending" && !evaluation.progress && !(Date.now() - Date.parse(evaluation.startedAt) < APPLICATION_EVALUATION_LEASE_MS);
  return <ApplicationTestDialog ownerId={ownerId} progressReport={evaluation?.progress ? {...evaluation.progress,evaluationId:evaluation.id}:undefined} tutorEndpoint={endpoint + "/tutor" + (questionId ? "?questionId=" + encodeURIComponent(questionId) : "")} key={draftReload} question={question} locale={locale} learningLanguage={learningLanguage} lessonNumber={lessonNumber} lessonTitle={lessonTitle} entrySource={entrySource} knowledgeCompleted={hasKnowledgeCompleted}
    initialAttempt={application ? { answer: application.answer, phase: application.phase === "submitted" ? "result" : "answer", startedAt: record?.evaluationStartedAt ? Date.parse(record.evaluationStartedAt) : null } : undefined}
    onAttemptChange={updateApplication}
    onEvaluateAnswer={evaluate} requestReference={requestReference} onCheckStatus={() => { if (poller.current) void poller.current.check(); else void readStatus(); }}
    evaluationFailureReason={evaluationExpired ? "timedOut" : evaluation?.failureReason}
    draftConflict={draftConflict ? { pending: conflictPending, onRefresh: () => { void readDraftConflict(); }, serverAnswer: draftConflict.server?.attempt.kind === "application" ? draftConflict.server.attempt.answer : "", onKeepLocal: () => resolveDraftConflict(true), onUseSaved: () => resolveDraftConflict(false) } : undefined} initialResult={application?.phase === "submitted" ? record?.evaluation?.result || record?.submissions?.findLast(item=>item.result)?.result : undefined}
    submissionState={uncertain ? "unknown" : evaluationExpired ? "failed" : evaluationStatus === "pending" || evaluationStatus === "failed" ? evaluationStatus : undefined}
    onRevise={answer => {
      if (!record) return;
      revising.current=record.evaluation?.progress?record.evaluation.id:undefined;
      const draft: AssessmentAttempt = { kind: "application", answer, phase: "answer" };
      evaluationEvent.current = null;
      last.current = "";
      setRequestReference(undefined);
      setRecord({ ...record, evaluation: undefined, attempt: draft });
      update(draft, true);
    }}
    {...persistence} onBack={() => void leave()} onDone={() => void leave()} onNextLesson={onNextLesson ? () => void leave(onNextLesson) : undefined} onKnowledgeTest={onKnowledgeTest ? () => void leave(onKnowledgeTest) : undefined}/>;
}
