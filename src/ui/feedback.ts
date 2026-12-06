export type HapticKind = 'light' | 'medium' | 'success' | 'error';

interface AgyAndroidFeedbackBridge {
  haptic?: (kind: string) => void;
  getNetworkState?: () => string;
  consumePendingDeepLink?: () => string;
}

function getAndroidBridge(): AgyAndroidFeedbackBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { AgyAndroid?: AgyAndroidFeedbackBridge }).AgyAndroid;
}

/**
 * Triggers native Android WebView haptic feedback (or Web Vibration API fallback).
 * Never throws in desktop/headless environments.
 */
export function triggerHaptic(kind: HapticKind = 'light'): void {
  try {
    const android = getAndroidBridge();
    if (android?.haptic) {
      android.haptic(kind);
      return;
    }
    const ua = (
      navigator as unknown as { userActivation?: { hasBeenActive?: boolean } }
    ).userActivation;
    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.vibrate === 'function' &&
      (ua === undefined || ua.hasBeenActive)
    ) {
      const pattern =
        kind === 'error'
          ? [18, 35, 18]
          : kind === 'success'
            ? [8, 28, 12]
            : kind === 'medium'
              ? 12
              : 6;
      navigator.vibrate(pattern);
    }
  } catch {
    // Ignore vibration/haptic restrictions
  }
}

export function consumeAndroidDeepLink(): string | null {
  try {
    const raw = getAndroidBridge()?.consumePendingDeepLink?.();
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function readNativeNetworkState(): {
  available: boolean;
  transport: string;
} | null {
  try {
    const raw = getAndroidBridge()?.getNetworkState?.();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { available?: boolean; transport?: string };
    return {
      available: parsed.available !== false,
      transport: typeof parsed.transport === 'string' ? parsed.transport : 'unknown',
    };
  } catch {
    return null;
  }
}

/**
 * Spawns a clean GPU-composited radial tap ripple inside interactive controls.
 */
export function spawnTapRipple(
  el: HTMLElement,
  clientX?: number,
  clientY?: number,
): void {
  if (typeof window === 'undefined' || !el.isConnected) return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  const size = Math.max(rect.width, rect.height) * 1.4;
  const x =
    typeof clientX === 'number' && clientX > 0
      ? clientX - rect.left - size / 2
      : rect.width / 2 - size / 2;
  const y =
    typeof clientY === 'number' && clientY > 0
      ? clientY - rect.top - size / 2
      : rect.height / 2 - size / 2;

  const ripple = document.createElement('span');
  ripple.className = 'tap-ripple-wave';
  ripple.style.width = `${Math.round(size)}px`;
  ripple.style.height = `${Math.round(size)}px`;
  ripple.style.left = `${Math.round(x)}px`;
  ripple.style.top = `${Math.round(y)}px`;

  el.appendChild(ripple);
  window.setTimeout(() => {
    ripple.remove();
  }, 460);
}
