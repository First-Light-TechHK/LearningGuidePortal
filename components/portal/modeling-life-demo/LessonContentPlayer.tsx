"use client";
import type { VideoPlaybackProgress } from "@/contracts/video-progress";

import type { LessonPlaybackBoundary } from '../useLessonPlaybackBoundary';
import { demoMessages } from "./messages";
import { DemoVideoContext } from "./DemoVideoContext";
import { DemoVideoPrompt } from "./DemoVideoPrompt";
import { useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, CheckCircle2, X } from 'lucide-react';
import type { LessonContent, LessonNode } from '@/contracts/lesson-content';
import { lessonMessages, type LessonLocale } from '@/messages/lesson-authoring';
import { CourseMediaPreview, LessonModal, SafeLessonHtml, safeMediaUrl } from '../CourseMediaPreview';
import '../lesson-authoring.css';
import { ControlledVideo } from './ControlledVideo';
import { VideoExhibitBar } from '../VideoExhibitBar';
import { ExhibitDialog } from '../ExhibitDialog';
import { TextExhibitContent } from './TextExhibitContent';
import { watchLessonVideo } from './lessonVideoRecovery';
import { LessonVideoSession } from './lessonVideoSession';
import { segmentTrialLimit } from '@/lib/lessonVideoSegments';
import { VideoExhibitQueue } from '@/lib/videoExhibitPrompt';
import { videoExhibitNodes } from '@/lib/videoExhibitSamples';
import { playbackDuration } from '@/lib/videoLessonCompletion';
import { sameVideoSource, sourceKey, videoLessonPoint } from '@/lib/videoLessonPoint';
import { textExhibitCardIds } from '@/lib/textExhibitLayout';
import { getMessages } from '@/lib/i18n/messages';
import { PortalDialog } from '../PortalDialog';

type TrialRecommendation = { title: string; href: string; image?: string | null };
export type TrialGate = { pricingHref: string; recommendations: TrialRecommendation[]; videoLimitSeconds?: number };

export function TrialLimitModal({ gate, locale, onClose }: { gate: TrialGate; locale: LessonLocale; onClose: () => void }) {
  const copy = getMessages(locale).previewAccess;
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
        <div className="la-trial-course-list">{gate.recommendations.length ? gate.recommendations.slice(0, 2).map((course, index) => <a className="la-trial-course" href={course.href} key={course.href}>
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
  onVideoEnded, onVideoStart, exhibitContainer, onPreviewAccess,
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
  const demo = useContext(DemoVideoContext);
  const video = useRef<HTMLVideoElement>(null);
  const activeRef = useRef<LessonNode | null>(null);
  const [exhibits] = useState(() => new VideoExhibitQueue());
  const resumeAfterExhibit = useRef(false);
  const previousTarget = useRef<VideoSeekTarget | undefined>(undefined);
  const previousNodeRequest = useRef<typeof nodeRequest>(undefined);
  const promptRef = useRef<LessonNode | null>(null);
  const [active, setActive] = useState<LessonNode | null>(null);
  const [trialOpen, setTrialOpen] = useState(false);
  const [started, setStarted] = useState(false);
  const [exhibitPrompt, setExhibitPrompt] = useState<LessonNode | null>(null);
  const [retryVideo, setRetryVideo] = useState<(() => void) | null>(null);
  const [videoFullscreen, setVideoFullscreen] = useState(false);
  const [fullscreenExitRequest, setFullscreenExitRequest] = useState(0);
  const [playbackRequested, setPlaybackRequested] = useState(false);
  const [session] = useState(() => new LessonVideoSession(setPlaybackRequested));

  const nodes = useMemo(() => videoExhibitNodes(content, locale), [content, locale]);
  const titles = Object.fromEntries(nodes.map(node => [node.id, node.title || t.newNode]));
  const inlineCards = content.type === "text" ? textExhibitCardIds(content.html || "") : new Set<string>();
  const linkedNodes = nodes.filter(node => !inlineCards.has(node.id) || !["image", "video", "model3d"].includes(node.type));
  const sourceUrl = content.type === "video" ? safeMediaUrl(content.url) : "";
  const mediaKey = sourceUrl ? JSON.stringify([content.videoSegment?.id, sourceKey(sourceUrl)]) : "";
  const source = useRef({ key: mediaKey, initialUrl: sourceUrl });
  if (source.current.key !== mediaKey) source.current = { key: mediaKey, initialUrl: sourceUrl };
  const latestUrl = useRef(sourceUrl);
  const trialLimit = content.type === "video" && trialGate ? segmentTrialLimit(content, trialGate.videoLimitSeconds ?? 60) : undefined;

  useLayoutEffect(() => { latestUrl.current = sourceUrl; }, [sourceUrl]);
  useLayoutEffect(() => {
    exhibits.configure(nodes, content.mode === "interactive", trialLimit);
  }, [exhibits, nodes, content.mode, trialLimit]);

  useLayoutEffect(() => {
    const media = video.current;
    if (!media) return;
    const detach = session.attach(media);
    resetExhibits(0);
    setStarted(false);
    setTrialOpen(false);
    const stopWatching = watchLessonVideo(media, action => setRetryVideo(() => action), current => session.recover(current, latestUrl.current), session);
    return () => { stopWatching(); detach(); };
  }, [mediaKey, session]);

  useImperativeHandle(boundary?.interrupt, () => () => {
    if (video.current) session.pause(video.current);
  }, [session]);

  useLayoutEffect(() => {
    const media = video.current;
    if (!media) return;
    if (boundary?.blocked || trialOpen) session.suspend(media, "page");
    else {
      session.release(media, "page");
      if (session.hasDeferredEnd(media)) settleVideoEnd(media);
    }
  }, [boundary?.blocked, trialOpen, mediaKey, session]);

  useLayoutEffect(() => {
    const media = video.current;
    if (!media || !session.owns(media)) return;
    const explicitNavigation = !!videoSeekTarget && videoSeekTarget.request !== undefined && previousTarget.current !== videoSeekTarget;
    const shouldPlay = explicitNavigation || (!media.paused && !media.ended) || (!previousTarget.current && Boolean(videoPresentation?.autoPlay));
    previousTarget.current = videoSeekTarget;
    const start = videoSeekTarget?.startSeconds ?? content.startSeconds ?? 0;
    session.release(media, "exhibit");
    resetExhibits(start);
    session.seek(media, start);
    reportProgress(media);
    if (shouldPlay) void requestPlayback(media, true, Boolean(videoPresentation?.autoPlay), explicitNavigation);
  }, [mediaKey, videoSeekTarget]);

  useEffect(() => {
    if (!nodeRequest || nodeRequest === previousNodeRequest.current || trialLimit !== undefined) return;
    previousNodeRequest.current = nodeRequest;
    const node = nodes.find(item => item.id === nodeRequest.id);
    if (node) open(node);
  }, [nodeRequest, trialLimit]);

  useEffect(() => {
    if (demo || !exhibitPrompt) return;
    const timeout = window.setTimeout(() => {
      if (promptRef.current === exhibitPrompt) nextExhibit();
    }, 15_000);
    return () => window.clearTimeout(timeout);
  }, [demo, exhibitPrompt]);

  function setPrompt(node: LessonNode | null) {
    promptRef.current = node;
    setExhibitPrompt(node);
  }

  function resetExhibits(start: number) {
    resumeAfterExhibit.current = false;
    activeRef.current = null;
    setActive(null);
    exhibits.seek(start);
    setPrompt(null);
  }

  function showTrial(media: HTMLVideoElement, explicit = false) {
    if (!session.suspend(media, "trial") && !explicit) return;
    session.release(media, "exhibit");
    resetExhibits(media.currentTime);
    setFullscreenExitRequest(request => request + 1);
    if (onPreviewAccess) onPreviewAccess();
    else setTrialOpen(true);
  }

  function enforceVideoTrial(media: HTMLVideoElement, explicit = false) {
    if (trialLimit === undefined || media.currentTime < trialLimit) {
      session.release(media, "trial");
      return false;
    }
    if (media.currentTime > trialLimit) media.currentTime = trialLimit;
    showTrial(media, explicit);
    return true;
  }

  function requestPlayback(media: HTMLVideoElement, play: boolean, allowMutedFallback = false, retryInterruptedSeek = false) {
    if (!session.owns(media)) return Promise.resolve(false);
    if (!play) {
      session.pause(media);
      return Promise.resolve(false);
    }
    if (enforceVideoTrial(media, !allowMutedFallback)) return Promise.resolve(false);
    return session.play(media, allowMutedFallback, retryInterruptedSeek);
  }

  function open(node: LessonNode) {
    setPrompt(null);
    const media = video.current;
    if (media) {
      if (!activeRef.current) resumeAfterExhibit.current = !media.paused && !media.ended;
      session.suspend(media, "exhibit");
    } else if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
    activeRef.current = node;
    setActive(node);
  }

  function nextExhibit() {
    const next = exhibits.next();
    if (!next) {
      setPrompt(null);
      const media = video.current;
      if (media) settleVideoEnd(media);
    } else if (next.type === "exercise") {
      open(next);
    } else {
      setPrompt({ ...next });
    }
  }

  function close(resumePlayback: boolean) {
    const resume = resumePlayback && resumeAfterExhibit.current;
    resumeAfterExhibit.current = false;
    activeRef.current = null;
    setActive(null);
    const media = video.current;
    if (media) session.release(media, "exhibit");
    if (demo && media) {
      tick(media);
      settleVideoEnd(media);
    } else {
      nextExhibit();
    }
    if (!resume || !media) return;
    if (activeRef.current) resumeAfterExhibit.current = true;
    else void requestPlayback(media, true);
  }

  function reportProgress(media: HTMLVideoElement, followTimeline = false) {
    if (!session.owns(media)) return;
    onVideoProgress?.({ contentId: content.id, currentTime: media.currentTime, duration: playbackDuration(media) }, followTimeline, !media.paused && !media.ended);
  }

  function tick(media: HTMLVideoElement) {
    if (media.seeking || activeRef.current || session.hasDeferredEnd(media)) return;
    if (demo) {
      const now = media.currentTime;
      const exhibit = nodes.find(node => node.active !== false && node.type === "image"
        && now >= node.triggerTime && now < node.triggerTime + 15);
      if (exhibit?.id !== promptRef.current?.id) setPrompt(exhibit ?? null);
      return;
    }
    if (exhibits.advance(media.currentTime)) nextExhibit();
  }

  function settleVideoEnd(media: HTMLVideoElement) {
    if (!session.hasDeferredEnd(media)) return;
    if (media.seeking || !media.paused) {
      session.cancelEnd(media);
      return;
    }
    if (activeRef.current || promptRef.current || enforceVideoTrial(media)) return;
    session.completeEnd(media);
  }

  function finishVideo(media: HTMLVideoElement) {
    const progress = { contentId: content.id, currentTime: media.currentTime, duration: media.duration };
    if (!session.finish(media, () => {
      if (!Number.isFinite(progress.duration) || progress.duration <= 0) return;
      const advancing = onVideoEnded?.(progress);
      if (!advancing) setFullscreenExitRequest(request => request + 1);
    })) return;
    resumeAfterExhibit.current = false;
    reportProgress(media, true);

    if (demo) setPrompt(null);
    const waiting = !demo && (media.ended || media.currentTime >= media.duration)
      && exhibits.finish(media.duration, content.videoSegment?.durationSeconds, promptRef.current);
    if (activeRef.current || (waiting && promptRef.current)) return;
    if (waiting) nextExhibit();
    else session.completeEnd(media);
  }

  const activeDialog = active && (["image", "video", "model3d"].includes(active.type)
    ? <ExhibitDialog key={active.id} node={active} locale={locale} containedFullscreen={videoFullscreen} onClose={() => close(false)}/>
    : <LessonModal portal={content.type !== "video"} title={active.title || t.newNode} locale={locale} onClose={() => close(true)}>
      {active.type === "text"
        ? <SafeLessonHtml html={active.html || ""} nodeTitles={titles} onNode={id => { const node = nodes.find(item => item.id === id); if (node) open(node); }}/>
        : active.type === "exercise" ? <Exercise key={active.id} node={active} locale={locale}/>
        : <CourseMediaPreview key={active.id} type={active.type} url={active.url} title={active.title} locale={locale}/>}
      <div className="la-actions"><button type="button" onClick={() => close(true)}>{t.resume}</button></div>
    </LessonModal>);
  const prompt = (presentation?: "fullscreen") => exhibitPrompt && <VideoExhibitBar presentation={presentation} node={exhibitPrompt} locale={locale} onDismiss={nextExhibit} onView={() => open(exhibitPrompt)}/>;
  const retryButton = retryVideo && <button type="button" className="la-video-retry" onClick={retryVideo}>{demoMessages[locale].videoRetry}</button>;

  return <section className="la-content-player"><h3>{content.title}</h3>
    {content.type === "text" && <TextExhibitContent html={content.html || ""} locale={locale} exhibitMode={content.exhibitMode} nodes={content.nodes}/>}
    {content.type === "pdf" && <CourseMediaPreview type="pdf" url={content.url} title={content.title} locale={locale}/>}
    {mediaKey && <div className="la-video-stage">
      <ControlledVideo locale={locale} ref={video} mediaKey={mediaKey} onFullscreenChange={setVideoFullscreen}
        fullscreenExitRequest={fullscreenExitRequest} dialogOverlay={activeDialog || retryButton}
        exhibitMarkers={demo ? nodes.filter(node => node.type === "image").map(node => node.triggerTime) : undefined}
        surfaceActionOverride={demo && exhibitPrompt ? { label: demoMessages[locale].videoExplore, onClick: () => open(exhibitPrompt) } : undefined}
        playerOverlay={demo && exhibitPrompt && <DemoVideoPrompt time={exhibitPrompt.triggerTime} locale={locale} onOpen={() => open(exhibitPrompt)}/>}
        fullscreenOverlay={!demo && prompt("fullscreen")} className="la-lesson-video" data-bookmark-content-id={content.id}
        src={source.current.initialUrl} poster={videoPresentation?.poster ? safeMediaUrl(videoPresentation.poster) : undefined}
        preload={trialLimit === undefined ? "auto" : trialLimit > 0 ? "metadata" : "none"}
        playbackRequested={playbackRequested} onPlaybackRequest={requestPlayback}
        onLoadedMetadata={event => reportProgress(event.currentTarget)}
        onDurationChange={event => reportProgress(event.currentTarget)}
        onTimeUpdate={event => {
          const media = event.currentTarget;
          if (!session.owns(media) || enforceVideoTrial(media)) return;
          reportProgress(media, true);
          tick(media);
        }}
        onPlay={event => {
          const media = event.currentTarget;
          if (!session.owns(media) || enforceVideoTrial(media, true) || !session.observePlay(media)) return;
          setStarted(true);
          onVideoStart?.(content.id);
          reportProgress(media, true);
          tick(media);
        }}
        onPause={event => session.observePause(event.currentTarget)}
        onCanPlay={event => {
          const media = event.currentTarget;
          if (session.owns(media) && !enforceVideoTrial(media)) session.resumeWhenReady(media);
        }}
        onSeeking={event => session.cancelEnd(event.currentTarget)}
        onSeeked={event => {
          const media = event.currentTarget;
          if (!session.owns(media) || enforceVideoTrial(media)) return;
          if (!session.finishRecoverySeek(media)) {
            // A user seek skips earlier instances; seeking backwards rearms later ones.
            exhibits.seek(media.currentTime, 0.05);
            setPrompt(null);
          }
          reportProgress(media, true);
          tick(media);
          session.resumeWhenReady(media);
        }}
        onEnded={event => {
          const media = event.currentTarget;
          if (!session.owns(media) || (event.nativeEvent.isTrusted && !media.ended) || enforceVideoTrial(media)) return;
          finishVideo(media);
        }}/>
      {videoPresentation?.badge && <span className="la-video-badge">{videoPresentation.badge}</span>}
      {videoPresentation && !started && <span className="la-video-play" aria-hidden="true"><span>▶</span></span>}
    </div>}
    {mediaKey && !demo && !videoFullscreen && exhibitPrompt && (exhibitContainer ? createPortal(prompt(), exhibitContainer) : prompt())}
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
