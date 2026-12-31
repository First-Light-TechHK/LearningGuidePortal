"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { keepFocusInDialog } from "@/lib/dialogFocus";
import styles from "./portal-dialog.module.css";

const bodyScrollLocks = new WeakMap<HTMLElement, { count: number; overflow: string }>();

function lockBodyScroll(body: HTMLElement): () => void {
  const lock = bodyScrollLocks.get(body) ?? { count: 0, overflow: body.style.overflow };
  if (lock.count === 0) {
    bodyScrollLocks.set(body, lock);
    body.style.overflow = "hidden";
  }
  lock.count++;

  return () => {
    lock.count--;
    if (lock.count === 0) {
      body.style.overflow = lock.overflow;
      bodyScrollLocks.delete(body);
    }
  };
}

/** Shared native modal: top-layer backdrop, focus containment and Escape handling. */
export function PortalDialog({ children, className, labelledBy, describedBy, onClose, busy = false, portal = false, closeOnBackdrop = false }: {
  children: ReactNode; className?: string; labelledBy: string; describedBy?: string; onClose: () => void; busy?: boolean; portal?: boolean; closeOnBackdrop?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [target, setTarget] = useState<HTMLElement | null>(null);
  useEffect(() => { if (portal || !className) setTarget(document.body); }, [portal, className]);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    node.showModal();
    const unlockBodyScroll = lockBodyScroll(node.ownerDocument.body);
    return () => {
      node.close();
      unlockBodyScroll();
      previousFocus?.focus();
    };
  }, [target]);
  const content = <dialog ref={dialog} className={className || styles.dialog} aria-labelledby={labelledBy} aria-describedby={describedBy} aria-busy={busy} onKeyDown={keepFocusInDialog} onMouseDown={event => { if (closeOnBackdrop && event.target === event.currentTarget && !busy) onClose(); }} onCancel={event => { event.preventDefault(); event.stopPropagation(); if (event.target === event.currentTarget && !busy) onClose(); }}>{children}</dialog>;
  return portal || !className ? (target ? createPortal(content, target) : null) : content;
}
