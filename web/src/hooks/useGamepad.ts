import { useEffect, useRef, useState } from 'react';

export type ControllerFamily = 'xbox' | 'playstation' | 'nintendo' | 'generic';

export type GamepadAction =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'confirm'
  | 'back'
  | 'last'
  | 'guide'
  | 'prev_shoulder'
  | 'next_shoulder'
  | 'mute'
  | 'menu'
  | 'fullscreen';

export interface ControllerLabels {
  confirm: string;
  back: string;
  last: string;
  guide: string;
  prevShoulder: string;
  nextShoulder: string;
  mute: string;
  menu: string;
  fullscreen: string;
}

export interface DetectedController {
  id: string;
  index: number;
  family: ControllerFamily;
  displayName: string;
  labels: ControllerLabels;
}

export function detectControllerFamily(rawId: string): ControllerFamily {
  const id = rawId.toLowerCase();
  if (
    id.includes('xbox') ||
    id.includes('xinput') ||
    id.includes('microsoft') ||
    id.includes('045e')
  ) {
    return 'xbox';
  }
  if (
    id.includes('playstation') ||
    id.includes('dualshock') ||
    id.includes('dualsense') ||
    id.includes('sony') ||
    id.includes('054c')
  ) {
    return 'playstation';
  }
  if (
    id.includes('nintendo') ||
    id.includes('switch') ||
    id.includes('joy-con') ||
    id.includes('pro controller') ||
    id.includes('057e')
  ) {
    return 'nintendo';
  }
  return 'generic';
}

export function getControllerLabels(family: ControllerFamily): ControllerLabels {
  if (family === 'playstation') {
    return {
      confirm: '✕',
      back: '○',
      last: '□',
      guide: '△',
      prevShoulder: 'L1',
      nextShoulder: 'R1',
      mute: 'Share',
      menu: 'Options',
      fullscreen: 'R2',
    };
  }
  if (family === 'nintendo') {
    return {
      confirm: 'A',
      back: 'B',
      last: 'Y',
      guide: 'X',
      prevShoulder: 'L',
      nextShoulder: 'R',
      mute: '−',
      menu: '+',
      fullscreen: 'ZR',
    };
  }
  return {
    confirm: 'A',
    back: 'B',
    last: 'X',
    guide: 'Y',
    prevShoulder: 'LB',
    nextShoulder: 'RB',
    mute: 'View',
    menu: 'Menu',
    fullscreen: 'RT',
  };
}

export function formatControllerName(family: ControllerFamily): string {
  switch (family) {
    case 'xbox':
      return 'Xbox Controller';
    case 'playstation':
      return 'PlayStation Controller';
    case 'nintendo':
      return 'Nintendo Controller';
    default:
      return 'Game Controller';
  }
}

function buildDetectedController(pad: Gamepad): DetectedController {
  const family = detectControllerFamily(pad.id || '');
  return {
    id: pad.id || 'Standard Gamepad',
    index: pad.index,
    family,
    displayName: formatControllerName(family),
    labels: getControllerLabels(family),
  };
}

function readFirstConnectedGamepad(): Gamepad | null {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') {
    return null;
  }
  try {
    const pads = navigator.getGamepads();
    for (let i = 0; i < pads.length; i++) {
      const pad = pads[i];
      if (pad && pad.connected) return pad;
    }
  } catch {
    // Ignore restricted/sandboxed Gamepad API errors
  }
  return null;
}

const REPEATABLE_ACTIONS = new Set<GamepadAction>([
  'up',
  'down',
  'left',
  'right',
  'prev_shoulder',
  'next_shoulder',
]);

const STICK_PRESS_THRESHOLD = 0.58;
const STICK_RELEASE_THRESHOLD = 0.36;
const TRIGGER_PRESS_THRESHOLD = 0.55;
const INITIAL_REPEAT_DELAY_MS = 380;
const REPEAT_INTERVAL_MS = 150;

export interface UseGamepadOptions {
  enabled?: boolean;
  onAction?: (action: GamepadAction) => void;
  onConnect?: (controller: DetectedController) => void;
  onDisconnect?: () => void;
}

export interface UseGamepadResult {
  controller: DetectedController | null;
  lastInputAtRef: React.MutableRefObject<number>;
}

/**
 * Detects connected gamepads (Xbox, PlayStation, Nintendo, generic) and translates
 * standard gamepad buttons & left-stick axes into debounced, auto-repeating couch TV actions.
 */
export function useGamepad(options: UseGamepadOptions = {}): UseGamepadResult {
  const { enabled = true, onAction, onConnect, onDisconnect } = options;
  const [controller, setController] = useState<DetectedController | null>(null);

  const onActionRef = useRef(onAction);
  const onConnectRef = useRef(onConnect);
  const onDisconnectRef = useRef(onDisconnect);
  const lastInputAtRef = useRef(0);
  const connectedIdRef = useRef<string | null>(null);

  useEffect(() => {
    onActionRef.current = onAction;
  }, [onAction]);

  useEffect(() => {
    onConnectRef.current = onConnect;
  }, [onConnect]);

  useEffect(() => {
    onDisconnectRef.current = onDisconnect;
  }, [onDisconnect]);

  useEffect(() => {
    if (!enabled) return;

    const heldSince = new Map<GamepadAction, number>();
    const lastFiredAt = new Map<GamepadAction, number>();
    const stickActive = { up: false, down: false, left: false, right: false };

    const syncControllerState = (pad: Gamepad | null) => {
      if (pad && pad.connected) {
        const key = `${pad.index}:${pad.id}`;
        if (connectedIdRef.current !== key) {
          connectedIdRef.current = key;
          const info = buildDetectedController(pad);
          setController(info);
          onConnectRef.current?.(info);
        }
      } else if (connectedIdRef.current !== null) {
        connectedIdRef.current = null;
        heldSince.clear();
        lastFiredAt.clear();
        setController(null);
        onDisconnectRef.current?.();
      }
    };

    const handleConnected = (e: GamepadEvent) => {
      syncControllerState(e.gamepad);
    };

    const handleDisconnected = () => {
      const remaining = readFirstConnectedGamepad();
      syncControllerState(remaining);
    };

    window.addEventListener('gamepadconnected', handleConnected);
    window.addEventListener('gamepaddisconnected', handleDisconnected);

    // Initial synchronous probe in case a controller was already active before mount
    syncControllerState(readFirstConnectedGamepad());

    let rafId = 0;

    const tick = (now: number) => {
      const pad = readFirstConnectedGamepad();
      syncControllerState(pad);

      if (pad && onActionRef.current) {
        const btn = (idx: number): boolean => Boolean(pad.buttons[idx]?.pressed);
        const btnVal = (idx: number): number => pad.buttons[idx]?.value ?? 0;
        const axisX = pad.axes[0] ?? 0;
        const axisY = pad.axes[1] ?? 0;

        // Hysteresis on left stick to avoid drift chatter
        stickActive.up = stickActive.up ? axisY < -STICK_RELEASE_THRESHOLD : axisY < -STICK_PRESS_THRESHOLD;
        stickActive.down = stickActive.down ? axisY > STICK_RELEASE_THRESHOLD : axisY > STICK_PRESS_THRESHOLD;
        stickActive.left = stickActive.left ? axisX < -STICK_RELEASE_THRESHOLD : axisX < -STICK_PRESS_THRESHOLD;
        stickActive.right = stickActive.right ? axisX > STICK_RELEASE_THRESHOLD : axisX > STICK_PRESS_THRESHOLD;

        const activeActions = new Set<GamepadAction>();
        if (btn(12) || stickActive.up) activeActions.add('up');
        if (btn(13) || stickActive.down) activeActions.add('down');
        if (btn(14) || stickActive.left) activeActions.add('left');
        if (btn(15) || stickActive.right) activeActions.add('right');

        if (btn(0)) activeActions.add('confirm'); // A / Cross
        if (btn(1)) activeActions.add('back'); // B / Circle
        if (btn(2)) activeActions.add('last'); // X / Square
        if (btn(3)) activeActions.add('guide'); // Y / Triangle
        if (btn(4)) activeActions.add('prev_shoulder'); // LB / L1
        if (btn(5)) activeActions.add('next_shoulder'); // RB / R1
        if (btn(7) || btnVal(7) > TRIGGER_PRESS_THRESHOLD) activeActions.add('fullscreen'); // RT / R2
        if (btn(8) || btn(10)) activeActions.add('mute'); // View / Share / L3
        if (btn(9)) activeActions.add('menu'); // Menu / Options

        // Clear released actions
        for (const action of Array.from(heldSince.keys())) {
          if (!activeActions.has(action)) {
            heldSince.delete(action);
            lastFiredAt.delete(action);
          }
        }

        // Fire rising edges and smooth repeats
        for (const action of activeActions) {
          const startedAt = heldSince.get(action);
          if (startedAt === undefined) {
            heldSince.set(action, now);
            lastFiredAt.set(action, now);
            lastInputAtRef.current = Date.now();
            onActionRef.current(action);
          } else if (REPEATABLE_ACTIONS.has(action)) {
            const elapsedHold = now - startedAt;
            const lastFired = lastFiredAt.get(action) ?? startedAt;
            if (elapsedHold >= INITIAL_REPEAT_DELAY_MS && now - lastFired >= REPEAT_INTERVAL_MS) {
              lastFiredAt.set(action, now);
              lastInputAtRef.current = Date.now();
              onActionRef.current(action);
            }
          }
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('gamepadconnected', handleConnected);
      window.removeEventListener('gamepaddisconnected', handleDisconnected);
    };
  }, [enabled]);

  return { controller, lastInputAtRef };
}
