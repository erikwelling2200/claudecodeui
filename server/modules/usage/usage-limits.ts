type UsageSeverity = 'normal' | 'warning' | 'critical';

export type UsageLimit = {
  kind: string;
  label: string;
  percent: number;
  severity: UsageSeverity;
  resetsAt: number;
  active: boolean;
};

export type UsageReading = { limits: UsageLimit[]; fetchedAt: number };

const EMPTY: UsageReading = { limits: [], fetchedAt: 0 };

// The endpoint also returns internal codenames whose meaning is not stable enough to label, and nulls for every
// window the plan does not have, so only these get a bar.
const USAGE_WINDOWS: { key: string; kind: string; label: string; always?: boolean }[] = [
  { key: 'five_hour', kind: 'session', label: 'Session', always: true },
  { key: 'seven_day', kind: 'weekly_all', label: 'Week', always: true },
  { key: 'seven_day_opus', kind: 'weekly_opus', label: 'Opus' },
  { key: 'seven_day_sonnet', kind: 'weekly_sonnet', label: 'Sonnet' },
];

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

/* Never report "normal" for a bar that is visibly nearly full. */
function severityFor(percent: number): UsageSeverity {
  if (percent >= 90) return 'critical';
  if (percent >= 75) return 'warning';
  return 'normal';
}

/** Turns a /api/oauth/usage body, keyed by window name, into limit bars. */
export function parseUsageResponse(body: any, fetchedAt: number): UsageReading {
  if (!body) return EMPTY;
  const limits: UsageLimit[] = [];
  for (const window of USAGE_WINDOWS) {
    const raw = body[window.key];
    const percent = Number(raw?.utilization);
    if (raw == null || !Number.isFinite(percent)) continue;
    const rounded = clampPercent(percent);
    if (!window.always && rounded === 0) continue; // a plan without this cap reads as a flat zero
    limits.push({
      kind: window.kind,
      label: window.label,
      percent: rounded,
      severity: severityFor(rounded),
      resetsAt: Date.parse(raw?.resets_at || '') || 0,
      active: rounded > 0,
    });
  }
  if (!limits.length) return EMPTY;
  return { limits, fetchedAt };
}
