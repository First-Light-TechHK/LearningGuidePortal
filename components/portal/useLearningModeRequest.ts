"use client";

import { expectedUserJsonHeaders } from "@/lib/expectedUser";
import { useEffect, useRef } from "react";
import type { CourseLearningModeInput, CourseLearningModeResult } from "@/contracts/course-learning-mode";
import type { Locale } from "@/lib/i18n/config";

type ModeResponse = { ok?: boolean; code?: string; data?: CourseLearningModeResult };

// Both entry and in-lesson mode changes must release their controls on a
// stalled response. A request from a previous page must never navigate.
export function useLearningModeRequest(courseId: string, locale: Locale, target?: string, ownerId?: string) {
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => {
    current.current?.abort();
    current.current = null;
  }, [courseId, locale, target, ownerId]);

  return async (input: CourseLearningModeInput) => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`/api/courses/${encodeURIComponent(courseId)}/learning-mode`, {
        method: "PUT",
        headers: { ...expectedUserJsonHeaders(ownerId), "Content-Language": locale },
        keepalive: input.intent !== "entry",
        signal: controller.signal,
        body: JSON.stringify(input),
      });
      const result = await response.json() as ModeResponse;
      controller.signal.throwIfAborted();
      return { response, result };
    } catch (error) {
      if (current.current !== controller) return null;
      throw error;
    } finally {
      clearTimeout(timer);
      if (current.current === controller) current.current = null;
    }
  };
}
