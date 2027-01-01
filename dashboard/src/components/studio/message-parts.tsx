import { useState } from "react";
import type { ReactNode } from "react";
import { Bot, Brain, Check, ChevronDown, Copy, User, Wrench } from "lucide-react";
import type { StudioMessage } from "../../lib/contracts";
import { formatStudioMs } from "../../lib/studio-stream";
import { formatTokens as formatTokenCount } from "../../lib/format";
import { toast } from "../../lib/toast";
import { useClipboard } from "../../lib/use-clipboard";

function formatTokens(usage: StudioMessage["usage"]): string | null {
  if (!usage) return null;
  const parts: string[] = [];
  if (usage.input !== undefined) parts.push(`in ${formatTokenCount(usage.input)}`);
  if (usage.output !== undefined) parts.push(`out ${formatTokenCount(usage.output)}`);
  if (usage.reasoning !== undefined) parts.push(`think ${formatTokenCount(usage.reasoning)}`);
  if (usage.cached !== undefined) parts.push(`cached ${formatTokenCount(usage.cached)}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function Thinking({
  reasoning,
  streaming,
  reasoningMs,
}: {
  reasoning: string;
  streaming: boolean;
  reasoningMs?: number | undefined;
}): ReactNode {
  const [userOverride, setUserOverride] = useState<boolean | null>(null);
  const open = userOverride ?? streaming;
  const durationLabel = formatReasoningDuration(reasoningMs, streaming);

  if (!reasoning && !streaming) return null;

  return (
    <div style={{ marginBottom: "10px" }} aria-live={streaming ? "polite" : undefined}>
      <button
        type="button"
        onClick={() => setUserOverride(!open)}
        aria-expanded={open}
        title={open ? "Collapse model thinking" : "Expand model thinking"}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "6px",
          border: open
            ? "1px solid color-mix(in srgb, var(--accent) 35%, transparent)"
            : "1px solid var(--inner-border)",
          borderRadius: "9999px",
          background: open ? "var(--accent-soft)" : "var(--surface-muted)",
          color: streaming ? "var(--accent)" : "var(--text-secondary)",
          fontSize: "11px",
          fontWeight: 600,
          padding: "4px 11px",
          cursor: "pointer",
          transition: "background 0.15s ease, border-color 0.15s ease",
        }}
      >
        <Brain size={12} style={streaming ? { animation: "pulse 1.6s ease-in-out infinite" } : undefined} />
        <span>{streaming ? durationLabel ?? "Thinking…" : durationLabel ?? "Thinking"}</span>
        <ChevronDown
          size={11}
          style={{
            transform: open ? "rotate(180deg)" : "rotate(0deg)",
            transition: "transform 0.15s ease",
          }}
        />
      </button>
      {open ? (
        <div
          style={{
            marginTop: "7px",
            padding: "10px 14px",
            background: "var(--surface-muted)",
            borderLeft: "2px solid color-mix(in srgb, var(--accent) 45%, transparent)",
            borderRadius: "4px 12px 12px 4px",
            color: "var(--text-secondary)",
            fontSize: "12px",
            lineHeight: 1.65,
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            maxHeight: "420px",
            overflowY: "auto",
            fontFamily: "inherit",
          }}
        >
          {reasoning || (streaming ? "Waiting for reasoning tokens…" : "")}
          {streaming ? <span className="mlab-live-dot" style={{ display: "inline-block", marginLeft: "6px" }} /> : null}
        </div>
      ) : null}
    </div>
  );
}

function formatReasoningDuration(ms: number | undefined, streaming: boolean): string | null {
  if (streaming) return ms !== undefined && ms >= 1000 ? `Thinking (${(ms / 1000).toFixed(1)}s)` : null;
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return null;
  const sec = ms / 1000;
  if (sec < 60) return `Thought for ${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `Thought for ${m}m ${s}s`;
}

export function ToolChips({ message }: { message: StudioMessage }): ReactNode {
  const [open, setOpen] = useState(false);
  const calls = message.toolRounds?.flatMap((round) => round.toolCalls) ?? [];
  if (calls.length === 0) return null;
  return (
    <div style={{ marginBottom: "8px" }}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "6px",
          border: "1px solid var(--inner-border)",
          borderRadius: "9999px",
          background: "var(--surface-muted)",
          color: "var(--text-secondary)",
          fontFamily: "var(--font-mono)",
          fontSize: "10px",
          fontWeight: 600,
          padding: "3px 10px",
          cursor: "pointer",
        }}
      >
        <Wrench size={11} /> {calls.length} tool call{calls.length === 1 ? "" : "s"}
        <ChevronDown size={11} style={{ transform: open ? "rotate(180deg)" : undefined }} />
      </button>
      {open ? (
        <div style={{ marginTop: "6px", display: "flex", flexDirection: "column", gap: "6px" }}>
          {calls.map((call, index) => (
            <div
              key={`${call.name}-${index}`}
              style={{
                border: "1px solid var(--inner-border)",
                borderRadius: "8px",
                background: "var(--code-surface)",
                padding: "8px 10px",
                fontFamily: "var(--font-mono)",
                fontSize: "11px",
              }}
            >
              <div style={{ fontWeight: 700, color: "var(--text-primary)" }}>{call.name}</div>
              <div style={{ color: "var(--text-secondary)", wordBreak: "break-all" }}>
                → {call.args}
              </div>
              <div style={{ color: "var(--status-success)", wordBreak: "break-all" }}>
                ← {call.result}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function MessageMeta({ message }: { message: StudioMessage }): ReactNode {
  const tokens = formatTokens(message.usage);
  if (!tokens && message.ttfbMs === undefined && message.completionMs === undefined) return null;
  const times = [
    message.ttfbMs === undefined ? null : `ttfb ${formatStudioMs(message.ttfbMs)}`,
    message.completionMs === undefined ? null : `total ${formatStudioMs(message.completionMs)}`,
  ].filter((part): part is string => part !== null);
  const detail = [...(tokens ? [tokens] : []), ...times].join(" · ");
  return (
    <div
      title={detail}
      style={{
        marginTop: "6px",
        fontFamily: "var(--font-mono)",
        fontSize: "10px",
        color: "var(--text-tertiary)",
      }}
    >
      {detail}
    </div>
  );
}

export function Avatar({ kind }: { kind: "user" | "assistant" }): ReactNode {
  const Icon = kind === "user" ? User : Bot;
  return (
    <span
      aria-hidden="true"
      style={{
        display: "inline-grid",
        placeItems: "center",
        width: "26px",
        height: "26px",
        borderRadius: "9999px",
        flexShrink: 0,
        background: kind === "user" ? "var(--accent-soft)" : "var(--surface-muted)",
        color: kind === "user" ? "var(--accent)" : "var(--text-secondary)",
        border: "1px solid var(--inner-border)",
      }}
    >
      <Icon size={13} />
    </span>
  );
}

export function CopyButton({ text }: { text: string }): ReactNode {
  const { copied, copy } = useClipboard();
  return (
    <button
      type="button"
      aria-label="Copy message"
      onClick={() => {
        void copy(text).then((ok) => {
          if (!ok) toast.error("Copy failed");
        });
      }}
      style={{
        background: "transparent",
        border: "none",
        cursor: "pointer",
        color: copied ? "var(--status-success)" : "var(--text-tertiary)",
        padding: "2px",
        display: "inline-flex",
        opacity: copied ? 1 : 0.55,
      }}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}
