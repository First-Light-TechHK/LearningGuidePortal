"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { expectedUserHeaders, expectedUserJsonHeaders } from "@/lib/expectedUser";
import { createClientEventId } from "@/lib/clientEventId";
import { tutorAnswerPreview } from "@/lib/tutorAnswer";
import { readTutorResponse, tutorStreamType } from "@/lib/applicationTutorStream";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { tutorErrorMessage } from "./tutorChatError";
import { TutorComposer, TutorMessage } from "./TutorConversation";
import { TutorFeedbackDialog, feedbackCopy } from "./TutorFeedbackDialog";
import { CoursewarePlayer } from "./CoursewarePlayer";
import type { CoursewareCard, CoursewareQuestion, CoursewareState, CoursewareSuggestion } from "@/contracts/courseware";
import styles from "./application-test-dialog.module.css";

type Chat = { opening?: string; paused?: boolean; retryable?: boolean; version: number; finished: boolean; status?: "active" | "unavailable" | "completed";
  turns: { id?: string; courseware?: CoursewareCard; suggestion?: CoursewareSuggestion; message: string; text: string; sentAt?: string; receivedAt?: string }[] };
type Action = "start" | "send" | "undo" | "regenerate" | "retry";
type Operation = { courseware?: CoursewareQuestion; action: Action; eventId: string; message: string; version: number };
type TurnMarker = Pick<Operation, "eventId" | "action" | "version">;

// A remount waits for the transport, never for a cached copy of the learner's chat.
const inFlight = new Map<string, { marker: TurnMarker; settled: Promise<void> }>();

function pendingEvent(key: string): TurnMarker | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null") as TurnMarker | null;
    if (saved && typeof saved.eventId === "string" && /^[a-f\d-]{36}$/i.test(saved.eventId) &&
      ["start", "send", "retry", "regenerate", "undo"].includes(saved.action) &&
      Number.isSafeInteger(saved.version) && saved.version >= 0) return saved;
  } catch {
    // Storage can be disabled. The in-page request and server version checks still apply.
    return undefined;
  }
}

function rememberEvent(key: string, { action, version, eventId }: TurnMarker, clear = false) {
  try {
    if (!clear) sessionStorage.setItem(key, JSON.stringify({ action, version, eventId }));
    else if (pendingEvent(key)?.eventId === eventId) sessionStorage.removeItem(key);
  } catch {
    return;
  }
}

export function ApplicationTutor({ ownerId, endpoint, evaluationId, locale, courseId, lessonId }: {
  ownerId?: string; courseId?: string; lessonId?: string;
  endpoint: string; evaluationId: string; locale: Locale;
}) {
  const { applicationAssessment: { report: labels }, learning, courseware: coursewareCopy } = getMessages(locale);
  const [feedbackEnabled, setFeedbackEnabled] = useState(false);
  const [target, setTarget] = useState<string>();
  useEffect(() => {
    if (!courseId || !lessonId) return;
    const controller = new AbortController();
    void fetch("/api/ai-tutor/feedback", { signal: controller.signal, cache: "no-store", headers: expectedUserHeaders(ownerId) })
      .then(response => response.json()).then(data => setFeedbackEnabled(data.enabled === true)).catch(() => {});
    return () => controller.abort();
  }, [ownerId, courseId, lessonId]);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [chat, setChat] = useState<Chat>();
  const snapshots = useRef<Record<string, CoursewareState>>({});
  const [applied, setApplied] = useState<CoursewareSuggestion>();
  const [selected, setSelected] = useState<string>();
  const experiment = selected ? chat?.turns.find(turn => turn.courseware?.instanceId === selected)?.courseware : undefined;
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<Operation>();
  const [preview, setPreview] = useState("");
  const busy = !!pending;
  const [retry, setRetry] = useState<Operation>();
  const [limitMessage, setLimitMessage] = useState<string>();
  const [copyError, setCopyError] = useState(false);
  const history = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [unread, setUnread] = useState(false);
  const active = useRef<AbortController | null>(null);
  const run = useCallback(async (op: Operation, retrying = false) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setLimitMessage(undefined);
    setPending(op);
    setPreview("");
    setRetry(undefined);
    const key = JSON.stringify(["application-tutor", ownerId, endpoint, evaluationId, locale]);
    const marker = { action: op.action, eventId: op.eventId, version: op.version };
    const restore = async (event: TurnMarker) => {
      const url = new URL(endpoint, window.location.href);
      url.searchParams.set("evaluationId", evaluationId);
      url.searchParams.set("locale", locale);
      url.searchParams.set("eventId", event.eventId);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(75000)]);
      const reopening = op.action === "start" && event.action !== "start";
      for (const pause of [0, 300, 900]) {
        if (pause) await new Promise(resolve => setTimeout(resolve, pause));
        signal.throwIfAborted();
        const response = await fetch(url, { cache: "no-store", headers: expectedUserHeaders(ownerId), signal });
        if (!response.ok) throw new Error("TUTOR_HISTORY_UNAVAILABLE");
        const saved = await response.json() as { ok: boolean; data: Chat | null; recorded: boolean };
        if (controller.signal.aborted) return true;
        if (!saved.ok || typeof saved.recorded !== "boolean") throw new Error("TUTOR_HISTORY_INVALID");
        const data = saved.data;
        if (op.action === "start" && ((!reopening && !saved.recorded && data === null) ||
          (data?.status === "unavailable" && data.turns?.length === 1 && !data.turns[0].message))) {
          // Only start can initialise a missing conversation or repair an old opening.
          rememberEvent(key, event, true);
          return false;
        }
        if (!data?.turns?.length || !Number.isSafeInteger(data.version) || data.version < event.version ||
          data.status === "unavailable") throw new Error("TUTOR_HISTORY_INVALID");
        if (reopening && !saved.recorded) {
          // Another instance may still be committing. A previous turn is not a receipt.
          setChat(data);
          continue;
        }
        if (!saved.recorded && data.version === event.version) return false;
        rememberEvent(key, event, true);
        setChat(data);
        if ((!saved.recorded && op.action === "send") || (saved.recorded && op.action === "undo"))
          setDraft(current => current ? op.message + "\n" + current : op.message);
        return true;
      }
      throw new Error("TUTOR_NOT_SAVED");
    };
    try {
      const previous = inFlight.get(key);
      const event = op.action === "start" ? previous?.marker ?? pendingEvent(key) : retrying ? marker : null;
      if (previous) await previous.settled;
      if (controller.signal.aborted) return;
      if (event && await restore(event)) return;
      rememberEvent(key, marker);
      const request = async () => {
        const response = await fetch(endpoint, {
          method: "POST", headers: { ...expectedUserJsonHeaders(ownerId), Accept: tutorStreamType },
          signal: AbortSignal.timeout(75000), body: JSON.stringify({ ...op, locale, evaluationId }),
        });
        if (!response.ok && response.status < 500 && response.status !== 409) {
          rememberEvent(key, marker, true);
          if (response.status === 429) {
            const message = tutorErrorMessage(locale, 429, await response.text());
            if (!controller.signal.aborted) setLimitMessage(message);
          }
          return;
        }
        if (!response.ok) throw new Error("TUTOR_DELIVERY_UNCERTAIN");
        const data = await readTutorResponse<Chat>(response, delta => {
          if (!controller.signal.aborted) setPreview(text => text + delta);
        });
        if (!data?.turns?.length || data.status === "unavailable") throw new Error("TUTOR_REPLY_INVALID");
        return data;
      };
      const reply = request();
      const tracked = { marker, settled: reply.then(() => undefined, () => undefined) };
      inFlight.set(key, tracked);
      let data: Chat | undefined;
      try {
        data = await reply;
      } catch {
        if (controller.signal.aborted || await restore(marker)) return;
      } finally {
        if (inFlight.get(key) === tracked) inFlight.delete(key);
      }
      if (controller.signal.aborted) return;
      if (!data) throw new Error("TUTOR_NOT_SAVED");
      rememberEvent(key, marker, true);
      setChat(data);
      if (op.action === "undo")
        setDraft(current => current ? op.message + "\n" + current : op.message);
    } catch {
      if (!controller.signal.aborted) setRetry(op);
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPending(undefined);
        setPreview("");
      }
    }
  }, [ownerId, endpoint, evaluationId, locale]);
  useEffect(() => {
    void run({ action: "start", message: "", version: 0, eventId: createClientEventId() });
    return () => { active.current?.abort(); active.current = null; };
  }, [run]);
  useEffect(() => {
    if (!history.current) return;
    if (following.current) history.current.scrollTop = history.current.scrollHeight;
    else setUnread(true);
  }, [chat, pending, preview, retry]);
  const sending = pending ?? retry;
  const userMessage = sending?.action === "send" ? sending.message : "";
  const act = (action: Action, message = "") => {
    const state = experiment && snapshots.current[experiment.instanceId];
    const courseware = action === "send" && experiment && state
      ? { instanceId: experiment.instanceId, referenceId: experiment.reference.id, state } : undefined;
    void run({ action, message, version: chat?.version ?? 0, eventId: createClientEventId(), courseware });
  };
  const copyText = async (value: string) => {
    try { await navigator.clipboard.writeText(value); setCopyError(false); }
    catch { setCopyError(true); }
  };
  return <section className={styles.tutor} aria-label={learning.tutor}>
    <h3>{learning.tutor} {unread && <button type="button" onClick={() => {
      if (history.current) history.current.scrollTop = history.current.scrollHeight;
      setUnread(false);
    }}>{labels.unread}</button>}</h3>
    <div ref={history} role="log" aria-live="polite" className={`tutor-messages ${styles.history}`} onScroll={event => {
      const el = event.currentTarget;
      following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      if (following.current) setUnread(false);
    }}>
      {chat?.turns.map(({ id, courseware, suggestion, message, text, sentAt, receivedAt }, i) => <div key={i} className={styles.exchange}>
        {message && <TutorMessage locale={locale} role="user" you={learning.you} content={message} createdAt={sentAt}
          copyText={copyText} busy={busy} retryLabel={labels.regenerate} undoLabel={labels.undo}
          onRetry={!chat.retryable && !userMessage && i === chat.turns.length-1 ? () => act("regenerate") : undefined}
          onUndo={!userMessage && i === chat.turns.length-1 ? () => act("undo", message) : undefined}/>}
        {!((pending?.action === "regenerate" || pending?.action === "retry") && i === chat.turns.length-1) &&
          <TutorMessage locale={locale} courseId={courseId} role="assistant" you={learning.you} copyText={copyText} content={text} createdAt={receivedAt}
            extraActions={<>
              {suggestion && !busy && chat.turns.some(turn => turn.courseware?.instanceId === suggestion.instanceId) &&
                <button type="button" onClick={() => {
                  setSelected(suggestion.instanceId);
                  setApplied({ ...suggestion });
                }}>{coursewareCopy.apply}</button>}
              {feedbackEnabled && id && !busy && (message || chat.opening) &&
              <button type="button" className="tutor-feedback-action" onClick={() => setTarget(id)}>{feedbackCopy[locale].open}</button>}
            </>}>
            {courseware && courseId && lessonId && <CoursewarePlayer ownerId={ownerId} locale={locale} courseId={courseId} lessonId={lessonId}
              reference={courseware.reference} card={courseware} suggestion={applied} restored={snapshots.current[courseware.instanceId]}
              onState={state => { snapshots.current[courseware.instanceId] = state; }}
              onAsk={() => { setSelected(courseware.instanceId); textarea.current?.focus(); }}/>}
          </TutorMessage>}
      </div>)}
      {userMessage && <TutorMessage locale={locale} role="user" you={learning.you} content={userMessage} copyText={copyText}
        busy={busy} undoLabel={labels.undo} onUndo={retry ? () => {
          setDraft(current => current ? userMessage + "\n" + current : userMessage);
          setRetry(undefined);
        } : undefined}/>}
      {pending && pending.action !== "undo" && <TutorMessage locale={locale} role="assistant" you={learning.you}
        content={tutorAnswerPreview(preview)} busy/>}
      {chat?.finished && <p role="status">{labels.complete}</p>}
      {chat?.retryable && !busy && !retry && <p role="status"><button type="button" className={styles.secondary} onClick={() => act("retry")}>{labels.retry}</button></p>}
      {copyError && <p role="alert">{learning.tutorActionFailed}</p>}
      {retry && <p role="alert">{limitMessage ?? labels.unavailable} <button type="button" onClick={() => void run(retry, true)}>{labels.retry}</button></p>}
    </div>
    {target && chat && courseId && lessonId && <TutorFeedbackDialog ownerId={ownerId} locale={locale} courseId={courseId} lessonId={lessonId}
      conversationId={"assessment-" + evaluationId} endId={target} onClose={() => setTarget(undefined)}
      messages={chat.turns.flatMap(turn => [{role:"user" as const, content: turn.message || chat.opening || ""},
        {role:"assistant" as const, content: turn.text, id:turn.id}])}/>}
    <TutorComposer textareaRef={textarea} input={draft} onChange={setDraft} disabled={!chat || pending?.action === "undo"}
        busy={busy} send={learning.send} placeholder={labels.compose}
        onSubmit={event => {
          event.preventDefault();
          if (active.current || !chat || !draft.trim()) return;
          following.current = true;
          act("send", draft.trim());
          setDraft("");
        }}>
      {experiment && <p className="tutor-courseware-focus">{coursewareCopy.asking} {experiment.reference.manifest.title} <button type="button" onClick={() => setSelected(undefined)}>{coursewareCopy.clear}</button></p>}
    </TutorComposer>
  </section>;
}
