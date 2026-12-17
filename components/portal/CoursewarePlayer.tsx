"use client";

import { useEffect, useRef, useState } from "react";
import { coursewareDefaults, coursewareState, type CoursewareCard, type CoursewareReference, type CoursewareState, type CoursewareSuggestion } from "@/contracts/courseware";
import { getMessages } from "@/lib/i18n/messages";
import type { Locale } from "@/lib/i18n/config";
import styles from "./CoursewarePlayer.module.css";

export function CoursewarePlayer({ locale, courseId, lessonId, reference, card, conversationId, restored, initialOpen = false, suggestion, onState, onAsk }: {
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
}) {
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
  const pending = useRef<CoursewareState>(null);
  const latest = useRef<CoursewareState>(restored ?? null);
  const saveQueue = useRef(Promise.resolve());
  const saving = useRef(false);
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
    void fetch(`/api/courseware?${query}`, { cache: "no-store", signal: controller.signal })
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
  }, [attempt, open, courseId, lessonId, instanceId, conversationId, referenceId, releaseId]);

  useEffect(() => {
    async function send(state: CoursewareState) {
      const response = await fetch("/api/courseware", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ courseId, lessonId, conversationId, instanceId, state }),
        keepalive: true,
      });
      if (!response.ok) throw new Error();
    }
    function save(flush = false) {
      if (saving.current && !flush) return;
      const state = pending.current;
      if (!state || !instanceId || !conversationId) return;
      pending.current = null;
      saving.current = true;
      saveQueue.current = saveQueue.current.then(() => send(state)).catch(() => {
        if (latest.current === state) pending.current ??= state;
      }).finally(() => { saving.current = false; });
    }
    const interval = instanceId && conversationId ? setInterval(save, 700) : null;
    const flush = () => save(true);
    window.addEventListener("pagehide", flush);
    return () => {
      if (interval) clearInterval(interval);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [courseId, lessonId, conversationId, instanceId]);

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
      if (JSON.stringify(latest.current) !== JSON.stringify(state)) {
        latest.current = state;
        if (instanceId) pending.current = state;
      }
      onState(state);
    };
    // The iframe has an opaque origin. Only the selected frame receives the private port.
    frame.contentWindow?.postMessage({
      type: "courseware:init", protocol: 1, locale,
      inputs: { ...coursewareDefaults(reference), ...card?.initialInputs },
      restore: latest.current,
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
