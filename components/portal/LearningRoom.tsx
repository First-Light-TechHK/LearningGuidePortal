"use client";
import { expectedUserJsonHeaders } from "@/lib/expectedUser";
import type { CourseLearningMode } from "@/contracts/course-learning-mode";
import { preferredLessonContentId } from "@/lib/courseLearningMode";

import Link from "next/link";
import { getMessages } from "@/lib/i18n/messages";
import { useEffect, useRef, useState } from "react";
import { ExplorationDialog } from "./ExplorationDialog";
import { TutorChat } from "./TutorChat";
import { LessonCompletionBar } from "./LessonCompletionBar";
import { TextLessonCompletion } from "./TextLessonCompletion";
import { useLessonPlaybackBoundary } from "./useLessonPlaybackBoundary";
import { useLessonVideoTimeline } from "./useLessonVideoTimeline";
import { LessonContentPlayer } from "./LessonContentPlayer";
import type { LessonContent } from "@/contracts/lesson-content";
import type { ExplorationDisplay, ExplorationLesson } from "@/contracts/exploration";

export function LearningRoom({ locale, courseId, ownerId, lesson, initialCompleted, completedContentIds, copy, fallbackImageUrl = null, preferredMode = null, lessonNumber = "01", nextHref = null, explorationLessons, explorationData }: { locale: "en-GB" | "zh-CN"; courseId: string; ownerId?: string; lesson: { id: string; title: string; body: string; durationMinutes: number; contents?: LessonContent[] }; initialCompleted: boolean; completedContentIds?: string[]; copy: { study: string; minutes: string; you: string; completeLesson: string; completed: string; tutor: string; lecture: string; socratic: string; send: string; askTutor: string; newChat: string; closeTutor: string; askTutorPlaceholder: string }; fallbackImageUrl?: string | null; preferredMode?: CourseLearningMode | null; lessonNumber?: string; nextHref?: string | null; explorationLessons?: ExplorationLesson[]; explorationData?: ExplorationDisplay }) {
  const [lessonCompleted, setLessonCompleted] = useState(initialCompleted);
  const roomRef = useRef<HTMLDivElement>(null);
  const [exploreOpen, setExploreOpen] = useState(false);
  const playback = useLessonPlaybackBoundary(roomRef, exploreOpen);
  function openExploration() { playback.pauseAll(); setExploreOpen(true); }
  const activeContents = (lesson.contents || []).filter(content => content.active !== false);
  const [contentId, setContentId] = useState(preferredLessonContentId(activeContents, preferredMode));
  const selected = activeContents.find(content => content.id === contentId) || activeContents[0];
  const [navigation, setNavigation] = useState<{ id: string; request: number }>();
  const timeline = useLessonVideoTimeline(activeContents, selected, next => {
    setContentId(next.id);
    setNavigation(previous => ({ id: next.id, request: (previous?.request || 0) + 1 }));
    return true;
  });
  useEffect(() => { void fetch("/api/study/events", { method: "POST", headers: expectedUserJsonHeaders(ownerId), body: JSON.stringify({ courseId, lessonId: lesson.id, contentLanguage: locale, event: "open", seconds: 0, clientEventId: `open_${courseId}_${lesson.id}_${locale}` }) }); }, [courseId, ownerId, lesson.id, locale]);
  return <div ref={roomRef} className="learning-room"><article className="lesson-content"><p className="portal-eyebrow">{copy.study}</p><header style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:16,flexWrap:"wrap"}}><h1>{lesson.title}</h1>{selected?.type === "video" && timeline.finalClip && <LessonCompletionBar ownerId={ownerId} onCompleted={() => setLessonCompleted(true)} key={`${lesson.id}:${selected.id}`} contentId={selected.id} endedRequest={timeline.endedRequest} locale={locale} courseId={courseId} lessonId={lesson.id} lessonNumber={lessonNumber} nextHref={nextHref} percentage={timeline.percentage} seconds={timeline.seconds} initialCompleted={lessonCompleted || initialCompleted}/>}</header><p className="lesson-duration">{lesson.durationMinutes} {copy.minutes}</p>{lesson.contents !== undefined ? <LessonContentPlayer boundary={playback} selectedContentId={contentId} onContentChange={setContentId} onVideoProgress={timeline.report} onVideoEnded={timeline.finish} videoNavigationRequest={navigation} key={lesson.id} contents={lesson.contents} locale={locale} fallbackImageUrl={fallbackImageUrl}/> : <div className="lesson-body">{lesson.body.split("\n\n").map((paragraph) => <p key={paragraph}>{paragraph}</p>)}</div>}<TextLessonCompletion ownerId={ownerId} onCompleted={() => setLessonCompleted(true)} initialCompleted={lessonCompleted || initialCompleted} key={lesson.id} visible={selected?.type !== "video"} locale={locale} courseId={courseId} lessonId={lesson.id} lessonNumber={lessonNumber} lessonTitle={lesson.title} nextHref={nextHref}/></article><aside><Link className="portal-button portal-button-secondary" href={`/${locale}/portal/courses/${encodeURIComponent(courseId)}/understanding?lessonId=${encodeURIComponent(lesson.id)}`}>{getMessages(locale).previewVideoDesign.understanding}</Link><button type="button" className="portal-button portal-button-secondary" onClick={openExploration}>{getMessages(locale).previewVideoDesign.explore}</button><TutorChat ownerId={ownerId} locale={locale} courseId={courseId} lessonId={lesson.id} copy={copy} /></aside>{exploreOpen && <ExplorationDialog data={explorationData} lessons={explorationLessons??[{number:lessonNumber,title:lesson.title,unlocked:true}]} locale={locale} courseId={courseId} lessonNumber={lessonNumber} onClose={() => setExploreOpen(false)} onAskTutor={() => { setExploreOpen(false); roomRef.current?.querySelector<HTMLTextAreaElement>("aside textarea")?.focus(); }}/> }</div>;
}
