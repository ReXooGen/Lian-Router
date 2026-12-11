import type { UpdateStatus } from "./contracts";

/** Names the gateway actually answering, using the bundle label only until its
 * live update status has loaded. */
export function versionLabel(status: UpdateStatus | undefined, fallback: string): string {
  const current = status?.current.trim();
  if (current === undefined || current.length === 0) return fallback;
  // The launcher may report either `2.2.2` or `v2.2.2`; the badge owns the
  // prefix, so a second one would render `vv2.2.2`.
  return current.startsWith("v") ? current : `v${current}`;
}

