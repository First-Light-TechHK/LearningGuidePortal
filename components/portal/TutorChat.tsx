"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import { PortalDialog } from "./PortalDialog";
import { TutorAnswer } from "./TutorAnswer";
import { tutorAnswerPlainText } from "@/lib/tutorAnswer";
import { getMessages } from "@/lib/i18n/messages";
import { Copy as CopyIcon, MessageSquarePlus, RotateCw, Undo2 } from "lucide-react";
import { TutorRequestError, tutorErrorMessage } from "./tutorChatError";
import { TutorFeedbackDialog, feedbackCopy } from "./TutorFeedbackDialog";
import { feedbackCommand } from "@/modules/tutor-feedback/feedback";
import { CoursewarePlayer } from "./CoursewarePlayer";
import type { CoursewareCard, CoursewareQuestion, CoursewareState, CoursewareSuggestion, TutorCoursewareEvent } from "@/contracts/courseware";

type TutorMode = "lecture" | "socratic";
type Message = { id?: string; role: "user" | "assistant"; content: string; createdAt?: string; courseware?: CoursewareCard; coursewareSuggestion?: CoursewareSuggestion; pendingRetry?: { mode: TutorMode; courseware?: CoursewareQuestion | null; answerId?: string } };
type History = { id: string; mode?: TutorMode; messages: Message[]; coursewareStates?: Record<string, CoursewareState> };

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

function formatTime(value: string | undefined, locale: "en-GB" | "zh-CN") {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(date);
}

function SparkleIcon() {
  return <svg width="28" height="28" viewBox="0 0 28 28" fill="none" aria-hidden="true"><path d="M14 3.5L16.9167 11.0833L24.5 14L16.9167 16.9167L14 24.5L11.0833 16.9167L3.5 14L11.0833 11.0833L14 3.5ZM23.3333 18.6667L24.5 22.1667L28 23.3333L24.5 24.5L23.3333 28L22.1667 24.5L18.6667 23.3333L22.1667 22.1667L23.3333 18.6667Z" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" stroke="#005CFF"/></svg>;
}

function CloseIcon() {
  return <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M5 5L15 15M15 5L5 15" stroke="#667085" strokeWidth="1.6" strokeLinecap="round"/></svg>;
}

/** 与 CSS `.tutor-composer textarea` 的 max-height 同步；10 行后出现滚动条。 */
const MAX_TEXTAREA_HEIGHT = 196;

export function TutorChat({ locale, courseId, lessonId, copy, onClose, getLessonCourseware }: { locale: "en-GB" | "zh-CN"; courseId: string; lessonId: string; copy: Copy; onClose?: () => void; getLessonCourseware?: () => CoursewareQuestion | null }) {
  const actions = getMessages(locale).learning;
  const coursewareCopy = getMessages(locale).courseware;
  const [mode, setMode] = useState<TutorMode>("lecture");
  const [loadingHistory, setLoadingHistory] = useState(true);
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
  const [feedbackTarget, setFeedbackTarget] = useState<{ id: string; messages: Message[] } | null>(null);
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
  const snapshots = useRef<Record<string, CoursewareState>>({});
  const [selectedExperiment, setSelectedExperiment] = useState("");
  const [appliedSuggestion, setAppliedSuggestion] = useState<CoursewareSuggestion>();
  const selectedCard = messages.find((item) => item.courseware?.instanceId === selectedExperiment)?.courseware;

  /** textarea 自动增高，超过 10 行（max-height 196px）受 CSS 约束出现滚动条。 */
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT) + "px";
  }, [input]);

  useEffect(() => {
    const generation = ++generationRef.current;
    const selectedBeforeLoad = modeSelection.current;
    const history = new AbortController();
    initialHistoryRef.current = history;
    setLoadingHistory(true);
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
    void fetch(`/api/ai-tutor?courseId=${encodeURIComponent(courseId)}&lessonId=${encodeURIComponent(lessonId)}&mode=${mode}&locale=${locale}`, { signal: history.signal })
      .then(async (response) => {
        if (!response.ok) return null;
        return await response.json() as { conversation?: History; welcome?: string };
      })
      .then((data) => {
        if (!history.signal.aborted && generationRef.current === generation && data) {
          setConversationId(data.conversation?.id || "");
          const storedMode = data.conversation?.mode;
          if (modeSelection.current === selectedBeforeLoad && (storedMode === "lecture" || storedMode === "socratic")) {
            setMode(storedMode);
          }
          snapshots.current = data.conversation?.coursewareStates ?? {};
          setMessages(data.conversation?.messages || []);
          setWelcome(typeof data.welcome === "string" ? data.welcome : "");
        }
      })
      .catch(() => undefined)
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
  }, [courseId, lessonId, locale]);

  useEffect(() => {
    const node = listRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages, welcome, busy]);

  useEffect(() => {
    let active = true;
    const sequence = feedbackCommandRef.current;
    void fetch("/api/ai-tutor/feedback", { cache: "no-store" })
      .then(response => response.ok ? response.json() : null)
      .then(result => {
        if (active && sequence === feedbackCommandRef.current) setFeedbackEnabled(result?.enabled === true);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  async function sendMessage(message: string, retry?: Message) {
    if (!message.trim() || busy || initialHistoryRef.current || requestRef.current || resetRef.current) return;
    const pendingRetry = retry?.pendingRetry;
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
    const fetchHistory = () => fetch(`/api/ai-tutor?courseId=${encodeURIComponent(courseId)}&lessonId=${encodeURIComponent(lessonId)}&mode=${mode}&locale=${locale}`, { signal: controller.signal });
    let answerId = pendingRetry?.answerId;
    let courseware = pendingRetry?.courseware;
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
      const response = await fetch("/api/ai-tutor", { method: "POST", headers: { "Content-Type": "application/json", "Accept": "application/x-ndjson" }, body: JSON.stringify({ courseId, lessonId, mode: requestMode, message, conversationId, locale, ...(retryAt ? { action: "retry", lastUserAt: retryAt } : { courseware }) }), signal: controller.signal });
      if (generationRef.current !== generation) return;
      if (!response.ok) throw new TutorRequestError(response.status, await response.text().catch(() => ""));
      setConversationId(response.headers.get("X-Conversation-Id") || conversationId);
      answerId = response.headers.get("X-Tutor-Answer-Id") ?? undefined;
      if (!response.body) throw new TutorRequestError(null, "");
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
            const event = JSON.parse(line) as TutorCoursewareEvent;
            if ("delta" in event) answer += event.delta;
            else if ("courseware" in event) card = event.courseware;
            else if ("coursewareSuggestion" in event) suggestion = event.coursewareSuggestion;
            else if ("done" in event) {
              complete = true;
              userCreatedAt = event.userCreatedAt;
            }
          }
        } else answer += text;
        setMessages([...next.slice(0, -1), { role: "assistant", content: answer, createdAt }]);
      }
      if (structured && !complete) throw new TutorRequestError(null, "");
      if (!structured) answer += decoder.decode();
      if (generationRef.current === generation) {
        const savedQuestion = userCreatedAt ? { ...question, createdAt: userCreatedAt } : question;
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
      if (generationRef.current !== generation) return;
      // REQ-0140: never show the API body (JSON) to the learner, only a fixed localised line.
      setError(requestError instanceof TutorRequestError ? tutorErrorMessage(locale, requestError.status, requestError.body) : tutorErrorMessage(locale, null, ""));
      setMessages(retryAt ? messages : [...prior, { ...question, pendingRetry: { mode: requestMode, courseware, answerId } }]);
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
    if (resetRef.current) return;
    const command = feedbackCommand(input);
    if (!command) { void sendMessage(input.trim()); return; }
    const sequence = ++feedbackCommandRef.current;
    setInput("");
    feedbackSaveQueue.current = feedbackSaveQueue.current.then(async () => {
      const result = await fetch("/api/ai-tutor/feedback", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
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
    if (resetRef.current || requestRef.current) return;
    if (message.pendingRetry) {
      setMessages(messages.filter((item) => item !== message));
      setInput(message.content);
      return;
    }
    if (!window.confirm(actions.tutorUndoConfirm)) return;
    const generation = generationRef.current;
    const controller = new AbortController();
    requestRef.current = controller;
    setBusy(true);
    try {
      const response = await fetch("/api/ai-tutor", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ courseId, lessonId, conversationId, lastUserAt: message.createdAt }), signal: controller.signal });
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
    if (resetRef.current) return;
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
      const response = await fetch(`/api/ai-tutor?courseId=${encodeURIComponent(courseId)}&lessonId=${encodeURIComponent(lessonId)}&mode=${mode}&reset=1`, { method: "DELETE", signal: controller.signal });
      if (!response.ok) throw new Error();
      const { conversationId: nextId } = await response.json() as { conversationId?: string };
      if (generationRef.current !== generation) return;
      if (!nextId) throw new Error();
      setConversationId(nextId);
      setInput("");
      setMessages([]);
      snapshots.current = {};
      setSelectedExperiment("");
      setAppliedSuggestion(undefined);
      setFeedbackTarget(null);
    } catch {
      if (generationRef.current === generation) setError(actions.tutorActionFailed);
    } finally {
      if (resetRef.current === controller) {
        resetRef.current = null;
        setResetting(false);
      }
    }
  }

  return <>
    <header className="tutor-panel-heading">
      <div className="tutor-heading-main">
        <span className="tutor-heading-avatar">{SparkleIcon()}</span>
        <h2 id="tutor-panel-title">{copy.tutor}</h2>
      </div>
      <div className="mode-switch" role="group" aria-label={copy.tutor}>
        <button className={mode === "lecture" ? "selected" : ""} onClick={() => { modeSelection.current++; setMode("lecture"); }} type="button" disabled={busy || resetting}>{copy.lecture}</button>
        <button className={mode === "socratic" ? "selected" : ""} onClick={() => { modeSelection.current++; setMode("socratic"); }} type="button" disabled={busy || resetting}>{copy.socratic}</button>
      </div>
      <button type="button" className="tutor-new-chat" onClick={() => void newChat()} disabled={resetting}>
        <span className="tutor-new-chat-plus" aria-hidden="true">+</span>{copy.newChat}
      </button>
      {onClose ? <button type="button" className="tutor-close" aria-label={copy.closeTutor} onClick={onClose}>{CloseIcon()}</button> : null}
    </header>
    <div className="tutor-messages" ref={listRef}>
      {welcome ? <div className="tutor-message-row assistant">
        <div className="tutor-message-line">
          <div className="tutor-message-bubble-wrap">
            <span className="tutor-avatar tutor-avatar-ai" aria-hidden="true">AI</span>
            <div className="tutor-message assistant">{welcome ? <TutorAnswer text={welcome} courseId={courseId} sourcesLabel={actions.tutorSources} locale={locale} /> : null}</div>
            <time className="tutor-message-time" dateTime={openedAt}>{formatTime(openedAt, locale)}</time>
          </div>
        </div>
      </div> : null}
      {messages.map((message, index) => <div className={`tutor-message-row ${message.role}`} key={message.id ?? `${index}-${message.role}`}>
        <div className="tutor-message-line">
          <div className="tutor-message-bubble-wrap">
            <span className={`tutor-avatar ${message.role === "assistant" ? "tutor-avatar-ai" : "tutor-avatar-user"}`} aria-hidden="true">
              {message.role === "assistant" ? "AI" : Array.from(copy.you)[0]}
            </span>
            <div className={`tutor-message ${message.role}`}>{message.content ? <TutorAnswer text={message.content} courseId={courseId} sourcesLabel={actions.tutorSources} locale={locale} /> : (busy ? <p>...</p> : null)}</div>
            <time className="tutor-message-time" dateTime={message.createdAt}>{formatTime(message.createdAt, locale)}</time>
          </div>
        </div>
        {message.courseware && <CoursewarePlayer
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
        <div className="tutor-message-actions">
          {message.coursewareSuggestion && messages.some((row) => row.courseware?.instanceId === message.coursewareSuggestion?.instanceId) &&
            <button type="button" onClick={() => {
              const suggestion = message.coursewareSuggestion!;
              setSelectedExperiment(suggestion.instanceId);
              setAppliedSuggestion({ ...suggestion });
            }}>{coursewareCopy.apply}</button>}
          {message.role === "assistant" ? <>
            <details><summary aria-label={actions.tutorCopy} title={actions.tutorCopy}><CopyIcon size={15} /></summary><div className="tutor-copy-menu">
              <button type="button" disabled={!message.content} onClick={() => void copyText(tutorAnswerPlainText(message.content, actions.tutorSources))}>{actions.tutorCopyPlain}</button>
              <button type="button" disabled={!message.content} onClick={() => void copyText(message.content)}>{actions.tutorCopyMarkdown}</button>
            </div></details>
            {feedbackEnabled && message.id && message.content && !busy &&
              <button type="button" className="tutor-feedback-action" aria-label={feedbackText.open} title={feedbackText.open} onClick={() => setFeedbackTarget({ id: message.id!, messages })}>
                <MessageSquarePlus size={15} aria-hidden="true" />
              </button>}
          </> : <>
            <button type="button" aria-label={actions.tutorCopy} title={actions.tutorCopy} onClick={() => void copyText(message.content)}><CopyIcon size={15} /></button>
            <button type="button" aria-label={actions.tutorRetry} title={actions.tutorRetry} disabled={busy || resetting || index !== messages.findLastIndex((item) => item.role === "user")} onClick={() => void sendMessage(message.content, message)}><RotateCw size={15} /></button>
            <button type="button" aria-label={actions.tutorUndo} title={actions.tutorUndo} disabled={busy || resetting || index !== messages.findLastIndex((item) => item.role === "user")} onClick={() => void undo(message)}><Undo2 size={15} /></button>
          </>}
        </div>
      </div>)}
      {!messages.length && !welcome ? <p className="tutor-empty">{copy.askTutor}</p> : null}
    </div>
    <form className="tutor-composer" onSubmit={send}>
      {selectedCard && <p className="tutor-courseware-focus">{coursewareCopy.asking} {selectedCard.reference.manifest.title} <button type="button" onClick={() => setSelectedExperiment("none")}>{coursewareCopy.clear}</button></p>}
      <textarea ref={textareaRef} value={input} disabled={resetting} onChange={(event) => setInput(event.target.value)} placeholder={copy.askTutorPlaceholder} maxLength={4000} rows={2} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (!resetRef.current) event.currentTarget.form?.requestSubmit(); } }}/>
      <button className="portal-button portal-button-primary" disabled={loadingHistory || busy || resetting || !input.trim()}>{copy.send}</button>
    </form>
    {feedbackTarget && <TutorFeedbackDialog locale={locale} courseId={courseId} lessonId={lessonId} conversationId={conversationId}
      messages={feedbackTarget.messages} endId={feedbackTarget.id} onClose={() => setFeedbackTarget(null)} />}
    {notice ? <PortalDialog labelledBy="tutor-notice-title" describedBy="tutor-notice-message" onClose={closeNotice}>
      <h2 id="tutor-notice-title">{error ? actions.tutorErrorTitle : feedbackText.noticeTitle}</h2>
      <p id="tutor-notice-message" role={error ? "alert" : "status"}>{notice}</p>
      <button type="button" onClick={closeNotice}>{actions.tutorErrorClose}</button>
    </PortalDialog> : null}
  </>;
}
