import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cdp, findLocalBrowser, closeBrowser, delay, freePort, killTree, waitForTarget } from "../xingchi/xingchi-browser-login";
import { ZX_API_ORIGIN } from "./zx-onboarding-config";

export interface ZxBrowserSession { readonly accessToken: string; readonly webCookie: string | null; }
export interface ZxBrowserFrame { readonly imageBase64: string; readonly width: number; readonly height: number; }
export type ZxBrowserInput = { readonly type: "click"; readonly x: number; readonly y: number } | { readonly type: "text"; readonly text: string } | { readonly type: "key"; readonly key: string };
export type ZxBrowserStatus = "starting" | "awaiting_login" | "captured" | "failed" | "cancelled";
export interface ZxManualBrowserFlow {
  readonly result: Promise<{ readonly ok: true; readonly session: ZxBrowserSession } | { readonly ok: false; readonly code: string }>;
  readonly status: ZxBrowserStatus;
  frame(): Promise<ZxBrowserFrame>;
  input(action: ZxBrowserInput): Promise<void>;
  cancel(): Promise<void>;
}
const LOGIN_URL = `${ZX_API_ORIGIN}/login`;
const REGISTER_URL = `${ZX_API_ORIGIN}/register`;
export type ZxBrowserEntry = "login" | "register";
const AUTH_ORIGINS: Readonly<Record<string, true>> = { "https://api.12zx.net": true, "https://www.12zx.net": true, "https://accounts.google.com": true, "https://www.google.com": true };
const AUTH_PATHS: Readonly<Record<string, true>> = { "/login": true, "/register": true, "/auth": true, "/oauth/authorize": true };
const KEYS: Readonly<Record<string, string>> = { Tab: "Tab", Enter: "Enter", Escape: "Escape", Backspace: "Backspace", Delete: "Delete", ArrowUp: "ArrowUp", ArrowDown: "ArrowDown", ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight", Space: "Space" };

function captured(raw: unknown): ZxBrowserSession | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as { origin?: unknown; token?: unknown; cookie?: unknown };
    if (parsed.origin !== ZX_API_ORIGIN || typeof parsed.token !== "string" || parsed.token.trim().length < 8) return null;
    return { accessToken: parsed.token.trim(), webCookie: typeof parsed.cookie === "string" ? parsed.cookie : null };
  } catch { return null; }
}

function approvedAuthPage(origin: string, path: string): boolean {
  if (origin === ZX_API_ORIGIN || origin === "https://www.12zx.net") return AUTH_PATHS[path] === true;
  if (origin === "https://accounts.google.com") return path === "/" || path === "/ServiceLogin" || path.startsWith("/v3/signin/");
  if (origin === "https://www.google.com") return path.startsWith("/recaptcha/");
  return false;
}

async function assertPage(cdp: Cdp, allowed: () => boolean): Promise<{ width: number; height: number }> {
  if (!allowed()) throw new Error("Remote browser interaction disabled");
  const state = await cdp.evaluate("({origin:location.origin,path:location.pathname,token:!!localStorage.getItem('access_token')})") as { origin?: unknown; path?: unknown; token?: unknown } | null;
  if (!state || typeof state.origin !== "string" || AUTH_ORIGINS[state.origin] !== true || typeof state.path !== "string" || !approvedAuthPage(state.origin, state.path) || (state.origin === ZX_API_ORIGIN && state.token !== false)) throw new Error("Browser is not on a 12ZX authentication page");
  const metrics = await cdp.call("Page.getLayoutMetrics") as { cssVisualViewport?: { clientWidth?: unknown; clientHeight?: unknown } };
  const width = metrics.cssVisualViewport?.clientWidth, height = metrics.cssVisualViewport?.clientHeight;
  if (typeof width !== "number" || typeof height !== "number" || width < 1 || height < 1 || width > 1920 || height > 1080) throw new Error("Unsupported browser viewport");
  return { width, height };
}

export function startZxManualBrowserLogin(options: { readonly browserPath?: string | null; readonly entry?: ZxBrowserEntry; readonly remoteInteractionAllowed?: () => boolean; readonly timeoutMs?: number; readonly onStatus?: (status: ZxBrowserStatus) => void } = {}): ZxManualBrowserFlow {
  const executable = options.browserPath === undefined ? findLocalBrowser() : options.browserPath;
  const entry: ZxBrowserEntry = options.entry === "register" ? "register" : "login";
  const startUrl = entry === "register" ? REGISTER_URL : LOGIN_URL;
  const allowed = options.remoteInteractionAllowed ?? (() => false);
  let status: ZxBrowserStatus = "starting", cancelled = false;
  let child: ChildProcess | null = null, cdp: Cdp | null = null, profile = "";
  const report = (next: ZxBrowserStatus) => { status = next; options.onStatus?.(next); };
  const result = (async (): Promise<ZxManualBrowserFlow["result"] extends Promise<infer T> ? T : never> => {
    if (!executable) { report("failed"); return { ok: false, code: "browser_unavailable" }; }
    try {
      profile = await mkdtemp(join(tmpdir(), "zx-login-"));
      const port = await freePort();
      child = spawn(executable, ["--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--new-window", `--app=${startUrl}`], { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" });
      const target = await waitForTarget(port, Date.now() + 20_000);
      if (!target) { report("failed"); return { ok: false, code: "browser_error" }; }
      cdp = await Cdp.connect(target);
      await cdp.call("Runtime.enable"); await cdp.call("Page.enable"); await cdp.call("Network.enable");
      await cdp.call("Page.navigate", { url: startUrl });
      report("awaiting_login");
      const end = Date.now() + Math.min(Math.max(options.timeoutMs ?? 15 * 60_000, 1000), 15 * 60_000);
      let failures = 0;
      while (!cancelled && Date.now() < end) {
        try {
          const raw = await cdp.evaluate(`(() => { try { if(location.origin !== ${JSON.stringify(ZX_API_ORIGIN)}) return null; return JSON.stringify({origin:location.origin,token:localStorage.getItem('access_token')}); } catch { return null; } })()`);
          let session = captured(raw);
          if (session) {
            const cookieRows = await cdp.call("Network.getAllCookies") as { cookies?: readonly { name?: unknown; value?: unknown; domain?: unknown }[] };
            const webCookie = cookieRows.cookies?.find(cookie => cookie.name === "__Secure-next-auth.session-token" && typeof cookie.value === "string" && typeof cookie.domain === "string" && cookie.domain.includes("12zx.net"))?.value;
            report("captured");
            return { ok: true, session: { ...session, webCookie: typeof webCookie === "string" ? webCookie : null } };
          }
          failures = 0;
        } catch { if (++failures >= 3) break; }
        await delay(750);
      }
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
      const viewport = await assertPage(cdp, allowed);
      const shot = await cdp.call("Page.captureScreenshot", { format: "jpeg", quality: 45, fromSurface: true, captureBeyondViewport: false }) as { data?: unknown };
      if (typeof shot.data !== "string" || shot.data.length > 700_000) throw new Error("Browser frame unavailable");
      await assertPage(cdp, allowed);
      return { imageBase64: shot.data, width: viewport.width, height: viewport.height };
    },
    async input(action) {
      if (!cdp) throw new Error("Browser is not ready");
      const view = await assertPage(cdp, allowed);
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
      await assertPage(cdp, allowed);
    },
    async cancel() { cancelled = true; if (child) killTree(child); await result; },
  };
}
