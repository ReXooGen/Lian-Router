import { RTK_DETECT_WINDOW, RTK_MAX_LINES } from "./rtk-constants";

type RtkFilter = (lines: readonly string[]) => string;

/** Preserve diff headers and hunk coordinates; bound each hunk's body. */
const gitDiffFilter: RtkFilter = (lines) => {
  const out: string[] = [];
  let inHunk = false;
  let shown = 0;
  let skipped = 0;
  const flush = () => {
    if (skipped) out.push(`... (${skipped} hunk lines omitted)`);
    skipped = 0;
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ") || line.startsWith("@@")) {
      flush();
      inHunk = line.startsWith("@@");
      shown = 0;
      out.push(line);
    } else if (!inHunk || shown++ < 100) out.push(line);
    else skipped++;
  }
  flush();
  return out.join("\n");
};

/** Keep original file:line spellings, ordering and non-match diagnostics. */
const grepFilter: RtkFilter = (lines) => {
  const counts = new Map<string, number>();
  const out: string[] = [];
  let skipped = 0;
  for (const line of lines) {
    const match = /^(.*?):\d+:/.exec(line);
    if (!match) { out.push(line); continue; }
    const file = match[1]!;
    const count = (counts.get(file) ?? 0) + 1;
    counts.set(file, count);
    if (count <= 10) out.push(line);
    else skipped++;
  }
  if (skipped) out.push(`... (${skipped} additional matches omitted)`);
  return out.join("\n");
};

const findFilter: RtkFilter = (lines) => {
  const counts = new Map<string, number>();
  const out: string[] = [];
  let skipped = 0;
  for (const line of lines) {
    const end = Math.max(line.lastIndexOf("/"), line.lastIndexOf("\\"));
    const dir = end < 0 ? "." : line.slice(0, end);
    const count = (counts.get(dir) ?? 0) + 1;
    counts.set(dir, count);
    if (counts.size <= 20 && count <= 10) out.push(line);
    else skipped++;
  }
  if (skipped) out.push(`... (${skipped} paths omitted)`);
  return out.join("\n");
};

const lsFilter: RtkFilter = (lines) => lines.map((line) => {
  // Preserve the full name, including spaces and symlink targets; remove only metadata.
  const match = /^([-dlbcps][rwxstST-]{9})\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\w{3}\s+\d{1,2}\s+[\d:]+\s+(.+)$/.exec(line);
  return match ? `${match[3]}${match[1]!.startsWith("d") ? "/" : ""}  ${match[2]}B` : line;
}).join("\n");

/** Consecutive duplicate lines only: do not reorder or normalize distinct output. */
export const dedupLogFilter: RtkFilter = (lines) => {
  const out: string[] = [];
  let previous: string | undefined;
  let duplicates = 0;
  const flush = () => {
    if (duplicates) out.push(`... (${duplicates} duplicate lines)`);
    duplicates = 0;
  };
  for (const line of lines) {
    if (line === previous) { duplicates++; continue; }
    flush();
    out.push(line);
    previous = line;
  }
  flush();
  return out.join("\n");
};

export const smartTruncateFilter: RtkFilter = (lines) => {
  if (lines.length < 250) return lines.join("\n");
  return [...lines.slice(0, 120), `... (${lines.length - 180} lines omitted)`, ...lines.slice(-60)].join("\n");
};

const isPathLike = (line: string) => /^(?:\.{0,2}[\\/]|[A-Za-z]:[\\/])/.test(line) || (!line.includes(":") && line.includes("/"));

/** Classification examines only a small prefix; unknown formats stay intact in lite. */
function autoDetectFilter(text: string, genericFallback: boolean): RtkFilter | null {
  const head = text.slice(0, RTK_DETECT_WINDOW);
  if (/^diff --git |^@@ /m.test(head)) return gitDiffFilter;
  const sample = head.split("\n").filter((line) => line.trim());
  if (sample.slice(0, 5).some((line) => /^(?:[A-Za-z]:)?[^:\n]+:\d+:/.test(line))) return grepFilter;
  if (/[├└]──|│  /.test(head)) return smartTruncateFilter;
  if (/^[-dlbcps][rwxstST-]{9}\s/m.test(head)) return lsFilter;
  if (sample.length >= 3 && sample.every(isPathLike)) return findFilter;
  if (/^[*|/\\ ]*commit [0-9a-f]{7,40}$|^On branch |^[ MADRCU?!][ MADRCU?!] /m.test(head)) return smartTruncateFilter;
  if (sample.length >= 5 && sample.every((line) => /^\s*\d+\|/.test(line))) return smartTruncateFilter;
  return genericFallback ? dedupLogFilter : null;
}

/** Reject empty/growing output. Filter failures leave the original tool output intact. */
function safeApplyFilter(filter: RtkFilter, lines: readonly string[], original: string): string {
  try {
    const next = filter(lines);
    return next.length > 0 && next.length < original.length ? next : original;
  } catch {
    return original;
  }
}

/** Character budget is owned by the caller; cap line allocations independently. */
export function filterToolText(text: string, genericFallback: boolean, secondPass: boolean): string {
  const filter = autoDetectFilter(text, genericFallback);
  if (!filter) return text;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 && ++count > RTK_MAX_LINES) return text;
  }
  const lines = text.split("\n");
  let next = safeApplyFilter(filter, lines, text);
  // Generic fallback must reach truncation even when unique lines do not deduplicate.
  if (filter === dedupLogFilter || secondPass) {
    if (secondPass && filter !== dedupLogFilter) next = safeApplyFilter(dedupLogFilter, next === text ? lines : next.split("\n"), next);
    next = safeApplyFilter(smartTruncateFilter, next === text ? lines : next.split("\n"), next);
  }
  return next;
}
