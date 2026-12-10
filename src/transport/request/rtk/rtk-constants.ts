/** Explicit operator-selected compression strengths, shared with settings validation. */
export const RTK_LEVELS = ["lite", "full", "ultra"] as const;
export type RtkLevel = (typeof RTK_LEVELS)[number];

export const RTK_RAW_CAP = 10 * 1024 * 1024;
/** Aggregate text inspected per request, not per tool result. */
export const RTK_REQUEST_CHAR_BUDGET = 2 * 1024 * 1024;
export const RTK_DETECT_WINDOW = 1024;
export const RTK_MAX_LINES = 50_000;

interface RtkProfile {
  readonly minSize: number;
  readonly genericFallback: boolean;
  readonly secondPass: boolean;
}
const RTK_PROFILES: Readonly<Record<RtkLevel, RtkProfile>> = {
  lite: { minSize: 800, genericFallback: false, secondPass: false },
  full: { minSize: 500, genericFallback: true, secondPass: false },
  ultra: { minSize: 200, genericFallback: true, secondPass: true },
};

/** Stored legacy/invalid strengths cannot accidentally opt into ultra. */
export function rtkLevel(value: unknown): RtkLevel {
  return value === "lite" || value === "ultra" ? value : "full";
}

export function rtkProfile(level: unknown): RtkProfile {
  return RTK_PROFILES[rtkLevel(level)];
}
