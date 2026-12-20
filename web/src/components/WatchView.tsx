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
  Gamepad2,
  Subtitles,
} from 'lucide-react';
import { api } from '../api';
import {
  useGamepad,
  type DetectedController,
  type GamepadAction,
} from '../hooks/useGamepad';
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
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [showVolumeHud, setShowVolumeHud] = useState(false);
  const [needsUnmuteHint, setNeedsUnmuteHint] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showOsd, setShowOsd] = useState(true);
  const [showGuide, setShowGuide] = useState(false);
  // -1 highlights the "Back to Admin" button at top of Guide; 0..N-1 highlights a channel row
  const [guideFocusIndex, setGuideFocusIndex] = useState(0);
  const [digitBuffer, setDigitBuffer] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [inputMode, setInputMode] = useState<'keyboard' | 'gamepad'>('keyboard');
  const [controllerToast, setControllerToast] = useState<string | null>(null);
  const [subtitlesEnabled, setSubtitlesEnabled] = useState(false);
  const [subtitlesBusy, setSubtitlesBusy] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playerRef = useRef<mpegts.Player | null>(null);
  const userMutedRef = useRef(false);
  const osdTimerRef = useRef<number | null>(null);
  const digitTimerRef = useRef<number | null>(null);
  const volumeTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const touchStartYRef = useRef<number | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const refreshedSlotEndRef = useRef<string | null>(null);
  const lastAnnouncedSlotKeyRef = useRef<string | null>(null);
  const guideRowRefs = useRef<Map<number, HTMLButtonElement>>(new Map());

  const active = channels[activeIndex] ?? null;

  const flashOsd = useCallback((durationMs = 5000) => {
    setShowOsd(true);
    if (osdTimerRef.current) window.clearTimeout(osdTimerRef.current);
    osdTimerRef.current = window.setTimeout(() => {
      setShowOsd(false);
    }, durationMs);
  }, []);

  const toggleOsd = useCallback(() => {
    setShowOsd((s) => {
      if (!s) {
        flashOsd(5000);
        return true;
      }
      if (osdTimerRef.current) window.clearTimeout(osdTimerRef.current);
      return false;
    });
  }, [flashOsd]);

  const flashControllerToast = useCallback((msg: string, durationMs = 4200) => {
    setControllerToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setControllerToast(null);
    }, durationMs);
  }, []);

  // Load & periodically refresh EPG guide
  const loadGuide = useCallback(
    async (isInitial = false) => {
      try {
        const data = await api.getEpgGuide();
        setChannels(data.channels);
        if (isInitial && data.channels.length > 0 && initialChannelNumber) {
          const idx = data.channels.findIndex(
            (c) => c.channel.channel_number === initialChannelNumber,
          );
          if (idx >= 0) setActiveIndex(idx);
        }
      } catch {
        // ignore transient refresh failures
      } finally {
        if (isInitial) setLoadingGuide(false);
      }
    },
    [initialChannelNumber],
  );

  useEffect(() => {
    void loadGuide(true);
    void api
      .getSettings()
      .then((s) => setSubtitlesEnabled(Boolean(s.subtitles_enabled)))
      .catch(() => {});
    const guideInterval = window.setInterval(() => void loadGuide(false), 60_000);
    const clockInterval = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => {
      window.clearInterval(guideInterval);
      window.clearInterval(clockInterval);
    };
  }, [loadGuide]);

  // Immediately refresh EPG guide when the currently airing video finishes its slot
  useEffect(() => {
    const slot = active?.currentSlot;
    if (!slot?.end_time) return;
    const endMs = new Date(slot.end_time).getTime();
    if (!Number.isFinite(endMs)) return;
    const slotKey = `${active.channel.id}:${slot.id}:${slot.end_time}`;
    if (nowMs >= endMs + 2500 && refreshedSlotEndRef.current !== slotKey) {
      refreshedSlotEndRef.current = slotKey;
      void loadGuide(false);
    }
  }, [active?.channel.id, active?.currentSlot, nowMs, loadGuide]);

  // Auto-flash the tune-in creator banner (~5s) on initial join, channel switch, and new video start
  useEffect(() => {
    if (!active) return;
    const slotKey = `${active.channel.id}:${active.currentSlot?.id ?? 'none'}`;
    if (lastAnnouncedSlotKeyRef.current !== slotKey) {
      lastAnnouncedSlotKeyRef.current = slotKey;
      flashOsd(5000);
    }
  }, [active?.channel.id, active?.currentSlot?.id, flashOsd]);

  const tuneToIndex = useCallback(
    (nextIdx: number) => {
      if (channels.length === 0) return;
      const wrapped = ((nextIdx % channels.length) + channels.length) % channels.length;
      if (wrapped !== activeIndex) {
        reconnectAttemptsRef.current = 0;
        setLastIndex(activeIndex);
        setActiveIndex(wrapped);
      }
      flashOsd(5000);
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

  const openGuide = useCallback(() => {
    setGuideFocusIndex(activeIndex);
    setShowGuide(true);
    flashOsd(4500);
  }, [activeIndex, flashOsd]);

  const toggleGuide = useCallback(() => {
    setShowGuide((g) => {
      const next = !g;
      if (next) setGuideFocusIndex(activeIndex);
      return next;
    });
    flashOsd(4500);
  }, [activeIndex, flashOsd]);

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

  // Attach mpegts.js player whenever active channel changes (or auto-reconnect triggers)
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !active) return;

    let cancelled = false;
    let reconnectTimer: number | null = null;
    let hasStartedPlaying = false;
    let lastCheckedTime = -1;
    let stalledSinceMs: number | null = null;
    let nudgedForStall = false;

    setConnecting(true);
    if (reconnectAttemptsRef.current === 0) {
      setStreamError(null);
    }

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
      setStreamError(
        'This browser does not support MSE MPEG-TS playback. Try Chrome, Edge, Firefox, or Safari 17+.',
      );
      setConnecting(false);
      return;
    }

    const scheduleReconnect = (reason: string, immediate = false) => {
      if (cancelled || reconnectTimer !== null) return;
      const attempt = reconnectAttemptsRef.current;
      reconnectAttemptsRef.current = Math.min(attempt + 1, 6);
      const delayMs = immediate ? 600 : Math.min(1500 * Math.pow(1.6, attempt), 8000);
      setStreamError(`${reason} Reconnecting…`);
      reconnectTimer = window.setTimeout(() => {
        if (cancelled) return;
        setReconnectNonce((n) => n + 1);
      }, delayMs);
    };

    const streamUrl = `${window.location.origin}${active.streamUrl}?t=${Date.now()}`;
    const player = mpegts.createPlayer(
      {
        type: 'mpegts',
        isLive: true,
        url: streamUrl,
      },
      {
        // Vite/Rollup production bundling breaks mpegts.js's webworkify-webpack blob worker
        enableWorker: false,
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
      hasStartedPlaying = true;
      reconnectAttemptsRef.current = 0;
      stalledSinceMs = null;
      nudgedForStall = false;
      setConnecting(false);
      setStreamError(null);
    };
    const onEnded = () => {
      if (cancelled) return;
      scheduleReconnect('Program transition ended stream.', true);
    };
    const onLoadingComplete = () => {
      if (cancelled) return;
      scheduleReconnect('Stream connection closed.', true);
    };
    const onError = (_type: string, detail: string) => {
      if (cancelled) return;
      setConnecting(false);
      scheduleReconnect(`Stream interrupted (${detail}).`);
    };

    // Watchdog: recover automatically if MSE stalls across a segment cut or transient drop
    const stallWatchdog = window.setInterval(() => {
      if (cancelled || !hasStartedPlaying) return;
      if (video.paused || video.seeking) {
        stalledSinceMs = null;
        nudgedForStall = false;
        return;
      }

      const cur = video.currentTime;
      if (Math.abs(cur - lastCheckedTime) > 0.05) {
        lastCheckedTime = cur;
        stalledSinceMs = null;
        nudgedForStall = false;
        return;
      }

      const now = Date.now();
      if (stalledSinceMs === null) {
        stalledSinceMs = now;
        return;
      }

      const stalledForMs = now - stalledSinceMs;
      // After 3s of no frame advancement, check if buffered video exists ahead of a small MSE gap
      if (!nudgedForStall && stalledForMs >= 3000) {
        nudgedForStall = true;
        const buffered = video.buffered;
        for (let i = 0; i < buffered.length; i++) {
          const start = buffered.start(i);
          const end = buffered.end(i);
          if (start > cur + 0.05 && end - start > 0.2) {
            try {
              video.currentTime = start + 0.05;
              void video.play().catch(() => {});
            } catch {
              // ignore seek errors
            }
            return;
          }
          if (cur >= start && end > cur + 1.5) {
            try {
              video.currentTime = Math.max(cur + 0.25, end - 1.0);
              void video.play().catch(() => {});
            } catch {
              // ignore seek errors
            }
            return;
          }
        }
      }

      // If still stalled after 8.5s, perform a clean player reconnect
      if (stalledForMs >= 8500) {
        scheduleReconnect('Playback stalled at segment boundary.', true);
      }
    }, 1500);

    video.addEventListener('playing', onPlaying);
    video.addEventListener('ended', onEnded);
    player.on(mpegts.Events.ERROR, onError);
    player.on(mpegts.Events.LOADING_COMPLETE, onLoadingComplete);

    return () => {
      cancelled = true;
      window.clearInterval(stallWatchdog);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('ended', onEnded);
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
  }, [active?.channel.id, reconnectNonce]);

  // Keep <video> muted & volume properties synced
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = muted;
    }
  }, [muted]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.volume = volume;
    }
  }, [volume]);

  const toggleMute = useCallback(() => {
    setMuted((m) => {
      const next = !m;
      userMutedRef.current = next;
      if (!next) setNeedsUnmuteHint(false);
      return next;
    });
    flashOsd(2500);
  }, [flashOsd]);

  const toggleSubtitles = useCallback(async () => {
    if (subtitlesBusy) return;
    const next = !subtitlesEnabled;
    setSubtitlesBusy(true);
    setSubtitlesEnabled(next);
    flashControllerToast(next ? 'Subtitles ON (applying…)' : 'Subtitles OFF', 3000);
    flashOsd(3000);
    try {
      const updated = await api.updateSettings({ subtitles_enabled: next });
      setSubtitlesEnabled(Boolean(updated.subtitles_enabled));
    } catch {
      setSubtitlesEnabled(!next);
      flashControllerToast('Failed to update subtitles setting', 3000);
    } finally {
      setSubtitlesBusy(false);
    }
  }, [subtitlesBusy, subtitlesEnabled, flashControllerToast, flashOsd]);

  const adjustVolume = useCallback(
    (delta: number) => {
      setVolume((prev) => {
        const next = Math.max(0, Math.min(1, Math.round((prev + delta) * 10) / 10));
        if (next === 0) {
          userMutedRef.current = true;
          setMuted(true);
        } else {
          userMutedRef.current = false;
          setMuted(false);
          setNeedsUnmuteHint(false);
        }
        return next;
      });
      setShowVolumeHud(true);
      if (volumeTimerRef.current) window.clearTimeout(volumeTimerRef.current);
      volumeTimerRef.current = window.setTimeout(() => {
        setShowVolumeHud(false);
      }, 2000);
    },
    [],
  );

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
      // ignore fullscreen errors (e.g. non-user-gesture gamepad trigger)
    }
  }, []);

  // Scroll focused guide row into view when navigating the Guide via controller/keyboard
  useEffect(() => {
    if (!showGuide) return;
    const rowEl = guideRowRefs.current.get(guideFocusIndex);
    rowEl?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [showGuide, guideFocusIndex]);

  // Clamp guide focus if channel list shrinks after a guide refresh
  useEffect(() => {
    if (channels.length > 0 && guideFocusIndex >= channels.length) {
      setGuideFocusIndex(channels.length - 1);
    }
  }, [channels.length, guideFocusIndex]);

  const moveGuideFocus = useCallback(
    (delta: number) => {
      if (channels.length === 0) return;
      setGuideFocusIndex((prev) => {
        // -1 is the top "Exit to Admin" action; 0..channels.length-1 are channel rows
        const minIdx = -1;
        const maxIdx = channels.length - 1;
        const next = prev + delta;
        if (next < minIdx) return maxIdx;
        if (next > maxIdx) return minIdx;
        return next;
      });
    },
    [channels.length],
  );

  const handleGamepadAction = useCallback(
    (action: GamepadAction) => {
      setInputMode('gamepad');

      if (showGuide) {
        if (action === 'up') {
          moveGuideFocus(-1);
        } else if (action === 'down') {
          moveGuideFocus(1);
        } else if (action === 'prev_shoulder') {
          setGuideFocusIndex((prev) => Math.max(0, (prev < 0 ? 0 : prev) - 5));
        } else if (action === 'next_shoulder') {
          setGuideFocusIndex((prev) =>
            Math.min(Math.max(0, channels.length - 1), (prev < 0 ? 0 : prev) + 5),
          );
        } else if (action === 'confirm') {
          if (guideFocusIndex === -1) {
            onExit();
          } else if (guideFocusIndex >= 0 && guideFocusIndex < channels.length) {
            tuneToIndex(guideFocusIndex);
            setShowGuide(false);
          }
        } else if (action === 'back' || action === 'guide' || action === 'menu') {
          setShowGuide(false);
        } else if (action === 'last') {
          setGuideFocusIndex(activeIndex);
        } else if (action === 'mute') {
          toggleMute();
        }
        return;
      }

      // Live TV Surfing Mode
      if (action === 'up' || action === 'next_shoulder') {
        zapUp();
      } else if (action === 'down' || action === 'prev_shoulder') {
        zapDown();
      } else if (action === 'left') {
        adjustVolume(-0.1);
      } else if (action === 'right') {
        adjustVolume(0.1);
      } else if (action === 'guide' || action === 'menu') {
        openGuide();
      } else if (action === 'last') {
        recallLast();
      } else if (action === 'confirm') {
        if (needsUnmuteHint) {
          toggleMute();
        } else {
          toggleOsd();
        }
      } else if (action === 'back') {
        if (showOsd) {
          setShowOsd(false);
        }
      } else if (action === 'mute') {
        toggleMute();
      } else if (action === 'fullscreen') {
        void toggleFullscreen();
      }
    },
    [
      showGuide,
      moveGuideFocus,
      channels.length,
      guideFocusIndex,
      onExit,
      tuneToIndex,
      activeIndex,
      toggleMute,
      zapUp,
      zapDown,
      adjustVolume,
      openGuide,
      recallLast,
      needsUnmuteHint,
      flashOsd,
      toggleOsd,
      showOsd,
      toggleFullscreen,
    ],
  );

  const handleControllerConnect = useCallback(
    (ctrl: DetectedController) => {
      setInputMode('gamepad');
      flashControllerToast(
        `${ctrl.displayName} detected · D-Pad/${ctrl.labels.prevShoulder}/${ctrl.labels.nextShoulder} Zap · ${ctrl.labels.guide} Guide`,
      );
    },
    [flashControllerToast],
  );

  const handleControllerDisconnect = useCallback(() => {
    setInputMode('keyboard');
    flashControllerToast('Controller disconnected', 2600);
  }, [flashControllerToast]);

  const { controller, lastInputAtRef: lastGamepadInputAtRef } = useGamepad({
    enabled: true,
    onAction: handleGamepadAction,
    onConnect: handleControllerConnect,
    onDisconnect: handleControllerDisconnect,
  });

  // Keyboard & Remote Control bindings
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

      // Prevent double-firing on Xbox Edge / Steam browsers that synthesize arrow/Enter keys
      // alongside native Gamepad API input
      const isGamepadMirroredKey =
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight' ||
        e.key === 'Enter' ||
        e.key === 'Escape' ||
        e.key === 'Backspace';
      if (isGamepadMirroredKey && Date.now() - lastGamepadInputAtRef.current < 120) {
        e.preventDefault();
        return;
      }

      setInputMode('keyboard');

      if (showGuide) {
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          moveGuideFocus(-1);
          return;
        }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          moveGuideFocus(1);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          if (guideFocusIndex === -1) {
            onExit();
          } else if (guideFocusIndex >= 0 && guideFocusIndex < channels.length) {
            tuneToIndex(guideFocusIndex);
            setShowGuide(false);
          }
          return;
        }
      }

      if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'ChannelUp') {
        e.preventDefault();
        zapUp();
      } else if (e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === 'ChannelDown') {
        e.preventDefault();
        zapDown();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        adjustVolume(-0.1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        adjustVolume(0.1);
      } else if (e.key === 'g' || e.key === 'G') {
        e.preventDefault();
        toggleGuide();
      } else if (e.key === 'l' || e.key === 'L' || e.key === 'Backspace') {
        e.preventDefault();
        recallLast();
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        toggleMute();
      } else if (e.key === 'c' || e.key === 'C') {
        e.preventDefault();
        void toggleSubtitles();
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        void toggleFullscreen();
      } else if (e.key === 'i' || e.key === 'I') {
        e.preventDefault();
        toggleOsd();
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
  }, [
    zapUp,
    zapDown,
    adjustVolume,
    recallLast,
    toggleMute,
    toggleSubtitles,
    toggleFullscreen,
    toggleGuide,
    toggleOsd,
    showGuide,
    moveGuideFocus,
    guideFocusIndex,
    channels.length,
    tuneToIndex,
    onExit,
    digitBuffer,
    commitDigitBuffer,
    lastGamepadInputAtRef,
  ]);

  // Fullscreen change listener & timer cleanup
  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      if (osdTimerRef.current) window.clearTimeout(osdTimerRef.current);
      if (digitTimerRef.current) window.clearTimeout(digitTimerRef.current);
      if (volumeTimerRef.current) window.clearTimeout(volumeTimerRef.current);
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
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
  const showGamepadPrompts = Boolean(controller && inputMode === 'gamepad');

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
        onClick={toggleOsd}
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
          <div className="mt-1 max-w-lg truncate px-4 text-sm text-slate-200">
            {active.currentSlot?.title ?? 'Tuning broadcast…'}
          </div>
          {active.currentSlot?.creatorName && (
            <div className="mt-0.5 max-w-md truncate px-4 text-xs font-medium text-sky-300">
              by {active.currentSlot.creatorName}
            </div>
          )}
          <div className="mt-4 flex items-center gap-2 text-xs text-slate-400">
            <span className="h-2 w-2 animate-ping rounded-full bg-sky-400" />
            Locking onto signal…
          </div>
        </div>
      )}

      {/* Controller Detection Toast */}
      {controllerToast && (
        <div className="pointer-events-none absolute left-1/2 top-16 z-40 flex -translate-x-1/2 items-center gap-2 rounded-full border border-emerald-500/40 bg-slate-950/90 px-4 py-2 text-xs font-medium text-emerald-300 shadow-2xl backdrop-blur-md">
          <Gamepad2 className="h-4 w-4 shrink-0 text-emerald-400" />
          <span>{controllerToast}</span>
        </div>
      )}

      {/* Volume HUD Pill */}
      {showVolumeHud && (
        <div className="pointer-events-none absolute left-1/2 top-28 z-40 flex -translate-x-1/2 items-center gap-3 rounded-full border border-white/15 bg-slate-950/90 px-4 py-2 text-xs text-slate-200 shadow-2xl backdrop-blur-md">
          {muted || volume === 0 ? (
            <VolumeX className="h-4 w-4 text-rose-400" />
          ) : (
            <Volume2 className="h-4 w-4 text-sky-400" />
          )}
          <div className="h-1.5 w-28 overflow-hidden rounded-full bg-slate-800">
            <div
              className="h-full rounded-full bg-sky-400 transition-all duration-150"
              style={{ width: `${muted ? 0 : Math.round(volume * 100)}%` }}
            />
          </div>
          <span className="w-8 text-right font-mono text-[11px] text-slate-300">
            {muted ? '0%' : `${Math.round(volume * 100)}%`}
          </span>
        </div>
      )}

      {/* Stream Error / Auto-Reconnect Banner */}
      {streamError && (
        <div className="absolute left-1/2 top-20 z-30 -translate-x-1/2 rounded-xl border border-amber-600/70 bg-amber-950/90 px-4 py-2.5 text-xs text-amber-100 shadow-xl backdrop-blur">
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
          {showGamepadPrompts && controller
            ? `Press ${controller.labels.confirm} to unmute`
            : 'Click or press M to unmute'}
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

          {controller && (
            <span
              title={controller.id}
              className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-950/70 px-2.5 py-1 text-[11px] font-medium text-emerald-300 backdrop-blur"
            >
              <Gamepad2 className="h-3.5 w-3.5 text-emerald-400" />
              <span className="hidden md:inline">{controller.displayName}</span>
            </span>
          )}

          {showGamepadPrompts && controller ? (
            <div className="hidden sm:flex items-center gap-2 text-xs text-slate-300">
              <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-white">
                D-Pad ↑/↓
              </span>
              <span>Zap</span>
              <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-white">
                {controller.labels.prevShoulder}/{controller.labels.nextShoulder}
              </span>
              <span>Ch</span>
              <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-white">
                {controller.labels.guide}
              </span>
              <span>Guide</span>
              <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-white">
                {controller.labels.last}
              </span>
              <span>Last</span>
              <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-white">
                D-Pad ←/→
              </span>
              <span>Vol</span>
            </div>
          ) : (
            <div className="hidden sm:flex items-center gap-2 text-xs text-slate-300">
              <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[11px]">↑/↓</span> Zap
              <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[11px]">0-9</span> Jump
              <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[11px]">L</span> Last
              <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[11px]">G</span> Guide
            </div>
          )}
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
            onClick={toggleGuide}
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
            onClick={() => void toggleSubtitles()}
            disabled={subtitlesBusy}
            title="Toggle Subtitles / Closed Captions (C)"
            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-semibold backdrop-blur disabled:opacity-60 ${
              subtitlesEnabled
                ? 'border-sky-400 bg-sky-600/80 text-white'
                : 'border-white/15 bg-black/50 text-slate-200 hover:bg-white/15'
            }`}
          >
            <Subtitles className="h-4 w-4" />
            CC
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
            onClick={toggleOsd}
            title="Toggle Info OSD (I)"
            className="rounded-lg border border-white/15 bg-black/50 p-2 text-slate-200 backdrop-blur hover:bg-white/15"
          >
            <Info className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Bottom Retro Cable Tune-In Lower-Third OSD Banner */}
      <div
        className={`pointer-events-none absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/95 via-black/70 to-transparent px-6 pb-6 pt-16 transition-opacity duration-300 ${
          showOsd && !showGuide ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <div className="mx-auto flex max-w-5xl items-center gap-4 rounded-2xl border border-white/15 bg-slate-950/85 p-4 shadow-2xl backdrop-blur-md">
          <div className="relative h-20 w-32 shrink-0 overflow-hidden rounded-lg border border-white/10 bg-slate-900">
            <img
              src={active.currentSlot?.thumbnail_url || active.logoUrl}
              alt={active.currentSlot?.creatorName || active.channel.name}
              className={`h-full w-full ${active.currentSlot?.thumbnail_url ? 'object-cover' : 'object-contain p-1'}`}
            />
            {active.currentSlot?.thumbnail_url && (
              <img
                src={active.logoUrl}
                alt={active.channel.name}
                className="absolute bottom-1 right-1 h-5 w-8 rounded border border-white/20 bg-slate-950/90 object-contain p-0.5 shadow"
              />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-sky-500/20 px-2 py-0.5 font-mono text-sm font-bold text-sky-400 ring-1 ring-sky-500/40">
                CH {active.channel.channel_number}
              </span>
              <span className="text-sm font-semibold text-slate-200">{active.channel.name}</span>
              {active.channel.channel_tempo === 'news_desk' && (
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider ring-1 ${
                    active.channel.expires_at
                      ? 'bg-amber-500/20 text-amber-300 ring-amber-400/40'
                      : 'bg-cyan-500/20 text-cyan-300 ring-cyan-400/40'
                  }`}
                >
                  {active.channel.expires_at ? 'LIVE EVENT' : 'NEWS DESK'}
                </span>
              )}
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

            {active.currentSlot?.creatorName && (
              <div className="mt-0.5 flex items-center gap-2 truncate text-sm font-medium text-sky-300">
                <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-sky-300 ring-1 ring-sky-500/30">
                  Creator
                </span>
                <span className="truncate">by {active.currentSlot.creatorName}</span>
              </div>
            )}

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
                <span className="text-slate-200">{active.nextSlot.title}</span>
                {active.nextSlot.creatorName && (
                  <span className="text-sky-300/90"> · by {active.nextSlot.creatorName}</span>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Transparent Cable Mini-Guide Overlay (G / Controller Y) */}
      {showGuide && (
        <div className="absolute inset-y-0 left-0 z-30 flex w-full max-w-md flex-col border-r border-white/15 bg-slate-950/92 shadow-2xl backdrop-blur-lg">
          <div className="flex items-center justify-between border-b border-white/10 px-4 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-white">FlowTube Cable Guide</h2>
              <p className="text-[11px] text-slate-400">
                {channels.length} live channels ·{' '}
                {showGamepadPrompts && controller
                  ? `D-Pad browse · ${controller.labels.confirm} tune · ${controller.labels.back} close`
                  : 'click or press Enter to zap'}
              </p>
            </div>
            <button
              onClick={() => setShowGuide(false)}
              className="rounded-lg border border-white/15 px-2.5 py-1 text-xs text-slate-300 hover:bg-white/10"
            >
              {showGamepadPrompts && controller ? `Close (${controller.labels.back})` : 'Close (G)'}
            </button>
          </div>

          {/* Controller-accessible Exit to Admin row */}
          <button
            ref={(el) => {
              if (el) guideRowRefs.current.set(-1, el);
              else guideRowRefs.current.delete(-1);
            }}
            onClick={onExit}
            onMouseEnter={() => setGuideFocusIndex(-1)}
            className={`flex w-full items-center gap-2.5 border-b border-white/10 px-4 py-2.5 text-left text-xs font-medium transition ${
              guideFocusIndex === -1
                ? 'bg-sky-500/25 text-white ring-2 ring-inset ring-sky-400'
                : 'text-slate-300 hover:bg-white/5'
            }`}
          >
            <ArrowLeft className="h-3.5 w-3.5 text-sky-400" />
            <span>Exit Watch Mode to FlowTube Admin</span>
          </button>

          <div className="flex-1 overflow-y-auto divide-y divide-white/10">
            {channels.map((item, idx) => {
              const isCurrent = idx === activeIndex;
              const isFocused = idx === guideFocusIndex;
              return (
                <button
                  key={item.channel.id}
                  ref={(el) => {
                    if (el) guideRowRefs.current.set(idx, el);
                    else guideRowRefs.current.delete(idx);
                  }}
                  onMouseEnter={() => setGuideFocusIndex(idx)}
                  onClick={() => {
                    tuneToIndex(idx);
                    setShowGuide(false);
                  }}
                  className={`flex w-full items-center gap-3 px-4 py-3 text-left transition ${
                    isFocused
                      ? 'bg-sky-500/25 ring-2 ring-inset ring-sky-400'
                      : isCurrent
                        ? 'bg-sky-500/15'
                        : 'hover:bg-white/5'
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
                      <span className="truncate text-xs font-semibold text-slate-200">
                        {item.channel.name}
                      </span>
                      {isCurrent && (
                        <span className="rounded bg-sky-500 px-1.5 py-0.5 text-[9px] font-bold uppercase text-white">
                          ON
                        </span>
                      )}
                    </div>
                    <div className="truncate text-xs text-white/90">
                      {item.currentSlot?.title ?? 'Off Air / Standby'}
                    </div>
                    {item.currentSlot?.creatorName && (
                      <div className="truncate text-[11px] text-sky-300/90">
                        by {item.currentSlot.creatorName}
                      </div>
                    )}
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

          {showGamepadPrompts && controller && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 bg-black/50 px-4 py-2.5 text-[11px] text-slate-300">
              <span>
                <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono font-semibold text-white">
                  {controller.labels.confirm}
                </span>{' '}
                Tune
              </span>
              <span>
                <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono font-semibold text-white">
                  {controller.labels.prevShoulder}/{controller.labels.nextShoulder}
                </span>{' '}
                Page
              </span>
              <span>
                <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono font-semibold text-white">
                  {controller.labels.last}
                </span>{' '}
                Current
              </span>
              <span>
                <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono font-semibold text-white">
                  {controller.labels.back}
                </span>{' '}
                Close
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
