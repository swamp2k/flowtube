import { useCallback, useEffect, useRef, useState } from 'react';
import mpegts from 'mpegts.js';
import {
  ChevronUp,
  ChevronDown,
  Volume2,
  VolumeX,
  Maximize,
  Minimize,
  List,
  RotateCcw,
  ArrowLeft,
  Radio,
  Info,
} from 'lucide-react';
import { api } from '../api';
import type { EpgGuideChannel, ScheduleSlot } from '../types';

interface WatchViewProps {
  initialChannelNumber?: number | null;
  onExit: () => void;
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function calcProgressPct(slot: ScheduleSlot | null, nowMs: number): number {
  if (!slot) return 0;
  const start = new Date(slot.start_time).getTime();
  const end = new Date(slot.end_time).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  return Math.max(0, Math.min(100, ((nowMs - start) / (end - start)) * 100));
}

function formatRemaining(slot: ScheduleSlot | null, nowMs: number): string {
  if (!slot) return '';
  const end = new Date(slot.end_time).getTime();
  const remMin = Math.max(0, Math.ceil((end - nowMs) / 60000));
  if (remMin >= 60) {
    const h = Math.floor(remMin / 60);
    const m = remMin % 60;
    return `${h}h ${m}m left`;
  }
  return `${remMin}m left`;
}

export function WatchView({ initialChannelNumber, onExit }: WatchViewProps) {
  const [channels, setChannels] = useState<EpgGuideChannel[]>([]);
  const [loadingGuide, setLoadingGuide] = useState(true);
  const [activeIndex, setActiveIndex] = useState(0);
  const [lastIndex, setLastIndex] = useState<number | null>(null);
  const [connecting, setConnecting] = useState(true);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [needsUnmuteHint, setNeedsUnmuteHint] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showOsd, setShowOsd] = useState(true);
  const [showGuide, setShowGuide] = useState(false);
  const [digitBuffer, setDigitBuffer] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playerRef = useRef<mpegts.Player | null>(null);
  const userMutedRef = useRef(false);
  const osdTimerRef = useRef<number | null>(null);
  const digitTimerRef = useRef<number | null>(null);
  const touchStartYRef = useRef<number | null>(null);

  const active = channels[activeIndex] ?? null;

  const flashOsd = useCallback((durationMs = 4200) => {
    setShowOsd(true);
    if (osdTimerRef.current) window.clearTimeout(osdTimerRef.current);
    osdTimerRef.current = window.setTimeout(() => {
      setShowOsd(false);
    }, durationMs);
  }, []);

  // Load & periodically refresh EPG guide
  const loadGuide = useCallback(async (isInitial = false) => {
    try {
      const data = await api.getEpgGuide();
      setChannels(data.channels);
      if (isInitial && data.channels.length > 0 && initialChannelNumber) {
        const idx = data.channels.findIndex((c) => c.channel.channel_number === initialChannelNumber);
        if (idx >= 0) setActiveIndex(idx);
      }
    } catch {
      // ignore transient refresh failures
    } finally {
      if (isInitial) setLoadingGuide(false);
    }
  }, [initialChannelNumber]);

  useEffect(() => {
    void loadGuide(true);
    const guideInterval = window.setInterval(() => void loadGuide(false), 60_000);
    const clockInterval = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => {
      window.clearInterval(guideInterval);
      window.clearInterval(clockInterval);
    };
  }, [loadGuide]);

  const tuneToIndex = useCallback(
    (nextIdx: number) => {
      if (channels.length === 0) return;
      const wrapped = ((nextIdx % channels.length) + channels.length) % channels.length;
      if (wrapped !== activeIndex) {
        setLastIndex(activeIndex);
        setActiveIndex(wrapped);
      }
      flashOsd(4500);
    },
    [channels.length, activeIndex, flashOsd],
  );

  const zapUp = useCallback(() => tuneToIndex(activeIndex + 1), [tuneToIndex, activeIndex]);
  const zapDown = useCallback(() => tuneToIndex(activeIndex - 1), [tuneToIndex, activeIndex]);
  const recallLast = useCallback(() => {
    if (lastIndex !== null && lastIndex >= 0 && lastIndex < channels.length) {
      tuneToIndex(lastIndex);
    }
  }, [lastIndex, channels.length, tuneToIndex]);

  const commitDigitBuffer = useCallback(
    (buf: string) => {
      const num = Number(buf);
      if (Number.isInteger(num) && channels.length > 0) {
        const idx = channels.findIndex((c) => c.channel.channel_number === num);
        if (idx >= 0) {
          tuneToIndex(idx);
        }
      }
      setDigitBuffer('');
    },
    [channels, tuneToIndex],
  );

  // Sync URL with active channel number & prewarm adjacent channels
  useEffect(() => {
    if (!active) return;
    window.history.replaceState(null, '', `/watch/${active.channel.channel_number}`);
    void api.prewarmChannel(active.channel.id).catch(() => {});
  }, [active?.channel.id, active?.channel.channel_number]);

  // Attach mpegts.js player whenever active channel changes
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !active) return;

    let cancelled = false;
    setConnecting(true);
    setStreamError(null);

    if (playerRef.current) {
      try {
        playerRef.current.pause();
        playerRef.current.unload();
        playerRef.current.detachMediaElement();
        playerRef.current.destroy();
      } catch {
        // ignore teardown errors
      }
      playerRef.current = null;
    }

    if (!mpegts.isSupported()) {
      setStreamError('This browser does not support MSE MPEG-TS playback. Try Chrome, Edge, Firefox, or Safari 17+.');
      setConnecting(false);
      return;
    }

    const streamUrl = `${window.location.origin}${active.streamUrl}?t=${Date.now()}`;
    const player = mpegts.createPlayer(
      {
        type: 'mpegts',
        isLive: true,
        url: streamUrl,
      },
      {
        enableWorker: true,
        enableStashBuffer: true,
        stashInitialSize: 512 * 1024,
        liveBufferLatencyChasing: true,
        liveBufferLatencyMaxLatency: 6.0,
        liveBufferLatencyMinRemain: 2.0,
        liveSync: false,
        autoCleanupSourceBuffer: true,
      },
    );

    playerRef.current = player;
    player.attachMediaElement(video);
    player.load();

    const startPlayback = async () => {
      const shouldMute = userMutedRef.current;
      video.muted = shouldMute;
      setMuted(shouldMute);
      if (!shouldMute) setNeedsUnmuteHint(false);

      try {
        await video.play();
        if (cancelled) return;
        setNeedsUnmuteHint(false);
      } catch (err) {
        if (cancelled) return;
        const errName = err instanceof DOMException ? err.name : (err as { name?: string })?.name;
        // Only fall back to muted playback when browser autoplay policy explicitly blocks unmuted play.
        // Never mute on AbortError (e.g. channel switch or reload interrupting play()).
        if (errName === 'NotAllowedError' && !shouldMute) {
          try {
            video.muted = true;
            setMuted(true);
            setNeedsUnmuteHint(true);
            await video.play();
          } catch {
            // user interaction required
          }
        }
      }
    };
    void startPlayback();

    const onPlaying = () => {
      if (cancelled) return;
      setConnecting(false);
      setStreamError(null);
    };
    const onError = (_type: string, detail: string) => {
      if (cancelled) return;
      setStreamError(`Stream interrupted (${detail}). Try zapping or waiting a moment.`);
      setConnecting(false);
    };

    video.addEventListener('playing', onPlaying);
    player.on(mpegts.Events.ERROR, onError);

    return () => {
      cancelled = true;
      video.removeEventListener('playing', onPlaying);
      if (playerRef.current === player) {
        try {
          player.pause();
          player.unload();
          player.detachMediaElement();
          player.destroy();
        } catch {
          // ignore
        }
        playerRef.current = null;
      }
    };
  }, [active?.channel.id]);

  // Keep <video> muted property synced
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = muted;
    }
  }, [muted]);

  const toggleMute = useCallback(() => {
    setMuted((m) => {
      const next = !m;
      userMutedRef.current = next;
      if (!next) setNeedsUnmuteHint(false);
      return next;
    });
    flashOsd(2500);
  }, [flashOsd]);

  const toggleFullscreen = useCallback(async () => {
    const el = containerRef.current;
    if (!el) return;
    try {
      if (!document.fullscreenElement) {
        await el.requestFullscreen();
        setIsFullscreen(true);
      } else {
        await document.exitFullscreen();
        setIsFullscreen(false);
      }
    } catch {
      // ignore fullscreen errors
    }
  }, []);

  // Keyboard & Remote Control bindings
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

      if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'ChannelUp') {
        e.preventDefault();
        zapUp();
      } else if (e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === 'ChannelDown') {
        e.preventDefault();
        zapDown();
      } else if (e.key === 'g' || e.key === 'G') {
        e.preventDefault();
        setShowGuide((g) => !g);
        flashOsd(4500);
      } else if (e.key === 'l' || e.key === 'L' || e.key === 'Backspace') {
        e.preventDefault();
        recallLast();
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        toggleMute();
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        void toggleFullscreen();
      } else if (e.key === 'i' || e.key === 'I') {
        e.preventDefault();
        setShowOsd((s) => !s);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (showGuide) {
          setShowGuide(false);
        } else {
          onExit();
        }
      } else if (/^[0-9]$/.test(e.key)) {
        e.preventDefault();
        setDigitBuffer((prev) => {
          const next = (prev + e.key).slice(0, 4);
          if (digitTimerRef.current) window.clearTimeout(digitTimerRef.current);
          digitTimerRef.current = window.setTimeout(() => commitDigitBuffer(next), 1200);
          return next;
        });
      } else if (e.key === 'Enter' && digitBuffer) {
        e.preventDefault();
        if (digitTimerRef.current) window.clearTimeout(digitTimerRef.current);
        commitDigitBuffer(digitBuffer);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [zapUp, zapDown, recallLast, toggleMute, toggleFullscreen, showGuide, onExit, digitBuffer, commitDigitBuffer, flashOsd]);

  // Fullscreen change listener
  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  if (loadingGuide) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-black text-slate-300">
        <div className="flex items-center gap-3 text-sm">
          <Radio className="h-5 w-5 animate-pulse text-sky-400" />
          Tuning FlowTube cable dial…
        </div>
      </div>
    );
  }

  if (channels.length === 0 || !active) {
    return (
      <div className="flex h-screen w-screen flex-col items-center justify-center gap-4 bg-slate-950 p-6 text-center text-slate-300">
        <p className="text-base font-medium text-slate-100">No enabled channels found yet.</p>
        <p className="text-sm text-slate-400">Create channels or run the AI TV Director first.</p>
        <button
          onClick={onExit}
          className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to FlowTube Admin
        </button>
      </div>
    );
  }

  const progressPct = calcProgressPct(active.currentSlot, nowMs);

  return (
    <div
      ref={containerRef}
      onMouseMove={() => flashOsd(4000)}
      onTouchStart={(e) => {
        touchStartYRef.current = e.touches[0]?.clientY ?? null;
      }}
      onTouchEnd={(e) => {
        const startY = touchStartYRef.current;
        const endY = e.changedTouches[0]?.clientY ?? null;
        touchStartYRef.current = null;
        if (startY !== null && endY !== null) {
          const dy = startY - endY;
          if (Math.abs(dy) > 55) {
            if (dy > 0) zapUp();
            else zapDown();
          }
        }
      }}
      className="relative h-screen w-screen overflow-hidden bg-black text-white select-none"
    >
      {/* Live MPEG-TS Video Canvas */}
      <video
        ref={videoRef}
        playsInline
        onClick={() => flashOsd(4000)}
        className="h-full w-full object-contain bg-black"
      />

      {/* Instant Channel Card Backdrop while connecting (<1.5s) */}
      {connecting && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center bg-slate-950/90 backdrop-blur-sm transition-opacity">
          <img
            src={active.logoUrl}
            alt={active.channel.name}
            className="mb-4 h-24 w-40 rounded-xl border border-slate-700/80 bg-slate-900 object-contain p-2 shadow-2xl"
          />
          <div className="font-mono text-lg font-bold tracking-wider text-sky-400">
            CH {active.channel.channel_number} · {active.channel.name}
          </div>
          <div className="mt-1 max-w-lg truncate px-4 text-sm text-slate-300">
            {active.currentSlot?.title ?? 'Tuning broadcast…'}
          </div>
          <div className="mt-4 flex items-center gap-2 text-xs text-slate-400">
            <span className="h-2 w-2 animate-ping rounded-full bg-sky-400" />
            Locking onto signal…
          </div>
        </div>
      )}

      {/* Stream Error Banner */}
      {streamError && (
        <div className="absolute left-1/2 top-20 z-30 -translate-x-1/2 rounded-xl border border-rose-700/80 bg-rose-950/90 px-4 py-2.5 text-xs text-rose-100 shadow-xl">
          {streamError}
        </div>
      )}

      {/* Unmute Hint Pill (when browser blocked unmuted autoplay) */}
      {needsUnmuteHint && (
        <button
          onClick={toggleMute}
          className="absolute right-5 top-16 z-30 inline-flex items-center gap-2 rounded-full bg-sky-600/95 px-4 py-2 text-xs font-semibold text-white shadow-lg hover:bg-sky-500"
        >
          <VolumeX className="h-4 w-4" />
          Click or press M to unmute
        </button>
      )}

      {/* Retro Cable Digit-Entry OSD (0-9) */}
      {digitBuffer && (
        <div className="pointer-events-none absolute right-8 top-8 z-40 rounded-xl border-2 border-emerald-400/80 bg-black/85 px-6 py-3 font-mono text-4xl font-bold tracking-widest text-emerald-400 shadow-2xl">
          CH {digitBuffer}
        </div>
      )}

      {/* Top Floating Control Strip */}
      <div
        className={`absolute inset-x-0 top-0 z-20 flex items-center justify-between bg-gradient-to-b from-black/80 via-black/40 to-transparent px-5 py-4 transition-opacity duration-300 ${
          showOsd || showGuide ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        <div className="flex items-center gap-3">
          <button
            onClick={onExit}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-black/50 px-3 py-1.5 text-xs font-medium text-slate-200 backdrop-blur hover:bg-white/15"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Admin
          </button>
          <div className="hidden sm:flex items-center gap-2 text-xs text-slate-300">
            <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[11px]">↑/↓</span> Zap
            <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[11px]">0-9</span> Jump
            <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[11px]">L</span> Last
            <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[11px]">G</span> Guide
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={zapDown}
            title="Channel Down (↓)"
            className="rounded-lg border border-white/15 bg-black/50 p-2 text-slate-200 backdrop-blur hover:bg-white/15"
          >
            <ChevronDown className="h-4 w-4" />
          </button>
          <button
            onClick={zapUp}
            title="Channel Up (↑)"
            className="rounded-lg border border-white/15 bg-black/50 p-2 text-slate-200 backdrop-blur hover:bg-white/15"
          >
            <ChevronUp className="h-4 w-4" />
          </button>
          <button
            onClick={recallLast}
            disabled={lastIndex === null}
            title="Last Channel (L)"
            className="rounded-lg border border-white/15 bg-black/50 p-2 text-slate-200 backdrop-blur hover:bg-white/15 disabled:opacity-40"
          >
            <RotateCcw className="h-4 w-4" />
          </button>
          <button
            onClick={() => setShowGuide((g) => !g)}
            title="Toggle Cable Guide (G)"
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium backdrop-blur ${
              showGuide
                ? 'border-sky-400 bg-sky-600/80 text-white'
                : 'border-white/15 bg-black/50 text-slate-200 hover:bg-white/15'
            }`}
          >
            <List className="h-4 w-4" />
            Guide
          </button>
          <button
            onClick={toggleMute}
            title="Mute / Unmute (M)"
            className="rounded-lg border border-white/15 bg-black/50 p-2 text-slate-200 backdrop-blur hover:bg-white/15"
          >
            {muted ? <VolumeX className="h-4 w-4 text-rose-400" /> : <Volume2 className="h-4 w-4" />}
          </button>
          <button
            onClick={() => void toggleFullscreen()}
            title="Fullscreen (F)"
            className="rounded-lg border border-white/15 bg-black/50 p-2 text-slate-200 backdrop-blur hover:bg-white/15"
          >
            {isFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
          </button>
          <button
            onClick={() => setShowOsd((s) => !s)}
            title="Toggle Info OSD (I)"
            className="rounded-lg border border-white/15 bg-black/50 p-2 text-slate-200 backdrop-blur hover:bg-white/15"
          >
            <Info className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Bottom Retro Cable OSD Banner */}
      <div
        className={`pointer-events-none absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/90 via-black/65 to-transparent px-6 pb-6 pt-14 transition-opacity duration-300 ${
          showOsd && !showGuide ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <div className="mx-auto flex max-w-5xl items-end gap-4 rounded-2xl border border-white/15 bg-slate-950/80 p-4 shadow-2xl backdrop-blur-md">
          <img
            src={active.logoUrl}
            alt={active.channel.name}
            className="h-16 w-28 shrink-0 rounded-lg border border-white/10 bg-slate-900 object-contain p-1"
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-sky-500/20 px-2 py-0.5 font-mono text-sm font-bold text-sky-400 ring-1 ring-sky-500/40">
                CH {active.channel.channel_number}
              </span>
              <span className="text-sm font-semibold text-slate-200">{active.channel.name}</span>
              {active.currentSlot?.item_type === 'youtube_live' && (
                <span className="rounded bg-rose-600/90 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">
                  LIVE
                </span>
              )}
              <span className="ml-auto font-mono text-xs text-slate-400">
                {new Date(nowMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </span>
            </div>

            <div className="mt-1 truncate text-lg font-semibold text-white">
              {active.currentSlot?.title ?? 'Standby / Off Air'}
            </div>

            {/* Progress bar */}
            {active.currentSlot && (
              <div className="mt-2 flex items-center gap-3">
                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-800">
                  <div
                    className="h-full rounded-full bg-sky-400 transition-all duration-1000"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <span className="shrink-0 font-mono text-[11px] text-slate-400">
                  {formatRemaining(active.currentSlot, nowMs)}
                </span>
              </div>
            )}

            {active.nextSlot && (
              <div className="mt-1.5 truncate text-xs text-slate-400">
                <span className="font-semibold text-slate-300">UP NEXT</span>{' '}
                <span className="font-mono text-sky-400">{formatClock(active.nextSlot.start_time)}</span> ·{' '}
                {active.nextSlot.title}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Transparent Cable Mini-Guide Overlay (G) */}
      {showGuide && (
        <div className="absolute inset-y-0 left-0 z-30 flex w-full max-w-md flex-col border-r border-white/15 bg-slate-950/90 shadow-2xl backdrop-blur-lg">
          <div className="flex items-center justify-between border-b border-white/10 px-4 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-white">FlowTube Cable Guide</h2>
              <p className="text-[11px] text-slate-400">{channels.length} live channels · click any channel to zap</p>
            </div>
            <button
              onClick={() => setShowGuide(false)}
              className="rounded-lg border border-white/15 px-2.5 py-1 text-xs text-slate-300 hover:bg-white/10"
            >
              Close (G)
            </button>
          </div>
          <div className="flex-1 overflow-y-auto divide-y divide-white/10">
            {channels.map((item, idx) => {
              const isCurrent = idx === activeIndex;
              return (
                <button
                  key={item.channel.id}
                  onClick={() => {
                    tuneToIndex(idx);
                    setShowGuide(false);
                  }}
                  className={`flex w-full items-center gap-3 px-4 py-3 text-left transition ${
                    isCurrent ? 'bg-sky-500/20' : 'hover:bg-white/5'
                  }`}
                >
                  <div className="w-11 shrink-0 text-right font-mono text-sm font-bold text-sky-400">
                    {item.channel.channel_number}
                  </div>
                  <img
                    src={item.logoUrl}
                    alt={item.channel.name}
                    className="h-9 w-14 shrink-0 rounded border border-white/10 bg-slate-900 object-contain p-0.5"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-semibold text-slate-200">{item.channel.name}</span>
                      {isCurrent && (
                        <span className="rounded bg-sky-500 px-1.5 py-0.5 text-[9px] font-bold uppercase text-white">
                          ON
                        </span>
                      )}
                    </div>
                    <div className="truncate text-xs text-white/90">
                      {item.currentSlot?.title ?? 'Off Air / Standby'}
                    </div>
                    {item.nextSlot && (
                      <div className="truncate text-[11px] text-slate-400">
                        Next {formatClock(item.nextSlot.start_time)}: {item.nextSlot.title}
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
