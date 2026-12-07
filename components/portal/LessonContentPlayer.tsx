"use client";
import type { VideoPlaybackProgress } from "@/contracts/video-progress";

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, CheckCircle2, X } from 'lucide-react';
import type { LessonContent, LessonNode } from '@/contracts/lesson-content';
import { lessonMessages, type LessonLocale } from '@/messages/lesson-authoring';
import { CourseMediaPreview, LessonModal, SafeLessonHtml, safeMediaUrl } from './CourseMediaPreview';
import './lesson-authoring.css';
import { ControlledVideo } from './ControlledVideo';
import { VideoExhibitBar } from './VideoExhibitBar';
import { ExhibitDialog } from './ExhibitDialog';
import { TextExhibitContent } from './TextExhibitContent';
import { watchLessonVideo } from '@/lib/lessonVideoRecovery';
import { dueVideoNodes } from '@/lib/videoExhibitPrompt';
import { videoExhibitNodes } from '@/lib/videoExhibitSamples';
import { playbackDuration } from '@/lib/videoLessonCompletion';
import { videoLessonPoint } from '@/lib/videoLessonPoint';
import { textExhibitCardIds } from '@/lib/textExhibitLayout';
import { getMessages } from '@/lib/i18n/messages';
import { PortalDialog } from './PortalDialog';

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
type VideoSeekTarget = { id: string; startSeconds: number; request?: number };

function ContentPlayer({ content, locale, trialGate, videoSeekTarget, videoPresentation, nodeRequest, onVideoProgress, onVideoEnded, onVideoStart, exhibitContainer, onPreviewAccess }: { content: LessonContent; videoSeekTarget?: VideoSeekTarget; locale: LessonLocale; trialGate?: TrialGate; videoPresentation?: VideoPresentation; nodeRequest?: { id: string; request: number }; onVideoProgress?: (progress: VideoPlaybackProgress, followTimeline?: boolean, playing?: boolean) => void; onVideoEnded?: (progress: VideoPlaybackProgress) => void; onVideoStart?: (contentId: string) => void; exhibitContainer?: HTMLElement | null; onPreviewAccess?: () => void }) {
  const t = lessonMessages(locale), video = useRef<HTMLVideoElement>(null), seen = useRef(new Set<string>()), lastTime = useRef(-0.01), resume = useRef(false), seeking = useRef(false);
  const [active, setActive] = useState<LessonNode | null>(null), activeRef = useRef<LessonNode | null>(null);
  const [trialOpen, setTrialOpen] = useState(false);
  const [started, setStarted] = useState(false);
  const [exhibitPrompt, setExhibitPrompt] = useState<LessonNode | null>(null);
  const [videoFullscreen,setVideoFullscreen] = useState(false);
  const nodes = videoExhibitNodes(content, locale), titles = Object.fromEntries(nodes.map(node => [node.id, node.title || t.newNode]));
  const inlineCards = content.type === 'text' ? textExhibitCardIds(content.html || '') : new Set<string>();
  const linkedNodes = nodes.filter(node => !inlineCards.has(node.id) || !["image", "video", "model3d"].includes(node.type));
  const contentTrialGate = content.type === 'video' && trialGate && content.videoSegment
    ? { ...trialGate, videoLimitSeconds: Math.max(0, (trialGate.videoLimitSeconds ?? 60) - content.videoSegment.offsetSeconds) }
    : content.type === 'video' ? trialGate : undefined;
  const startApplied = useRef(false);
  const resumeOnReady = useRef(false);
  const [retryVideo, setRetryVideo] = useState<(() => void) | null>(null);

  useEffect(() => {
    if (video.current) return watchLessonVideo(video.current, action => setRetryVideo(() => action));
  }, [content.url]);

  useEffect(() => {
    if (!exhibitPrompt) return;
    const timeout = window.setTimeout(() => {
      setExhibitPrompt(current => current === exhibitPrompt ? null : current);
    }, 15_000);
    return () => window.clearTimeout(timeout);
  }, [exhibitPrompt]);

  function initialiseVideo() {
    const media = video.current;
    if (!startApplied.current && media) {
      const start = videoSeekTarget?.startSeconds ?? content.startSeconds ?? 0;
      seen.current = new Set(nodes.filter(node => node.triggerTime < start).map(node => node.id));
      lastTime.current = start - 0.01;
      if (start > 0) media.currentTime = start;
      startApplied.current = true;
    }
    reportProgress();
  }
  useEffect(() => {
    if (!nodeRequest || contentTrialGate) return;
    const node = nodes.find(item => item.id === nodeRequest.id);
    if (node) open(node);
    // Each explicit request opens once, including repeated requests for the same node.
  }, [nodeRequest, contentTrialGate]);
  useEffect(() => {
    const media = video.current;
    if (!media) return;
    resumeOnReady.current = !activeRef.current && (Boolean(videoPresentation?.autoPlay) || videoSeekTarget?.request !== undefined || (!media.paused && !media.ended));
    const start = videoSeekTarget?.startSeconds ?? 0;
    startApplied.current = false;
    seen.current = new Set(nodes.filter(node => node.triggerTime < start).map(node => node.id));
    lastTime.current = start - 0.01;
    setExhibitPrompt(null);
    let disposed = false;
    const resumePlayback = () => {
      if (disposed || !resumeOnReady.current || activeRef.current || enforceVideoTrial()) return;
      const play = async () => {
        try { await media.play(); }
        catch (error) {
          if (disposed || !resumeOnReady.current || activeRef.current || !videoPresentation?.autoPlay || !(error instanceof DOMException) || error.name !== "NotAllowedError") throw error;
          // Browser autoplay policy may require muted playback after document navigation.
          media.muted = true;
          await media.play();
        }
      };
      void play().then(() => {
        if (disposed) return;
        resumeOnReady.current = false;
        if (!media.paused && !media.ended) { onVideoStart?.(content.id); reportProgress(); }
      }).catch(() => { /* Retry interrupted loads/seeks when the media becomes ready. */ });
    };
    const resumed = () => { resumeOnReady.current = false; };
    const paused = () => { if (media.paused) resumeOnReady.current = false; };
    media.addEventListener("pause", paused);
    media.addEventListener("loadedmetadata", resumePlayback);
    media.addEventListener("seeked", resumePlayback);
    media.addEventListener("canplay", resumePlayback);
    media.addEventListener("playing", resumed);
    media.currentTime = start;
    if (media.readyState >= 1) startApplied.current = true;
    reportProgress();
    resumePlayback();
    return () => {
      disposed = true;
      media.removeEventListener("pause", paused);
      media.removeEventListener("loadedmetadata", resumePlayback);
      media.removeEventListener("seeked", resumePlayback);
      media.removeEventListener("canplay", resumePlayback);
      media.removeEventListener("playing", resumed);
    };
  }, [videoSeekTarget]);
  function showTrial() {
    video.current?.pause();
    if (onPreviewAccess) { onPreviewAccess(); return; }
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    setTrialOpen(true);
  }
  function enforceVideoTrial() {
    if (!contentTrialGate) return false;
    const media = video.current, limit = contentTrialGate.videoLimitSeconds ?? 60;
    if (!media) return false;
    if (media.currentTime >= limit) {
      if (media.currentTime > limit) media.currentTime = limit;
      showTrial();
      return true;
    }
    return false;
  }
  async function open(node: LessonNode) {
    resumeOnReady.current = false;
    setExhibitPrompt(null);
    if (!activeRef.current) resume.current = !!video.current && !video.current.paused && !video.current.ended;
    video.current?.pause();
    if (content.type !== "video" && document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
    activeRef.current = node; setActive(node);
  }
  function close() { activeRef.current = null; setActive(null); if (resume.current && video.current) { resume.current = false; void video.current.play().catch(() => undefined); } }
  function reportProgress(followTimeline = false) {
    const media = video.current;
    if (media) onVideoProgress?.({ contentId: content.id, currentTime: media.currentTime, duration: playbackDuration(media) }, followTimeline, !media.paused && !media.ended);
  }
  function tick() {
    const media = video.current; if (!media || seeking.current || activeRef.current) return;
    const now = media.currentTime;
    const due = dueVideoNodes(nodes, lastTime.current, now, seen.current, content.mode === 'interactive');
    if (due[0]) { seen.current.add(due[0].id); if (due[0].type === 'exercise') open(due[0]); else setExhibitPrompt({ ...due[0] }); }
    else lastTime.current = now;
  }
  const activeDialog = active && (["image", "video", "model3d"].includes(active.type) ? <ExhibitDialog key={active.id} node={active} locale={locale} containedFullscreen={videoFullscreen} onClose={() => { resume.current = false; close(); }}/> : <LessonModal portal={content.type !== "video"} title={active.title || t.newNode} locale={locale} onClose={close}>
    {active.type === 'text' ? <SafeLessonHtml html={active.html || ''} nodeTitles={titles} onNode={id => { const node = nodes.find(n => n.id === id); if (node) open(node); }}/ > : active.type === 'exercise' ? <Exercise key={active.id} node={active} locale={locale}/> : <CourseMediaPreview key={active.id} type={active.type} url={active.url} title={active.title} locale={locale}/>}
    <div className="la-actions"><button type="button" onClick={close}>{t.resume}</button></div>
  </LessonModal>);
  const retryButton = retryVideo && <button type="button" className="la-video-retry" onClick={retryVideo}>{t.videoRetry}</button>;
  return <section className="la-content-player"><h3>{content.title}</h3>
    {content.type === 'text' && <TextExhibitContent html={content.html || ''} locale={locale} exhibitMode={content.exhibitMode} nodes={content.nodes}/>}
    {content.type === 'pdf' && <CourseMediaPreview type="pdf" url={content.url} title={content.title} locale={locale}/>}
    {content.type === 'video' && (safeMediaUrl(content.url) ? <div className="la-video-stage"><ControlledVideo locale={locale} ref={video} onFullscreenChange={setVideoFullscreen} dialogOverlay={activeDialog || retryButton} fullscreenOverlay={exhibitPrompt ? <VideoExhibitBar presentation="fullscreen" node={exhibitPrompt} locale={locale} onDismiss={() => setExhibitPrompt(null)} onView={() => void open(exhibitPrompt)}/> : undefined} className="la-lesson-video" data-bookmark-content-id={content.id} src={safeMediaUrl(content.url)} poster={videoPresentation?.poster ? safeMediaUrl(videoPresentation.poster) : undefined} playsInline preload={contentTrialGate ? "metadata" : "auto"} onLoadedMetadata={initialiseVideo} onDurationChange={() => reportProgress()} onTimeUpdate={() => { if (!enforceVideoTrial()) { reportProgress(true); tick(); } }} onPlay={() => { setStarted(true); if (enforceVideoTrial() || activeRef.current) video.current?.pause(); else { onVideoStart?.(content.id); reportProgress(true); tick(); } }} onSeeking={() => { seeking.current = true; }} onSeeked={() => {
      const now = video.current?.currentTime || 0;
      if (enforceVideoTrial()) { seeking.current = false; return; }
      // A forward seek skips earlier instances; seeking backwards rearms later ones.
      seen.current = new Set(nodes.filter(node => node.triggerTime < now - 0.05).map(node => node.id));
      setExhibitPrompt(null); lastTime.current = now - 0.05; seeking.current = false; reportProgress(true); tick();
    }} onEnded={(event) => { resume.current = false; reportProgress(true); const media = event.currentTarget; if (Number.isFinite(media.duration) && media.duration > 0) { if (document.fullscreenElement) void document.exitFullscreen().catch(() => {}); onVideoEnded?.({ contentId: content.id, currentTime: media.currentTime, duration: media.duration }); } }}/>{videoPresentation?.badge && <span className="la-video-badge">{videoPresentation.badge}</span>}{videoPresentation && !started && <span className="la-video-play" aria-hidden="true"><span>▶</span></span>}</div> : null)}
    {content.type === "video" && !videoFullscreen && exhibitPrompt && (exhibitContainer ? createPortal(<VideoExhibitBar node={exhibitPrompt} locale={locale} onDismiss={() => setExhibitPrompt(null)} onView={() => open(exhibitPrompt)}/>, exhibitContainer) : <VideoExhibitBar node={exhibitPrompt} locale={locale} onDismiss={() => setExhibitPrompt(null)} onView={() => open(exhibitPrompt)}/>) }
    {content.type !== 'video' && linkedNodes.length > 0 && <div className="la-node-links" aria-label={t.nodes}>{linkedNodes.map(node => <button type="button" key={node.id} onClick={() => open(node)}>{node.title || t.newNode}</button>)}</div>}
    {(content.type !== "video" || !safeMediaUrl(content.url)) && activeDialog}
    {contentTrialGate && trialOpen && <TrialLimitModal gate={contentTrialGate} locale={locale} onClose={() => setTrialOpen(false)} />}
  </section>;
}

export function LessonContentPlayer({ contents, locale, trialGate, videoNavigationRequest, selectedContentId, initialContentId, startAtAuthoredOffset, onContentChange, hideNavigation = false, videoPresentation, nodeRequest, onVideoProgress, onVideoEnded, onVideoStart, exhibitContainer, onPreviewAccess }: { contents: LessonContent[]; videoNavigationRequest?: VideoNavigationRequest; locale: LessonLocale; fallbackImageUrl?: string | null; trialGate?: TrialGate; selectedContentId?: string; initialContentId?: string; startAtAuthoredOffset?: boolean; onContentChange?: (id: string) => void; hideNavigation?: boolean; videoPresentation?: VideoPresentation; nodeRequest?: { id: string; request: number }; onVideoProgress?: (progress: VideoPlaybackProgress) => void; onVideoEnded?: (progress: VideoPlaybackProgress) => void; onVideoStart?: (contentId: string) => void; exhibitContainer?: HTMLElement | null; onPreviewAccess?: () => void }) {
  contents = contents.filter(content => content.active !== false);
  const [selectedId, setSelectedId] = useState(initialContentId || contents[0]?.id || '');
  const selected = contents.find(content => content.id === (selectedContentId ?? selectedId)) || contents[0];
  const [navigation, setNavigation] = useState<VideoNavigationRequest>();
  const request = videoNavigationRequest || navigation;
  const followedPoint = useRef<{ id: string; navigation?: VideoNavigationRequest } | null>(null);
  const seekTarget = useRef<VideoSeekTarget | undefined>(undefined);
  // A playback-driven highlight change must not seek back to the point's start.
  const following = followedPoint.current?.id === selected?.id && followedPoint.current?.navigation === request;
  const navigationRequest = selected?.type === "video" && request?.id === selected.id ? request.request : undefined;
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
    ? contents.find(content => content.videoSegment?.id === selected.videoSegment?.id && content.startSeconds === undefined)
    : undefined;
  const playbackContent = selected && segmentRoot ? { ...selected, nodes: segmentRoot.nodes } : selected;
  return <div className="la la-player">{!hideNavigation && contents.length > 1 && <nav className="la-content-nav" aria-label={lessonMessages(locale).contents}>{contents.map((content, index) => <button type="button" key={content.id} aria-current={content.id === selected?.id ? 'step' : undefined} onClick={() => { setSelectedId(content.id); onContentChange?.(content.id); if (content.type === "video") setNavigation(previous => ({ id: content.id, request: (previous?.request || 0) + 1 })); }}><span>{index + 1}</span>{content.title}</button>)}</nav>}{selected && playbackContent ? <ContentPlayer key={selected.videoSegment?.id || selected.url || selected.id} videoSeekTarget={seekTarget.current} content={playbackContent} locale={locale} trialGate={trialGate} videoPresentation={videoPresentation} nodeRequest={nodeRequest} onVideoProgress={reportProgress} onVideoEnded={progress => onVideoEnded?.({ ...progress, contentId: videoLessonPoint(contents, selected, progress.currentTime).id })} onVideoStart={onVideoStart} exhibitContainer={exhibitContainer} onPreviewAccess={onPreviewAccess}/> : <p>{lessonMessages(locale).empty}</p>}</div>;
}

export function LegacyLessonBody({ body, locale }: { body: string; locale: LessonLocale }) {
  const html = body.split(/\n\s*\n/).filter(Boolean).map(paragraph => `<p>${paragraph.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')}</p>`).join('');
  return <div className="lesson-body"><TextExhibitContent html={html} locale={locale}/></div>;
}
