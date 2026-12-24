"use client";

import Link from "next/link";
import { useLessonResource } from "./useLessonResource";
import { useReportingPageView } from "./reportingClient";
import type { LessonBookmarkRestore, LessonBookmarkSnapshot } from "@/contracts/lesson-bookmark";
import { useLessonBookmarks } from "./useLessonBookmarks";
import { Select } from "antd";
import { PortalProvider } from "./ui/PortalProvider";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { TutorChat } from "./TutorChat";
import { CoursewarePlayer } from "./CoursewarePlayer";
import type { CoursewareQuestion, CoursewareReference, CoursewareState } from "@/contracts/courseware";
import { TutorDrawer } from "./TutorDrawer";
import { ExplorationDialog } from "./ExplorationDialog";
import { useEffect, useLayoutEffect, useId, useRef, useState, useTransition, type MouseEvent } from "react";
import type { LessonContent } from "@/contracts/lesson-content";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { lessonLearningModes, lessonOutlineDestination, type previewLessonOutline } from "@/lib/previewLessonPresentation";
import { LessonContentPlayer, TrialLimitModal, type TrialGate } from "./LessonContentPlayer";
import { LessonCompletionBar } from "./LessonCompletionBar";
import { useLessonPlaybackBoundary } from "./useLessonPlaybackBoundary";
import { useLessonVideoTimeline } from "./useLessonVideoTimeline";
import { PreviewProgress } from "./PreviewProgress";
import styles from "./preview-lesson.module.css";
import { LearningHeader } from "./LearningHeader";
import { ReadingNavigation } from "./ReadingNavigation";
import type { CourseLearningMode } from "@/contracts/course-learning-mode";
import { useLearningModeRequest } from "./useLearningModeRequest";
import { resolveLessonPresentation, modeLessonDestination } from "@/lib/courseLearningMode";
import { TextLessonReader } from "./TextLessonReader";
import { TextLessonCompletion } from "./TextLessonCompletion";
import type { TextLessonPreview } from "@/contracts/text-lesson-preview";
import { textLessonPreviewPolicy } from "@/lib/textLessonPreview";
import type { AssessmentAvailability, LessonPreviewConfiguration } from "@/contracts/lesson-resources";
import type { ExplorationDisplay } from "@/contracts/exploration";

type PreviewLessonProps = {
  languageSwitch?: React.ReactNode;
  autoPlayVideo?: boolean; bookmarkRestore?: LessonBookmarkRestore; bookmarkSnapshot?: LessonBookmarkSnapshot; bookmarkOwnerId?: string;
  locale: Locale; learningLanguage?: Locale; courseId: string; courseTitle: string; category: string; categoryLabel?: string; description: string;
  lesson: { id: string; title: string; body: string; durationMinutes: number; contents?: LessonContent[]; preview?: LessonPreviewConfiguration };
  explorationData?: ExplorationDisplay | Promise<ExplorationDisplay | undefined>; assessmentAvailability?: AssessmentAvailability;
  mediaContents?: Promise<LessonContent[]>;
  posterResource?: Promise<string>;
  courseware?: CoursewareReference[] | Promise<CoursewareReference[]>;
  outline: ReturnType<typeof previewLessonOutline>; poster: string; trialGate?: TrialGate;
  textPreview?: TextLessonPreview;
  initialCompleted: boolean; completedContentIds?: string[]; nextHref: string | null; entitled: boolean;
  /** KS 课程级 Online 状态；false 时隐藏「询问 AI 导师」入口（2026-10-22）；页面必须显式传入 */
  tutorOnline?: boolean | Promise<boolean>;
  preferredMode?: CourseLearningMode | null;
  preferredCourseMode?: CourseLearningMode | null;
  initialContentId?: string | null;
  studyEndpoint?: "/api/study/preview" | "/api/study/events";
  /** Immersive learning header; visitors on the trial route keep the site header instead. */
  learningHeader?: boolean;
};

export function PreviewLessonView(props: PreviewLessonProps) {
  useReportingPageView(props.courseId, props.lesson.id);
  // Navigation starts a session. A progress refresh or a renewed media URL does not.
  const key = JSON.stringify([props.bookmarkOwnerId, props.courseId, props.lesson.id, props.locale, props.learningLanguage ?? props.locale,
    props.entitled, props.preferredMode, props.bookmarkSnapshot?.versions[props.lesson.id]?.video,
    props.bookmarkSnapshot?.versions[props.lesson.id]?.text,
    props.bookmarkSnapshot ? null : [
      props.initialContentId, props.trialGate?.videoLimitSeconds,
      props.lesson.contents?.filter(item => item.active !== false).map(item => [item.id, item.type, item.videoSegment?.id])
    ]]);
  return <LessonSession key={key} {...props} />;
}

function LessonSession({ languageSwitch, autoPlayVideo = false, bookmarkRestore, bookmarkSnapshot, bookmarkOwnerId, locale, learningLanguage: learningLanguageProp, courseId, courseTitle, category, categoryLabel, description, lesson, outline, poster: fallbackPoster, posterResource, mediaContents, trialGate, textPreview, initialCompleted, completedContentIds, nextHref, entitled, tutorOnline: tutorStatus = true, preferredMode = null, preferredCourseMode = null, initialContentId = null, studyEndpoint = "/api/study/preview", explorationData: explorationResource, assessmentAvailability, courseware: references, learningHeader = true }: PreviewLessonProps) {
  const learningLanguage = learningLanguageProp ?? locale;
  const tutorOnline = useLessonResource(tutorStatus) === true;
  const courseware = useLessonResource(references) ?? [];
  const enrichedContents = useLessonResource(mediaContents, undefined, false);
  const explorationData = useLessonResource(explorationResource, undefined, false);
  const cover = useLessonResource(posterResource, undefined, false) ?? fallbackPoster;
  const poster = cover === "/portal/course-study.jpg" ? undefined : cover;
  const [lessonCompleted, setLessonCompleted] = useState(initialCompleted);
  const pageRef = useRef<HTMLDivElement>(null);
  const toolId = useId();
  const router = useRouter();
  const [exploreOpen, setExploreOpen] = useState(false);
  const [tutorOpen, setTutorOpen] = useState(false);
  const experiments = useRef<Record<string, CoursewareState>>({});
  const currentExperiment = useRef<CoursewareQuestion>(null);
  const [accessPlanOpen, setAccessPlanOpen] = useState(false);
  const [exhibitContainer, setExhibitContainer] = useState<HTMLDivElement | null>(null);
  function openExploration() { playback.pauseAll(); setExploreOpen(true); }
  const messages = getMessages(locale), copy = messages.previewVideoDesign;
  const contents = (enrichedContents || lesson.contents || []).filter(content => content.active !== false);
  const previewPolicy = !entitled ? textPreview || textLessonPreviewPolicy(contents, lesson.preview) : undefined;
  const firstReadable = contents.find(content => previewPolicy?.points[content.id] === "full");
  const requestLocked = initialContentId && contents.some(content =>
    content.id === initialContentId && !entitled && content.type === "video" && !content.mediaUnavailable && !content.url);
  const initialPoint = requestLocked ? null : initialContentId && previewPolicy?.points[initialContentId] === "locked"
    ? firstReadable?.id || initialContentId : initialContentId;
  const presentation = resolveLessonPresentation(contents, preferredMode, initialPoint);
  const [contentId, setContentId] = useState(presentation.contentId);
  const [nodeRequest, setNodeRequest] = useState<{ id: string; request: number }>();
  const [textNavigation, setTextNavigation] = useState<{ id: string; request: number }>();
  const [videoNavigation, setVideoNavigation] = useState<{ id: string; request: number }>();
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [savingPreference, setModeSaving] = useState(false);
  const [changingRoute, startModeTransition] = useTransition();
  const modeSaving = savingPreference || changingRoute;
  const [modeError, setModeError] = useState("");
  const [coursePreference, setCoursePreference] = useState(preferredCourseMode);
  useEffect(() => { setCoursePreference(preferredCourseMode); }, [preferredCourseMode]);
  const playback = useLessonPlaybackBoundary(pageRef, exploreOpen || accessPlanOpen || modeSaving);
  const saveMode = useLearningModeRequest(courseId, locale, lesson.id);
  const modeSaveLock = useRef(false);
  const modeMounted = useRef(true);
  useEffect(() => { modeMounted.current = true;return () => { modeMounted.current = false; }; }, []);
  const selected = contents.find(content => content.id === contentId);
  const timeline = useLessonVideoTimeline(contents, selected, next => {
    if (!entitled && !next.mediaUnavailable && !next.url) {
      void chooseAccessPlan();
      return false;
    }
    navigateVideo(next.id);
    return true;
  });
  function navigateVideo(id: string) {
    resume.cancelRestore();
    timeline.reset();
    setContentId(id);
    setVideoNavigation(previous => ({ id, request: (previous?.request || 0) + 1 }));
    setNodeRequest(undefined);
  }
  const mode: CourseLearningMode = selected?.type === "video" ? "video" : "text";
  const navigationMode = coursePreference || mode;
  const resume = useLessonBookmarks({ root: pageRef, courseId, lessonId: lesson.id, mode, enabled: entitled, ownerId: bookmarkOwnerId, initial: bookmarkSnapshot, contents, language: learningLanguage, restorePolicy: bookmarkRestore, selectedContentId: contentId, initialContentId, onRestoreContent: setContentId });
  const beforeLeave = entitled ? async () => { playback.pauseAll(); await resume.flush(); } : undefined;
  useLayoutEffect(() => {
    const page = pageRef.current;
    if (!page) return;
    const outline = page.querySelector<HTMLElement>("[data-reading-outline]");
    const tools = page.querySelector<HTMLElement>("[data-reading-tools]");
    const toolbar = page.querySelector<HTMLElement>("[data-reading-toolbar]");
    let frame = 0;
    const update = () => {
      frame = 0;
      const offset = `${Math.ceil(page.getBoundingClientRect().top + window.scrollY)}px`;
      if (page.style.getPropertyValue("--learning-top-offset") !== offset) page.style.setProperty("--learning-top-offset", offset);
      const inset = Math.ceil(toolbar?.getBoundingClientRect().height ?? 0);
      page.style.setProperty("--reading-top-inset", `${inset}px`);
      for (const element of [outline, tools]) if (element) {
        element.dataset.readingSticky = String(mode === "text" || element.getBoundingClientRect().height <= window.innerHeight - inset - 32);
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    const observer = new ResizeObserver(schedule);
    for (const element of [page, page.parentElement, outline, tools, toolbar, document.querySelector("[data-learning-header], .portal-header")]) if (element) observer.observe(element);
    window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    return () => {
      observer.disconnect(); cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      page.style.removeProperty("--learning-top-offset");
      page.style.removeProperty("--reading-top-inset");
      for (const element of [outline, tools]) if (element) delete element.dataset.readingSticky;
    };
  }, [mode, lesson.id, entitled, tutorOnline]);
  const textPolicy = mode === "text" ? previewPolicy : undefined;
  useEffect(() => { setAccessPlanOpen(false); }, [lesson.id, mode, entitled]);
  useEffect(() => { if (!tutorOnline) setTutorOpen(false); }, [tutorOnline]);
  const hasMultipleModes = new Set([...outline.flatMap(item => item.modes || []), ...lessonLearningModes(lesson)]).size > 1;
  const videoContent = contents.find(content => content.type === "video");
  const textContent = contents.find(content => content.type === "text" || content.type === "pdf");
  async function openLesson(destination: { href: string; mode: CourseLearningMode }) {
    if (modeSaveLock.current) return;
    modeSaveLock.current = true;setModeSaving(true);setModeError("");
    playback.pauseAll();
    try {
      await resume.flush();
      if (modeMounted.current) {
        if (lessonCompleted && new URL(destination.href, window.location.origin).searchParams.get("lessonId") === lesson.id) window.location.assign(destination.href);
        else router.push(destination.href);
      }
    } finally { modeSaveLock.current = false;if (modeMounted.current) setModeSaving(false); }
  }
  async function switchMode(nextMode: CourseLearningMode) {
    if (modeSaveLock.current || changingRoute || (nextMode === mode && nextMode === coursePreference)) return;
    const content = nextMode === "video" ? videoContent : textContent;
    const currentHasMode=Boolean(content) || (nextMode==="text" && !contents.length && Boolean(lesson.body?.trim()));
    if(!modeLessonDestination(outline,lesson.id,nextMode,currentHasMode,content?.id))return;
    modeSaveLock.current = true;setModeSaving(true);setModeError("");
    playback.pauseAll();
    try {
      await resume.flush();
      if (!modeMounted.current) return;
      const savedMode = await saveMode({ mode: nextMode, lessonId: lesson.id, accessContext: entitled ? "entitled" : "preview" });
      if (!savedMode) return;
      const { response, result } = savedMode;
      if (!response.ok || !result.ok) throw new Error("mode-save");
      if (!modeMounted.current) return;
      if (nextMode === mode) {
        setCoursePreference(nextMode);
        return;
      }
      const saved = resume.bookmarks[lesson.id]?.[nextMode];
      const localPosition = bookmarkSnapshot && currentHasMode ? { lessonId: lesson.id, contentId: saved && saved.contentVersion === bookmarkSnapshot.versions[lesson.id]?.[nextMode] ? saved.contentId : content?.id || null } : result.data?.position;
      const destination = modeLessonDestination(outline,lesson.id,nextMode,currentHasMode,content?.id,localPosition);
      if (!destination) throw new Error("mode-destination");
      // A mode change can replace the lesson session. Commit the route and
      // the selected content together so a late route cannot dismiss a newly
      // opened exhibit or interrupt playback in a temporary session.
      const switchHref = new URL(destination.href, window.location.origin);
      switchHref.searchParams.set("modeSwitch", "1");
      timeline.reset();
      startModeTransition(() => {
        setCoursePreference(nextMode);
        setNodeRequest(undefined);
        if (destination.lessonId === lesson.id) {
          const targetId = localPosition?.lessonId === lesson.id ? localPosition.contentId || "" : content?.id || "";
          setContentId(targetId);
          setTextNavigation(nextMode === "text" && targetId ? { id: targetId, request: Date.now() } : undefined);
        }
        setVideoNavigation(undefined);
        setPlayingId(null);
        router.push(switchHref.pathname + switchHref.search + switchHref.hash);
      });
    } catch { if (modeMounted.current) setModeError(messages.courseLearningMode.saveError); }
    finally { modeSaveLock.current = false;if (modeMounted.current) setModeSaving(false); }
  }
  const current = outline.find(item => item.id === lesson.id);
  const nextLessonId = nextHref ? new URLSearchParams(nextHref.split("?")[1] || "").get("lessonId") : null;
  const nextLesson = outline.find(item => item.id === nextLessonId);
  const continuationHref = (nextLesson && lessonOutlineDestination(nextLesson, navigationMode)?.href) || nextHref;
  const courseHref = `/${locale}/portal/courses/${courseId}`;
  const courseReturnPending = useRef(false);
  async function returnToCourse(event: MouseEvent<HTMLAnchorElement>) {
    if (!entitled || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (courseReturnPending.current) return;
    courseReturnPending.current = true;
    try {
      await beforeLeave?.();
      // Fetch a fresh server page after the checkpoint, rather than a prefetched Course snapshot.
      if (modeMounted.current) window.location.assign(courseHref);
    } finally { courseReturnPending.current = false; }
  }
  const pricingHref = trialGate?.pricingHref || `/${locale}/subscription?courseId=${encodeURIComponent(courseId)}`;
  async function chooseAccessPlan() {
    if (entitled) return;
    playback.pauseAll();
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
    setAccessPlanOpen(true);
  }
  const tools = [
    ...(tutorOnline ? [{ icon: "tutor", title: copy.tutor, action: "tutor" }] : []),
    { icon: "understanding", title: copy.understanding, href: entitled ? `/${locale}/portal/courses/${encodeURIComponent(courseId)}/understanding?lessonId=${encodeURIComponent(lesson.id)}${studyEndpoint === "/api/study/preview" ? "&from=preview" : ""}` : undefined },
    { icon: "explore", title: copy.explore, action: "explore" },
  ];
  const toolsPanel = (<aside className={styles.tools} data-reading-tools aria-label={copy.deepLearning} tabIndex={!entitled ? 0 : undefined} aria-describedby={!entitled ? toolId : undefined}><h2>{copy.deepLearning}</h2>
            {tools.map(tool => {
              const body = <><span className={styles.toolIcon} aria-hidden="true"><Image src={`/portal/study/${tool.icon}.svg`} alt="" width={16} height={16}/></span><span className={styles.toolLabel}>{tool.title}</span></>;
              return <div key={tool.icon} className={styles.toolItem}>
                {tool.href ? <Link className={styles.tool} href={tool.href}>{body}</Link> : <button type="button" className={styles.tool} disabled={!entitled} aria-expanded={tool.action === "tutor" ? tutorOpen : undefined} onClick={tool.action === "tutor" ? () => setTutorOpen(value => !value) : openExploration}>{body}</button>}
              </div>;
            })}
            {!entitled && <span id={toolId} className={styles.toolTooltip} role="tooltip">{copy.includedWithFullAccess}</span>}
            <div ref={setExhibitContainer} className={styles.exhibitSlot}/>
          </aside>);
  const renderCourseware = (position: 'before' | 'after') => entitled && courseware.filter((reference) => (reference.position ?? 'after') === position).map((reference) => <CoursewarePlayer    key={reference.id} locale={locale} courseId={courseId} lessonId={lesson.id} reference={reference}
    onState={(state) => {
      experiments.current[reference.id] = state;
      if (!currentExperiment.current || currentExperiment.current.referenceId === reference.id) currentExperiment.current = { referenceId: reference.id, state };
    }}
    onAsk={tutorOnline ? () => {
      const state = experiments.current[reference.id];
      if (state) currentExperiment.current = { referenceId: reference.id, state };
      setTutorOpen(true);
    } : undefined}
  />);
  return <div ref={pageRef} className={`${styles.page} ${mode === "text" ? styles.textPage : ""}`} data-course-id={courseId} data-lesson-id={lesson.id}>
    {learningHeader ? <>
      <LearningHeader locale={locale} courseHref={courseHref} beforeNavigate={beforeLeave} />
      <nav className={styles.breadcrumb} aria-label={messages.courseDetailDesign.breadcrumb} data-lesson-breadcrumb>
        <Link href={`/${locale}/portal/courses`}>{messages.portal.navigation.courses}</Link><span aria-hidden="true">/</span>
        {category && <><Link href={`/${locale}/portal/courses?category=${encodeURIComponent(category)}`}>{categoryLabel || category}</Link><span aria-hidden="true">/</span></>}
        <Link href={courseHref} prefetch={false} onClick={returnToCourse}>{courseTitle}</Link>
        <span aria-hidden="true">/</span><span aria-current="page">{messages.courseDetailDesign.lesson}</span>
      </nav>
    </> : <ReadingNavigation languageSwitch={languageSwitch} root={pageRef} locale={locale} courseHref={courseHref} beforeNavigate={entitled ? beforeLeave : undefined}/>}
    <div className={`${styles.layout} ${mode === "text" ? styles.textLayout : ""} ${textPolicy ? styles.textPreviewLayout : ""}`}>
      <aside className={styles.sidebar} data-reading-outline>
        <h2>{courseTitle}</h2>
        <div className={styles.modeControl}>{hasMultipleModes ? <PortalProvider locale={locale}>
          <Select<CourseLearningMode> className={styles.modeSelect} size="small" variant="borderless" aria-label={copy.learningMode} aria-busy={modeSaving} value={mode} loading={modeSaving} disabled={modeSaving} popupMatchSelectWidth={false} virtual={false} styles={{ root: { paddingInline: 4, columnGap: 4 }, content: { flex: "0 0 auto", marginInlineEnd: 0 }, suffix: { marginInlineStart: 2 }, popup: { root: { padding: 3 }, listItem: { minHeight: 24, padding: "3px 8px", fontSize: 12, lineHeight: "18px" } } }}
            options={[
              { value: "video", label: copy.videoMode, disabled: !modeLessonDestination(outline, lesson.id, "video", Boolean(videoContent)) },
              { value: "text", label: copy.textMode, disabled: !modeLessonDestination(outline, lesson.id, "text", Boolean(textContent) || (!contents.length && Boolean(lesson.body?.trim()))) },
            ]}
            onSelect={value => void switchMode(value)} />
        </PortalProvider> : <span className={`${styles.modeSwitch} ${styles.fixedMode}`} data-learning-mode={mode}>{mode === "video" ? copy.videoMode : copy.textMode}</span>}</div>
        {modeError && <p className={styles.modeError} role="alert">{modeError}</p>}
        <nav aria-label={copy.outline} className={styles.outline}>
          {outline.map(item => { const destination = lessonOutlineDestination(item, navigationMode); return <div key={item.id} className={`${styles.lesson} ${item.id === lesson.id ? styles.activeLesson : ""} ${!destination ? styles.lockedLesson : ""}`}>
            {destination ? <Link className={styles.lessonLink} aria-current={item.id === lesson.id ? "page" : undefined} href={destination.href} prefetch={false} onClick={event => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              if (modeSaving) { event.preventDefault();return; }
              if (bookmarkSnapshot || destination.mode !== mode) { event.preventDefault();void openLesson(destination); }
            }}><span>{item.number}</span>{item.title}</Link> : <span className={styles.lessonLink} aria-disabled="true" title={item.modes?.length === 0 ? copy.lessonUnavailable : undefined}><span>{item.number}</span>{item.title}</span>}
            {item.id === lesson.id && contents.length > 0 && <div className={styles.contentLinks}>{contents.filter(content => mode === "video" ? content.type === "video" : content.type === "text" || content.type === "pdf").map((content, modeIndex) => {
              const locked = textPolicy?.points[content.id] === "locked" || Boolean(!entitled && content.type === "video" && !content.mediaUnavailable && !content.url);
              const segmentLabel = content.videoSegment && content.startSeconds === undefined
                ? copy.videoSegment.replace("{number}", String(content.videoSegment.index + 1))
                : content.title;
              return <button data-reading-point key={content.id} type="button" disabled={locked} aria-current={!locked && content.id === contentId ? "step" : undefined} onClick={() => {
                if (mode === "text") setTextNavigation(previous => ({ id: content.id, request: (previous?.request || 0) + 1 }));
                else navigateVideo(content.id);
              }}>{Number(item.number)}.{modeIndex + 1} {segmentLabel}</button>;
            })}</div>}
          </div>; })}
          {!outline.length && <p className={styles.emptyOutline} role="status">{copy.noLessonsInMode}</p>}
        </nav>
      </aside>
      {textPolicy && toolsPanel}
      <article className={styles.main}>
        <header className={styles.heading}><p>{current?.number}</p><h1>{lesson.title}</h1>{!entitled && <button type="button" className={styles.chooseAccess} aria-haspopup="dialog" aria-expanded={accessPlanOpen} onClick={() => void chooseAccessPlan()}>{messages.previewAccess.choosePlan}</button>}{selected?.type === "video" && entitled && timeline.finalClip && <LessonCompletionBar actionOnly onCompleted={() => setLessonCompleted(true)} nextLesson={nextLesson} assessmentAvailability={assessmentAvailability} lessonTitle={lesson.title} key={`${lesson.id}:${selected.id}`} contentId={selected.id} endedRequest={timeline.endedRequest} locale={locale} learningLanguage={learningLanguage} beforeComplete={resume.flush} courseId={courseId} lessonId={lesson.id} lessonNumber={current?.number || "01"} percentage={timeline.percentage} seconds={timeline.seconds} initialCompleted={lessonCompleted || initialCompleted} nextHref={continuationHref} endpoint={studyEndpoint}/>}<div className={styles.introduction}>{description}</div><Image className={styles.headingDivider} src="/portal/study/divider.svg" alt="" width={940} height={1}/></header>
        {renderCourseware("before")}
        <div className={styles.mediaRow} data-text-row>
          {mode === "text" ? <div className={styles.textSurface}><TextLessonReader key={`${lesson.id}:text`} className={`${styles.player} ${styles.textPlayer}`} label={copy.textMode} contents={contents} body={lesson.body} locale={locale} lessonNumber={current?.number || "01"} initialContentId={presentation.mode === "text" ? presentation.contentId : textContent?.id || ""} navigationRequest={textNavigation} onContentChange={setContentId} preview={textPolicy} ending={entitled ? <div className={styles.endingSpace}><span data-text-completion-trigger/></div> : undefined} previewEnd={textPolicy ? <div className={styles.previewEnd} data-text-preview-end><div className={styles.lockedText} aria-hidden="true">{Array.from({ length: 7 }, (_, index) => <span key={index}/>)}</div><div className={styles.previewFade}/><section className={styles.previewNotice} aria-label={messages.previewAccess.previewEnds}><h2><Image src="/portal/text-preview/lock.svg" alt="" width={16} height={16}/>{messages.previewAccess.previewEnds}</h2><button type="button" className={styles.chooseAccess} aria-haspopup="dialog" aria-expanded={accessPlanOpen} onClick={() => void chooseAccessPlan()}>{messages.previewAccess.choosePlan}</button></section></div> : undefined}/>{entitled && <TextLessonCompletion onCompleted={() => setLessonCompleted(true)} initialCompleted={lessonCompleted || initialCompleted} nextLesson={nextLesson} variant="card" assessmentAvailability={assessmentAvailability} key={lesson.id} visible={mode === "text"} locale={locale} learningLanguage={learningLanguage} beforeComplete={resume.flush} courseId={courseId} lessonId={lesson.id} lessonNumber={current?.number || "01"} lessonTitle={lesson.title} nextHref={continuationHref} endpoint={studyEndpoint}/>}</div> : <div className={styles.player} key={`${lesson.id}:video`}>
            <LessonContentPlayer boundary={playback} videoNavigationRequest={videoNavigation} exhibitContainer={exhibitContainer} contents={contents} locale={locale} fallbackImageUrl="/portal/exh.jpg" trialGate={entitled ? undefined : trialGate} onPreviewAccess={!entitled ? () => void chooseAccessPlan() : undefined} selectedContentId={contentId} onContentChange={setContentId} hideNavigation nodeRequest={nodeRequest} onVideoStart={setPlayingId} onVideoProgress={timeline.report} onVideoEnded={timeline.finish} startAtAuthoredOffset={Boolean(initialPoint && presentation.contentId === initialPoint)} videoPresentation={{ poster, playLabel: copy.play, autoPlay: autoPlayVideo && contentId === presentation.contentId }} />
          </div>}
        </div>
        {renderCourseware("after")}
        {tutorOpen && entitled && tutorOnline && <TutorDrawer onClose={() => setTutorOpen(false)}><TutorChat locale={locale} learningLanguage={learningLanguage} courseId={courseId} lessonId={lesson.id} copy={messages.learning} getLessonCourseware={() => currentExperiment.current} onClose={() => setTutorOpen(false)}/></TutorDrawer>}
        {!textPolicy && <div className={styles.progress}>
          <PreviewProgress enabled={entitled && (mode !== "video" || playingId === selected?.id)} showError={false} endpoint={studyEndpoint} courseId={courseId} lessonId={lesson.id} contentId={selected?.id || null} learningMode={selected ? selected.type === "video" ? "video" : "text" : !contents.length && lesson.body?.trim() ? "text" : undefined} contentLanguage={learningLanguage} seconds={lesson.durationMinutes * 60} initialCompleted={lessonCompleted || initialCompleted} canComplete={false} copy={{ ...messages.learning, saveError: messages.overviewDesign.previewSaveError }} />
        </div>}
      </article>
      {!textPolicy && toolsPanel}
    </div>
    {exploreOpen && <ExplorationDialog data={explorationData} lessons={outline.map(lesson=>({number:lesson.number,title:lesson.title,unlocked:Boolean(lesson.href)}))} locale={locale} courseId={courseId} lessonNumber={current?.number || "01"} tutorAvailable={tutorOnline} onClose={() => setExploreOpen(false)} onAskTutor={() => { setExploreOpen(false); setTutorOpen(true); }}/> }
    {accessPlanOpen && !entitled && <TrialLimitModal gate={trialGate || { pricingHref, recommendations: [] }} locale={locale} onClose={() => setAccessPlanOpen(false)} />}
  </div>;
}
