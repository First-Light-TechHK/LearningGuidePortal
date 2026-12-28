"use client";

import { expectedUserJsonHeaders } from "@/lib/expectedUser";

import { useState, type FormEvent } from "react";
import { feedbackReasons, maxFeedbackTurns, selectFeedbackTurns } from "@/modules/tutor-feedback/feedback";
import { PortalDialog } from "./PortalDialog";

type Message = { id?: string; role: "user" | "assistant"; content: string };

export const feedbackCopy = {
  "en-GB": {
    open: "Give feedback", noticeTitle: "AI Tutor feedback", enabled: "Feedback is on for your account.", disabled: "Feedback is off for your account.", unavailable: "Feedback is currently unavailable.",
    title: "Give feedback on this conversation", range: "Conversation range", one: "This turn", three: "Last 3 turns", five: "Last 5 turns", custom: "Custom range",
    start: "Start from", preview: "Preview selected conversation", subject: "What are you reporting?", answer: "This answer", conversation: "The selected conversation",
    reason: "Reason", choose: "Choose a reason", reasons: ["Incorrect answer", "Missed my question", "Unclear explanation", "Irrelevant example or source", "Other"],
    note: "Additional details (optional)", submit: "Submit feedback", close: "Close",
    sent: "Feedback submitted", retry: "Could not submit feedback. Please try again.", stale: "This conversation changed. Close the form and select the turns again.",
    large: "This range is too long to submit. Select fewer turns.", discard: "Discard this unsent feedback?", student: "You", tutor: "AI Tutor",
  },
  "zh-CN": {
    open: "反馈此回答", noticeTitle: "AI Tutor 反馈", enabled: "当前账号已开启反馈。", disabled: "当前账号已关闭反馈。", unavailable: "反馈功能暂不可用。",
    title: "反馈这段对话", range: "对话范围", one: "这一轮", three: "最近 3 轮", five: "最近 5 轮", custom: "自定义范围",
    start: "从这轮开始", preview: "预览所选对话", subject: "反馈对象", answer: "这条回答", conversation: "所选整段对话",
    reason: "原因", choose: "请选择原因", reasons: ["回答有误", "没有回答到问题", "讲解不清楚", "示例或来源不相关", "其他"],
    note: "补充说明（选填）", submit: "提交反馈", close: "关闭",
    sent: "已提交反馈", retry: "提交失败，请重试。", stale: "对话已变化，请关闭表单并重新选择问答。",
    large: "所选内容太长，请减少问答轮数。", discard: "放弃未提交的反馈？", student: "你", tutor: "AI Tutor",
  },
} as const;

export function TutorFeedbackDialog({ ownerId, locale, courseId, lessonId, conversationId, endId, messages, onClose }: {
  ownerId?: string;
  locale: keyof typeof feedbackCopy; courseId: string; lessonId: string; conversationId: string;
  endId: string; messages: Message[]; onClose: () => void;
}) {
  const copy = feedbackCopy[locale];
  const [range, setRange] = useState("1");
  const [custom, setCustom] = useState(endId);
  const [scope, setScope] = useState("answer");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState("");
  const end = messages.findIndex((message) => message.id === endId);
  const starts: Message[] = [];
  for (let index = end; index > 0 && starts.length < maxFeedbackTurns; index -= 2) {
    const message = messages[index];
    if (!message.id || !selectFeedbackTurns(messages, message.id, endId)) break;
    starts.unshift(message);
  }
  const startId = range === "custom" ? custom : starts.at(-Math.min(Number(range), starts.length))?.id;
  const turns = startId ? selectFeedbackTurns(messages, startId, endId) : null;
  function close() {
    if (!busy && (receipt || !(reason || note || range !== "1" || scope !== "answer") || window.confirm(copy.discard))) onClose();
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || receipt || !turns || !reason) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/ai-tutor/feedback", {
        method: "POST", headers: expectedUserJsonHeaders(ownerId),
        body: JSON.stringify({ courseId, lessonId, conversationId, startId, endId, scope, reason, note }),
      });
      const result = await response.json() as { ok?: boolean; id?: string };
      if (response.ok && result.ok && result.id) setReceipt(result.id);
      else setError(response.status === 409 || response.status === 404 ? copy.stale : response.status === 413 ? copy.large : copy.retry);
    } catch { setError(copy.retry); }
    finally { setBusy(false); }
  }

  return <PortalDialog labelledBy="tutor-feedback-heading" onClose={close} busy={busy}>
    <h2 id="tutor-feedback-heading">{copy.title}</h2>
    {receipt ? <p role="status">{copy.sent} · {receipt}</p> : <form onSubmit={submit}>
      <fieldset disabled={busy} style={{ display: "grid", gap: 12, minWidth: 0, border: 0, padding: 0 }}>
        <label>{copy.range} <select value={range} onChange={(event) => setRange(event.target.value)}>
          <option value="1">{copy.one}</option><option value="3" disabled={starts.length < 3}>{copy.three}</option>
          <option value="5" disabled={starts.length < 5}>{copy.five}</option><option value="custom">{copy.custom}</option>
        </select></label>
        {range === "custom" && <label>{copy.start} <select value={custom} onChange={(event) => setCustom(event.target.value)}>
          {starts.map((message) => <option key={message.id} value={message.id}>{messages[messages.indexOf(message) - 1].content.slice(0, 80)}</option>)}
        </select></label>}
        <details open>
          <summary>{copy.preview} ({turns?.length ?? 0})</summary>
          <div style={{ maxHeight: 230, overflow: "auto", overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
            {turns?.map(({ question, answer }) => <div key={answer.id}>
              <p><strong>{copy.student}</strong> {question.content}</p><p><strong>{copy.tutor}</strong> {answer.content}</p>
            </div>)}
          </div>
        </details>
        <label>{copy.subject} <select value={scope} onChange={(event) => setScope(event.target.value)}>
          <option value="answer">{copy.answer}</option><option value="range">{copy.conversation}</option>
        </select></label>
        <label>{copy.reason} <select required value={reason} onChange={(event) => setReason(event.target.value)}>
          <option value="">{copy.choose}</option>{feedbackReasons.map((value, index) => <option key={value} value={value}>{copy.reasons[index]}</option>)}
        </select></label>
        <label>{copy.note}<textarea style={{ display: "block", width: "100%" }} value={note} onChange={(event) => setNote(event.target.value)} maxLength={2000} rows={3} /></label>
        <button type="submit" className="portal-button portal-button-primary" disabled={!turns || !reason}>{copy.submit}</button>
      </fieldset>
    </form>}
    {error && <p role="alert">{error}</p>}
    <button type="button" disabled={busy} onClick={close}>{copy.close}</button>
  </PortalDialog>;
}
