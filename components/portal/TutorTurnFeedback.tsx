"use client";

import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { expectedUserJsonHeaders } from "@/lib/expectedUser";
import { feedbackReasons, maxFeedbackTurns, selectedFeedbackTurns } from "@/modules/tutor-feedback/feedback";
import { feedbackCopy } from "./TutorFeedbackDialog";

type Message = { id?: string; role: "user" | "assistant"; content: string };
type Pair = { id: string; question: string; answer: string };
type Receipt = { turns: Pair[]; reason: string; note: string };

const labels = {
  "zh-CN": {
    enabled: "反馈已开启", hint: "点击 AI 回答，连同你的发言一起选中。",
    selected: (n: number) => `已选 ${n} 轮`, included: (n: number) => `含你的 ${n} 条发言和 ${n} 条 AI 回答`,
    limit: `一次最多选择 ${maxFeedbackTurns} 轮问答。`, reason: "反馈原因", cancel: "取消反馈",
    placeholder: "请描述你遇到的问题", send: "发送反馈", stale: "对话已变化，请取消反馈后重新选择问答。",
  },
  "en-GB": {
    enabled: "Feedback on", hint: "Select an AI reply to include your message with it.",
    selected: (n: number) => `${n} turn${n === 1 ? "" : "s"} selected`,
    included: (n: number) => n === 1 ? "Your message and the AI reply" : `${n} messages from you and ${n} AI replies`,
    limit: `Select up to ${maxFeedbackTurns} turns.`, reason: "Feedback reason", cancel: "Cancel feedback",
    placeholder: "Describe the issue", send: "Send feedback", stale: "This conversation has changed. Cancel feedback and select the turns again.",
  },
};

export function useTutorTurnFeedback({ ownerId, courseId, lessonId, locale, conversationId, messages, enabled, blocked, textareaRef, reload }: {
  ownerId?: string; courseId: string; lessonId: string; locale: keyof typeof feedbackCopy;
  conversationId: string; messages: Message[]; enabled: boolean; blocked: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>; reload: () => void;
}) {
  const copy = feedbackCopy[locale];
  const text = labels[locale];
  const [ids, setIds] = useState<string[]>([]);
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const [receipt, setReceipt] = useState<Receipt>();
  const request = useRef<AbortController | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const active = ids.length > 0;
  const locked = blocked || saving || stale;

  function clearSelection() {
    setIds([]);
    setReason("");
    setNote("");
    setError("");
    setStale(false);
  }

  useEffect(() => {
    clearSelection();
    setReceipt(undefined);
    setSaving(false);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [ownerId, courseId, lessonId, locale, conversationId, enabled]);

  function finish() {
    clearSelection();
    if (stale) reload();
    requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
  }

  // Intercept Escape inside this chat before the native drawer closes.
  useEffect(() => {
    const container = form.current?.parentElement;
    if (!active || !container) return;
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      if (!request.current) finish();
    }
    container.addEventListener("keydown", escape);
    return () => container.removeEventListener("keydown", escape);
  }, [active, stale]);

  function toggle(id: string) {
    if (locked || request.current) return;
    if (!ids.includes(id) && ids.length >= maxFeedbackTurns) {
      setError(text.limit);
      return;
    }
    setReceipt(undefined);
    setError("");
    if (ids.includes(id)) {
      if (ids.length === 1) finish();
      else setIds(ids.filter(value => value !== id));
    } else {
      setIds([...ids, id]);
    }
  }

  function rowProps(index: number) {
    if (!enabled) return {};
    const row = messages[index];
    const question = messages[index - 1];
    const id = row.role === "assistant" ? row.id : messages[index + 1]?.id;
    const picked = !!id && ids.includes(id);
    if (row.role !== "assistant" || !id || !row.content.trim() || !conversationId ||
      question?.role !== "user" || !question.content.trim()) return { picked };
    return {
      picked,
      selection: {
        label: `${copy.open} · ${question.content.slice(0, 70)}`, disabled: locked,
        toggle: () => toggle(id),
      },
    };
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reason || !active || locked || request.current) return;
    const pairs = selectedFeedbackTurns(messages, ids);
    if (!pairs) { setStale(true); return; }
    const turns = pairs.map(({ question, answer }) => ({ id: answer.id!, question: question.content, answer: answer.content }));
    const controller = new AbortController();
    request.current = controller;
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/ai-tutor/feedback", {
        method: "POST", headers: expectedUserJsonHeaders(ownerId),
        body: JSON.stringify({ courseId, lessonId, conversationId, answerIds: turns.map(t => t.id), reason, note }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      });
      if (controller.signal.aborted) return;
      if (response.status === 409 || response.status === 404) { setStale(true); return; }
      if (!response.ok) {
        setError(response.status === 413 ? copy.large : copy.retry);
        return;
      }
      const result = await response.json() as { ok?: boolean; id?: string; reason?: string; note?: string };
      if (controller.signal.aborted) return;
      const reasonIndex = feedbackReasons.findIndex(value => value === (result.reason ?? reason));
      if (result.ok !== true || typeof result.id !== "string" || !result.id || reasonIndex < 0 ||
        (result.note != null && typeof result.note !== "string")) { setError(copy.retry); return; }
      setReceipt({ turns, reason: copy.reasons[reasonIndex], note: result.note ?? note.trim() });
      finish();
    } catch {
      if (!controller.signal.aborted) setError(copy.retry);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setSaving(false);
      }
    }
  }

  return {
    active, rowProps, hideReceipt: () => setReceipt(undefined),
    hint: enabled && <div className="tutor-feedback-hint"><strong>{text.enabled}</strong> {text.hint}</div>,
    receipt: enabled && receipt && <details className="tutor-feedback-receipt">
      <summary>{copy.sent} · {text.selected(receipt.turns.length)} · {receipt.reason}</summary>
      <div>
        {receipt.note && <p>{receipt.note}</p>}
        {receipt.turns.map(turn => <div key={turn.id}>
          <p><strong>{copy.student}</strong> {turn.question}</p>
          <p><strong>{copy.tutor}</strong> {turn.answer}</p>
        </div>)}
      </div>
    </details>,
    form: <form ref={form} className="tutor-turn-feedback" onSubmit={submit} aria-busy={saving}>
      <div aria-live="polite"><strong>{text.selected(ids.length)}</strong> · {text.included(ids.length)}</div>
      <button type="button" disabled={saving} onClick={finish}>{text.cancel}</button>
      <div className="tutor-feedback-fields">
        <label>{text.reason}<select name="reason" required disabled={locked} value={reason} onChange={event => setReason(event.target.value)}>
          <option value="">{copy.choose}</option>
          {feedbackReasons.map((value, i) => <option key={value} value={value}>{copy.reasons[i]}</option>)}
        </select></label>
        <label>{copy.note}<textarea name="note" rows={1} maxLength={2000} placeholder={text.placeholder} value={note} disabled={locked}
          onChange={event => {
            const node = event.currentTarget;
            setNote(node.value);
            node.style.height = "auto";
            node.style.height = Math.min(node.scrollHeight + 2, 100) + "px";
          }} /></label>
        <button type="submit" disabled={!reason || locked}>{text.send}</button>
      </div>
      {(error || stale) && <span role="alert">{stale ? text.stale : error}</span>}
    </form>,
  };
}
