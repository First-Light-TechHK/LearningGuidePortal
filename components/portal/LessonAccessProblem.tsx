import React from "react";
import { LessonBookmarkError } from "@/contracts/lesson-bookmark";
import { getMessages } from "@/lib/i18n/messages";
import type { Locale } from "@/lib/i18n/config";

// A failed access check must stop protected rendering. Let unexpected
// failures reach the normal error boundary rather than hiding them.
export function lessonAccessProblem(error: unknown) {
  if (error instanceof LessonBookmarkError && (error.status === 403 || error.status === 503)) return error;
  throw error;
}

export function LessonAccessProblem({locale, error}: {locale: Locale; error: Pick<LessonBookmarkError, "status">}) {
  const messages = getMessages(locale);
  return <main className="portal-page">
    <p role="alert">{error.status === 503 ? messages.lessonAccessUnavailable : messages.courseNotFound}</p>
    {error.status === 503 && <p><a href="">{messages.lessonBookmark.reload}</a></p>}
    <a href={`/${locale}/account/my-learning`}>{messages.readingNavigation.myLearning}</a>
  </main>;
}
