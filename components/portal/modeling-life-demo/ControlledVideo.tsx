"use client";

import { forwardRef, useCallback, useEffect, useLayoutEffect, useImperativeHandle, useId, useRef, useState, type ReactNode, type CSSProperties, type VideoHTMLAttributes } from 'react';
import { Play, Pause, Volume2, VolumeX, Maximize, PictureInPicture2, ChevronDown } from 'lucide-react';
import { lessonMessages, type LessonLocale } from '@/messages/lesson-authoring';
import { playbackDuration } from '@/lib/videoLessonCompletion';
import '../../video-player/video-player.css';

type ControlledVideoProps = VideoHTMLAttributes<HTMLVideoElement> & {
  locale: LessonLocale;
  mediaKey?: string;
  fullscreenOverlay?: ReactNode;
  playerOverlay?: ReactNode;
  surfaceActionOverride?: { label: string; onClick: () => void };
  exhibitMarkers?: number[];
  dialogOverlay?: ReactNode;
  hideFullscreen?: boolean;
  fullscreenExitRequest?: number;
  onFullscreenChange?: (active: boolean) => void;
  playbackRequested?: boolean;
  onPlaybackRequest?: (media: HTMLVideoElement, play: boolean) => Promise<boolean>;
};

// Fullscreen the stable container so replacing the native media keeps the toolbar and overlays.
export const ControlledVideo = forwardRef<HTMLVideoElement, ControlledVideoProps>(function ControlledVideo({
  locale, mediaKey, fullscreenOverlay, playerOverlay, surfaceActionOverride, exhibitMarkers, dialogOverlay, hideFullscreen = false, fullscreenExitRequest,
  onFullscreenChange, playbackRequested, onPlaybackRequest, onPlay, onPause, onEnded, onTimeUpdate,
  onLoadedMetadata, onDurationChange, onVolumeChange, onRateChange, onSeeked, onEmptied, ...props
}, ref) {
  const media = useRef<HTMLVideoElement>(null), container = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const refreshClock = useRef<() => void>(() => {});
  const toolbarVisible = useRef(true);
  const displayedTime = useRef(0), displayedDuration = useRef(0);
  const playbackSettings = useRef<{ muted: boolean; volume: number; rate: number } | null>(null);
  const attachMedia = useCallback((element: HTMLVideoElement | null) => {
    const previous = media.current;
    if (!element && previous) {
      playbackSettings.current = { muted: previous.muted, volume: previous.volume, rate: previous.playbackRate };
    }
    if (element && playbackSettings.current) {
      const { muted, volume, rate } = playbackSettings.current;
      element.muted = muted;
      element.volume = volume;
      element.defaultPlaybackRate = rate;
      element.playbackRate = rate;
    }
    media.current = element;
  }, []);
  const scrubbing = useRef(false);
  const surfaceAction = useRef(0);
  const [feedback, setFeedback] = useState<{ kind: 'play' | 'pause'; id: number } | null>(null);
  useEffect(() => {
    setFeedback(null); surfaceAction.current += 1;
    return () => { surfaceAction.current += 1; };
  }, [mediaKey, props.src]);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(null), 700);
    return () => clearTimeout(timer);
  }, [feedback]);
  const [dragging, setDragging] = useState(false);
  const [seekFocused, setSeekFocused] = useState(false);
  const [seekHovered, setSeekHovered] = useState(false);
  const volumeControl = useRef<HTMLDivElement>(null), volumeButton = useRef<HTMLButtonElement>(null);
  const lastAudibleVolume = useRef(1);
  const volumeId = useId();
  useImperativeHandle(ref, () => media.current!, [mediaKey]);
  const t = lessonMessages(locale);
  const [controlsReady, setControlsReady] = useState(false);
  const [nativePlaying, setPlaying] = useState(false), [time, setTime] = useState(0), [duration, setDuration] = useState(0), [muted, setMuted] = useState(false);
  const playing = playbackRequested ?? nativePlaying;
  const [rate, setRate] = useState(1), [pipSupported, setPipSupported] = useState(false), [pipActive, setPipActive] = useState(false);
  const [volume, setVolume] = useState(100), [volumeOpen, setVolumeOpen] = useState(false);

  const showPosition = useCallback((next: number, minimumChange = 0) => {
    if (displayedTime.current === next || Math.abs(displayedTime.current - next) < minimumChange) return;
    displayedTime.current = next;
    setTime(next);
  }, []);
  const updateDuration = useCallback((video: HTMLVideoElement) => {
    const total = playbackDuration(video);
    if (displayedDuration.current !== total) {
      displayedDuration.current = total;
      setDuration(total);
    }
    return total;
  }, []);
  const syncPosition = useCallback((video: HTMLVideoElement, minimumChange = 0) => {
    if (scrubbing.current || video.seeking) return;
    const current = video.currentTime;
    const next = Number.isFinite(current) ? Math.min(displayedDuration.current, Math.max(0, current)) : 0;
    showPosition(next, minimumChange);
  }, [showPosition]);

  const resetTimeline = useCallback(() => {
    scrubbing.current = false;
    setDragging(false);
    setPlaying(false);
    showPosition(0);
    if (displayedDuration.current !== 0) {
      displayedDuration.current = 0;
      setDuration(0);
    }
  }, [showPosition]);
  useEffect(() => {
    if (!volumeOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !volumeControl.current?.contains(event.target)) setVolumeOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [volumeOpen]);
  function updateVolume(video: HTMLVideoElement) {
    if (video.volume > 0) lastAudibleVolume.current = video.volume;
    setMuted(video.muted || video.volume === 0);
    setVolume(video.muted ? 0 : Math.round(video.volume * 100));
  }
  function toggleMute() {
    const video = media.current;
    if (!video) return;
    if (video.muted || video.volume === 0) {
      if (video.volume === 0) video.volume = lastAudibleVolume.current;
      video.muted = false;
    } else {
      video.muted = true;
    }
    updateVolume(video);
    setVolumeOpen(true);
  }
  useLayoutEffect(() => {
    const video = media.current;
    if (!video) return;
    updateVolume(video);
    setRate(video.playbackRate);
  }, [mediaKey, props.muted]);
  useLayoutEffect(resetTimeline, [mediaKey, props.src, resetTimeline]);
  useLayoutEffect(() => {
    const video = media.current;
    if (!video) return;
    // Hydration can miss loadedmetadata. Adopt it only on attachment, never
    // when a reused element may still expose the previous source's duration.
    if (video.readyState >= video.HAVE_METADATA) {
      updateDuration(video);
      syncPosition(video);
      setPlaying(!video.paused && !video.ended);
    }
    setControlsReady(true);
  }, [mediaKey, syncPosition, updateDuration]);
  useEffect(() => {
    const control = volumeControl.current;
    if (!control) return;
    const adjustVolume = (event: WheelEvent) => {
      const video = media.current;
      if (!video || event.ctrlKey || !Number.isFinite(event.deltaY) || event.deltaY === 0) return;
      // Read native media state so rapid wheel events and external mute changes stay in sync.
      event.preventDefault();
      const current = video.muted ? 0 : Math.round(video.volume * 100);
      const next = Math.min(100, Math.max(0, current + (event.deltaY < 0 ? 5 : -5)));
      video.volume = next / 100;
      video.muted = next === 0;
      updateVolume(video);
    };
    // React's wheel listener is passive; this local listener also prevents page scrolling.
    control.addEventListener('wheel', adjustVolume, { passive: false });
    return () => control.removeEventListener('wheel', adjustVolume);
  }, []);
  useLayoutEffect(() => {
    const video = media.current;
    if (!video) return;
    setPipActive(document.pictureInPictureElement === video);
    setPipSupported(!!document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function' && !video.disablePictureInPicture);
    const enter = () => setPipActive(true), leave = () => setPipActive(false);
    video.addEventListener('enterpictureinpicture', enter);
    video.addEventListener('leavepictureinpicture', leave);
    return () => {
      video.removeEventListener('enterpictureinpicture', enter);
      video.removeEventListener('leavepictureinpicture', leave);
      if (document.pictureInPictureElement === video) void document.exitPictureInPicture().catch(() => undefined);
    };
  }, [mediaKey, props.src, props.disablePictureInPicture]);
  async function pictureInPicture() {
    const video = media.current;
    if (!video) return;
    try {
      if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch { /* Keep playback feedback out of the player. */ }
  }
  const clock = (value: number) => `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, '0')}`;
  function seekTo(value: number) {
    const video = media.current;
    if (!video) return;
    const total = updateDuration(video);
    if (!total || !Number.isFinite(value)) return;
    const next = Math.min(total, Math.max(0, value));
    showPosition(next);
    // Pointer drags preview locally and make one media seek on release.
    try { if (Math.abs(video.currentTime - next) > .001) video.currentTime = next; }
    catch { syncPosition(video); }
  }
  function finishScrub(value: number) {
    if (!scrubbing.current) return;
    scrubbing.current = false;
    setDragging(false);
    seekTo(value);
    refreshClock.current();
  }
  function cancelScrub() {
    if (!scrubbing.current) return;
    scrubbing.current = false;
    setDragging(false);
    if (media.current) syncPosition(media.current);
    refreshClock.current();
  }
  useLayoutEffect(() => {
    const video = media.current;
    const owner = container.current;
    const controls = toolbar.current;
    if (!video || !owner || !controls) return;
    let frame: number | undefined;
    let lastSample = 0;
    let waiting = false;
    const canAdvance = () => toolbarVisible.current && !waiting && !scrubbing.current
      && !video.paused && !video.ended && !video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
    const tick = (timestamp: number) => {
      frame = undefined;
      if (!canAdvance()) return;
      if (timestamp - lastSample >= 30) {
        lastSample = timestamp;
        syncPosition(video, .02);
      }
      frame = requestAnimationFrame(tick);
    };
    function stop() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    }
    const refresh = () => {
      const visible = !document.hidden && getComputedStyle(controls).opacity !== "0";
      if (visible && !toolbarVisible.current) syncPosition(video);
      toolbarVisible.current = visible;
      if (canAdvance()) frame ??= requestAnimationFrame(tick);
      else stop();
    };
    function ready() {
      waiting = false;
      refresh();
    }
    function buffer() {
      waiting = true;
      stop();
    }
    refreshClock.current = refresh;
    const activity = ["pointerenter", "pointerleave", "pointerdown", "pointerup", "pointercancel", "focusin", "focusout", "keyup"];
    const resume = ["play", "playing", "seeked", "canplay"];
    const suspend = ["pause", "ended", "seeking", "emptied", "error"];
    for (const event of activity) owner.addEventListener(event, refresh);
    for (const event of resume) video.addEventListener(event, ready);
    for (const event of suspend) video.addEventListener(event, stop);
    video.addEventListener("waiting", buffer);
    document.addEventListener("visibilitychange", refresh);
    document.addEventListener("fullscreenchange", refresh);
    refresh();
    return () => {
      stop();
      refreshClock.current = () => {};
      for (const event of activity) owner.removeEventListener(event, refresh);
      for (const event of resume) video.removeEventListener(event, ready);
      for (const event of suspend) video.removeEventListener(event, stop);
      video.removeEventListener("waiting", buffer);
      document.removeEventListener("visibilitychange", refresh);
      document.removeEventListener("fullscreenchange", refresh);
    };
  }, [mediaKey, props.src, syncPosition]);
  useLayoutEffect(() => { refreshClock.current(); }, [playing]);
  const progress = duration > 0 ? Math.min(100, Math.max(0, time / duration * 100)) : 0;
  const preciseClock = (value: number) => {
    const tenths = Math.floor(Math.max(0, value) * 10);
    return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}`;
  };
  async function toggle(showFeedback = false) {
    const video = media.current;
    if (!video) return;
    const action = ++surfaceAction.current;
    const shouldPlay = !(playbackRequested ?? !video.paused);
    if (!shouldPlay) {
      if (onPlaybackRequest) void onPlaybackRequest(video, false);
      else video.pause();
      if (showFeedback && video.paused) setFeedback({ kind: 'pause', id: action });
      return;
    }
    let played = false;
    try {
      if (onPlaybackRequest) played = await onPlaybackRequest(video, true);
      else { await video.play(); played = true; }
    } catch { return; }
    if (played && showFeedback && action === surfaceAction.current && media.current === video && !video.paused && !video.ended) {
      setFeedback({ kind: 'play', id: action });
    }
  }
  const [expanded, setExpanded] = useState(false);
  const fullscreenEpoch = useRef(0);
  async function fullscreen() {
    const owner = container.current;
    if (!owner) return;
    if (expanded) {
      setExpanded(false);
      return;
    }
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => undefined);
      return;
    }
    const epoch = fullscreenEpoch.current;
    try {
      if (!owner.requestFullscreen) setExpanded(true);
      else {
        await owner.requestFullscreen();
        if (fullscreenEpoch.current !== epoch && document.fullscreenElement === owner) {
          await document.exitFullscreen().catch(() => undefined);
        }
      }
    } catch {
      if (fullscreenEpoch.current === epoch && container.current === owner) setExpanded(true);
    }
  }
  useLayoutEffect(() => {
    if (!fullscreenExitRequest) return;
    fullscreenEpoch.current += 1;
    setExpanded(false);
    const owner = container.current;
    if (owner && document.fullscreenElement?.contains(owner)) void document.exitFullscreen().catch(() => undefined);
  }, [fullscreenExitRequest]);
  useEffect(() => {
    const update = () => onFullscreenChange?.(expanded || document.fullscreenElement === container.current);
    update();document.addEventListener('fullscreenchange',update);
    return () => document.removeEventListener('fullscreenchange',update);
  }, [expanded,onFullscreenChange]);
  return <div ref={container} className={`la-controlled-video${expanded ? ' la-video-expanded' : ''}`} data-playing={playing}>
    <video key={mediaKey} {...props} ref={attachMedia} controls={false} playsInline onContextMenu={event => event.preventDefault()}
      onPlay={event => { setPlaying(true); onPlay?.(event); }}
      onPause={event => { setPlaying(false); syncPosition(event.currentTarget); onPause?.(event); }}
      onEnded={event => { setPlaying(false); syncPosition(event.currentTarget); onEnded?.(event); }}
      onTimeUpdate={event => {
        if (!Number.isFinite(event.currentTarget.duration)) updateDuration(event.currentTarget);
        if (toolbarVisible.current) syncPosition(event.currentTarget, .02);
        onTimeUpdate?.(event);
      }}
      onLoadedMetadata={event => { updateDuration(event.currentTarget); syncPosition(event.currentTarget); updateVolume(event.currentTarget); onLoadedMetadata?.(event); }}
      onDurationChange={event => { updateDuration(event.currentTarget); onDurationChange?.(event); }}
      onSeeked={event => { syncPosition(event.currentTarget); onSeeked?.(event); }}
      onEmptied={event => { surfaceAction.current += 1; setFeedback(null); resetTimeline(); onEmptied?.(event); }}
      onVolumeChange={event => { updateVolume(event.currentTarget); onVolumeChange?.(event); }}
      onRateChange={event => { setRate(event.currentTarget.playbackRate); onRateChange?.(event); }}/>
    <button type="button" className="la-video-surface" disabled={!controlsReady} aria-label={surfaceActionOverride?.label ?? (playing ? t.videoSurfacePause : t.videoSurfacePlay)} onClick={surfaceActionOverride?.onClick ?? (() => void toggle(true))}>
      {feedback && <span key={feedback.id} className="la-video-action-feedback" data-video-action={feedback.kind} aria-hidden="true">
        {feedback.kind === 'pause' ? <Pause size={36} fill="currentColor"/> : <Play size={36} fill="currentColor"/>}
      </span>}
    </button>
    {fullscreenOverlay && <div className="la-video-fullscreen-exhibit">{fullscreenOverlay}</div>}
    {playerOverlay}
    {dialogOverlay}
    <div ref={toolbar} className="la-video-controls">
      <button type="button" disabled={!controlsReady} aria-label={playing ? t.videoPause : t.videoPlay} onClick={() => void toggle()}>{playing ? <Pause size={18}/> : <Play size={18}/>}</button>
      <div className="la-video-seek-container" data-dragging={dragging} style={{ '--video-progress': `${progress}%` } as CSSProperties}
        onMouseEnter={() => setSeekHovered(true)} onMouseLeave={() => setSeekHovered(false)}>
        {(dragging || seekFocused || seekHovered) && duration > 0 && <output className="la-video-seek-preview" aria-hidden="true" style={{left:`clamp(28px, ${progress}%, calc(100% - 28px))`}}>{preciseClock(time)}</output>}
        {duration > 0 && exhibitMarkers?.map((time, index) => time <= duration && <i key={index} aria-hidden="true" data-demo-time={time} className="la-demo-video-marker" style={{left: `calc(${time / duration * 100}% + ${8 - 16 * time / duration}px)`}}/>)}
        <input className="la-video-seek" type="range" aria-label={t.videoSeek} aria-valuetext={`${preciseClock(time)} / ${preciseClock(duration)}`} min={0} max={duration || 0} step={0.01} value={Math.min(time, duration)} disabled={!controlsReady || !duration}
          onFocus={() => setSeekFocused(true)}
          onPointerDown={event => {
            scrubbing.current = true;
            setDragging(true);
            event.currentTarget.setPointerCapture(event.pointerId);
            refreshClock.current();
          }}
          onPointerUp={event => finishScrub(Number(event.currentTarget.value))}
          onPointerCancel={cancelScrub}
          onLostPointerCapture={event => finishScrub(Number(event.currentTarget.value))}
          onBlur={event => { setSeekFocused(false); finishScrub(Number(event.currentTarget.value)); }}
          onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const step = Math.min(5, duration / 10);
            seekTo(event.key === 'Home' ? 0 : event.key === 'End' ? duration : Number(event.currentTarget.value) + (event.key === 'ArrowLeft' ? -step : step));
          }}
          onChange={event => { const next = Number(event.target.value); if (scrubbing.current) showPosition(next); else seekTo(next); }}/>
      </div>
      <span>{clock(time)} / {clock(duration)}</span>
      <div ref={volumeControl} className="la-video-volume"
        // 悬停展开用 pointermove 而不是 pointerenter：面板关闭后，指针仍停在控件上时
        // 浏览器会补发一次 pointerenter，于是 Escape/失焦刚关上的面板立刻又弹开
        // （video-progress 回归在慢机器上偶发失败即由此）。真实移动才展开，补发不会。
        onPointerMove={event => { if (event.pointerType === 'mouse' && !volumeOpen && window.matchMedia('(hover: hover) and (pointer: fine)').matches) setVolumeOpen(true); }}
        onPointerLeave={event => {
          if (event.pointerType === 'mouse' && !event.currentTarget.querySelector('input')?.hasPointerCapture(event.pointerId) && !event.currentTarget.querySelector(':focus-visible')) setVolumeOpen(false);
        }}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setVolumeOpen(false); }}
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setVolumeOpen(false); volumeButton.current?.focus(); } }}>
        <button ref={volumeButton} type="button" disabled={!controlsReady} aria-label={muted ? t.videoUnmute : t.videoMute} title={muted ? t.videoUnmute : t.videoMute} aria-expanded={volumeOpen} aria-controls={volumeOpen ? volumeId : undefined}
          onClick={toggleMute}>{muted ? <VolumeX size={18}/> : <Volume2 size={18}/>}</button>
        {volumeOpen && <div id={volumeId} className="la-video-volume-panel">
          <span aria-hidden="true">{volume}</span>
          <input className="la-video-volume-range" type="range" aria-label={t.videoVolume} aria-orientation="vertical" min={0} max={100} step={1} value={volume} aria-valuetext={`${volume}%`}
            onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
            onPointerUp={event => {
              if (event.pointerType === 'mouse' && !volumeControl.current?.contains(document.elementFromPoint(event.clientX, event.clientY))) setVolumeOpen(false);
            }}
            onPointerCancel={() => setVolumeOpen(false)}
            onChange={event => {
              const video = media.current;
              if (!video) return;
              const nextVolume = Number(event.currentTarget.value);
              video.volume = nextVolume / 100;
              video.muted = nextVolume === 0;
              updateVolume(video);
            }}/>
        </div>}
      </div>
      <span className="la-video-speed">
        <span aria-hidden="true">{rate === 1 ? t.videoSpeedDefault : `${rate}×`}</span><ChevronDown size={12} aria-hidden="true" />
        <select disabled={!controlsReady} aria-label={t.videoSpeed} title={t.videoSpeed} value={rate} onChange={event => { if (media.current) { media.current.defaultPlaybackRate = Number(event.target.value); media.current.playbackRate = media.current.defaultPlaybackRate; setRate(media.current.playbackRate); } }}>
          {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map(speed => <option key={speed} value={speed}>{speed === 1 ? t.videoNormalSpeed : `${speed}×`}</option>)}
        </select>
      </span>
      <button type="button" aria-label={pipActive ? t.videoPipExit : t.videoPipEnter} title={!pipSupported ? t.videoPipUnsupported : pipActive ? t.videoPipExit : t.videoPipEnter} aria-pressed={pipActive} disabled={!controlsReady || !pipSupported || !duration} onClick={() => void pictureInPicture()}><PictureInPicture2 size={18}/></button>
      {!hideFullscreen && <button type="button" disabled={!controlsReady} aria-label={t.videoFullscreen} onClick={() => void fullscreen()}><Maximize size={18}/></button>}
    </div>
  </div>;
});
