"use client";

import { useEffect, type FormEvent, type ReactNode, type RefObject } from "react";
import { Copy as CopyIcon, RotateCw, Undo2 } from "lucide-react";
import { getMessages } from "@/lib/i18n/messages";
import type { Locale } from "@/lib/i18n/config";
import { tutorAnswerPlainText } from "@/lib/tutorAnswer";
import { TutorAnswer } from "./TutorAnswer";

function formatTime(value: string | undefined, locale: Locale) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(date);
}

export function TutorMessage({ locale, courseId, role, content, createdAt, busy, you, copyText, onRetry, onUndo,
  disabled, children, extraActions, retryLabel, undoLabel, picked, selection }: {
  locale: Locale; courseId?: string; role: "assistant" | "user"; content: string; createdAt?: string;
  busy?: boolean; you: string; copyText?: (text: string) => void;
  onRetry?: () => void; onUndo?: () => void; disabled?: boolean; children?: ReactNode;
  extraActions?: ReactNode; retryLabel?: string; undoLabel?: string;
  picked?: boolean;
  selection?: { label: string; disabled: boolean; toggle: () => void };
}) {
  const actions = getMessages(locale).learning;
  const assistant = role === "assistant";
  const retry = retryLabel ?? actions.tutorRetry;
  const undo = undoLabel ?? actions.tutorUndo;
  return <div className={`tutor-message-row ${role}${picked ? " tutor-picked" : ""}`}>
    <div className="tutor-message-line">
      <div className="tutor-message-bubble-wrap">
        {selection && <input type="checkbox" className="tutor-turn-check" aria-label={selection.label}
          checked={!!picked} disabled={selection.disabled} onChange={event => {
            const input = event.currentTarget;
            selection.toggle();
            if (input.checked) requestAnimationFrame(() => input.scrollIntoView({ block: "nearest" }));
          }} />}
        <span className={`tutor-avatar ${assistant ? "tutor-avatar-ai" : "tutor-avatar-user"}`} aria-hidden="true">
          {assistant ? "AI" : Array.from(you)[0]}
        </span>
        <div className={`tutor-message ${role}`} onClick={selection && !selection.disabled ? event => {
          if ((event.target as Element).closest("a, button, input, select, textarea, summary, [role=button]")) return;
          if (window.getSelection()?.type === "Range") return;
          const check = event.currentTarget.parentElement?.querySelector<HTMLInputElement>(".tutor-turn-check");
          check?.focus({ preventScroll: true });
          check?.click();
        } : undefined}>{content ? <TutorAnswer text={content} courseId={courseId} sourcesLabel={actions.tutorSources} locale={locale}/> : (busy ? <p>...</p> : null)}</div>
        {createdAt && <time className="tutor-message-time" dateTime={createdAt}>{formatTime(createdAt, locale)}</time>}
      </div>
    </div>
    {children}
    {copyText && <div className="tutor-message-actions">
      {assistant ? <details>
        <summary aria-label={actions.tutorCopy} title={actions.tutorCopy}><CopyIcon size={15}/></summary>
        <div className="tutor-copy-menu">
          <button type="button" disabled={!content} onClick={() => copyText(tutorAnswerPlainText(content, actions.tutorSources))}>{actions.tutorCopyPlain}</button>
          <button type="button" disabled={!content} onClick={() => copyText(content)}>{actions.tutorCopyMarkdown}</button>
        </div>
      </details> : <>
        <button type="button" aria-label={actions.tutorCopy} title={actions.tutorCopy} onClick={() => copyText(content)}><CopyIcon size={15}/></button>
        {onRetry && <button type="button" aria-label={retry} title={retry} disabled={busy || disabled} onClick={onRetry}><RotateCw size={15}/></button>}
        {onUndo && <button type="button" aria-label={undo} title={undo} disabled={busy || disabled} onClick={onUndo}><Undo2 size={15}/></button>}
      </>}
      {extraActions}
    </div>}
  </div>;
}

export function TutorComposer({ textareaRef, input, onChange, onSubmit, placeholder, send, disabled, busy, children }: {
  textareaRef: RefObject<HTMLTextAreaElement | null>; input: string; onChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void; placeholder: string; send: string;
  disabled?: boolean; busy: boolean; children?: ReactNode;
}) {
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 196) + "px";
  }, [input, textareaRef]);
  return <form className="tutor-composer" onSubmit={onSubmit}>
    {children}
    <textarea ref={textareaRef} value={input} disabled={disabled} onChange={event => onChange(event.target.value)}
      placeholder={placeholder} aria-label={placeholder} maxLength={4000} rows={2} onKeyDown={event => {
        if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (!busy && !disabled) event.currentTarget.form?.requestSubmit();
        }
      }}/>
    <button type="submit" className="portal-button portal-button-primary" disabled={busy || disabled || !input.trim()}>{send}</button>
  </form>;
}
