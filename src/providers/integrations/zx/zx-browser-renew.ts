/**
 * Server-side Chrome flow for 12ZX's renew endpoints.
 *
 * Both vendor renew calls (`POST /api/user/self/public-quota/renew` and
 * `POST /api/token/:id/renew`) require a Cloudflare Turnstile token minted on
 * `api.12zx.net`. The widget cannot be hosted from the lianrouter console and
 * the token cannot be produced server-side, so the operator drives the
 * vendor's own page in the gateway browser: the operator clicks "renew" in the
 * vendor dialog and completes the verification; this module detects the
 * successful upstream response and closes the flow.
 *
 * The stored 12ZX access token is seeded into the vendor page's
 * `localStorage` inside the isolated browser profile and never leaves the
 * gateway host.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cdp, findLocalBrowser, closeBrowser, delay, freePort, killTree, waitForTarget } from "../xingchi/xingchi-browser-login";
import { ZX_API_ORIGIN } from "./zx-onboarding-config";
import type { ZxBrowserFrame, ZxBrowserInput } from "./zx-browser-login";

export type ZxRenewTarget = "quota" | "token";
export type ZxRenewBrowserStatus = "starting" | "awaiting_renew" | "captured" | "failed" | "cancelled";

export interface ZxRenewBrowserFlow {
  readonly result: Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string }>;
  readonly status: ZxRenewBrowserStatus;
  frame(): Promise<ZxBrowserFrame>;
  input(action: ZxBrowserInput): Promise<void>;
  cancel(): Promise<void>;
}

const RENEW_PAGE_PATHS: Readonly<Record<string, true>> = { "/dashboard": true, "/token": true, "/login": true, "/register": true };
const RENEW_TARGET_PATHS: Readonly<Record<ZxRenewTarget, string>> = { quota: "/dashboard", token: "/token" };
const RENEW_RESPONSE_PATTERN = /\/api\/(?:user\/self\/public-quota\/renew|token\/[^/?#]+\/renew)(?:[?#]|$)/;
const KEYS: Readonly<Record<string, string>> = { Tab: "Tab", Enter: "Enter", Escape: "Escape", Backspace: "Backspace", Delete: "Delete", ArrowUp: "ArrowUp", ArrowDown: "ArrowDown", ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight", Space: "Space" };

async function assertRenewPage(cdp: Cdp, allowed: () => boolean): Promise<{ width: number; height: number }> {
  if (!allowed()) throw new Error("Remote browser interaction disabled");
  const state = await cdp.evaluate("({origin:location.origin,path:location.pathname})") as { origin?: unknown; path?: unknown } | null;
  if (!state || state.origin !== ZX_API_ORIGIN || typeof state.path !== "string" || RENEW_PAGE_PATHS[state.path] !== true) {
    throw new Error("Browser is not on a 12ZX renewal page");
  }
  const metrics = await cdp.call("Page.getLayoutMetrics") as { cssVisualViewport?: { clientWidth?: unknown; clientHeight?: unknown } };
  const width = metrics.cssVisualViewport?.clientWidth, height = metrics.cssVisualViewport?.clientHeight;
  if (typeof width !== "number" || typeof height !== "number" || width < 1 || height < 1 || width > 1920 || height > 1080) throw new Error("Unsupported browser viewport");
  return { width, height };
}

async function waitForDocument(cdp: Cdp, deadline: number): Promise<void> {
  while (Date.now() < deadline) {
    try {
      const state = await cdp.evaluate("document.readyState");
      if (state === "complete" || state === "interactive") return;
    } catch {
      // Navigation tearing down the context; retry until the deadline.
    }
    await delay(200);
  }
}

export function startZxManualBrowserRenew(options: {
  readonly accessToken: string;
  readonly target: ZxRenewTarget;
  readonly browserPath?: string | null;
  readonly remoteInteractionAllowed?: () => boolean;
  readonly timeoutMs?: number;
  readonly onStatus?: (status: ZxRenewBrowserStatus) => void;
  /** Fallback confirmation when the CDP response body cannot be read. */
  readonly confirm?: () => Promise<boolean>;
}): ZxRenewBrowserFlow {
  const executable = options.browserPath === undefined ? findLocalBrowser() : options.browserPath;
  const allowed = options.remoteInteractionAllowed ?? (() => false);
  let status: ZxRenewBrowserStatus = "starting", cancelled = false, renewed = false;
  let child: ChildProcess | null = null, cdp: Cdp | null = null, profile = "";
  const report = (next: ZxRenewBrowserStatus) => { status = next; options.onStatus?.(next); };

  const result = (async (): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string }> => {
    if (!executable) { report("failed"); return { ok: false, code: "browser_unavailable" }; }
    try {
      profile = await mkdtemp(join(tmpdir(), "zx-renew-"));
      const port = await freePort();
      child = spawn(executable, [
        "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
        "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-dev-shm-usage",
        "--disable-features=Translate", "--disable-blink-features=AutomationControlled",
        "--enable-unsafe-swiftshader", "--no-sandbox", "--window-size=1280,960", "about:blank",
      ], { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" });
      const target = await waitForTarget(port, Date.now() + 20_000);
      if (!target) { report("failed"); return { ok: false, code: "browser_error" }; }
      cdp = await Cdp.connect(target);
      await cdp.call("Runtime.enable"); await cdp.call("Page.enable"); await cdp.call("Network.enable");
      cdp.on("Network.responseReceived", (params) => {
        const response = params["response"] as { url?: unknown; status?: unknown } | undefined;
        const requestId = typeof params["requestId"] === "string" ? params["requestId"] : null;
        if (!response || typeof response.url !== "string" || requestId === null) return;
        if (!RENEW_RESPONSE_PATTERN.test(response.url)) return;
        if (typeof response.status !== "number" || response.status < 200 || response.status >= 300) return;
        const connection = cdp;
        if (!connection) return;
        void (async () => {
          await delay(250);
          let success = false;
          try {
            const body = await connection.call("Network.getResponseBody", { requestId }) as { body?: unknown; base64Encoded?: unknown };
            if (typeof body.body === "string") {
              const text = body.base64Encoded === true ? Buffer.from(body.body, "base64").toString("utf8") : body.body;
              const parsed = JSON.parse(text) as { success?: unknown };
              success = parsed.success === true;
            }
          } catch { success = false; }
          if (!success && options.confirm) {
            try { success = await options.confirm(); } catch { success = false; }
          }
          if (success) renewed = true;
        })();
      });
      await cdp.call("Page.navigate", { url: `${ZX_API_ORIGIN}/login` });
      await waitForDocument(cdp, Date.now() + 15_000);
      await cdp.evaluate(`localStorage.setItem('access_token', ${JSON.stringify(options.accessToken)})`);
      await cdp.call("Page.navigate", { url: `${ZX_API_ORIGIN}${RENEW_TARGET_PATHS[options.target]}` });
      await waitForDocument(cdp, Date.now() + 15_000);
      report("awaiting_renew");
      const end = Date.now() + Math.min(Math.max(options.timeoutMs ?? 15 * 60_000, 1000), 15 * 60_000);
      while (!cancelled && Date.now() < end && !renewed) await delay(300);
      if (renewed) { report("captured"); return { ok: true }; }
      report(cancelled ? "cancelled" : "failed");
      return { ok: false, code: cancelled ? "cancelled" : "timeout" };
    } catch {
      report(cancelled ? "cancelled" : "failed");
      return { ok: false, code: cancelled ? "cancelled" : "browser_error" };
    } finally {
      if (profile) await closeBrowser(cdp, child, profile, null);
      cdp?.close(); cdp = null; child = null;
    }
  })();

  return {
    result,
    get status() { return status; },
    async frame() {
      if (!cdp) throw new Error("Browser is not ready");
      const viewport = await assertRenewPage(cdp, allowed);
      const shot = await cdp.call("Page.captureScreenshot", { format: "jpeg", quality: 45, fromSurface: true, captureBeyondViewport: false }) as { data?: unknown };
      if (typeof shot.data !== "string" || shot.data.length > 700_000) throw new Error("Browser frame unavailable");
      await assertRenewPage(cdp, allowed);
      return { imageBase64: shot.data, width: viewport.width, height: viewport.height };
    },
    async input(action) {
      if (!cdp) throw new Error("Browser is not ready");
      const view = await assertRenewPage(cdp, allowed);
      if (action.type === "click") {
        if (!Number.isInteger(action.x) || !Number.isInteger(action.y) || action.x < 0 || action.y < 0 || action.x >= view.width || action.y >= view.height) throw new Error("Click outside viewport");
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await cdp.call("Input.dispatchMouseEvent", { type, x: action.x, y: action.y, button: "left", clickCount: 1 });
      } else if (action.type === "text") {
        if (!action.text || action.text.length > 1024) throw new Error("Invalid text input");
        await cdp.call("Input.insertText", { text: action.text });
      } else {
        const code = KEYS[action.key]; if (!code) throw new Error("Unsupported key");
        const key = action.key === "Space" ? " " : action.key;
        await cdp.call("Input.dispatchKeyEvent", { type: "keyDown", key, code }); await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", key, code });
      }
      await assertRenewPage(cdp, allowed);
    },
    async cancel() { cancelled = true; if (child) killTree(child); await result; },
  };
}
