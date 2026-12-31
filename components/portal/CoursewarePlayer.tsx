"use client";

import { expectedUserHeaders, expectedUserJsonHeaders } from "@/lib/expectedUser";

import { useEffect, useRef, useState } from "react";
import { coursewareDefaults, coursewareState, type CoursewareCard, type CoursewareReference, type CoursewareState, type CoursewareSuggestion } from "@/contracts/courseware";
import { getMessages } from "@/lib/i18n/messages";
import type { Locale } from "@/lib/i18n/config";
import styles from "./CoursewarePlayer.module.css";

// Lesson-local only. A drawer may disappear while a PUT is still in flight.
type CardWrite = {
  latest: CoursewareState | null;
  pending: CoursewareState | null;
  sending: boolean;
  paused: boolean;
  failures: number;
  flushRequested: boolean;
  notify?: (failed: boolean) => void;
};
export type CoursewareWrites = Map<string, CardWrite>;

type CoursewarePlayerProps = {
  writes?: { dirty?: CoursewareWrites; opening: CoursewareWrites };
  ownerId?: string;
  locale: Locale;
  courseId: string;
  lessonId: string;
  reference: CoursewareReference;
  card?: CoursewareCard;
  conversationId?: string;
  restored?: CoursewareState;
  initialOpen?: boolean;
  suggestion?: CoursewareSuggestion;
  onState: (state: CoursewareState) => void;
  onAsk?: () => void;
};

// An in-flight save or iframe from one card must never supply another card's state.
export function CoursewarePlayer(props: CoursewarePlayerProps) {
  const { ownerId, courseId, lessonId, conversationId, card, reference } = props;
  const scope = JSON.stringify([ownerId, courseId, lessonId, conversationId, card?.instanceId, reference.id, reference.releaseId, reference.versionId]);
  return <ScopedPlayer key={scope} scope={scope} {...props} />;
}

function ScopedPlayer({ scope, writes, ownerId, locale, courseId, lessonId, reference, card, conversationId, restored, initialOpen = false, suggestion, onState, onAsk }: CoursewarePlayerProps & { scope: string }) {
  const copy = getMessages(locale).courseware;
  const [open, setOpen] = useState(initialOpen);
  const [expanded, setExpanded] = useState(false);
  const [url, setUrl] = useState("");
  const [error, setError] = useState<"unavailable" | "withdrawn" | "deleted" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [connected, setConnected] = useState(false);
  const port = useRef<MessagePort>(null);
  const applied = useRef<CoursewareSuggestion>(null);
  const handshake = useRef<ReturnType<typeof setTimeout>>(null);
  const resumed = writes?.dirty?.get(scope) ?? writes?.opening.get(scope);
  const slot = useRef<CardWrite>(resumed ?? {
    latest: restored ?? null, pending: null, sending: false, paused: false, failures: 0, flushRequested: false,
  });
  const [saveFailed, setSaveFailed] = useState(resumed?.paused ?? false);
  const retrySave = useRef<() => void>(null);
  const instanceId = card?.instanceId;
  const referenceId = reference.id;
  const releaseId = reference.releaseId;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ courseId, lessonId, referenceId, releaseId });
    if (instanceId && conversationId) {
      query.set("instanceId", instanceId);
      query.set("conversationId", conversationId);
    }
    void fetch(`/api/courseware?${query}`, { headers: expectedUserHeaders(ownerId), cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          const result = await response.json().catch(() => null) as { code?: string } | null;
          if (!controller.signal.aborted) setError(result?.code === "COURSEWARE_DELETED" ? "deleted" : result?.code === "COURSEWARE_WITHDRAWN" ? "withdrawn" : "unavailable");
          return;
        }
        const value = await response.json() as { url?: string };
        if (!value.url?.startsWith("/api/courseware/files/")) throw new Error();
        if (!controller.signal.aborted) setUrl(value.url);
      })
      .catch(() => { if (!controller.signal.aborted) setError("unavailable"); });
    return () => controller.abort();
  }, [attempt, open, ownerId, courseId, lessonId, instanceId, conversationId, referenceId, releaseId]);

  useEffect(() => {
    if (!instanceId || !conversationId) return;
    const write = slot.current;
    writes?.opening.delete(scope);
    // A reopened card must obtain a fresh grant before any deferred save.
    write.flushRequested = false;
    if (!url || !connected) return;
    write.notify = setSaveFailed;
    setSaveFailed(write.paused);

    async function save() {
      const state = write.pending;
      if (write.sending || write.paused || !state) return;
      write.pending = null;
      write.sending = true;
      let status = 0;
      try {
        const response = await fetch("/api/courseware", {
          method: "PUT",
          headers: expectedUserJsonHeaders(ownerId),
          body: JSON.stringify({ courseId, lessonId, conversationId, instanceId, state }),
          keepalive: true,
        });
        status = response.status;
        if (!response.ok) throw new Error();
        write.failures = 0;
        if (!write.pending) writes?.dirty?.delete(scope);
        write.notify?.(false);
      } catch {
        // Keep newer edits ahead of a failed snapshot. Only transport and server
        // failures get automatic retries, at most twice per failure streak.
        write.pending ??= state;
        write.failures++;
        if ((status > 0 && status < 500) || write.failures >= 3) {
          write.paused = true;
          write.notify?.(true);
        }
      } finally {
        write.sending = false;
        if (write.flushRequested) {
          write.flushRequested = false;
          if (write.pending !== state) void save();
        }
      }
    }
    function flush() {
      if (write.sending) write.flushRequested = !!write.pending;
      else void save();
    }
    retrySave.current = () => {
      if (!write.paused) return;
      write.paused = false;
      write.failures = 0;
      void save();
    };
    const interval = setInterval(save, 700);
    window.addEventListener("pagehide", flush);
    return () => {
      write.notify = undefined;
      retrySave.current = null;
      clearInterval(interval);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [scope, writes, url, connected, ownerId, courseId, lessonId, conversationId, instanceId]);

  useEffect(() => () => {
    port.current?.close();
    if (handshake.current) clearTimeout(handshake.current);
  }, []);

  useEffect(() => {
    if (!suggestion || suggestion.instanceId !== instanceId || applied.current === suggestion) return;
    if (!open) setOpen(true);
    if (connected && port.current) {
      port.current.postMessage({ type: "apply", inputs: suggestion.inputs });
      applied.current = suggestion;
    }
  }, [suggestion, instanceId, open, connected]);

  function connect(frame: HTMLIFrameElement) {
    if (reference.manifest.protocol !== 1) return;
    port.current?.close();
    if (handshake.current) clearTimeout(handshake.current);
    const { port1, port2 } = new MessageChannel();
    port.current = port1;
    handshake.current = setTimeout(() => setError("unavailable"), 4000);
    port1.onmessage = ({ data }) => {
      if (data?.type !== "state") return;
      const state = coursewareState(reference, data.state);
      if (!state) return;
      if (handshake.current) {
        clearTimeout(handshake.current);
        handshake.current = null;
        setConnected(true);
        setError(null);
      }
      const write = slot.current;
      if (JSON.stringify(write.latest) !== JSON.stringify(state)) {
        write.latest = state;
        if (instanceId && conversationId) {
          write.pending = state;
          writes?.dirty?.set(scope, write);
        }
      }
      onState(state);
    };
    // The iframe has an opaque origin. Only the selected frame receives the private port.
    frame.contentWindow?.postMessage({
      type: "courseware:init", protocol: 1, locale,
      inputs: { ...coursewareDefaults(reference), ...card?.initialInputs },
      restore: slot.current.latest,
    }, "*", [port2]);
  }

  return <section className={`${styles.player} ${expanded ? styles.expanded : ""}`} aria-label={reference.manifest.title}>
    <div className={styles.header}>
      <strong>{reference.manifest.title}</strong>
      <div className={styles.actions}>
        {!open && <button type="button" onClick={() => setOpen(true)}>{copy.open}</button>}
        {open && url && <button type="button" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>{expanded ? copy.collapse : copy.expand}</button>}
        {connected && onAsk && <button type="button" onClick={onAsk}>{copy.ask}</button>}
      </div>
    </div>
    {reference.guide && <p className={styles.guide}>{reference.guide}</p>}
    {open && !url && !error && <p role="status">{copy.loading}</p>}
    {saveFailed && url && !error && <div role="alert" className={styles.error}>
      {copy.unavailable} <button type="button" onClick={() => retrySave.current?.()}>{copy.retry}</button>
    </div>}
    {error && <div role="alert" className={styles.error}>
      {copy[error]} {error !== "deleted" && <button type="button" onClick={() => {
        setError(null);
        setUrl("");
        setConnected(false);
        setAttempt((n) => n + 1);
      }}>{copy.retry}</button>}
    </div>}
    {url && <iframe
      className={styles.frame}
      title={reference.manifest.title}
      src={url}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      onLoad={(event) => connect(event.currentTarget)}
    />}
  </section>;
}
