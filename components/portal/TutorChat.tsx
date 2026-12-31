"use client";

import { expectedUserHeaders, expectedUserJsonHeaders } from "@/lib/expectedUser";

import { FormEvent, useEffect, useRef, useState } from "react";
import { PortalDialog } from "./PortalDialog";
import { createClientEventId } from "@/lib/clientEventId";
import { tutorAnswerPreview } from "@/lib/tutorAnswer";
import { TutorMessage, TutorComposer } from "./TutorConversation";
import { getMessages } from "@/lib/i18n/messages";
import { TutorRequestError, tutorErrorMessage } from "./tutorChatError";
import { feedbackCopy } from "./TutorFeedbackDialog";
import { useTutorTurnFeedback } from "./TutorTurnFeedback";
import { feedbackCommand } from "@/modules/tutor-feedback/feedback";
import { CoursewarePlayer, type CoursewareWrites } from "./CoursewarePlayer";
import type { CoursewareCard, CoursewareQuestion, CoursewareState, CoursewareSuggestion, TutorCoursewareEvent } from "@/contracts/courseware";

type TutorMode = "lecture" | "socratic";
type Message = { id?: string; role: "user" | "assistant"; content: string; createdAt?: string; courseware?: CoursewareCard; coursewareSuggestion?: CoursewareSuggestion; retryEventId?: string; pendingRetry?: { eventId: string; mode: TutorMode; courseware?: CoursewareQuestion | null; answerId?: string } };
type History = { id: string; mode?: TutorMode; messages: Message[]; coursewareStates?: Record<string, CoursewareState> };

async function loadTutorHistory(url: string, signal: AbortSignal, ownerId?: string) {
  for (let attempt = 0; ; attempt++) {
    let response: Response | undefined;
    try {
      response = await fetch(url, { cache: "no-store", headers: expectedUserHeaders(ownerId), signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
      if (!response.ok) throw new Error("TUTOR_HISTORY_UNAVAILABLE");
      const data = await response.json() as { ok?: boolean; conversation: History; welcome?: string };
      if (data.ok === false || typeof data.conversation?.id !== "string" || !data.conversation.id ||
        !Array.isArray(data.conversation.messages) || !data.conversation.messages.every(message =>
          (message?.role === "assistant" || message?.role === "user") && typeof message.content === "string"))
        throw new Error("TUTOR_HISTORY_INVALID");
      return data;
    } catch (error) {
      if (signal.aborted || attempt || (response && response.status >= 400 && response.status < 500) ||
        response?.headers.has("Retry-After")) throw error;
    }
  }
}

type Copy = {
  tutor: string;
  lecture: string;
  socratic: string;
  send: string;
  askTutor: string;
  you: string;
  newChat: string;
  closeTutor: string;
  askTutorPlaceholder: string;
};

function SparkleIcon() {
  return <svg width="28" height="28" viewBox="0 0 28 28" fill="none" aria-hidden="true"><path d="M14 3.5L16.9167 11.0833L24.5 14L16.9167 16.9167L14 24.5L11.0833 16.9167L3.5 14L11.0833 11.0833L14 3.5ZM23.3333 18.6667L24.5 22.1667L28 23.3333L24.5 24.5L23.3333 28L22.1667 24.5L18.6667 23.3333L22.1667 22.1667L23.3333 18.6667Z" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" stroke="#005CFF"/></svg>;
}

function CloseIcon() {
  return <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M5 5L15 15M15 5L5 15" stroke="#667085" strokeWidth="1.6" strokeLinecap="round"/></svg>;
}


type TutorProps = { cardWrites?: CoursewareWrites; ownerId?: string; locale: "en-GB" | "zh-CN"; learningLanguage?: "en-GB" | "zh-CN"; courseId: string; lessonId: string; copy: Copy; onClose?: () => void; getLessonCourseware?: () => CoursewareQuestion | null };

export function TutorChat(props: TutorProps) {
  // A new learner must not inherit an unfinished message, history or an in-flight reply.
  return <TutorSession key={props.ownerId} {...props} />;
}

function TutorSession({ cardWrites, ownerId, locale, learningLanguage, courseId, lessonId, copy, onClose, getLessonCourseware }: TutorProps) {
  const requestLanguage = learningLanguage ?? locale;
  const actions = getMessages(locale).learning;
  const coursewareCopy = getMessages(locale).courseware;
  const [mode, setMode] = useState<TutorMode>("lecture");
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [historyRetry, setHistoryRetry] = useState(0);
  const modeSelection = useRef(0);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [conversationId, setConversationId] = useState("");
  const [welcome, setWelcome] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [resetting, setResetting] = useState(false);
  const [feedbackEnabled, setFeedbackEnabled] = useState(false);
  const [feedbackNotice, setFeedbackNotice] = useState("");
  const feedbackText = feedbackCopy[locale];
  const notice = error || feedbackNotice;
  const closeNotice = () => error ? setError("") : setFeedbackNotice("");
  const [openedAt] = useState(() => new Date().toISOString());
  // A stream started in a previous lesson or chat must never restore its history after a reset.
  const generationRef = useRef(0);
  const requestRef = useRef<AbortController | null>(null);
  const initialHistoryRef = useRef<AbortController | null>(null);
  const resetRef = useRef<AbortController | null>(null);
  const beforeSendRef = useRef<Message[] | null>(null);
  const feedbackCommandRef = useRef(0);
  const feedbackSaveQueue = useRef(Promise.resolve());
  const listRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // A pending PUT can finish after the history GET has taken its snapshot.
  // Keep the references that were dirty at open until the card can attach.
  const [writes] = useState(() => ({ dirty: cardWrites, opening: new Map(cardWrites) }));
  const snapshots = useRef<Record<string, CoursewareState>>({});
  const [selectedExperiment, setSelectedExperiment] = useState("");
  const [appliedSuggestion, setAppliedSuggestion] = useState<CoursewareSuggestion>();
  const selectedCard = messages.find((item) => item.courseware?.instanceId === selectedExperiment)?.courseware;
  const feedback = useTutorTurnFeedback({
    ownerId, courseId, lessonId, locale, conversationId, messages, textareaRef, enabled: feedbackEnabled,
    blocked: busy || resetting || loadingHistory || historyFailed, reload: () => setHistoryRetry(value => value + 1),
  });


  useEffect(() => { setInput(""); }, [courseId, lessonId, locale]);
  useEffect(() => {
    const generation = ++generationRef.current;
    const selectedBeforeLoad = modeSelection.current;
    const history = new AbortController();
    initialHistoryRef.current = history;
    setLoadingHistory(true);
    setHistoryFailed(false);
    setBusy(false);
    setResetting(false);
    setError("");
    setFeedbackNotice("");
    setMessages([]);
    snapshots.current = {};
    setSelectedExperiment("");
    setAppliedSuggestion(undefined);
    setConversationId("");
    setWelcome("");
    void loadTutorHistory(`/api/ai-tutor?courseId=${encodeURIComponent(courseId)}&lessonId=${encodeURIComponent(lessonId)}&mode=${mode}&locale=${requestLanguage}`, history.signal, ownerId)
      .then((data) => {
        if (!history.signal.aborted && generationRef.current === generation) {
          setConversationId(data.conversation.id);
          const storedMode = data.conversation.mode;
          if (modeSelection.current === selectedBeforeLoad && (storedMode === "lecture" || storedMode === "socratic")) {
            setMode(storedMode);
          }
          snapshots.current = data.conversation.coursewareStates ?? {};
          setMessages(data.conversation.messages);
          setWelcome(typeof data.welcome === "string" ? data.welcome : "");
        }
      })
      .catch(() => {
        if (!history.signal.aborted && generationRef.current === generation) {
          setHistoryFailed(true);
          setError(actions.tutorErrors.historyError);
        }
      })
      .finally(() => {
        if (initialHistoryRef.current === history) {
          initialHistoryRef.current = null;
          if (generationRef.current === generation) setLoadingHistory(false);
        }
      });
    return () => {
      generationRef.current += 1;
      history.abort();
      requestRef.current?.abort();
      requestRef.current = null;
      resetRef.current?.abort();
      resetRef.current = null;
      beforeSendRef.current = null;
    };
    // 2026-10-27：mode 不再作为依赖 —— 切换 Lecture / Socratic 只影响后续请求的提示词注入，
    // 不重置当前聊天会话（对话已按 course+lesson 共享，不再按 mode 隔离）。
  }, [ownerId, courseId, lessonId, locale, requestLanguage, historyRetry, actions.tutorErrors.historyError]);

  useEffect(() => {
    const node = listRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages, welcome, busy]);

  useEffect(() => {
    let active = true;
    const sequence = feedbackCommandRef.current;
    void fetch("/api/ai-tutor/feedback", { headers: expectedUserHeaders(ownerId), cache: "no-store" })
      .then(response => response.ok ? response.json() : null)
      .then(result => {
        if (active && sequence === feedbackCommandRef.current) setFeedbackEnabled(result?.enabled === true);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [ownerId]);

  async function sendMessage(message: string, retry?: Message) {
    if (!message.trim() || feedback.active || busy || historyFailed || initialHistoryRef.current || requestRef.current || resetRef.current) return;
    feedback.hideReceipt();
    const pendingRetry = retry?.pendingRetry;
    const eventId = pendingRetry?.eventId ?? retry?.retryEventId ?? createClientEventId();
    const requestMode = pendingRetry?.mode ?? mode;
    const retryAt = pendingRetry ? undefined : retry?.createdAt;
    const generation = generationRef.current;
    const controller = new AbortController();
    requestRef.current = controller;
    if (!retryAt) setInput("");
    setBusy(true); setError("");
    const createdAt = new Date().toISOString();
    const retryIndex = retryAt || pendingRetry ? messages.findLastIndex((item) => item.role === "user") : -1;
    const prior = retryIndex < 0 ? messages.filter((item) => !item.pendingRetry) : messages.slice(0, retryIndex);
    const question: Message = retryAt && retryIndex >= 0 ? messages[retryIndex] : { role: "user", content: message, createdAt: retry?.createdAt ?? createdAt };
    const next = [...prior, question, { role: "assistant" as const, content: "", createdAt }];
    beforeSendRef.current = messages;
    setMessages(next);
    const fetchHistory = () => fetch(`/api/ai-tutor?courseId=${encodeURIComponent(courseId)}&lessonId=${encodeURIComponent(lessonId)}&mode=${mode}&locale=${requestLanguage}`, { headers: expectedUserHeaders(ownerId), signal: controller.signal });
    let answerId = pendingRetry?.answerId;
    let courseware = pendingRetry?.courseware;
    let readingReply = false;
    try {
      if (pendingRetry?.answerId) {
        // The stream may have failed after the server saved the answer.
        const refreshed = await fetchHistory();
        if (generationRef.current !== generation) return;
        if (!refreshed.ok) throw new TutorRequestError(refreshed.status, await refreshed.text().catch(() => ""));
        const { conversation: saved } = await refreshed.json() as { conversation?: History };
        if (generationRef.current !== generation) return;
        if (saved?.messages.some((item) => item.role === "assistant" && item.id === pendingRetry.answerId)) {
          setConversationId(saved.id);
          setMessages(saved.messages);
          return;
        }
      }
      if (!retryAt && !pendingRetry) {
        const lessonExperiment = getLessonCourseware?.();
        const active = selectedCard ?? (!selectedExperiment && !lessonExperiment
          ? messages.findLast((item) => item.courseware && snapshots.current[item.courseware.instanceId])?.courseware
          : undefined);
        const state = active && snapshots.current[active.instanceId];
        courseware = active && state
          ? { referenceId: active.reference.id, instanceId: active.instanceId, state }
          : active || selectedExperiment === "none" ? undefined : lessonExperiment;
      }
      const response = await fetch("/api/ai-tutor", { method: "POST", headers: { ...expectedUserJsonHeaders(ownerId), "Accept": "application/x-ndjson" }, body: JSON.stringify({ eventId, courseId, lessonId, mode: requestMode, message, conversationId, locale: requestLanguage, ...(retryAt ? { action: "retry", lastUserAt: retryAt } : { courseware }) }), signal: controller.signal });
      if (generationRef.current !== generation) return;
      if (!response.ok) throw new TutorRequestError(response.status, await response.text().catch(() => ""));
      readingReply = true;
      setConversationId(response.headers.get("X-Conversation-Id") || conversationId);
      answerId = response.headers.get("X-Tutor-Answer-Id") ?? undefined;
      if (!response.body) throw new TutorRequestError(502, '{"code":"KS_TUTOR_EMPTY_STREAM"}');
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let answer = "";
      const structured = response.headers.get("Content-Type")?.startsWith("application/x-ndjson");
      let pending = "";
      let card: CoursewareCard | undefined;
      let suggestion: CoursewareSuggestion | undefined;
      let complete = false;
      let userCreatedAt: string | undefined;
      while (true) {
        const chunk = await reader.read();
        if (generationRef.current !== generation) return;
        if (chunk.done) break;
        const text = decoder.decode(chunk.value, { stream: true });
        if (structured) {
          pending += text;
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            if (!line) continue;
            const event = JSON.parse(line) as TutorCoursewareEvent | { error: { code: string } };
            if ("error" in event) throw new TutorRequestError(502, JSON.stringify(event.error));
            if ("delta" in event) answer += event.delta;
            else if ("courseware" in event) card = event.courseware;
            else if ("coursewareSuggestion" in event) suggestion = event.coursewareSuggestion;
            else if ("done" in event && event.done === true) {
              complete = true;
              userCreatedAt = event.userCreatedAt;
            }
          }
        } else answer += text;
        setMessages([...next.slice(0, -1), { role: "assistant", content: tutorAnswerPreview(answer), createdAt }]);
      }
      if (structured && (!complete || pending.trim())) throw new TutorRequestError(502, '{"code":"KS_TUTOR_STREAM_ERROR"}');
      if (!structured) answer += decoder.decode();
      readingReply = false;
      if (generationRef.current === generation) {
        const savedQuestion = { ...question, createdAt: userCreatedAt ?? question.createdAt, retryEventId: undefined };
        beforeSendRef.current = null;
        setMessages([...prior, savedQuestion, { id: answerId ?? undefined, role: "assistant", content: answer, createdAt, courseware: card, coursewareSuggestion: suggestion }]);
        if (card) setSelectedExperiment(card.instanceId);
      }
      const data = await fetchHistory()
        .then(async (refreshed) => refreshed.ok ? await refreshed.json() as { conversation?: History } : null)
        .catch(() => null);
      if (generationRef.current === generation) {
        // Ignore stale history, including a previous reply with identical text.
        const saved = data?.conversation?.messages;
        const last = saved?.at(-1);
        if (saved && last?.role === "assistant" && (answerId ? last.id === answerId : last.content === answer)) setMessages(saved);
      }
    } catch (requestError) {
      if (generationRef.current !== generation || controller.signal.aborted) return;
      if (readingReply) controller.abort();
      // REQ-0140: never show the API body (JSON) to the learner, only a fixed localised line.
      const reason = requestError instanceof TutorRequestError
        ? tutorErrorMessage(locale, requestError.status, requestError.body)
        : readingReply ? actions.tutorErrors.interrupted
        : requestError instanceof TypeError ? actions.tutorErrors.network
        : actions.tutorErrors.generic;
      const keptAnswer = retryAt && retryIndex >= 0 && messages[retryIndex + 1]?.role === "assistant";
      setError(keptAnswer ? [reason, actions.tutorPreviousAnswerKept].join(locale === "zh-CN" ? "" : " ") : reason);
      setMessages(retryAt
        ? messages.map((item, i) => i === retryIndex ? { ...item, retryEventId: eventId } : item)
        : [...prior, { ...question, pendingRetry: { eventId, mode: requestMode, courseware, answerId } }]);
    } finally {
      if (generationRef.current === generation && requestRef.current === controller) {
        setBusy(false);
        requestRef.current = null;
        beforeSendRef.current = null;
      }
    }
  }

  function send(event: FormEvent) {
    event.preventDefault();
    if (feedback.active || resetRef.current || historyFailed || loadingHistory) return;
    const command = feedbackCommand(input);
    if (!command) { void sendMessage(input.trim()); return; }
    const sequence = ++feedbackCommandRef.current;
    setInput("");
    feedbackSaveQueue.current = feedbackSaveQueue.current.then(async () => {
      const result = await fetch("/api/ai-tutor/feedback", {
        method: "PATCH", headers: expectedUserJsonHeaders(ownerId),
        body: JSON.stringify({ enabled: command === "on" }), keepalive: true,
      }).then(response => response.ok ? response.json() : null).catch(() => null);
      if (result?.ok === true) setFeedbackEnabled(result.enabled === true);
      if (sequence === feedbackCommandRef.current) {
        setFeedbackNotice(result?.ok === true
          ? result.enabled === true ? feedbackText.enabled : feedbackText.disabled
          : feedbackText.unavailable);
      }
    });
  }

  async function undo(message: Message) {
    if (feedback.active || resetRef.current || requestRef.current) return;
    if (message.pendingRetry) {
      setMessages(messages.filter((item) => item !== message));
      setInput(message.content);
      return;
    }
    if (!window.confirm(actions.tutorUndoConfirm)) return;
    feedback.hideReceipt();
    const generation = generationRef.current;
    const controller = new AbortController();
    requestRef.current = controller;
    setBusy(true);
    try {
      const response = await fetch("/api/ai-tutor", { method: "PATCH", headers: expectedUserJsonHeaders(ownerId), body: JSON.stringify({ courseId, lessonId, conversationId, lastUserAt: message.createdAt }), signal: controller.signal });
      if (!response.ok) throw new Error();
      const result = await response.json() as { question: string };
      if (generationRef.current !== generation) return;
      setMessages((current) => current.slice(0, current.findLastIndex((item) => item.role === "user")));
      setInput(result.question);
    } catch {
      if (generationRef.current === generation) setError(actions.tutorActionFailed);
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        setBusy(false);
      }
    }
  }

  async function copyText(value: string) {
    try { await navigator.clipboard.writeText(value); }
    catch { setError(actions.tutorActionFailed); }
  }

  /** New chat：等待服务端开启空对话后再清空界面，避免误删重置期间发出的消息。 */
  async function newChat() {
    if (feedback.active || resetRef.current) return;
    const controller = new AbortController();
    resetRef.current = controller;
    const generation = ++generationRef.current;
    setResetting(true);
    initialHistoryRef.current?.abort();
    initialHistoryRef.current = null;
    setLoadingHistory(false);
    requestRef.current?.abort();
    requestRef.current = null;
    if (beforeSendRef.current) {
      setMessages(beforeSendRef.current);
      beforeSendRef.current = null;
    }
    setBusy(false);
    setError("");
    try {
      const response = await fetch(`/api/ai-tutor?courseId=${encodeURIComponent(courseId)}&lessonId=${encodeURIComponent(lessonId)}&mode=${mode}&reset=1`, { method: "DELETE", headers: expectedUserHeaders(ownerId), signal: controller.signal });
      if (!response.ok) throw new Error();
      const { conversationId: nextId } = await response.json() as { conversationId?: string };
      if (generationRef.current !== generation) return;
      if (!nextId) throw new Error();
      setHistoryFailed(false);
      setConversationId(nextId);
      setInput("");
      setMessages([]);
      snapshots.current = {};
      setSelectedExperiment("");
      setAppliedSuggestion(undefined);
    } catch {
      if (generationRef.current === generation) {
        if (!conversationId) setHistoryFailed(true);
        setError(actions.tutorActionFailed);
      }
    } finally {
      if (resetRef.current === controller) {
        resetRef.current = null;
        setResetting(false);
      }
    }
  }

  const retryHistory = historyFailed && <button type="button" disabled={resetting} onClick={() => setHistoryRetry(value => value + 1)}>
    {getMessages(locale).assessmentRecords.retry}
  </button>;
  return <>
    <header className="tutor-panel-heading">
      <div className="tutor-heading-main">
        <span className="tutor-heading-avatar">{SparkleIcon()}</span>
        <h2 id="tutor-panel-title">{copy.tutor}</h2>
      </div>
      <div className="mode-switch" role="group" aria-label={copy.tutor}>
        <button className={mode === "lecture" ? "selected" : ""} onClick={() => { modeSelection.current++; setMode("lecture"); }} type="button" disabled={busy || resetting || feedback.active}>{copy.lecture}</button>
        <button className={mode === "socratic" ? "selected" : ""} onClick={() => { modeSelection.current++; setMode("socratic"); }} type="button" disabled={busy || resetting || feedback.active}>{copy.socratic}</button>
      </div>
      <button type="button" className="tutor-new-chat" onClick={() => void newChat()} disabled={resetting || feedback.active}>
        <span className="tutor-new-chat-plus" aria-hidden="true">+</span>{copy.newChat}
      </button>
      {onClose ? <button type="button" className="tutor-close" aria-label={copy.closeTutor} onClick={onClose}>{CloseIcon()}</button> : null}
    </header>
    {feedback.hint}
    <div className="tutor-messages" ref={listRef}>
      {welcome && <TutorMessage role="assistant" locale={locale} courseId={courseId} content={welcome} createdAt={openedAt} you={copy.you}/>}
      {messages.map((message, index) => <TutorMessage key={message.id ?? `${index}-${message.role}`}
        locale={locale} courseId={courseId} role={message.role} content={message.content} createdAt={message.createdAt}
        busy={busy} you={copy.you} copyText={copyText}
        disabled={resetting || feedback.active || index !== messages.findLastIndex(item => item.role === "user")}
        {...feedback.rowProps(index)}
        onRetry={() => void sendMessage(message.content, message)} onUndo={() => void undo(message)}
        extraActions={<>
          {message.coursewareSuggestion && messages.some((row) => row.courseware?.instanceId === message.coursewareSuggestion?.instanceId) &&
            <button type="button" onClick={() => {
              const suggestion = message.coursewareSuggestion!;
              setSelectedExperiment(suggestion.instanceId);
              setAppliedSuggestion({ ...suggestion });
            }}>{coursewareCopy.apply}</button>}
        </>}>
        {message.courseware && <CoursewarePlayer writes={writes} ownerId={ownerId}
          locale={locale} courseId={courseId} lessonId={lessonId}
          reference={message.courseware.reference} card={message.courseware}
          conversationId={conversationId} restored={snapshots.current[message.courseware.instanceId]}
          initialOpen={index === messages.length - 1}
          suggestion={appliedSuggestion}
          onState={(state) => { snapshots.current[message.courseware!.instanceId] = state; }}
          onAsk={() => {
            setSelectedExperiment(message.courseware!.instanceId);
            textareaRef.current?.focus();
          }}
        />}
      </TutorMessage>)}
      {historyFailed && !notice && retryHistory}
      {!loadingHistory && !historyFailed && !messages.length && !welcome ? <p className="tutor-empty">{copy.askTutor}</p> : null}
    </div>
    {feedback.receipt}
    {feedback.active ? feedback.form : <TutorComposer textareaRef={textareaRef} input={input} onChange={setInput} disabled={resetting}
      busy={loadingHistory || historyFailed || busy} onSubmit={send} placeholder={copy.askTutorPlaceholder} send={copy.send}>
      {selectedCard && <p className="tutor-courseware-focus">{coursewareCopy.asking} {selectedCard.reference.manifest.title} <button type="button" onClick={() => setSelectedExperiment("none")}>{coursewareCopy.clear}</button></p>}
    </TutorComposer>}
    {notice ? <PortalDialog labelledBy="tutor-notice-title" describedBy="tutor-notice-message" onClose={closeNotice}>
      <h2 id="tutor-notice-title">{error ? actions.tutorErrorTitle : feedbackText.noticeTitle}</h2>
      <p id="tutor-notice-message" role={error ? "alert" : "status"}>{notice}</p>
      {retryHistory}
      <button type="button" onClick={closeNotice}>{actions.tutorErrorClose}</button>
    </PortalDialog> : null}
  </>;
}
