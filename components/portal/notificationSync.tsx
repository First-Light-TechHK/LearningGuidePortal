"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { fetchNotifications, setNotificationRead, UNREAD_EVENT } from "./notificationsClient";
import type { LearnerNotificationItem } from "@/services/notifications/types";

type Notice = Awaited<ReturnType<typeof setNotificationRead>>["notification"];
type Update = (count: number, notice?: Notice) => void;
type Query = Parameters<typeof fetchNotifications>[0];

export function updatedRows(items: LearnerNotificationItem[], notice: Notice) {
  return items.map(item => item.id === notice.id ? { ...item, read: notice.read, readAt: notice.readAt, unread: !notice.read } : item);
}

// Each signed-in page owns a channel. Retiring it with the page prevents a
// late keepalive response from changing another account's list or badge.
export function createInbox(locale: Query["locale"]) {
  const listeners = new Set<Update>();
  const writes = new Map<string, { read: boolean; result: Promise<void> }>();
  let revision = 0, sequence = 0, applied = 0, overlap = false;
  function notify(count: number, notice?: Notice) {
    for (const listener of listeners) listener(count, notice);
  }

  async function load(query: Query) {
    const order = ++sequence;
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = revision;
      const page = await fetchNotifications(query);
      query.signal?.throwIfAborted();
      // A confirmed write overtook this read. Re-read its actual page once,
      // including cursor/filter, so stale rows cannot undo the confirmation.
      if (before !== revision) continue;
      if (order > applied) { applied = order; notify(page.unreadCount); }
      return page;
    }
    throw new Error("Notification page changed during refresh.");
  }

  function mark(id: string, read: boolean, keepalive = false): Promise<void> {
    const pending = writes.get(id);
    if (pending) return pending.read === read ? pending.result : pending.result.then(() => mark(id, read, keepalive));
    if (writes.size) overlap = true;
    const result = setNotificationRead(id, read, { keepalive }).then(({ notification, unreadCount }) => {
      if (notification.id !== id || notification.read !== read) throw new Error("Unexpected notification confirmation.");
      revision++;
      notify(unreadCount, notification);
    }).finally(() => {
      writes.delete(id);
      if (overlap && !writes.size) {
        overlap = false;
        // Responses for different rows need not arrive in commit order.
        if (listeners.size) void load({ filter: "all", limit: 1, locale }).catch(() => undefined);
      }
    });
    writes.set(id, { read, result });
    return result;
  }
  return { load, mark, listeners };
}

const Inbox = createContext<ReturnType<typeof createInbox> | null>(null);
export function NotificationScope({ children, locale }: { children: ReactNode; locale: Query["locale"] }) {
  const [inbox] = useState(() => createInbox(locale));
  return <Inbox.Provider value={inbox}>{children}</Inbox.Provider>;
}
export function useInbox(locale: Query["locale"], update: Update) {
  const shared = useContext(Inbox);
  const [inbox] = useState(() => shared ?? createInbox(locale));
  useEffect(() => {
    inbox.listeners.add(update);
    const legacy = (event: Event) => update(Number((event as CustomEvent<number>).detail) || 0);
    window.addEventListener(UNREAD_EVENT, legacy);
    return () => {
      inbox.listeners.delete(update);
      window.removeEventListener(UNREAD_EVENT, legacy);
    };
  }, [inbox, update]);
  return inbox;
}
