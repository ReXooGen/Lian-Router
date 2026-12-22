/**
 * Remote view for the Xingchi browser flow.
 *
 * The browser runs on the gateway host (Chrome on Xvfb). This component only
 * fetches JPEG frames and forwards the operator's clicks, keys, and typed text
 * through the authenticated console API. It never receives a CDP URL, a vendor
 * token, or a saved session; nothing here is cached in React Query, storage, or
 * logs. CAPTCHA solving stays a human action in the forwarded input.
 */
import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { Inline } from "../../components/ui/inline";
import { Input } from "../../components/ui/input";
import { consoleRequest, type ApiErrorShape } from "../../lib/api";
import { getErrorMessage } from "../../lib/helpers";
import type {
  XingchiKeyCreationCapability,
  XingchiRemoteBrowserFrame,
  XingchiRemoteBrowserInput,
} from "../../../../src/console/quota/xingchi-key-creation-contracts";

export const REMOTE_BROWSER_POLL_MS = 1_500;
export const REMOTE_TEXT_MAX = 1_024;

/** Keys forwarded as hardware keys; arbitrary keys are never accepted. */
export const REMOTE_KEYS: ReadonlyArray<{ readonly label: string; readonly key: string }> = [
  { label: "Tab", key: "Tab" },
  { label: "Enter", key: "Enter" },
  { label: "Esc", key: "Escape" },
  { label: "Backspace", key: "Backspace" },
  { label: "Delete", key: "Delete" },
  { label: "↑", key: "ArrowUp" },
  { label: "↓", key: "ArrowDown" },
  { label: "←", key: "ArrowLeft" },
  { label: "→", key: "ArrowRight" },
  { label: "Space", key: "Space" },
];

const ALLOWED_KEYS = new Set(REMOTE_KEYS.map((entry) => entry.key));

export function xingchiBrowserVisible(
  capability: Pick<XingchiKeyCreationCapability, "browserAvailable" | "localOnly" | "remoteBrowserEnabled"> | undefined,
): boolean {
  return capability?.browserAvailable === true
    && (capability.localOnly === true || capability.remoteBrowserEnabled === true);
}

export function xingchiBrowserTitle(remote: boolean): string {
  return remote
    ? "Sign in to Xingchi in the browser running on this server"
    : "Open a visible Chrome window and sign in to Xingchi";
}

/**
 * Maps a click in the displayed image to the frame's source viewport.
 *
 * Both axes are clamped so a click on the border cannot address a coordinate
 * outside the vendor page. A zero-sized box returns null instead of dividing by
 * zero.
 */
export function mapFrameClick(
  clientX: number,
  clientY: number,
  rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
  frame: { readonly width: number; readonly height: number },
): { readonly x: number; readonly y: number } | null {
  if (rect.width <= 0 || rect.height <= 0 || frame.width <= 0 || frame.height <= 0) return null;
  const x = Math.floor(((clientX - rect.left) / rect.width) * frame.width);
  const y = Math.floor(((clientY - rect.top) / rect.height) * frame.height);
  return {
    x: Math.max(0, Math.min(frame.width - 1, x)),
    y: Math.max(0, Math.min(frame.height - 1, y)),
  };
}

/** Normalizes a keyboard event into the narrow wire key union. */
export function keyInputForEvent(key: string): XingchiRemoteBrowserInput | null {
  const normalized = key === " " || key === "Spacebar" ? "Space" : key;
  if (!ALLOWED_KEYS.has(normalized)) return null;
  return { type: "key", key: normalized };
}

export function textInputForValue(value: string): XingchiRemoteBrowserInput | null {
  if (value.length === 0) return null;
  return { type: "text", text: value.slice(0, REMOTE_TEXT_MAX) };
}

function framePath(flowId: string, flowBase: string): string {
  return `/quota/${flowBase}/${encodeURIComponent(flowId)}/browser/frame`;
}

function inputPath(flowId: string, flowBase: string): string {
  return `/quota/${flowBase}/${encodeURIComponent(flowId)}/browser/input`;
}

export function XingchiRemoteBrowser({
  flowId,
  active,
  flowBase = "xingchi-key-creation-flows",
}: {
  readonly flowId: string;
  readonly active: boolean;
  readonly flowBase?: string;
}): ReactNode {
  const [frame, setFrame] = useState<XingchiRemoteBrowserFrame | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const pendingRef = useRef(false);

  useEffect(() => {
    setFrame(null);
    setText("");
    setActionError(null);
    if (!active) {
      setError(null);
      return;
    }

    let stopped = false;
    let timer: number | undefined;
    let controller: AbortController | undefined;

    const run = async (): Promise<void> => {
      controller = new AbortController();
      try {
        const next = await consoleRequest<XingchiRemoteBrowserFrame>(framePath(flowId, flowBase), {
          signal: controller.signal,
          cache: "no-store",
        });
        if (stopped) return;
        setFrame(next);
        setError(null);
      } catch (failure) {
        if (stopped || controller.signal.aborted) return;
        // Stop here: an auth/flow error must not be hammered every 1.5 s. The
        // operator gets an explicit Retry instead of a request loop.
        stopped = true;
        setError(getErrorMessage(failure as ApiErrorShape, "Could not read the remote browser frame."));
        return;
      }
      if (!stopped && !document.hidden) {
        timer = window.setTimeout(() => void run(), REMOTE_BROWSER_POLL_MS);
      }
    };

    const onVisibility = (): void => {
      if (document.hidden) {
        controller?.abort();
        window.clearTimeout(timer);
        timer = undefined;
        return;
      }
      if (!stopped && timer === undefined) void run();
    };

    document.addEventListener("visibilitychange", onVisibility);
    if (!document.hidden) void run();

    return () => {
      stopped = true;
      controller?.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, flowBase, flowId, retry]);

  const send = async (input: XingchiRemoteBrowserInput): Promise<void> => {
    if (!active || pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setActionError(null);
    try {
      await consoleRequest<{ readonly ok: true }>(inputPath(flowId, flowBase), {
        method: "POST",
        body: JSON.stringify(input),
      });
    } catch (failure) {
      setActionError(getErrorMessage(failure as ApiErrorShape, "The action could not be sent to the browser."));
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };

  const sendText = (): void => {
    const value = text;
    setText("");
    const payload = textInputForValue(value);
    if (payload !== null) void send(payload);
  };

  const onFrameClick = (event: MouseEvent<HTMLImageElement>): void => {
    if (pending || frame === null) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const point = mapFrameClick(event.clientX, event.clientY, rect, frame);
    if (point !== null) void send({ type: "click", ...point });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLImageElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey || pending) return;
    const payload = keyInputForEvent(event.key);
    if (payload === null) return;
    event.preventDefault();
    void send(payload);
  };

  const disabled = pending || !active;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "8px", maxWidth: "100%" }}>
      <div
        role="note"
        style={{
          fontSize: "11.5px",
          lineHeight: 1.45,
          color: "var(--text-secondary)",
          border: "1px solid var(--inner-border)",
          background: "var(--surface-2)",
          borderRadius: "8px",
          padding: "7px 9px",
        }}
      >
        Browser runs on the VPS. Clicks and typing here control that browser.
        Complete the vendor sign-in and CAPTCHA yourself; this page only forwards
        your actions. Nothing from the vendor session is stored in this tab.
      </div>

      <div style={{ borderRadius: "10px", border: "1px solid var(--inner-border)", overflow: "hidden", background: "#0b0b0c" }}>
        {frame !== null ? (
          <img
            src={`data:image/jpeg;base64,${frame.imageBase64}`}
            alt="Remote Xingchi browser frame"
            width={frame.width}
            height={frame.height}
            tabIndex={0}
            draggable={false}
            onClick={onFrameClick}
            onKeyDown={onKeyDown}
            aria-label="Remote browser view. Click to interact; Tab, Enter, arrows, Backspace, Delete, Escape, and Space are forwarded."
            style={{
              display: "block",
              width: "100%",
              maxWidth: "100%",
              height: "auto",
              cursor: disabled ? "progress" : "crosshair",
              outline: "none",
              userSelect: "none",
            }}
          />
        ) : (
          <div
            role="status"
            aria-live="polite"
            style={{ minHeight: "120px", display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", padding: "16px" }}
          >
            {error === null ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : null}
            <span style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
              {error ?? "Waiting for the server browser frame…"}
            </span>
          </div>
        )}
      </div>

      {error !== null ? (
        <div role="alert" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
          <span style={{ fontSize: "11.5px", color: "var(--text-secondary)" }}>
            The view stopped. {error}
          </span>
          <Button variant="secondary" size="sm" onClick={() => setRetry((value) => value + 1)}>
            Retry
          </Button>
        </div>
      ) : null}

      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px" }} aria-label="Keys to send to the browser">
        {REMOTE_KEYS.map((entry) => (
          <Button
            key={entry.key}
            variant="secondary"
            size="sm"
            disabled={disabled}
            onClick={() => void send({ type: "key", key: entry.key })}
            title={`Send ${entry.label} to the browser`}
          >
            {entry.label}
          </Button>
        ))}
      </div>

      <Input
        id={`xingchi-remote-text-${flowId}`}
        label="Text to enter in browser"
        hint="click the vendor field first"
        type="password"
        autoComplete="off"
        spellCheck={false}
        maxLength={REMOTE_TEXT_MAX}
        value={text}
        disabled={disabled}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            sendText();
          }
        }}
      />
      <Inline gap="8px" style={{ justifyContent: "flex-end", flexWrap: "wrap" }}>
        <span style={{ fontSize: "11px", color: "var(--text-tertiary)", marginRight: "auto" }}>
          Sent once to the remote browser and cleared here immediately.
        </span>
        <Button variant="primary" size="sm" disabled={disabled || text.length === 0} onClick={sendText}>
          {pending ? "Sending…" : "Send"}
        </Button>
      </Inline>

      {actionError !== null ? (
        <p role="alert" style={{ margin: 0, fontSize: "11.5px", color: "var(--red)" }}>
          {actionError}
        </p>
      ) : null}

      {frame !== null ? (
        <span style={{ fontSize: "10.5px", color: "var(--text-tertiary)" }}>
          {frame.width} × {frame.height} live view · updates at most every 1.5 s
        </span>
      ) : null}
    </div>
  );
}
