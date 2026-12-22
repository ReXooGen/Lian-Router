/**
 * Server-side xingchi login through a locally installed browser.
 *
 * The vendor's `POST /api/v1/auth/login` is gated by Cloudflare Turnstile: an
 * HTTP client that sends no token gets `400 TURNSTILE_VERIFICATION_FAILED`
 * (measured 2026-12-01), and the token can only be minted by the widget running
 * on the dashboard's own origin. So this drives the installed Chrome/Edge over
 * the DevTools Protocol — no Playwright download, nothing a gateway has to
 * carry — fills the form with native setters (Vue's `v-model` ignores a bare
 * `input.value`), clicks the widget's checkbox, waits for the token, submits,
 * then reads `localStorage` (`auth_token`, `refresh_token`) the way the vendor
 * app writes it.
 *
 * **The checkbox needs a display.** Measured on the VPS 2026-12-01: with
 * `--headless=new` the widget renders, accepts the click, and then answers
 * "Verification failed — please try again"; under `Xvfb` the same click
 * answers "Success". A Linux host without `DISPLAY` therefore gets a private
 * `Xvfb` started for it, and the browser runs headed on that display. If
 * `Xvfb` is missing the browser still launches headless so the failure is
 * reported as a Turnstile step rather than a dead dialog.
 *
 * Every step is timeboxed separately — launch 20 s, page load 30 s, Turnstile
 * 60 s, submit 20 s, capture 10 s — and a failure says which step ran out,
 * instead of one opaque 90 s wall.
 *
 * Every path is timeboxed, and every browser is killed in `finally`: a failed
 * attempt must not leave an orphan process behind. On Unix the browser is
 * spawned in its own process group and the whole group is signalled, then
 * `pkill -f <profile>` catches anything that escaped; on Windows it escalates
 * from `taskkill /T` to `/T /F`. `loginWithBrowser` is re-entrancy-guarded so
 * two dialog clicks cannot race the same profile.
 *
 * The password never leaves this function's arguments: it is spliced into a
 * `Runtime.evaluate` expression as a JSON literal, never logged, never stored.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LOGIN_URL = "https://xingchiapi.com/login";
const POLL_INTERVAL_MS = 750;
/** One click per solve attempt; the widget needs a few seconds to answer. */
const CLICK_INTERVAL_MS = 8_000;
const LAUNCH_TIMEOUT_MS = 20_000;
const PAGE_LOAD_TIMEOUT_MS = 30_000;
const TURNSTILE_TIMEOUT_MS = 60_000;
const SUBMIT_TIMEOUT_MS = 20_000;
const CAPTURE_TIMEOUT_MS = 10_000;
const DISPLAY_TIMEOUT_MS = 5_000;
/** Used only when the browser identifies itself as headless. */
const DESKTOP_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * Windows installs that do not need administrator rights land under the user's
 * own profile, not `Program Files`. A fresh machine whose Chrome or Edge was
 * installed per-user is driveable but was reported as "no local browser",
 * which turned the whole login button off. Paths are resolved from the
 * environment at call time rather than hardcoded to one drive letter, because
 * `%LOCALAPPDATA%` is not always on `C:`.
 */
const WINDOWS_BROWSER_TAILS: readonly string[] = [
  "Google/Chrome/Application/chrome.exe",
  "Microsoft/Edge/Application/msedge.exe",
  "BraveSoftware/Brave-Browser/Application/brave.exe",
  "Chromium/Application/chrome.exe",
];

const WINDOWS_BROWSER_ROOTS: readonly string[] = ["LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)"];

const BROWSER_CANDIDATES: readonly string[] = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  // Ubuntu's packaging names the launcher `chromium-browser`; a snap install
  // lands under /snap/bin. Both were missing, which is why a headless server
  // reported "no browser" while Chromium was installed and driveable.
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/usr/bin/microsoft-edge",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

/** Environment-derived Windows candidates, ahead of the fixed drive-letter list. */
function windowsBrowserCandidates(): readonly string[] {
  if (process.platform !== "win32") return [];
  const candidates: string[] = [];
  for (const root of WINDOWS_BROWSER_ROOTS) {
    const base = process.env[root];
    if (typeof base !== "string" || base.length === 0) continue;
    for (const tail of WINDOWS_BROWSER_TAILS) {
      candidates.push(`${base.replace(/\\/g, "/").replace(/\/+$/, "")}/${tail}`);
    }
  }
  return candidates;
}

const XVFB_CANDIDATES: readonly string[] = ["/usr/bin/Xvfb", "/usr/local/bin/Xvfb"];

export type XingchiBrowserErrorCode =
  | "browser_unavailable"
  | "turnstile_failed"
  | "bad_credentials"
  | "timeout";

/** Which stage of the login gave up; the dashboard renders it next to the code. */
export type XingchiLoginStep = "launch" | "page_load" | "turnstile" | "submit" | "capture";

export interface XingchiBrowserLoginSuccess {
  readonly ok: true;
  readonly email: string;
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAt: string;
  readonly bnd: string | null;
}

export interface XingchiBrowserLoginFailure {
  readonly ok: false;
  readonly code: XingchiBrowserErrorCode;
  readonly step: XingchiLoginStep;
  readonly error: string;
}

export type XingchiBrowserLoginResult =
  | XingchiBrowserLoginSuccess
  | XingchiBrowserLoginFailure;

/** The first installed browser this host can drive, or null. */
export function findLocalBrowser(): string | null {
  const candidates = [...windowsBrowserCandidates(), ...BROWSER_CANDIDATES];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

const STEP_CODES: Readonly<Record<XingchiLoginStep, XingchiBrowserErrorCode>> = {
  launch: "timeout",
  page_load: "timeout",
  turnstile: "turnstile_failed",
  submit: "timeout",
  capture: "timeout",
};

/**
 * Typed failure for a step that ran out of time.
 *
 * `error` starts with the step name so a log line is readable on its own, and
 * `step` is carried separately so the dashboard can say which stage failed.
 */
export function stepFailure(step: XingchiLoginStep, detail: string): XingchiBrowserLoginFailure {
  return { ok: false, code: STEP_CODES[step], step, error: `${step}: ${detail}` };
}

export interface BrowserLoginOptions {
  /** Test seam: `null` simulates a host with no browser. */
  readonly browserPath?: string | null;
  /** Observes step transitions; the link route turns these into log lines. */
  readonly onStep?: (step: XingchiLoginStep) => void;
}

export async function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    server.close(() => resolve(port));
  });
  return promise;
}

interface CdpMessage {
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: { readonly message?: string };
}

/** Minimal CDP client: one socket, one outstanding-id map, no event handling. */
export class Cdp {
  private readonly pending = new Map<
    number,
    { readonly resolve: (value: unknown) => void; readonly reject: (error: Error) => void }
  >();
  private nextId = 1;

  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      let parsed: CdpMessage & { readonly method?: string; readonly params?: unknown };
      try {
        parsed = JSON.parse(String(event.data)) as typeof parsed;
      } catch {
        return;
      }
      if (typeof parsed.id !== "number") {
        if (typeof parsed.method === "string") {
          const handlers = this.listeners.get(parsed.method);
          if (handlers !== undefined) {
            const params = (parsed.params ?? {}) as Record<string, unknown>;
            for (const handler of handlers) handler(params);
          }
        }
        return;
      }
      const waiter = this.pending.get(parsed.id);
      if (waiter === undefined) return;
      this.pending.delete(parsed.id);
      if (parsed.error !== undefined) waiter.reject(new Error(parsed.error.message ?? "CDP error"));
      else waiter.resolve(parsed.result);
    });
    socket.addEventListener("close", () => {
      for (const waiter of this.pending.values()) waiter.reject(new Error("CDP socket closed"));
      this.pending.clear();
    });
  }

  static async connect(url: string, timeoutMs = 10_000): Promise<Cdp> {
    const socket = new WebSocket(url);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const timer = setTimeout(() => reject(new Error("CDP connect timeout")), timeoutMs);
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("CDP connect failed"));
    });
    await promise;
    return new Cdp(socket);
  }

  call(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<unknown> {
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`CDP ${method} timeout`));
    }, timeoutMs);
    const waiter = {
      resolve: (value: unknown) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error: Error) => {
        clearTimeout(timer);
        reject(error);
      },
    };
    this.pending.set(id, waiter);
    try {
      this.socket.send(JSON.stringify({ id, method, params }));
    } catch (error) {
      this.pending.delete(id);
      waiter.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return promise;
  }

  async evaluate(expression: string): Promise<unknown> {
    const result = (await this.call("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: unknown } } | undefined;
    return result?.result?.value;
  }

  on(method: string, handler: (params: Record<string, unknown>) => void): void {
    const set = this.listeners.get(method) ?? new Set();
    set.add(handler);
    this.listeners.set(method, set);
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // Already gone.
    }
  }
}

export function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export async function waitForTarget(port: number, deadline: number): Promise<string | null> {
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) {
        const targets = (await response.json()) as Array<Record<string, unknown>>;
        const page = targets.find(
          (target) => target["type"] === "page" && typeof target["webSocketDebuggerUrl"] === "string",
        );
        if (page !== undefined) return page["webSocketDebuggerUrl"] as string;
      }
    } catch {
      // Browser still booting.
    }
    await delay(300);
  }
  return null;
}

/**
 * Reads the pair the vendor app wrote.
 *
 * `location.origin` rides along so a read taken before the SPA finished routing
 * cannot be mistaken for a login that happened on the right page.
 */
const READ_STORAGE_JS = `(function(){
  try {
    return JSON.stringify({
      a: localStorage.getItem('auth_token'),
      r: localStorage.getItem('refresh_token'),
      o: location.origin,
      p: location.pathname,
    });
  } catch (e) {
    return JSON.stringify({ e: String(e) });
  }
})()`;

/** True once the Vue login view has mounted its two inputs. */
const FORM_READY_JS = `(function(){
  return !!(document.querySelector('input[type="email"]') && document.querySelector('input[type="password"]'));
})()`;

/** Length of the Turnstile token the widget writes into its hidden input. */
const TURNSTILE_TOKEN_JS = `(function(){
  const field = document.querySelector('input[name="cf-turnstile-response"]');
  return field ? String(field.value || '').length : 0;
})()`;

/**
 * Geometry of the rendered widget, in viewport CSS pixels.
 *
 * Turnstile renders into a closed shadow root, so the checkbox cannot be
 * reached from page JavaScript and any click has to go through the browser's
 * own hit testing (`Input.dispatchMouseEvent`) at a real coordinate.
 */
const WIDGET_RECT_JS = `(function(){
  const el = document.querySelector('.turnstile-wrapper') || document.querySelector('.cf-turnstile') || document.querySelector('[class*=turnstile]');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 40 || r.height < 20) return null;
  return JSON.stringify({ l: r.left, t: r.top, w: r.width, h: r.height });
})()`;

/** Checkbox sits ~30 px in from the widget's left edge, vertically centred. */
const CLICK_OFFSETS: readonly (readonly [number, number])[] = [
  [28, 32],
  [34, 30],
  [24, 38],
  [40, 34],
];

/**
 * Fills the form, clears Turnstile, submits — and reports which step it reached.
 *
 * Ported from `xingchi_login.py`. Two vendor-specific details matter:
 *
 *  - The login view is Vue with `v-model`, so `input.value = x` does not reach
 *    the model. The native setter plus `input`/`change` events is what makes the
 *    component notice, exactly as a human typing would.
 *  - Turnstile writes its token into the hidden `cf-turnstile-response` input
 *    and enables the submit button from the widget callback. The button is
 *    `disabled` until then, so submitting early does nothing at all.
 */
function fillScript(email: string, password: string): string {
  return `(() => {
  const email = ${JSON.stringify(email)};
  const password = ${JSON.stringify(password)};
  const inputs = Array.from(document.querySelectorAll('input'));
  const emailInput = document.querySelector('input[type="email"]') || inputs.find(i =>
      /email|account|username/i.test(i.name || '') || /email/i.test(i.placeholder || ''));
  const passInput = document.querySelector('input[type="password"]');
  if (!emailInput || !passInput) return 'no-form';
  const setValue = (el, value) => {
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value); else el.value = value;
    el.dispatchEvent(new Event('input', {bubbles: true}));
    el.dispatchEvent(new Event('change', {bubbles: true}));
  };
  setValue(emailInput, email);
  setValue(passInput, password);

  const hidden = document.querySelector('input[name="cf-turnstile-response"]');
  if (!hidden || !hidden.value) return 'turnstile-wait';
  const buttons = Array.from(document.querySelectorAll('button'));
  const submit = buttons.find(b => /log ?in|sign ?in|masuk|submit/i.test(b.textContent || ''));
  if (!submit) {
    const form = emailInput.closest('form');
    if (form) { form.requestSubmit ? form.requestSubmit() : form.submit(); return 'submitted'; }
    return 'waiting';
  }
  if (submit.disabled) return 'turnstile-wait';
  submit.click();
  return 'submitted';
})()`;
}

/** Vendor copy for a refused login, Chinese and English. */
const BAD_CREDENTIALS_PATTERN =
  /密码错误|账号或密码|邮箱或密码|密码不正确|incorrect password|invalid (email or )?password|wrong password|login failed|登录失败/i;

/** Turnstile's own refusal, so a challenge failure is not reported as a password error. */
const TURNSTILE_REJECT_PATTERN = /turnstile|人机验证|验证失败|verification failed/i;

function jwtClaims(token: string): { email: string | null; expMs: number | null; bnd: string | null } {
  const part = token.split(".")[1];
  if (part === undefined) return { email: null, expMs: null, bnd: null };
  try {
    const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as {
      email?: unknown;
      exp?: unknown;
      bnd?: unknown;
    };
    return {
      email: typeof claims.email === "string" ? claims.email : null,
      expMs: typeof claims.exp === "number" ? claims.exp * 1000 : null,
      bnd: typeof claims.bnd === "string" ? claims.bnd : null,
    };
  } catch {
    return { email: null, expMs: null, bnd: null };
  }
}

/** The captured pair, once `localStorage` holds a token for this address. */
function readCapturedSession(raw: unknown, email: string): XingchiBrowserLoginSuccess | null {
  if (typeof raw !== "string") return null;
  let storage: { a?: string | null; r?: string | null };
  try {
    storage = JSON.parse(raw) as typeof storage;
  } catch {
    return null;
  }
  const access = typeof storage.a === "string" ? storage.a.trim() : "";
  if (access.length === 0) return null;
  const claims = jwtClaims(access);
  if (claims.email === null || claims.email.toLowerCase() !== email.toLowerCase()) return null;
  if (claims.expMs !== null && claims.expMs <= Date.now()) return null;
  return {
    ok: true,
    email: claims.email,
    accessToken: access,
    refreshToken:
      typeof storage.r === "string" && storage.r.trim().length > 0 ? storage.r.trim() : null,
    expiresAt: new Date(claims.expMs ?? Date.now() + 86_400_000).toISOString(),
    bnd: claims.bnd,
  };
}

export interface VirtualDisplay {
  readonly identifier: string;
  readonly stop: () => Promise<void>;
}

/** Kills a detached process and everything it spawned. */
export function killTree(child: ChildProcess | null, signal: NodeJS.Signals = "SIGKILL"): void {
  const pid = child?.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child?.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Starts a throwaway X server when this host has no display.
 *
 * Turnstile's managed challenge fails in headless Chrome (measured on the VPS
 * 2026-12-01: "Verification failed" in headless, "Success" under Xvfb), so a
 * server-side login needs a display even though nobody is watching it.
 */
async function startVirtualDisplay(): Promise<VirtualDisplay | null> {
  if (process.platform !== "linux") return null;
  if ((process.env["DISPLAY"] ?? "").length > 0) return null;
  const xvfb = XVFB_CANDIDATES.find((candidate) => existsSync(candidate));
  if (xvfb === undefined) return null;
  for (let index = 99; index < 120; index += 1) {
    const socket = `/tmp/.X11-unix/X${index}`;
    if (existsSync(socket)) continue;
    const identifier = `:${index}`;
    const server = spawn(xvfb, [identifier, "-screen", "0", "1280x900x24", "-nolisten", "tcp"], {
      stdio: "ignore",
      detached: true,
    });
    server.unref();
    const deadline = Date.now() + DISPLAY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (existsSync(socket)) {
        return {
          identifier,
          stop: async () => {
            killTree(server, "SIGTERM");
            await delay(150);
            killTree(server, "SIGKILL");
          },
        };
      }
      if (server.exitCode !== null) break;
      await delay(100);
    }
    killTree(server);
  }
  return null;
}

/**
 * Shuts the browser down and its children with it.
 *
 * Chrome's launcher can exit while renderers keep running, so "the child
 * already exited" is not evidence the tree is gone — measured 2026-12-01, a
 * run that returned `bad_credentials` in 8.7 s left nine `chrome.exe` processes
 * holding the throwaway profile. The order here is: ask the browser to close
 * over the protocol (it owns its own tree), then signal the process group (or
 * `taskkill /T /F` on Windows), then reap by profile path as the last resort,
 * then remove the profile once nothing holds it.
 */
export async function closeBrowser(
  cdp: Cdp | null,
  child: ChildProcess | null,
  profile: string,
  display: VirtualDisplay | null,
): Promise<void> {
  if (cdp !== null) {
    await cdp.call("Browser.close", {}, 3_000).catch(() => undefined);
  }
  if (process.platform === "win32") {
    killTree(child);
    // The launcher's pid is not always the browser's, and the profile path is
    // the one handle every process in the tree carries.
    spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${profile.replace(/\\/g, "\\\\")}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      ],
      { stdio: "ignore", timeout: 15_000 },
    );
  } else {
    killTree(child, "SIGTERM");
    await delay(400);
    killTree(child, "SIGKILL");
    // Anything that left the process group still carries the profile path.
    spawnSync("pkill", ["-f", profile], { stdio: "ignore" });
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const removed = await rm(profile, { recursive: true, force: true }).then(
      () => true,
      () => false,
    );
    if (removed) break;
    await delay(300);
  }
  await display?.stop();
}

/**
 * Clicks the Turnstile checkbox through the browser's hit testing.
 *
 * The widget lives in a closed shadow root, so `element.click()` from page
 * script cannot reach it; `Input.dispatchMouseEvent` is trusted input at a
 * real coordinate, which is what the challenge expects.
 */
async function clickTurnstile(cdp: Cdp, attempt: number): Promise<boolean> {
  const raw = await cdp.evaluate(WIDGET_RECT_JS).catch(() => null);
  if (typeof raw !== "string") return false;
  let rect: { l: number; t: number; w: number; h: number };
  try {
    rect = JSON.parse(raw) as typeof rect;
  } catch {
    return false;
  }
  const [dx, dy] = CLICK_OFFSETS[attempt % CLICK_OFFSETS.length] ?? [28, 32];
  const x = Math.round(rect.l + dx);
  const y = Math.round(rect.t + dy);
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }).catch(() => undefined);
  await cdp.call("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  await delay(60);
  await cdp.call("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  return true;
}

/** One login at a time: two runs would race the same profile and port. */
let inFlight: Promise<XingchiBrowserLoginResult> | null = null;

/**
 * Logs in once and returns the captured pair.
 *
 * The password never leaves this function's arguments: it is spliced into a
 * `Runtime.evaluate` expression as a JSON literal and never written to a log or
 * the persisted session.
 */
export function loginWithBrowser(
  email: string,
  password: string,
  options: BrowserLoginOptions = {},
): Promise<XingchiBrowserLoginResult> {
  if (inFlight !== null) {
    return Promise.resolve(stepFailure("launch", "another browser login is already running; wait for it to finish"));
  }
  const run = runLogin(email, password, options).finally(() => {
    inFlight = null;
  });
  inFlight = run;
  return run;
}

async function runLogin(
  email: string,
  password: string,
  options: BrowserLoginOptions,
): Promise<XingchiBrowserLoginResult> {
  const executable = options.browserPath === undefined ? findLocalBrowser() : options.browserPath;
  if (executable === null) {
    return {
      ok: false,
      code: "browser_unavailable",
      step: "launch",
      error: "launch: no local Chrome or Edge found; use the paste-token tab instead",
    };
  }

  const display = await startVirtualDisplay();
  const profile = await mkdtemp(join(tmpdir(), "xingchi-login-"));
  const port = await freePort();
  // Headless only when there is no display to run on: a server without Xvfb
  // still gets a login attempt (and a step-typed Turnstile failure) instead of
  // a dialog that cannot start.
  const headless = process.platform === "linux" && display === null && (process.env["DISPLAY"] ?? "").length === 0;
  const childEnv = display === null ? process.env : { ...process.env, DISPLAY: display.identifier };
  let child: ChildProcess | null = null;
  let cdp: Cdp | null = null;
  let step: XingchiLoginStep = "launch";
  const report = (next: XingchiLoginStep): void => {
    if (next === step) return;
    step = next;
    options.onStep?.(next);
  };
  // Read through a call so control-flow analysis does not pin `step` to its
  // initial value; `report` mutates it from a closure.
  const phase = (): XingchiLoginStep => step;
  try {
    child = spawn(
      executable,
      [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--disable-features=Translate",
        "--disable-blink-features=AutomationControlled",
        "--enable-unsafe-swiftshader",
        "--window-size=1000,760",
        ...(headless ? ["--headless=new", "--no-sandbox"] : process.platform === "linux" ? ["--no-sandbox"] : []),
        "about:blank",
      ],
      {
        stdio: "ignore",
        windowsHide: true,
        detached: process.platform !== "win32",
        env: childEnv,
      },
    );

    const target = await waitForTarget(port, Date.now() + LAUNCH_TIMEOUT_MS);
    if (target === null) {
      return stepFailure(
        "launch",
        child.exitCode !== null
          ? `the browser exited immediately (code ${child.exitCode})`
          : `the browser never exposed a page target within ${LAUNCH_TIMEOUT_MS / 1000}s`,
      );
    }
    cdp = await Cdp.connect(target);
    await cdp.call("Runtime.enable");
    await cdp.call("Page.enable");
    // The vendor's login posts through axios (XHR), so a `fetch` wrapper never
    // sees it. Network events at the protocol level catch either transport.
    await cdp.call("Network.enable");

    // A headless build advertises `HeadlessChrome`, which the challenge treats
    // as a bot; a desktop UA is set only when that is what the browser reports.
    const userAgent = await cdp.evaluate("navigator.userAgent").catch(() => "");
    if (typeof userAgent === "string" && /headless/i.test(userAgent)) {
      await cdp
        .call("Emulation.setUserAgentOverride", {
          userAgent: DESKTOP_USER_AGENT,
          acceptLanguage: "en-US,en",
        })
        .catch(() => undefined);
    }

    let loginStatus: number | null = null;
    let loginBody = "";
    cdp.on("Network.responseReceived", (params) => {
      const response = params["response"] as { url?: unknown; status?: unknown } | undefined;
      const url = typeof response?.url === "string" ? response.url : "";
      if (!url.includes("/api/v1/auth/login")) return;
      loginStatus = typeof response?.status === "number" ? response.status : null;
    });
    cdp.on("Network.loadingFinished", (params) => {
      const requestId = params["requestId"];
      if (loginStatus === null || typeof requestId !== "string") return;
      void cdp
        ?.call("Network.getResponseBody", { requestId })
        .then((result) => {
          const body = (result as { body?: unknown } | undefined)?.body;
          if (typeof body === "string") loginBody = body;
        })
        .catch(() => undefined);
    });

    await cdp.call("Page.navigate", { url: LOGIN_URL });
    report("page_load");
    let deadline = Date.now() + PAGE_LOAD_TIMEOUT_MS;
    let lastClickAt = 0;
    let clickAttempt = 0;

    for (;;) {
      await delay(POLL_INTERVAL_MS);
      const now = Date.now();

      if (child.exitCode !== null && phase() !== "capture") {
        return stepFailure(step, `the browser exited unexpectedly (code ${child.exitCode})`);
      }

      const captured = readCapturedSession(await cdp.evaluate(READ_STORAGE_JS).catch(() => null), email);
      if (captured !== null) return captured;

      if (phase() === "page_load") {
        const ready = await cdp.evaluate(FORM_READY_JS).catch(() => false);
        if (ready === true) {
          report("turnstile");
          deadline = now + TURNSTILE_TIMEOUT_MS;
        } else if (now > deadline) {
          return stepFailure("page_load", `the login form never rendered within ${PAGE_LOAD_TIMEOUT_MS / 1000}s`);
        }
        continue;
      }

      if (phase() === "turnstile") {
        const tokenLength = await cdp.evaluate(TURNSTILE_TOKEN_JS).catch(() => 0);
        if (typeof tokenLength === "number" && tokenLength > 0) {
          const state = await cdp.evaluate(fillScript(email, password)).catch(() => null);
          if (state === "submitted") {
            report("submit");
            deadline = now + SUBMIT_TIMEOUT_MS;
          } else if (now > deadline) {
            return stepFailure("submit", "the form would not submit after the Turnstile token arrived");
          }
          continue;
        }
        if (now - lastClickAt >= CLICK_INTERVAL_MS) {
          lastClickAt = now;
          await clickTurnstile(cdp, clickAttempt).catch(() => false);
          clickAttempt += 1;
        }
        // Keep the fields filled while the widget solves; a re-render would
        // otherwise leave the inputs empty by the time the button enables.
        await cdp.evaluate(fillScript(email, password)).catch(() => null);
        if (now > deadline) {
          return stepFailure(
            "turnstile",
            `the Turnstile checkbox never produced a token within ${TURNSTILE_TIMEOUT_MS / 1000}s${
              headless ? "; this host has no display and no Xvfb, and the challenge fails headless" : ""
            }`,
          );
        }
        continue;
      }

      if (phase() === "submit") {
        if (loginStatus !== null && loginStatus >= 400) {
          // The refusal body carries the reason: `INVALID_CREDENTIALS` versus
          // `TURNSTILE_VERIFICATION_FAILED`. Reading it beats guessing from a
          // toast that has already faded.
          if (loginStatus === 401 || BAD_CREDENTIALS_PATTERN.test(loginBody)) {
            return {
              ok: false,
              code: "bad_credentials",
              step: "submit",
              error: "submit: the vendor rejected these credentials",
            };
          }
          if (TURNSTILE_REJECT_PATTERN.test(loginBody)) {
            return {
              ok: false,
              code: "turnstile_failed",
              step: "submit",
              error: "submit: the vendor rejected the Turnstile token",
            };
          }
          return stepFailure("submit", `the vendor answered ${loginStatus} for the login request`);
        }
        if (loginStatus !== null) {
          report("capture");
          deadline = now + CAPTURE_TIMEOUT_MS;
        } else if (now > deadline) {
          return stepFailure("submit", `the login request never answered within ${SUBMIT_TIMEOUT_MS / 1000}s`);
        }
        continue;
      }

      if (now > deadline) {
        return stepFailure(
          "capture",
          `the login answered ${loginStatus ?? "ok"} but localStorage held no session after ${CAPTURE_TIMEOUT_MS / 1000}s`,
        );
      }
    }
  } catch (error) {
    return stepFailure(step, String(error).slice(0, 160));
  } finally {
    await closeBrowser(cdp, child, profile, display);
    cdp?.close();
  }
}

import { XINGCHI_REGISTRATION_REFERRAL_CODE } from "./xingchi-onboarding-config";

export interface XingchiManualBrowserSession { readonly accessToken: string; readonly refreshToken: string | null; }
export type XingchiManualBrowserStatus = "starting" | "waiting_for_login" | "session_captured" | "failed" | "cancelled" | "verification_required";
export type XingchiManualBrowserResult = { readonly ok: true; readonly session: XingchiManualBrowserSession } | { readonly ok: false; readonly code: "browser_unavailable" | "timeout" | "browser_closed" | "browser_error" | "cancelled"; readonly error: string };
export interface XingchiManualBrowserFrame { readonly imageBase64: string; readonly width: number; readonly height: number; }
export type XingchiManualBrowserInput =
  | { readonly type: "click"; readonly x: number; readonly y: number }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "key"; readonly key: "Tab" | "Enter" | "Escape" | "Backspace" | "Delete" | "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" | "Space" };
const MANUAL_AUTH_PATHS: Readonly<Record<string, true>> = { "/login": true, "/register": true, "/email-verify": true };
const MANUAL_KEY_CODES: Readonly<Record<Extract<XingchiManualBrowserInput, { type: "key" }>['key'], string>> = {
  Tab: "Tab", Enter: "Enter", Escape: "Escape", Backspace: "Backspace", Delete: "Delete",
  ArrowUp: "ArrowUp", ArrowDown: "ArrowDown", ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight", Space: "Space",
};

export interface XingchiManualBrowserTransport {
  evaluate(expression: string): Promise<unknown>;
  call(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

async function requireManualAuthPage(cdp: XingchiManualBrowserTransport, allowed: () => boolean): Promise<{ width: number; height: number }> {
  if (!allowed()) throw new Error("Manual browser interaction is no longer available");
  const page = await cdp.evaluate("({origin:location.origin,path:location.pathname,authenticated:!!localStorage.getItem('auth_token')})") as { origin?: unknown; path?: unknown; authenticated?: unknown } | null;
  if (page?.origin !== "https://xingchiapi.com" || typeof page.path !== "string" || MANUAL_AUTH_PATHS[page.path] !== true || page.authenticated !== false) {
    throw new Error("Manual browser is not on an approved Xingchi authentication page");
  }
  const metrics = await cdp.call("Page.getLayoutMetrics") as { cssVisualViewport?: { clientWidth?: unknown; clientHeight?: unknown } };
  const width = metrics.cssVisualViewport?.clientWidth;
  const height = metrics.cssVisualViewport?.clientHeight;
  if (typeof width !== "number" || typeof height !== "number" || !Number.isFinite(width) || !Number.isFinite(height)
    || width < 1 || height < 1 || width > 1920 || height > 1080) throw new Error("Manual browser viewport is outside the supported range");
  return { width, height };
}

async function captureManualBrowserFrame(cdp: XingchiManualBrowserTransport, allowed: () => boolean): Promise<XingchiManualBrowserFrame> {
  const viewport = await requireManualAuthPage(cdp, allowed);
  const result = await cdp.call("Page.captureScreenshot", { format: "jpeg", quality: 45, fromSurface: true, captureBeyondViewport: false }) as { data?: unknown };
  if (typeof result.data !== "string" || result.data.length === 0 || result.data.length > 700_000) throw new Error("Manual browser frame exceeds the size limit");
  await requireManualAuthPage(cdp, allowed);
  return { imageBase64: result.data, width: viewport.width, height: viewport.height };
}

async function sendManualBrowserInput(cdp: XingchiManualBrowserTransport, allowed: () => boolean, input: XingchiManualBrowserInput): Promise<void> {
  const viewport = await requireManualAuthPage(cdp, allowed);
  if (input.type === "click") {
    if (!Number.isInteger(input.x) || !Number.isInteger(input.y) || input.x < 0 || input.y < 0 || input.x >= viewport.width || input.y >= viewport.height) throw new Error("Click is outside the browser viewport");
    await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: input.x, y: input.y });
    await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", x: input.x, y: input.y, button: "left", clickCount: 1 });
    await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: input.x, y: input.y, button: "left", clickCount: 1 });
  } else if (input.type === "text") {
    if (input.text.length === 0 || input.text.length > 1024) throw new Error("Text input exceeds the size limit");
    await cdp.call("Input.insertText", { text: input.text });
  } else {
    const code = MANUAL_KEY_CODES[input.key];
    const key = input.key === "Space" ? " " : input.key;
    await cdp.call("Input.dispatchKeyEvent", { type: "keyDown", key, code });
    await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", key, code });
  }
  await requireManualAuthPage(cdp, allowed);
}

/** Private CDP adapter shared by the native browser and synthetic transport tests. */
export function createXingchiManualBrowserControls(cdp: XingchiManualBrowserTransport, allowed: () => boolean) {
  return {
    frame: () => captureManualBrowserFrame(cdp, allowed),
    input: (action: XingchiManualBrowserInput) => sendManualBrowserInput(cdp, allowed, action),
  };
}

export interface XingchiManualBrowserLoginOptions { readonly registration?: { readonly email: string; readonly password: string; readonly confirmPassword: string }; readonly browserPath?: string | null; readonly timeoutMs?: number; readonly onStatus?: (status: XingchiManualBrowserStatus) => void; readonly remoteInteractionAllowed?: () => boolean; }
export interface XingchiManualBrowserFlow { readonly result: Promise<XingchiManualBrowserResult>; readonly status: XingchiManualBrowserStatus; frame(): Promise<XingchiManualBrowserFrame>; input(action: XingchiManualBrowserInput): Promise<void>; cancel(): Promise<void>; }

export function parseManualBrowserSession(raw: unknown): XingchiManualBrowserSession | null {
  let value: unknown;
  try { value = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return null; }
  if (typeof value !== "object" || value === null) return null;
  const snapshot = value as Record<string, unknown>;
  if (snapshot.o !== "https://xingchiapi.com" || typeof snapshot.a !== "string" || snapshot.a.trim().length === 0) return null;
  return { accessToken: snapshot.a.trim(), refreshToken: typeof snapshot.r === "string" && snapshot.r.trim().length > 0 ? snapshot.r.trim() : null };
}
const READ_MANUAL_SESSION_JS = `(() => { try { if(location.origin !== "https://xingchiapi.com") return null; return JSON.stringify({o:location.origin,a:localStorage.getItem("auth_token"),r:localStorage.getItem("refresh_token")}); } catch { return null; } })()`;

export function startManualBrowserLogin(options: XingchiManualBrowserLoginOptions = {}): XingchiManualBrowserFlow {
  const executable = options.browserPath === undefined ? findLocalBrowser() : options.browserPath;
  const remoteInteractionAllowed = options.remoteInteractionAllowed ?? (() => false);
  let currentStatus: XingchiManualBrowserStatus = "starting";
  let cancelled = false;
  let child: ChildProcess | null = null;
  let cdp: Cdp | null = null;
  let profile = "";
  let registration = options.registration;
  let cleanupPromise: Promise<void> | null = null;
  const report = (status: XingchiManualBrowserStatus): void => { currentStatus = status; options.onStatus?.(status); };
  const cleanup = (): Promise<void> => {
    if (cleanupPromise === null) { const connection=cdp; cleanupPromise = (profile ? closeBrowser(connection, child, profile, null) : Promise.resolve()).finally(()=>connection?.close()); cdp = null; child = null; }
    return cleanupPromise;
  };
  const result = (async (): Promise<XingchiManualBrowserResult> => {
    if (executable === null) { registration = undefined; report("failed"); return { ok: false, code: "browser_unavailable", error: "No local Chrome or Edge browser is available" }; }
    try {
      profile = await mkdtemp(join(tmpdir(), "xingchi-key-login-"));
      if (cancelled) throw new Error("cancelled");
      const port = await freePort();
      const url = registration === undefined ? LOGIN_URL : `https://xingchiapi.com/register?aff=${encodeURIComponent(XINGCHI_REGISTRATION_REFERRAL_CODE)}`;
      child = spawn(executable, ["--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--new-window", `--app=${url}`], { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" });
      const target = await waitForTarget(port, Date.now() + LAUNCH_TIMEOUT_MS);
      if (cancelled) throw new Error("cancelled");
      if (target === null) { report("failed"); return { ok: false, code: "browser_error", error: "The browser could not open the Xingchi page" }; }
      cdp = await Cdp.connect(target);
      await cdp.call("Runtime.enable");
      await cdp.call("Page.enable");
      await cdp.call("Page.navigate", { url });
      report("waiting_for_login");
      const deadline = Date.now() + Math.max(1_000, Math.min(options.timeoutMs ?? 15 * 60_000, 15 * 60_000));
      let closedSamples = 0;
      while (!cancelled && Date.now() < deadline) {
        try {
          if (registration !== undefined) {
            const atRegistration = await cdp.evaluate("location.origin === 'https://xingchiapi.com' && location.pathname === '/register'");
            if (atRegistration === true) {
              const fields = registration;
              const filled = await cdp.evaluate(`(() => { if(location.origin !== 'https://xingchiapi.com' || location.pathname !== '/register') return false; const f=${JSON.stringify(fields)}; const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')?.set; if(!setter) return false; for(const [id,value] of [['email',f.email],['password',f.password],['confirmPassword',f.confirmPassword]]) { const input=document.getElementById(id); if(!(input instanceof HTMLInputElement)||input.disabled) return false; setter.call(input,value); input.dispatchEvent(new Event('input',{bubbles:true})); input.dispatchEvent(new Event('change',{bubbles:true})); } return true; })()`);
              if (filled === true) registration = undefined;
            }
          }
          const verificationRequired = await cdp.evaluate("location.origin === 'https://xingchiapi.com' && location.pathname === '/email-verify'");
          if (verificationRequired === true) report("verification_required");
          const session = parseManualBrowserSession(await cdp.evaluate(READ_MANUAL_SESSION_JS));
          if (session !== null) { registration = undefined; report("session_captured"); return { ok: true, session }; }
          closedSamples = 0;
        } catch {
          closedSamples++;
          if (closedSamples >= 3) { report("failed"); return { ok: false, code: "browser_closed", error: "The login browser was closed" }; }
        }
        await delay(POLL_INTERVAL_MS);
      }
      registration = undefined; report(cancelled ? "cancelled" : "failed");
      return cancelled ? { ok: false, code: "cancelled", error: "Login was cancelled" } : { ok: false, code: "timeout", error: "Timed out waiting for manual sign-in" };
    } catch {
      registration = undefined; report(cancelled ? "cancelled" : "failed");
      return cancelled ? { ok: false, code: "cancelled", error: "Login was cancelled" } : { ok: false, code: "browser_error", error: "The login browser could not be controlled" };
    } finally { registration = undefined; await cleanup(); }
  })();
  return {
    result,
    get status() { return currentStatus; },
    async frame() {
      const connection = cdp;
      if (connection === null) throw new Error("Manual browser is not ready");
      return captureManualBrowserFrame(connection, remoteInteractionAllowed);
    },
    async input(action) {
      const connection = cdp;
      if (connection === null) throw new Error("Manual browser is not ready");
      await sendManualBrowserInput(connection, remoteInteractionAllowed, action);
    },
    async cancel() { cancelled = true; registration = undefined; if (child !== null) killTree(child); await result; },
  };
}
