"use client";

import { useEffect, useState } from "react";
import type { StudyGroupDialogKind } from "@/modules/group-study/uiState";
import { STUDY_GROUP_REQUEST_TIMEOUT_MS, studyGroupPath, studyGroupRequest, type StudyGroupDetail } from "./studyGroupClient";

type Lesson = { id: string; title: string };
type TutorStatus = "online" | "offline";
export type TutorOption = { status: TutorStatus | "checking" | "error"; retry: () => void };
export type LessonOptions = { items: Lesson[]; loading: boolean; failed: boolean; retry: () => void };

// This is an on-demand read, independent of group polling. Closing a form,
// changing groups or retrying invalidates both the result and the in-flight read.
function useOption<T>(url: string | null, parse: (data: unknown) => T | null) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ url: string; attempt: number; value: T | null } | null>(null);
  useEffect(() => {
    if (!url) {
      setResult(null);
      return;
    }
    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), STUDY_GROUP_REQUEST_TIMEOUT_MS);
    void studyGroupRequest<unknown>(url, { signal: controller.signal }).then(response => {
      window.clearTimeout(timer);
      if (active) setResult({ url, attempt, value: response.ok ? parse(response.data) : null });
    });
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [url, parse, attempt]);
  const value = result?.url === url && result.attempt === attempt ? result.value : undefined;
  return { value, retry: () => setAttempt(n => n + 1) };
}

function readTutor(data: unknown): TutorStatus | null {
  if (!data || typeof data !== "object" || !("tutorOnline" in data)) return null;
  if (data.tutorOnline === true) return "online";
  if (data.tutorOnline === false && (!("reason" in data) || data.reason === "offline" || data.reason === "no_key")) return "offline";
  return null;
}

function readLessons(data: unknown): Lesson[] | null {
  if (!data || typeof data !== "object" || !("lessons" in data) || !Array.isArray(data.lessons)) return null;
  return data.lessons.every(item => item && typeof item.id === "string" && typeof item.title === "string") ? data.lessons : null;
}

export function useStudyGroupOptions(group: StudyGroupDetail | null, dialog: StudyGroupDialogKind) {
  const path = group?.role ? studyGroupPath(group.id) : null;
  const arranging = group?.role === "host" && (dialog === "schedule" || dialog === "edit-session");
  const needsLessons = arranging || group?.sessions?.some(session => session.relatedLessonId);
  const check = useOption(path && arranging ? `${path}?view=tutor-status` : null, readTutor);
  const options = useOption(path && needsLessons ? `${path}?view=lessons` : null, readLessons);
  const tutor: TutorOption = {
    status: check.value === undefined ? "checking" : check.value ?? "error",
    retry: check.retry,
  };
  const lessons: LessonOptions = {
    items: options.value ?? [],
    loading: options.value === undefined,
    failed: options.value === null,
    retry: options.retry,
  };
  return { tutor, lessons };
}
