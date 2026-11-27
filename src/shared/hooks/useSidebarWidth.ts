import { useCallback, useEffect, useState } from 'react';

export const SIDEBAR_WIDTH_STORAGE_KEY = 'sidebar-width';
export const SIDEBAR_WIDTH_DEFAULT = 288; // the previous fixed md:w-72
export const SIDEBAR_WIDTH_MIN = 220;
export const SIDEBAR_WIDTH_MAX = 640;
export const SIDEBAR_WIDTH_KEYBOARD_STEP = 16;

/** Where a resizable panel keeps its width, and the range it may take. */
export type PanelWidthConfig = {
  storageKey: string;
  defaultWidth: number;
  min: number;
  max: number;
};

/** The project sidebar on the left of the app. */
export const PROJECT_SIDEBAR_WIDTH: PanelWidthConfig = {
  storageKey: SIDEBAR_WIDTH_STORAGE_KEY,
  defaultWidth: SIDEBAR_WIDTH_DEFAULT,
  min: SIDEBAR_WIDTH_MIN,
  max: SIDEBAR_WIDTH_MAX,
};

export const clampSidebarWidth = (value: number, config: PanelWidthConfig = PROJECT_SIDEBAR_WIDTH): number =>
  Math.min(config.max, Math.max(config.min, Math.round(value)));

/** A stored width that is missing, unparseable or out of range falls back to the default. */
export const parseSidebarWidth = (raw: unknown, config: PanelWidthConfig = PROJECT_SIDEBAR_WIDTH): number => {
  // Number(), not parseInt(): the latter takes a numeric prefix, so '320px' would pass.
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  return Number.isFinite(value) ? clampSidebarWidth(value, config) : config.defaultWidth;
};

const readStoredWidth = (config: PanelWidthConfig): number => {
  try {
    return parseSidebarWidth(window.localStorage.getItem(config.storageKey), config);
  } catch {
    return config.defaultWidth;
  }
};

/**
 * Width of a resizable desktop panel, persisted across reloads under `config.storageKey`.
 *
 * Kept out of `useUiPreferences` on purpose: that store is boolean-only
 * (`parseBoolean`, `VALID_KEYS`) and widening it to numbers would touch every
 * preference for the sake of one.
 */
export function useSidebarWidth(config: PanelWidthConfig = PROJECT_SIDEBAR_WIDTH): {
  width: number;
  /** `persist: false` while dragging — the width is written once, on release. */
  setWidth: (value: number, persist?: boolean) => void;
  resetWidth: () => void;
} {
  const [width, setWidthState] = useState<number>(config.defaultWidth);

  // Read after mount so server-side rendering and hydration see the same value.
  useEffect(() => {
    setWidthState(readStoredWidth(config));
  }, [config]);

  const setWidth = useCallback((value: number, persist = true) => {
    const next = clampSidebarWidth(value, config);
    setWidthState(next);
    if (!persist) return;
    try {
      window.localStorage.setItem(config.storageKey, String(next));
    } catch {
      // Storage unavailable (private mode, quota) — the width just stops persisting.
    }
  }, [config]);

  const resetWidth = useCallback(() => setWidth(config.defaultWidth), [config, setWidth]);

  return { width, setWidth, resetWidth };
}
