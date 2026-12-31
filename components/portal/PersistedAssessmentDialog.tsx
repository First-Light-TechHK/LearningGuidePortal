"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApplicationAssessmentResult } from "@/contracts/application-assessment";
import type { Locale } from "@/lib/i18n/config";
import { expectedUserHeaders, expectedUserJsonHeaders } from "@/lib/expectedUser";
import { getMessages } from "@/lib/i18n/messages";
import { submissionTracker, type PendingSubmission } from "@/lib/assessmentSubmission";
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
  const [owner, setOwner] = useState<string>();
  const [accessError, setAccessError] = useState<number>();
  const endpoint = `/api/courses/${encodeURIComponent(courseId)}/lessons/${encodeURIComponent(lessonId)}/assessments/application`;

  useEffect(() => {
    if (kind !== "application") return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 12000);
    let active = true;
    setState("loading");
    setAccessError(undefined);
    void (async () => {
      try {
        const response = await fetch(endpoint, {
          cache: "no-store", signal: controller.signal,
          headers: assessmentHeaders(locale, ownerId)
        });
        if (active && [401,403,404].includes(response.status)) setAccessError(response.status);
        const body = await response.json() as { ok?: boolean; definition?: LessonAssessments; data?: SavedAssessment | null; learningLanguage?: string };
        // Older sample lessons have no authored definition. The API still
        // authorises their application assessment and the dialog supplies its sample.
        if (!response.ok || !body.ok || (body.definition && !body.definition.application)) throw new Error("Assessment unavailable");
        if (active) {
          const reported = reportedLocale(body.learningLanguage);
          if (reported) setResponseLearningLanguage(reported);
          setOwner(response.headers.get("x-assessment-owner") ?? undefined);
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
          {state === "error" ? accessNotice(locale, accessError) : copy.assessmentRecords.loading}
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
      initialOwner={owner} initialDefinition={definition} initialRecord={questionId ? undefined : initialRecord} onExit={selected ? () => setSelected(undefined) : onExit}/>
  );
}

function accessNotice(locale: Locale, status?: number) {
  const copy = getMessages(locale);
  if (status === 401) return copy.applicationAssessment.report.sessionEnded;
  if (status === 403) return copy.lessonCompleted.unavailable;
  if (status === 404) return copy.courseNotFound;
  return copy.assessmentRecords.loadError;
}

function resumeDelay(response: Response, retryAfterMs: unknown) {
  const header = response.headers.get("Retry-After")?.trim();
  const fromHeader = header && /^\d+$/.test(header) ? Number(header) * 1000 :
    header ? Date.parse(header) - Date.now() : 0;
  return Math.max(0, Number.isFinite(fromHeader) ? fromHeader : 0,
    typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) ? retryAfterMs : 0);
}

function failureNotice(locale: Locale, evaluation: NonNullable<SavedAssessment["evaluation"]>, ready: boolean) {
  const labels = getMessages(locale).applicationAssessment.report;
  const { progress, recovery } = evaluation;
  if (evaluation.failureReason !== "serviceUnavailable" || !progress)
    return recovery ? labels.recoverable : labels.delayed;
  const message = !progress.rows.length ? (recovery ? labels.serviceUnavailable : labels.delayed)
    : progress.rows.length === progress.dimensions.length ? labels.teachingUnavailable : labels.feedbackUnavailable;
  return ready ? [message, labels.resumeAvailable].join(locale === "zh-CN" ? "" : " ") : message;
}

function knowledgeDraft(data: SavedAssessment | null, questionCount: number, revision?: string): KnowledgeAttempt {
  const attempt = data?.attempt;
  const canResume = attempt?.kind === "knowledge" && attempt.responses.length === questionCount &&
    (!data?.knowledgeRevision || !revision || data.knowledgeRevision === revision);
  return {
    kind: "knowledge",
    responses: canResume ? attempt.responses.map(({ answer, rating }) => ({ answer, rating }))
      : Array.from({ length: questionCount }, () => ({ answer: "", rating: null })),
    index: canResume ? attempt.index : 0,
    phase: canResume ? (data?.completedAt ? "result" : attempt.phase) : "question",
  };
}

function AssessmentSessionBase({ ownerId, questionId, initialOwner, initialDefinition, initialRecord, learningLanguage: learningLanguageProp, initialLearningLanguage, locale, courseId, lessonId, lessonNumber, lessonTitle, kind, onExit, onApplicationTest, onKnowledgeTest, knowledgeCompleted = false, onNextLesson, entrySource = "overview" }: { questionId?: string; initialOwner?: string; initialDefinition?: LessonAssessments; initialRecord?: SavedAssessment | null; learningLanguage?: Locale; initialLearningLanguage?: Locale;
  locale: Locale; ownerId?: string; courseId: string; lessonId: string; lessonNumber: string; lessonTitle?: string; kind: AssessmentKind;
  onExit: () => void; onApplicationTest?: () => void; onKnowledgeTest?: () => void; knowledgeCompleted?: boolean; onNextLesson?: () => void; entrySource?: ApplicationTestEntrySource;
}) {
  const baseHeaders = useMemo(() => assessmentHeaders(locale, ownerId, questionId), [locale, ownerId, questionId]);
  const flow = getMessages(locale).assessmentFlow;
  const copy = {...getMessages(locale).assessmentRecords,saveError:flow.draftError};
  const submitting = useRef(false);
  const owner = useRef(initialOwner);
  const [accessError, setAccessError] = useState<number>();
  const [resuming, setResuming] = useState(false);
  const [resumeLimit, setResumeLimit] = useState<{ id: string; version: number; until?: number }>();
  const confirmation = useRef<PendingSubmission | undefined>(undefined);
  const endpoint = `/api/courses/${encodeURIComponent(courseId)}/lessons/${encodeURIComponent(lessonId)}/assessments/${kind}`;
  const [responseLearningLanguage, setResponseLearningLanguage] = useState<Locale | undefined>(initialLearningLanguage);
  const learningLanguage = learningLanguageProp ?? responseLearningLanguage ?? locale;
  const tracker = useCallback(() => submissionTracker(endpoint, owner.current, locale, questionId), [endpoint, locale, questionId]);
  const headers = useCallback((): Record<string, string> => ({
    ...baseHeaders,
    ...(owner.current ? { "x-assessment-owner": owner.current } : {}),
  }), [baseHeaders]);
  const [loaded, setLoaded] = useState(false), [record, setRecord] = useState<SavedAssessment | null>(null);
  const recordRef=useRef(record);recordRef.current=record;
  const [definition, setDefinition] = useState<LessonAssessments | undefined>(initialDefinition);
  const [knowledgeRevision, setKnowledgeRevision] = useState<string>();
  const [knowledgeAttempt, setKnowledgeAttempt] = useState<KnowledgeAttempt>();
  const [message, setMessage] = useState(copy.loading), [failed, setFailed] = useState(false);
  const [hasKnowledgeCompleted, setKnowledgeCompleted] = useState(knowledgeCompleted);
  const version = useRef(0), pending = useRef<AssessmentAttempt | null>(null), last = useRef("");
  const revising = useRef<{ id: string; answer: string; active: boolean } | undefined>(undefined);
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
    const response = await fetch(endpoint, { cache: "no-store", headers: { ...headers(), ...(initialDefinition ? { "x-assessment-record-only": "1" } : {}) }, signal: AbortSignal.timeout(12000) });
    if (mounted.current && [401,403,404].includes(response.status)) setAccessError(response.status);
    if (response.ok) owner.current ??= response.headers.get("x-assessment-owner") ?? undefined;
    const body = await response.json() as { ok?: boolean; data?: SavedAssessment | null; definition?: LessonAssessments; learningLanguage?: string; knowledgeRevision?: string };
    if (!response.ok || !body.ok) throw new Error();
    return { data: body.data ?? null, definition: body.definition,
      learningLanguage: reportedLocale(body.learningLanguage), knowledgeRevision: body.knowledgeRevision };
  }, [endpoint, headers, initialDefinition]);
  const acceptRecord = useCallback((data: SavedAssessment | null) => {
    if (revising.current || pending.current || retryBody.current || conflictDetected.current) return false;
    const incomingVersion = data?.version ?? 0;
    if (incomingVersion < version.current) return false;
    const previous = recordRef.current;
    if (data?.attempt.kind === "application" &&
        ((previous?.attempt.kind === "application" && (previous.attempt.answer !== data.attempt.answer ||
          (previous.evaluation && !data.evaluation))) || (!previous && data.attempt.answer))) {
      setDraftReload(value => value + 1);
    }
    version.current = incomingVersion;
    last.current = data ? JSON.stringify(data.evaluation?.status === "pending" ? { ...data.attempt, phase: "answer" } : data.attempt) : "";
    recordRef.current = data;
    setRecord(data);
    setMessage(data ? copy.saved : flow.clean);
    return true;
  }, [copy.saved, flow.clean]);
  const awaitingConfirmation = useCallback((data: SavedAssessment | null, initial = false) => {
    if (kind !== "application") return false;
    const stored = tracker().current();
    const marker = confirmation.current ?? (initial ? stored : undefined);
    if (!marker) return false;
    const evaluation = data?.evaluation;
    const matched = marker.resume ? evaluation?.id === marker.resume && (data?.version ?? 0) > marker.version
      : evaluation?.eventId === marker.event;
    const superseded = (data?.version ?? 0) > marker.version && !!evaluation && evaluation.id !== marker.resume;
    if (!matched && !superseded && Date.now() < marker.until) {
      confirmation.current = marker;
      setUncertain(true);
      return true;
    }
    tracker().clear(marker.event);
    confirmation.current = undefined;
    setUncertain(false);
    return false;
  }, [kind, tracker]);
  const load = useCallback(async () => {
    setFailed(false);
    setMessage(copy.loading);
    try {
      if (initialRecord !== undefined && !initialRecordUsed.current) {
        initialRecordUsed.current = true;
        awaitingConfirmation(initialRecord, true);
        acceptRecord(initialRecord);
        setLoaded(true);
        return;
      }
      const { data, definition, learningLanguage: reported, knowledgeRevision: revision } = await readRecord();
      if (!mounted.current) return;
      if (reported) setResponseLearningLanguage(reported);
      awaitingConfirmation(data, true);
      acceptRecord(data);
      if (kind === "knowledge") {
        const questions = definition?.knowledge ?? getKnowledgeTestSamples(learningLanguageProp ?? reported ?? locale);
        const initial = knowledgeDraft(data, questions.length, revision);
        last.current = JSON.stringify(initial);
        setKnowledgeAttempt(initial);
        setKnowledgeRevision(revision);
      }
      if (definition) setDefinition(definition);
      setLoaded(true);
    } catch {
      if (mounted.current) { setFailed(true); setMessage(copy.loadError); }
    }
  }, [acceptRecord, awaitingConfirmation, copy.loading, copy.loadError, readRecord, initialRecord, kind, learningLanguageProp, locale]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (kind !== "application" || knowledgeCompleted) return;
    const controller = new AbortController();
    void fetch(endpoint.replace(/application$/, "knowledge"), { cache: "no-store", signal: controller.signal, headers: headers() })
      .then(async response => {
        if (!response.ok) return;
        const { data } = await response.json();
        if (!controller.signal.aborted) setKnowledgeCompleted(Boolean(data?.completedAt || data?.latestResult));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [endpoint, kind, knowledgeCompleted, headers]);

  const readStatus = useCallback(async (conflictingEvent?: string) => {
    try {
      const { data } = await readRecord();
      if (mounted.current) {
        if (awaitingConfirmation(data)) return undefined;
        if (conflictingEvent && data?.evaluation?.eventId !== conflictingEvent) return data;
        if (acceptRecord(data)) setUncertain(false);
      }
      return data;
    } catch {
      if (mounted.current) setUncertain(true);
      return undefined;
    }
  }, [acceptRecord, awaitingConfirmation, readRecord]);
  const poller = useRef<ReturnType<typeof pollAssessment> | null>(null);
  const polling = record?.evaluation?.status === "pending" || uncertain;
  const evaluationId = record?.evaluation?.id;
  useEffect(() => {
    if (!polling || accessError) return;
    const active = pollAssessment({
      current: () => recordRef.current,
      read: (params, signal) => fetch(params ? endpoint + "?" + params.toString() : endpoint,
        { signal, cache: "no-store", headers: headers() }),
      accept: data => {
        if (!mounted.current || awaitingConfirmation(data) || !acceptRecord(data)) return false;
        setUncertain(false);
        return true;
      },
      failed: status => {
        if (!mounted.current) return;
        if (status && [401,403,404].includes(status)) setAccessError(status);
        else setUncertain(true);
      },
    });
    poller.current = active;
    return () => { active.stop(); poller.current = null; };
  }, [polling, evaluationId, acceptRecord, awaitingConfirmation, endpoint, headers, accessError]);

  const readDraftConflict = useCallback(async () => {
    conflictDetected.current = true;
    try {
      const { data, knowledgeRevision: revision } = await readRecord();
      if (!mounted.current) return;
      if (kind === "knowledge" && knowledgeRevision && revision && knowledgeRevision !== revision) {
        setMessage(copy.conflict);
        return;
      }
      const local = pending.current;
      const saved = data?.attempt;
      if (local?.kind === "knowledge" && saved?.kind === "knowledge" &&
          (!data?.knowledgeRevision || !knowledgeRevision || data.knowledgeRevision === knowledgeRevision) &&
          saved.phase === local.phase && saved.index === local.index && saved.responses.length === local.responses.length &&
          saved.responses.every((response, i) => response.answer === local.responses[i].answer && response.rating === local.responses[i].rating)) {
        pending.current = null;
        conflictDetected.current = false;
        setFailed(false);
        acceptRecord(data);
        return;
      }
      setDraftConflict({ server: data });
    } catch {
      if (mounted.current) setMessage(copy.conflict);
    }
  }, [acceptRecord, copy.conflict, kind, knowledgeRevision, readRecord]);
  const flush = useCallback((beforeSubmission=false): Promise<boolean> => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if ((!beforeSubmission && submitting.current) || (conflictDetected.current && draftConflict)) return Promise.resolve(false);
    if (conflictDetected.current) return readDraftConflict().then(() => !conflictDetected.current && !pending.current);
    if (running.current) return running.current;
    running.current = (async () => {
      let rebased = false;
      while (retryBody.current || pending.current) {
        const attempt = retryBody.current?.attempt || pending.current!;
        if (!retryBody.current) {
          pending.current = null;
          if (JSON.stringify(attempt) === last.current) continue;
        }
        const body = retryBody.current || { clientEventId: createClientEventId(),
          expectedVersion: version.current, attempt, replacing: revising.current?.id, knowledgeRevision };
        retryBody.current = body;
        if (mounted.current) { setFailed(false); setMessage(copy.saving); }
        try {
          const response = await fetch(endpoint, { method: "PUT", headers: { ...headers(), "Content-Type": "application/json" },
            body: JSON.stringify(body), keepalive: true, signal: AbortSignal.timeout(12000) });
          if (mounted.current && [401,403,404].includes(response.status)) setAccessError(response.status);
          if (response.status === 409) {
            retryBody.current = null;
            pending.current ??= attempt;
            if (!rebased && revising.current) {
              conflictDetected.current = true;
              const {data} = await readRecord();
              if (data?.evaluation?.id === revising.current.id && data.version > body.expectedVersion &&
                  data.attempt.kind === "application" && data.attempt.answer === revising.current.answer) {
                version.current = data.version;
                conflictDetected.current = false;
                rebased = true;
                continue;
              }
            }
            if (mounted.current) { setFailed(true); setMessage(copy.conflict); }
            await readDraftConflict();
            return !conflictDetected.current && !pending.current;
          }
          const result = await response.json();
          if (!response.ok || !result.ok) throw new Error(copy.saveError);
          version.current = result.data.version; last.current = JSON.stringify(attempt); retryBody.current = null;
          if (mounted.current && attempt.kind === "application") {
            // Track the acknowledged draft without remounting the editor or losing subsequent input.
            recordRef.current = result.data;
            setRecord(result.data);
          }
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
  }, [endpoint, copy.saving, copy.saved, copy.conflict, copy.saveError, flow.dirty, draftConflict, headers, knowledgeRevision, readDraftConflict, readRecord]);
  const update = useCallback((attempt: AssessmentAttempt, force = false) => {
    if (attempt.kind === "application" && attempt.answer.length > APPLICATION_TEST_ANSWER_LIMIT) return;
    if (!force && JSON.stringify(attempt) === last.current && !pending.current) return;
    if (!force && !last.current && !pending.current && attempt.kind === "application" && !attempt.answer) {last.current=JSON.stringify(attempt);return;}
    pending.current = attempt;
    if (mounted.current) {setFailed(false);setMessage(flow.dirty);}
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { void flush(); }, 3000);
  }, [flow.dirty, flush]);
  const latestFlush = useRef(flush);
  latestFlush.current = flush;
  useEffect(() => {
    const save = () => { if (!conflictDetected.current) void latestFlush.current(); };
    const hidden = () => { if (document.visibilityState === "hidden") save(); };
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", hidden);
    return () => { window.removeEventListener("pagehide", save); document.removeEventListener("visibilitychange", hidden); save(); };
  }, []);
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
    version.current = server?.version ?? 0;
    acceptRecord(server);
    setDraftConflict(undefined);
    setFailed(false);
    if (keepLocal && local) {
      setRecord(server ? { ...server, attempt: local, evaluation: undefined } : null);
      evaluationEvent.current = null;
      update(local, true);
      void flush();
    }
    else {
      if (kind === "knowledge") {
        const count = (definition?.knowledge ?? getKnowledgeTestSamples(learningLanguage)).length;
        const saved = knowledgeDraft(server, count, knowledgeRevision);
        last.current = JSON.stringify(saved);
        setKnowledgeAttempt(saved);
      }
      setDraftReload(value => value + 1);
    }
  };

  const evaluate = useCallback(async (answer: string): Promise<ApplicationAssessmentResult | null> => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (submitting.current || conflictDetected.current) throw new Error(copy.conflict);
    submitting.current = true;
    try {
      const revision = revising.current;
      if (revision && revision.answer === answer && !running.current && !retryBody.current) {
        if (revision.active) {
          revising.current = undefined;
          pending.current = null;
          await readStatus();
          return null;
        }
        // Explicit resubmission after a failed evaluation starts a new attempt.
        pending.current = { kind: "application", answer, phase: "answer" };
        last.current = "";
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
      const marker = tracker();
      marker.remember(eventId, version.current);
      if ((pending.current || retryBody.current || running.current) && !(await flush(true))) {
        marker.clear(eventId);
        throw new Error(conflictDetected.current ? copy.conflict : copy.saveError);
      }
      marker.remember(eventId, version.current);
      const evaluationLocale = current?.evaluation?.eventId === eventId ? current.evaluation.locale ?? locale : locale;
      let response: Response | undefined;
      let body: { ok?: boolean; code?: string; reason?: AssessmentFailureReason; data?: SavedAssessment; requestId?: string; showRequestReference?: boolean } | undefined;
      try {
        response = await fetch(`${endpoint}/evaluate`, {
          method: "POST", headers: { ...headers(), ...expectedUserJsonHeaders(ownerId) },
          signal: AbortSignal.timeout(30000), keepalive: true,
          body: JSON.stringify({ background:true, clientEventId: eventId, expectedVersion: version.current, attempt: { kind: "application", answer, phase: "answer" }, locale: evaluationLocale,
            questionId, displayedRevision: definition?.application?.revision, displayedQuestion: record?.evaluation?.questionParagraphs ?? definition?.application?.questions?.find(q => q.id === questionId)?.paragraphs ?? definition?.application?.paragraphs ?? (definition?.application ? undefined : getApplicationTestSample(learningLanguage).paragraphs) }),
        });
        body = await response.json();
      } catch {
        // A dropped response can still correspond to a saved evaluation.
      }
      if (!mounted.current) {
        if (response && !response.ok && body) marker.clear(eventId);
        return null;
      }
      if (response && body) marker.clear(eventId);
      else confirmation.current = marker.current();
      if (response?.status === 403 && body?.code === "account_changed") throw new Error(getMessages(locale).lessonBookmark.accountChanged);
      if (response && [401,403,404].includes(response.status)) {
        setAccessError(response.status);
        return null;
      }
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
      const state = await readStatus(response?.status === 409 ? eventId : undefined);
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
  }, [acceptRecord, copy.conflict, copy.saveError, definition, endpoint, flow, learningLanguage, locale, ownerId, readStatus, record, flush, tracker, headers]);
  const recovery=useRef<string | undefined>(undefined);
  useEffect(()=>{
    const old=record?.evaluation;
    if (!old || old.progress || old.result || !old.releaseId || !old.questionParagraphs?.length || record?.attempt.kind!=="application"
      || recovery.current===old.id || submitting.current || draftConflict || uncertain || accessError) return;
    const expired=old.status==="pending" && Date.now()-Date.parse(old.startedAt)>=APPLICATION_EVALUATION_LEASE_MS;
    if(!expired && !(old.status==="failed" && ["invalidFeedback","timedOut","modelConnectionFailed","modelUnavailable","rateLimited"].includes(old.failureReason??"")))return;
    recovery.current=old.id;
    void evaluate(record.attempt.answer).catch(()=>{void readStatus();});
  },[record,evaluate,readStatus,draftConflict,uncertain,accessError]);

  const evaluation = record?.evaluation;
  const waiting = evaluation?.recovery?.waitingForService === true;
  const limit = resumeLimit && resumeLimit.id === evaluation?.id && resumeLimit.version === record?.version
    ? resumeLimit : undefined;
  const retryAt = evaluation?.recovery?.retryAt ? Date.parse(evaluation.recovery.retryAt) : 0;
  const retryTime = Math.max(retryAt, limit?.until ?? 0);
  const [, refreshClock] = useState(0);
  const cooling = !Number.isFinite(retryTime) || retryTime > Date.now();
  const canResume = evaluation?.status === "failed" && !!evaluation.recovery &&
    (!limit || limit.until !== undefined || waiting);
  const ready = canResume && !waiting && !cooling;
  useEffect(() => {
    if (!cooling || !Number.isFinite(retryTime)) return;
    let timeout: ReturnType<typeof setTimeout>;
    const update = () => {
      const remaining = retryTime - Date.now();
      if (remaining > 0) timeout = setTimeout(update, Math.min(remaining, 2_147_483_647));
      else refreshClock(value => value + 1);
    };
    update();
    return () => clearTimeout(timeout);
  }, [cooling, retryTime]);
  useEffect(() => {
    // Readiness can change independently of the saved record version. A GET
    // refreshes the button only. Resuming always requires an explicit click.
    if (!waiting || polling || accessError || resuming || cooling) return;
    let busy = false;
    const check = async () => {
      if (document.hidden || busy || submitting.current || revising.current) return;
      busy = true;
      try { await readStatus(); }
      finally { busy = false; }
    };
    const timer = setInterval(check, 30_000);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
    };
  }, [waiting, polling, accessError, resuming, cooling, readStatus]);
  const resumeEvent = useRef<{ id: string; version: number; event: string } | null>(null);
  const resume = async () => {
    if (submitting.current || uncertain || !record || !evaluation || !ready || retryTime > Date.now()) return;
    submitting.current = true;
    setResuming(true);
    if (resumeEvent.current?.id !== evaluation.id || resumeEvent.current.version !== record.version) {
      resumeEvent.current = { id: evaluation.id, version: record.version, event: createClientEventId() };
    }
    const { event } = resumeEvent.current;
    const marker = tracker();
    marker.remember(event, record.version, evaluation.id);
    try {
      const response = await fetch(endpoint + "/evaluate", {
        method: "POST", headers: { ...headers(), "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resume", clientEventId: event, evaluationId: evaluation.id,
          expectedVersion: record.version, locale: evaluation.locale ?? locale, questionId }),
        keepalive: true, signal: AbortSignal.timeout(12000),
      });
      if (!mounted.current) return;
      if ([401,403,404].includes(response.status)) {
        marker.clear(event);
        setAccessError(response.status);
        return;
      }
      const body = await response.json();
      if (!mounted.current) return;
      if (response.ok && body.ok && body.data?.evaluation?.id === evaluation.id) {
        marker.clear(event);
        acceptRecord(body.data);
      } else if (response.status === 429 || response.status === 409) {
        marker.clear(event);
        // A definite rejection is not an ambiguous submission. A relative
        // server cooldown also works when the device clock runs ahead.
        const wait = response.status === 429 ? resumeDelay(response, body.retryAfterMs) : 0;
        if (wait > 0) {
          setResumeLimit({ id: evaluation.id, version: record.version, until: Date.now() + wait });
          return;
        }
        const latest = await readStatus();
        if (mounted.current && latest?.version === record.version && !latest.evaluation?.recovery?.waitingForService)
          setResumeLimit({ id: evaluation.id, version: record.version });
      } else {
        confirmation.current = marker.current();
        await readStatus();
      }
    } catch {
      if (mounted.current) {
        confirmation.current = marker.current();
        await readStatus();
      }
    } finally {
      submitting.current = false;
      if (mounted.current) setResuming(false);
    }
  };
  if (accessError) {
    const retry = async () => {
      if (!loaded) { setAccessError(undefined); await load(); return; }
      const data = await readStatus();
      if (mounted.current && data !== undefined) setAccessError(undefined);
    };
    return <PortalDialog labelledBy="assessment-access" onClose={onExit}>
      <p id="assessment-access" role="alert">{accessNotice(locale, accessError)}</p>
      <button type="button" onClick={() => void retry()}>{flow.checkStatus}</button>
      <button type="button" onClick={onExit}>{getMessages(locale).learning.close}</button>
    </PortalDialog>;
  }
  const leave = async (action = onExit) => { if (submitting.current || record?.evaluation?.status === "pending" || uncertain || await flush()) action(); };
  const persistence = { saveMessage: message, saveFailed: failed, onRetrySave: () => { void flush(); } };
  if (!loaded) return <PortalDialog labelledBy="assessment-loading" onClose={onExit}><h2 id="assessment-loading">{copy.loading}</h2>{failed ? <p role="alert">{message}</p> : <div role="status" aria-label={copy.loading}><span aria-hidden="true" className="portal-dialog-spinner"/></div>}<footer>{failed && <button onClick={() => void load()}>{copy.retry}</button>}<button onClick={onExit}>{getMessages(locale).learning.close}</button></footer></PortalDialog>;
  if (kind === "knowledge") return <KnowledgeTestDialog key={draftReload} conflict={draftConflict ? { useSaved: () => resolveDraftConflict(false), keepLocal: () => resolveDraftConflict(true) } : undefined} questions={definition?.knowledge} locale={locale} learningLanguage={learningLanguage} lessonNumber={lessonNumber} lessonTitle={lessonTitle} entrySource={entrySource}
    initialAttempt={knowledgeAttempt} onAttemptChange={update} {...persistence}
    onExit={() => void leave()} onApplicationTest={onApplicationTest ? () => void leave(onApplicationTest) : undefined} onNextLesson={onNextLesson ? () => void leave(onNextLesson) : undefined}/>;
  const application = record?.attempt.kind === "application" ? record.attempt : null;
  const conflictingEvaluation = draftConflict?.server?.evaluation;
  const conflictPending = conflictingEvaluation?.status === "pending" && (!!conflictingEvaluation.progress || Date.now() - Date.parse(conflictingEvaluation.startedAt) < APPLICATION_EVALUATION_LEASE_MS);
  const boundQuestion = record?.evaluation?.questionParagraphs;
  const selectedQuestion = definition?.application?.questions?.find(q => q.id === questionId) ?? definition?.application;
  const question = boundQuestion ? { id: definition?.application?.id ?? lessonId, paragraphs: boundQuestion, reference: [] } : selectedQuestion ?? undefined;
  const report = getMessages(locale).applicationAssessment.report;
  const reportNotice = uncertain ? report.statusError : resuming ? report.retrying
    : evaluation?.status === "failed" ? failureNotice(locale, evaluation, ready)
    : evaluation?.delayed ? report.stalled : evaluation?.teachingPending ? report.teaching : undefined;
  const evaluationStatus = evaluation?.status;
  const evaluationExpired = evaluation?.status === "pending" && !evaluation.progress && !(Date.now() - Date.parse(evaluation.startedAt) < APPLICATION_EVALUATION_LEASE_MS);
  return <ApplicationTestDialog ownerId={ownerId} courseId={courseId} lessonId={lessonId} progressReport={evaluation?.progress ? {...evaluation.progress,evaluationId:evaluation.id}:undefined} tutorEndpoint={endpoint + "/tutor" + (questionId ? "?questionId=" + encodeURIComponent(questionId) : "")} key={draftReload} question={question} locale={locale} learningLanguage={learningLanguage} lessonNumber={lessonNumber} lessonTitle={lessonTitle} entrySource={entrySource} knowledgeCompleted={hasKnowledgeCompleted}
    initialAttempt={application ? { answer: application.answer, phase: application.phase === "submitted" ? "result" : "answer", startedAt: record?.evaluationStartedAt ? Date.parse(record.evaluationStartedAt) : null } : undefined}
    onAttemptChange={updateApplication} reportNotice={reportNotice} resuming={resuming}
    onResume={canResume ? resume : undefined} resumeDisabled={resuming || !ready}
    onEvaluateAnswer={evaluate} requestReference={requestReference} onCheckStatus={() => { if (poller.current) void poller.current.check(); else void readStatus(); }}
    evaluationFailureReason={evaluationExpired ? "timedOut" : evaluation?.failureReason}
    draftConflict={draftConflict ? { pending: conflictPending, onRefresh: () => { void readDraftConflict(); }, serverAnswer: draftConflict.server?.attempt.kind === "application" ? draftConflict.server.attempt.answer : "", onKeepLocal: () => resolveDraftConflict(true), onUseSaved: () => resolveDraftConflict(false) } : undefined} initialResult={application?.phase === "submitted" ? record?.evaluation?.result || record?.submissions?.findLast(item=>item.result)?.result : undefined}
    submissionState={uncertain ? "unknown" : evaluationExpired ? "failed" : evaluationStatus === "pending" || evaluationStatus === "failed" ? evaluationStatus : undefined}
    onRevise={answer => {
      if (!record) return;
      revising.current = evaluation?.progress && !evaluation.result
        ? { id: evaluation.id, answer, active: evaluation.status === "pending" } : undefined;
      const draft: AssessmentAttempt = { kind: "application", answer, phase: "answer" };
      evaluationEvent.current = null;
      last.current = revising.current ? JSON.stringify(draft) : "";
      setRequestReference(undefined);
      setRecord({ ...record, evaluation: undefined, attempt: draft });
      if (!revising.current) update(draft, true);
    }}
    {...persistence} onBack={() => void leave()} onDone={() => void leave()} onNextLesson={onNextLesson ? () => void leave(onNextLesson) : undefined} onKnowledgeTest={onKnowledgeTest ? () => void leave(onKnowledgeTest) : undefined}/>;
}
