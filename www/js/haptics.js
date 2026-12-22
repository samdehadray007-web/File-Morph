// Safe Capacitor Haptics wrapper (Android native only, silently no-ops on web/unsupported).

import { isNativeAndroid } from './native-files.js';

const HAPTICS_KEY = 'hapticsEnabled';

export function isHapticsEnabled() {
  try {
    const val = localStorage.getItem(HAPTICS_KEY);
    if (val === null) return true; // default ON
    return val === 'true' || val === '1';
  } catch {
    return true;
  }
}

export function setHapticsEnabled(enabled) {
  try {
    localStorage.setItem(HAPTICS_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage quota/access errors cleanly.
  }
}

function getHapticsPlugin() {
  if (!isNativeAndroid()) return null;
  const plugin = window.Capacitor?.Plugins?.Haptics;
  return plugin || null;
}

const IMPACT_MAP = {
  light: 'LIGHT',
  medium: 'MEDIUM',
  heavy: 'HEAVY'
};

const NOTIFY_MAP = {
  success: 'SUCCESS',
  warning: 'WARNING',
  error: 'ERROR'
};

/**
 * Triggers a subtle impact tap ('light' | 'medium' | 'heavy').
 * Silently ignores errors on browser previews or unsupported devices.
 */
export async function hapticTap(style = 'light') {
  if (!isHapticsEnabled()) return;
  const plugin = getHapticsPlugin();
  if (!plugin?.impact) return;
  try {
    const mapped = IMPACT_MAP[String(style || 'light').toLowerCase()] || 'LIGHT';
    await plugin.impact({ style: mapped });
  } catch {
    // Silent no-op on unsupported hardware/WebView.
  }
}

/**
 * Triggers a notification haptic ('success' | 'warning' | 'error').
 * Silently ignores errors on browser previews or unsupported devices.
 */
export async function hapticNotify(type = 'success') {
  if (!isHapticsEnabled()) return;
  const plugin = getHapticsPlugin();
  if (!plugin?.notification) return;
  try {
    const mapped = NOTIFY_MAP[String(type || 'success').toLowerCase()] || 'SUCCESS';
    await plugin.notification({ type: mapped });
  } catch {
    // Silent no-op on unsupported hardware/WebView.
  }
}
