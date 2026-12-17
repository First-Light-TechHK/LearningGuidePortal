"use client";
import type { VideoPlaybackProgress } from "@/contracts/video-progress";

import type { LessonPlaybackBoundary } from './useLessonPlaybackBoundary';
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, CheckCircle2, X } from 'lucide-react';
import type { LessonContent, LessonNode } from '@/contracts/lesson-content';
import { lessonMessages, type LessonLocale } from '@/messages/lesson-authoring';
import { CourseMediaPreview, LessonModal, SafeLessonHtml, safeMediaUrl } from './CourseMediaPreview';
import './lesson-authoring.css';
import { VideoPlayer, type VideoPlayerHandle } from '@/components/video-player/VideoPlayer';
import { videoPlayerLabels } from './videoPlayerLabels';
import { LessonPlaybackPolicy } from './lessonPlaybackPolicy';
import { ExhibitDialog } from './ExhibitDialog';
import { TextExhibitContent } from './TextExhibitContent';
import { segmentTrialLimit } from '@/lib/lessonVideoSegments';
import { VideoExerciseQueue, videoExhibitAt } from '@/lib/videoExhibitPrompt';
import { videoExhibitNodes } from '@/lib/videoExhibitSamples';
import { playbackDuration } from '@/lib/videoLessonCompletion';
import { sameVideoSource, sourceKey, videoLessonPoint } from '@/lib/videoLessonPoint';
import { textExhibitCardIds } from '@/lib/textExhibitLayout';
import { getMessages } from '@/lib/i18n/messages';
import { useLessonResource } from './useLessonResource';
import { PortalDialog } from './PortalDialog';

type TrialRecommendation = { title: string; href: string; image?: string | null };
export type TrialGate = { pricingHref: string; recommendations: TrialRecommendation[] | Promise<TrialRecommendation[] | null>; videoLimitSeconds?: number };

export function TrialLimitModal({ gate, locale, onClose }: { gate: TrialGate; locale: LessonLocale; onClose: () => void }) {
  const copy = getMessages(locale).previewAccess;
  const recommendations = useLessonResource(gate.recommendations, null);
  const [target, setTarget] = useState<HTMLElement | null>(null);
  useEffect(() => { setTarget(document.body); }, []);
  return target ? createPortal(<PortalDialog className="la-trial-modal" labelledBy="la-trial-title" describedBy="la-trial-description" onClose={onClose}>
      <button type="button" className="la-trial-close" aria-label={copy.close} onClick={onClose}><X size={24} aria-hidden="true" /></button>
      <div className="la-trial-upgrade">
        <h3 id="la-trial-title">{copy.heroTitle}</h3>
        <p id="la-trial-description">{copy.heroBody}</p>
        <ul>{copy.bullets.map(item => <li key={item}><CheckCircle2 size={16} aria-hidden="true" />{item}</li>)}</ul>
      </div>
      <div className="la-trial-related">
        <strong>{copy.other}</strong>
        <div className="la-trial-course-list" aria-busy={recommendations === undefined}>
          {recommendations === undefined ? <p className="la-trial-empty" role="status">{copy.loadingRelated}</p>
            : recommendations === null ? <p className="la-trial-empty" role="status">{copy.relatedUnavailable}</p>
            : recommendations.length ? recommendations.slice(0, 2).map((course, index) => <a className="la-trial-course" href={course.href} key={course.href}>
          {course.image ? <img src={course.image} alt=""/> : <span className={`la-trial-course-placeholder la-trial-course-placeholder-${index + 1}`} aria-hidden="true"/>}
          <span><b>{course.title}</b><small>{copy.relatedBody}</small><em>{copy.viewCourse}<ArrowRight size={15} aria-hidden="true" /></em></span>
        </a>) : <p className="la-trial-empty">{copy.empty}</p>}</div>
      </div>
      <a className="la-trial-pricing" href={gate.pricingHref}>{copy.cta}</a>
  </PortalDialog>, target) : null;
}

function Exercise({ node, locale }: { node: LessonNode; locale: LessonLocale }) {
  const t = lessonMessages(locale), [revealed, setRevealed] = useState(false), [answer, setAnswer] = useState(''), [selected, setSelected] = useState<number[]>([]);
  const correct = node.correctOptions || [], multiple = correct.length > 1;
  const isCorrect = node.options?.length ? selected.length === correct.length && selected.every(index => correct.includes(index)) : answer.trim().toLocaleLowerCase() === node.answer?.trim().toLocaleLowerCase();
  return <div className="la-exercise"><p>{node.question || node.title}</p>
    {node.options?.length ? <fieldset><legend>{t.yourAnswer}</legend>{node.options.map((option, index) => <label className={`la-option ${revealed && correct.includes(index) ? 'la-correct' : ''}`} key={index}><input type={multiple ? 'checkbox' : 'radio'} name={`answer-${node.id}`} checked={selected.includes(index)} onChange={() => { setRevealed(false); setSelected(multiple ? selected.includes(index) ? selected.filter(i => i !== index) : [...selected, index] : [index]); }}/><span>{option}</span>{revealed && correct.includes(index) && <strong>{t.correct}</strong>}</label>)}</fieldset> : <label>{t.yourAnswer}<textarea rows={4} value={answer} onChange={e => { setAnswer(e.target.value); setRevealed(false); }}/></label>}
    <button type="button" onClick={() => setRevealed(!revealed)}>{revealed ? t.hideAnswer : t.reveal}</button>
    {revealed && <div className="la-answer" role="status">{node.options?.length && correct.length > 0 && <strong>{isCorrect ? t.correct : t.incorrect}</strong>}<p>{node.answer || (node.options?.length && correct.length ? correct.map(i => node.options?.[i]).filter(Boolean).join(', ') : t.noAnswer)}</p></div>}
  </div>;
}

type VideoPresentation = { poster?: string; badge?: string; playLabel: string; autoPlay?: boolean };
type VideoNavigationRequest = { id: string; request: number };
type VideoSeekTarget = { id: string; startSeconds: number; request?: VideoNavigationRequest };

function ContentPlayer({
  content, locale, trialGate, boundary, videoSeekTarget, videoPresentation, nodeRequest, onVideoProgress,
  onVideoEnded, onVideoStart, onPreviewAccess,
}: {
  content: LessonContent;
  boundary?: LessonPlaybackBoundary;
  videoSeekTarget?: VideoSeekTarget;
  locale: LessonLocale;
  trialGate?: TrialGate;
  videoPresentation?: VideoPresentation;
  nodeRequest?: { id: string; request: number };
  onVideoProgress?: (progress: VideoPlaybackProgress, followTimeline?: boolean, playing?: boolean) => void;
  onVideoEnded?: (progress: VideoPlaybackProgress) => boolean | void;
  onVideoStart?: (contentId: string) => void;
  exhibitContainer?: HTMLElement | null;
  onPreviewAccess?: () => void;
}) {
  const t = lessonMessages(locale);
  const video = useRef<HTMLVideoElement>(null);
  const player = useRef<VideoPlayerHandle>(null);
  const activeRef = useRef<LessonNode | null>(null);
  const [exhibits] = useState(() => new VideoExerciseQueue());
  const resumeAfterExhibit = useRef(false);
  // The browser settles the playhead during pause. Seeking back to the
  // pre-pause sample can stall an incomplete stream on an index lookup.
  const exhibitMedia = useRef<HTMLVideoElement | null>(null);
  const previousTarget = useRef<VideoSeekTarget | undefined>(undefined);
  const previousNodeRequest = useRef<typeof nodeRequest>(undefined);
  const promptRef = useRef<LessonNode | null>(null);
  const [selection, setActive] = useState<{id:string;locale:typeof locale} | null>(null);
  const [trialOpen, setTrialOpen] = useState(false);
  const [started, setStarted] = useState(false);
  const [exhibitPrompt, setExhibitPrompt] = useState<LessonNode | null>(null);
  const [videoFullscreen, setVideoFullscreen] = useState(false);
  const [fullscreenExitRequest, setFullscreenExitRequest] = useState(0);
  const [policy] = useState(() => new LessonPlaybackPolicy(() => player.current?.pause()));

  const nodes = useMemo(() => videoExhibitNodes(content, locale), [content, locale]);
  const active = selection?.locale === locale ? nodes.find(node => node.id === selection.id && node.active !== false) : undefined;
  useLayoutEffect(() => {
    if (!selection) return;
    if (active) activeRef.current = active;
    else close(true, true);
  }, [selection, active]);
  const titles = Object.fromEntries(nodes.map(node => [node.id, node.title || t.newNode]));
  const inlineCards = content.type === "text" ? textExhibitCardIds(content.html || "") : new Set<string>();
  const linkedNodes = nodes.filter(node => !node.id.startsWith("inline-") && (!inlineCards.has(node.id) || !["image", "video", "model3d"].includes(node.type)));
  const sourceUrl = content.type === "video" ? safeMediaUrl(content.url) : "";
  const mediaKey = sourceUrl ? JSON.stringify([content.videoSegment?.id, sourceKey(sourceUrl)]) : "";
  const trialLimit = content.type === "video" && trialGate ? segmentTrialLimit(content, trialGate.videoLimitSeconds ?? 60) : undefined;
  const markerTimes = useMemo(() => [...new Set(nodes
    .filter(node => node.type !== "exercise" && node.triggerTime < (trialLimit ?? Infinity)
      && (node.triggerEndTime === undefined || node.triggerEndTime > node.triggerTime))
    .map(node => node.triggerTime))], [nodes, trialLimit]);

  useLayoutEffect(() => {
    exhibits.configure(nodes, content.mode === "interactive", trialLimit);
  }, [exhibits, nodes, content.mode, trialLimit]);

  useLayoutEffect(() => {
    policy.reset();
    resetExhibits(0);
    setStarted(false);
    setTrialOpen(false);
  }, [mediaKey, policy]);

  useImperativeHandle(boundary?.interrupt, () => () => player.current?.pause(), []);

  useLayoutEffect(() => {
    const media = video.current;
    if (!media) return;
    if (boundary?.blocked || trialOpen) policy.suspend("page");
    else {
      policy.release("page");
      if (policy.hasDeferredEnd()) settleVideoEnd(media);
    }
  }, [boundary?.blocked, trialOpen, mediaKey, policy]);

  useLayoutEffect(() => {
    const media = video.current;
    if (!media) return;
    const explicitNavigation = !!videoSeekTarget && videoSeekTarget.request !== undefined && previousTarget.current !== videoSeekTarget;
    const shouldPlay = explicitNavigation || (!media.paused && !media.ended) || (!previousTarget.current && Boolean(videoPresentation?.autoPlay));
    previousTarget.current = videoSeekTarget;
    const start = videoSeekTarget?.startSeconds ?? content.startSeconds ?? 0;
    policy.release("exhibit");
    resetExhibits(start);
    policy.cancelEnd();
    player.current?.seek(start);
    reportProgress(media);
    if (shouldPlay) void requestPlayback(media, Boolean(videoPresentation?.autoPlay));
  }, [mediaKey, videoSeekTarget]);

  useEffect(() => {
    if (!nodeRequest || nodeRequest === previousNodeRequest.current || trialLimit !== undefined) return;
    previousNodeRequest.current = nodeRequest;
    const node = nodes.find(item => item.id === nodeRequest.id);
    if (node) open(node);
  }, [nodeRequest, trialLimit]);

  function setPrompt(node: LessonNode | null) {
    promptRef.current = node;
    setExhibitPrompt(node);
  }

  function resetExhibits(start: number) {
    exhibitMedia.current = null;
    resumeAfterExhibit.current = false;
    activeRef.current = null;
    setActive(null);
    exhibits.seek(start);
    setPrompt(null);
  }

  function showTrial(media: HTMLVideoElement, explicit = false) {
    if (!policy.suspend("trial") && !explicit) return;
    policy.release("exhibit");
    resetExhibits(media.currentTime);
    setFullscreenExitRequest(request => request + 1);
    if (onPreviewAccess) onPreviewAccess();
    else setTrialOpen(true);
  }

  function enforceVideoTrial(media: HTMLVideoElement, explicit = false) {
    if (trialLimit === undefined || media.currentTime < trialLimit) {
      policy.release("trial");
      return false;
    }
    if (media.currentTime > trialLimit) media.currentTime = trialLimit;
    showTrial(media, explicit);
    return true;
  }

  function allowPlayback(media: HTMLVideoElement, userInitiated: boolean) {
    return video.current === media && !enforceVideoTrial(media, userInitiated) && policy.canPlay();
  }

  function requestPlayback(media: HTMLVideoElement, allowMutedFallback = false) {
    if (!allowPlayback(media, !allowMutedFallback)) return;
    policy.cancelEnd();
    return player.current?.play({ mutedFallback: allowMutedFallback });
  }

  function open(node: LessonNode) {
    setPrompt(null);
    const media = video.current;
    if (media) {
      if (!activeRef.current) {
        resumeAfterExhibit.current = !media.ended;
        exhibitMedia.current = media;
      }
      policy.suspend("exhibit");
    } else if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
    activeRef.current = node;
    setActive({ id: node.id, locale });
  }

  function nextExercise() {
    const next = exhibits.next();
    if (next) open(next);
  }

  function close(resumePlayback: boolean, invalidated = false) {
    const wasExercise = activeRef.current?.type === "exercise";
    const resume = resumePlayback && resumeAfterExhibit.current;
    resumeAfterExhibit.current = false;
    activeRef.current = null;
    setActive(null);
    const media = video.current;
    const pausedMedia = exhibitMedia.current;
    exhibitMedia.current = null;
    if (!media || pausedMedia !== media) return;
    policy.release("exhibit");
    if (wasExercise && !invalidated) nextExercise();
    if (activeRef.current) { resumeAfterExhibit.current = resume; return; }
    tick(media);
    settleVideoEnd(media);
    if (resume) void requestPlayback(media);
  }

  function reportProgress(media: HTMLVideoElement, followTimeline = false) {
    if (video.current !== media) return;
    onVideoProgress?.({ contentId: content.id, currentTime: media.currentTime, duration: playbackDuration(media) }, followTimeline, !media.paused && !media.ended);
  }

  function tick(media: HTMLVideoElement) {
    if (media.seeking || activeRef.current || policy.hasDeferredEnd()) return;
    if (exhibits.advance(media.currentTime)) { nextExercise(); return; }
    const exhibit = videoExhibitAt(nodes.filter(node => node.type !== "exercise"), media.currentTime, false, media.duration);
    if (exhibit?.id !== promptRef.current?.id) setPrompt(exhibit);
  }

  function settleVideoEnd(media: HTMLVideoElement) {
    if (!policy.hasDeferredEnd()) return;
    if (media.seeking || !media.paused) {
      policy.cancelEnd();
      return;
    }
    if (activeRef.current || enforceVideoTrial(media)) return;
    policy.completeEnd();
  }

  function finishVideo(media: HTMLVideoElement) {
    // Ignore a stale end event while an exhibit is open.
    if (activeRef.current && !media.ended) return;
    const progress = { contentId: content.id, currentTime: media.currentTime, duration: media.duration };
    if (!policy.finish(() => {
      if (!Number.isFinite(progress.duration) || progress.duration <= 0) return;
      const advancing = onVideoEnded?.(progress);
      if (!advancing) setFullscreenExitRequest(request => request + 1);
    })) return;
    resumeAfterExhibit.current = false;
    reportProgress(media, true);

    setPrompt(null);
    if (activeRef.current) return;
    if (exhibits.finish(media.duration, content.videoSegment?.durationSeconds)) {
      nextExercise();
      return;
    }
    policy.completeEnd();
  }

  const activeDialog = active && (["image", "video", "model3d"].includes(active.type)
    ? <ExhibitDialog key={active.id} node={active} locale={locale} containedFullscreen={videoFullscreen} onClose={() => close(true)}/>
    : <LessonModal portal={content.type !== "video"} title={active.title || t.newNode} locale={locale} onClose={() => close(true)}>
      {active.type === "text"
        ? <SafeLessonHtml html={active.html || ""} nodeTitles={titles} onNode={id => { const node = nodes.find(item => item.id === id); if (node) open(node); }}/>
        : active.type === "exercise" ? <Exercise key={active.id} node={active} locale={locale}/>
        : <CourseMediaPreview key={active.id} type={active.type} url={active.url} title={active.title} locale={locale}/>}
      <div className="la-actions"><button type="button" onClick={() => close(true)}>{t.resume}</button></div>
    </LessonModal>);
  function openVideoSurface() {
    const media = video.current;
    if (!media || media.seeking) return;
    const node = videoExhibitAt(nodes.filter(node => node.type !== "exercise"), media.currentTime, false, media.duration);
    if (node) open(node);
    else if (media.paused || media.ended) void requestPlayback(media);
    else player.current?.pause();
  }

  if (content.mediaUnavailable) return <p role="status">{t.mediaFailed}</p>;
  return <section className="la-content-player"><h3>{content.title}</h3>
    {content.type === "text" && <TextExhibitContent html={content.html || ""} locale={locale} exhibitMode={content.exhibitMode} nodes={content.nodes}/>}
    {content.type === "pdf" && <CourseMediaPreview type="pdf" url={content.url} title={content.title} locale={locale}/>}
    {mediaKey && <div className="la-video-stage">
      <VideoPlayer labels={videoPlayerLabels(locale)} ref={player} mediaRef={video} sourceKey={mediaKey} onFullscreenChange={setVideoFullscreen}
        markerTimes={markerTimes}
        fullscreenExitRequest={fullscreenExitRequest} dialogOverlay={activeDialog}
        surfaceActionOverride={exhibitPrompt ? { label: t.videoExplore, onClick: openVideoSurface } : undefined}
        surfaceOverlay={exhibitPrompt ? <span className="la-video-explore-hint" aria-hidden="true">{t.videoExplore}</span> : undefined} className="la-lesson-video" data-bookmark-content-id={content.id}
        src={sourceUrl} poster={videoPresentation?.poster ? safeMediaUrl(videoPresentation.poster) : undefined}
        preload={trialLimit === undefined ? "auto" : trialLimit > 0 ? "metadata" : "none"}
        allowPlayback={allowPlayback}
        onLoadedMetadata={event => reportProgress(event.currentTarget)}
        onDurationChange={event => reportProgress(event.currentTarget)}
        onTimeUpdate={event => {
          const media = event.currentTarget;
          if (enforceVideoTrial(media)) return;
          reportProgress(media, true);
          tick(media);
        }}
        onPlay={event => {
          const media = event.currentTarget;
          policy.cancelEnd();
          setStarted(true);
          onVideoStart?.(content.id);
          reportProgress(media, true);
          tick(media);
        }}
        onCanPlay={event => { enforceVideoTrial(event.currentTarget); }}
        onSeeking={() => { policy.cancelEnd(); setPrompt(null); }}
        onSeeked={event => {
          const media = event.currentTarget;
          if (enforceVideoTrial(media)) return;
          // A user seek skips earlier instances; seeking backwards rearms later ones.
          exhibits.seek(media.currentTime, 0.05);
          setPrompt(null);
          reportProgress(media, true);
          tick(media);
        }}
        onEnded={event => {
          const media = event.currentTarget;
          if (enforceVideoTrial(media)) return;
          finishVideo(media);
        }}/>
      {videoPresentation?.badge && <span className="la-video-badge">{videoPresentation.badge}</span>}
      {videoPresentation && !started && <span className="la-video-play" aria-hidden="true"><span>▶</span></span>}
    </div>}

    {content.type !== "video" && linkedNodes.length > 0 && <div className="la-node-links" aria-label={t.nodes}>{linkedNodes.map(node => <button type="button" key={node.id} onClick={() => open(node)}>{node.title || t.newNode}</button>)}</div>}
    {!mediaKey && activeDialog}
    {trialGate && trialOpen && <TrialLimitModal gate={trialGate} locale={locale} onClose={() => setTrialOpen(false)}/>}
  </section>;
}

export function LessonContentPlayer({ contents, locale, trialGate, boundary, videoNavigationRequest, selectedContentId, initialContentId, startAtAuthoredOffset, onContentChange, hideNavigation = false, videoPresentation, nodeRequest, onVideoProgress, onVideoEnded, onVideoStart, exhibitContainer, onPreviewAccess }: { contents: LessonContent[]; boundary?: LessonPlaybackBoundary; videoNavigationRequest?: VideoNavigationRequest; locale: LessonLocale; fallbackImageUrl?: string | null; trialGate?: TrialGate; selectedContentId?: string; initialContentId?: string; startAtAuthoredOffset?: boolean; onContentChange?: (id: string) => void; hideNavigation?: boolean; videoPresentation?: VideoPresentation; nodeRequest?: { id: string; request: number }; onVideoProgress?: (progress: VideoPlaybackProgress) => void; onVideoEnded?: (progress: VideoPlaybackProgress) => boolean | void; onVideoStart?: (contentId: string) => void; exhibitContainer?: HTMLElement | null; onPreviewAccess?: () => void }) {
  contents = contents.filter(content => content.active !== false);
  const [selectedId, setSelectedId] = useState(initialContentId || contents[0]?.id || '');
  const selected = contents.find(content => content.id === (selectedContentId ?? selectedId)) || contents[0];
  // A local click supersedes the current parent command until a new command arrives.
  const [navigation, setNavigation] = useState<{ parent?: VideoNavigationRequest; click: VideoNavigationRequest }>();
  const request = navigation && navigation.parent === videoNavigationRequest ? navigation.click : videoNavigationRequest;
  function selectPoint(content: LessonContent) {
    setSelectedId(content.id);
    onContentChange?.(content.id);
    if (content.type === "video") setNavigation(previous => ({
      parent: videoNavigationRequest,
      click: { id: content.id, request: (previous?.click.request ?? 0) + 1 },
    }));
  }
  const followedPoint = useRef<{ id: string; navigation?: VideoNavigationRequest } | null>(null);
  const seekTarget = useRef<VideoSeekTarget | undefined>(undefined);
  // A playback-driven highlight change must not seek back to the point's start.
  const following = followedPoint.current?.id === selected?.id && followedPoint.current?.navigation === request;
  const navigationRequest = selected?.type === "video" && request?.id === selected.id ? request : undefined;
  const authoredStart = startAtAuthoredOffset ?? Boolean(initialContentId && contents.some(content => content.id === initialContentId));
  const targetStart = authoredStart || navigationRequest !== undefined ? selected?.startSeconds ?? 0 : 0;
  if (selected?.type === "video" && !following && (seekTarget.current?.id !== selected.id
    || seekTarget.current.startSeconds !== targetStart || seekTarget.current.request !== navigationRequest)) {
    seekTarget.current = { id: selected.id, startSeconds: targetStart, request: navigationRequest };
  }
  function reportProgress(progress: VideoPlaybackProgress, followTimeline = false, playing = false) {
    if (!selected) return;
    const point = followTimeline ? videoLessonPoint(contents, selected, progress.currentTime) : selected;
    if (point.id !== selected.id) {
      followedPoint.current = { id: point.id, navigation: request };
      setSelectedId(point.id);
      onContentChange?.(point.id);
      if (playing) onVideoStart?.(point.id);
    }
    onVideoProgress?.({ ...progress, contentId: point.id });
  }
  const segmentRoot = selected?.videoSegment
    ? contents.find(content => sameVideoSource(content, selected) && content.startSeconds === undefined)
    : undefined;
  const playbackContent = useMemo(() => selected && segmentRoot && segmentRoot !== selected
    ? { ...selected, nodes: segmentRoot.nodes } : selected, [selected, segmentRoot]);
  return <div className="la la-player">{!hideNavigation && contents.length > 1 && <nav className="la-content-nav" aria-label={lessonMessages(locale).contents}>{contents.map((content, index) => <button type="button" key={content.id} aria-current={content.id === selected?.id ? 'step' : undefined} onClick={() => selectPoint(content)}><span>{index + 1}</span>{content.title}</button>)}</nav>}{selected && playbackContent ? <ContentPlayer boundary={boundary} key={selected.type === "video" ? "video" : selected.id} videoSeekTarget={seekTarget.current} content={playbackContent} locale={locale} trialGate={trialGate} videoPresentation={videoPresentation} nodeRequest={nodeRequest} onVideoProgress={reportProgress} onVideoEnded={progress => onVideoEnded?.({ ...progress, contentId: videoLessonPoint(contents, selected, progress.currentTime).id })} onVideoStart={onVideoStart} exhibitContainer={exhibitContainer} onPreviewAccess={onPreviewAccess}/> : <p>{lessonMessages(locale).empty}</p>}</div>;
}

export function LegacyLessonBody({ body, locale }: { body: string; locale: LessonLocale }) {
  const html = body.split(/\n\s*\n/).filter(Boolean).map(paragraph => `<p>${paragraph.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')}</p>`).join('');
  return <div className="lesson-body"><TextExhibitContent html={html} locale={locale}/></div>;
}
