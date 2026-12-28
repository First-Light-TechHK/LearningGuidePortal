"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createClientEventId } from "@/lib/clientEventId";
import { readTutorResponse, tutorStreamType } from "@/lib/applicationTutorStream";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { TutorComposer, TutorMessage } from "./TutorConversation";
import { expectedUserJsonHeaders } from "@/lib/expectedUser";
import { tutorAnswerPreview } from "@/lib/tutorAnswer";
import { tutorErrorMessage } from "./tutorChatError";
import styles from "./application-test-dialog.module.css";

type Chat = { paused?: boolean; retryable?: boolean; version: number; finished: boolean; status?: "active" | "unavailable" | "completed";
  turns: { message: string; text: string; sentAt?: string; receivedAt?: string }[] };
type Action = "start" | "send" | "undo" | "regenerate" | "retry";
type Operation = { action: Action; eventId: string; message: string; version: number };

export function ApplicationTutor({ ownerId, endpoint, evaluationId, locale }: {
  ownerId?: string; endpoint: string; evaluationId: string; locale: Locale;
}) {
  const { applicationAssessment: { report: labels }, learning } = getMessages(locale);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [chat, setChat] = useState<Chat>();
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
  const run = useCallback(async (op: Operation) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(op);
    setPreview("");
    setRetry(undefined);
    setLimitMessage(undefined);
    try {
      const request = async (operation: Operation) => fetch(endpoint, {
        method: "POST", headers: { ...expectedUserJsonHeaders(ownerId), Accept: tutorStreamType }, signal: controller.signal,
        body: JSON.stringify({ ...operation, locale, evaluationId }),
      });
      let response = await request(op);
      const conflict = response.status === 409;
      if (conflict && op.action !== "start") response = await request({ action: "start", message: "", version: 0, eventId: createClientEventId() });
      if (response.status === 429) {
        const message = tutorErrorMessage(locale, 429, await response.text());
        if (!controller.signal.aborted) setLimitMessage(message);
      }
      if (!response.ok) throw new Error();
      const data = await readTutorResponse<Chat>(response, delta => {
        if (!conflict && !controller.signal.aborted) setPreview(text => text + delta);
      });
      if (!data?.turns?.length || data.status === "unavailable") throw new Error();
      if (controller.signal.aborted) return;
      setChat(data);
      if ((conflict && op.action === "send") || (!conflict && op.action === "undo"))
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
  const act = (action: Action, message = "") => void run({ action, message, version: chat?.version ?? 0, eventId: createClientEventId() });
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
      {chat?.turns.map(({ message, text, sentAt, receivedAt }, i) => <div key={i} className={styles.exchange}>
        {message && <TutorMessage locale={locale} role="user" you={learning.you} content={message} createdAt={sentAt}
          copyText={copyText} busy={busy} retryLabel={labels.regenerate} undoLabel={labels.undo}
          onRetry={!chat.retryable && !userMessage && i === chat.turns.length-1 ? () => act("regenerate") : undefined}
          onUndo={!userMessage && i === chat.turns.length-1 ? () => act("undo", message) : undefined}/>}
        {!((pending?.action === "regenerate" || pending?.action === "retry") && i === chat.turns.length-1) &&
          <TutorMessage locale={locale} role="assistant" you={learning.you} copyText={copyText} content={text} createdAt={receivedAt}/>}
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
      {retry && <p role="alert">{limitMessage ?? labels.unavailable} <button type="button" onClick={() => void run(retry)}>{labels.retry}</button></p>}
    </div>
      <TutorComposer textareaRef={textarea} input={draft} onChange={setDraft} disabled={!chat || pending?.action === "undo"}
        busy={busy} send={learning.send} placeholder={labels.compose}
        onSubmit={event => {
          event.preventDefault();
          if (active.current || !chat || !draft.trim()) return;
          following.current = true;
          act("send", draft.trim());
          setDraft("");
        }}/>
  </section>;
}
