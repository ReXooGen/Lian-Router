import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { Subprocess } from "bun";
import { resolveCloudflaredBinary, resolvePort } from "../../config";
import { isRemoteSupportEnabled } from "../../runtime/deployment-mode";
import { setRuntimePublicBaseUrl } from "../../runtime/public-base-url";
import { ConsoleDomainError } from "../shared/errors";
import type { RemoteSupportStatus, RemoteSupportTool } from "./contracts";

const MAX_OUTPUT = 131_072;
const COMMAND_TIMEOUT_MS = 10_000;
const START_TIMEOUT_MS = 25_000;
const CLOUDFLARED_MESSAGE = "Cloudflare Quick Tunnel is public. This process-owned session ends when the gateway restarts.";
const TAILSCALE_MESSAGE = "Tailscale Serve is private to your tailnet and survives gateway restarts.";

export interface RemoteChildProcess {
  readonly stdout: ReadableStream<Uint8Array> | null | undefined;
  readonly stderr: ReadableStream<Uint8Array> | null;
  readonly exited: Promise<number>;
  kill(signal?: "SIGTERM" | "SIGKILL"): void;
}

/** Persisted handler identity, never a bare PID or an unverified advertised URL. */
export interface RemoteSupportOwnership {
  readonly version: 1;
  readonly nodeId: string;
  readonly host: string;
  readonly target: string;
  readonly port: number;
}
interface OwnershipStore {
  read(): Promise<RemoteSupportOwnership | null>;
  write(value: RemoteSupportOwnership): Promise<void>;
  remove(): Promise<void>;
}
export interface RemoteSupportServiceOptions {
  readonly port?: number;
  readonly cloudflaredBinary?: string;
  readonly startTimeoutMs?: number;
  readonly findBinary?: (name: string) => string | null;
  readonly spawn?: (command: readonly string[]) => RemoteChildProcess;
  readonly run?: (command: readonly string[]) => Promise<string>;
  readonly store?: OwnershipStore;
}
interface CloudSession {
  readonly child: RemoteChildProcess;
  readonly ready: PromiseWithResolvers<string | null>;
  url: string | null;
  output: string;
  exited: boolean;
  stopping: boolean;
}
interface TailnetState {
  readonly nodeId: string;
  readonly host: string;
  readonly config: Record<string, unknown>;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function ownershipStore(path: string): OwnershipStore {
  return {
    async read() {
      let text: string;
      try { text = await readFile(path, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
      const value = record(JSON.parse(text));
      if (value.version !== 1 || typeof value.nodeId !== "string" || typeof value.host !== "string"
        || typeof value.target !== "string" || !Number.isInteger(value.port)) {
        throw new Error("Remote Support ownership file is invalid; no Tailscale handler will be modified");
      }
      return value as unknown as RemoteSupportOwnership;
    },
    async write(value) {
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
        await rename(temporary, path);
      } finally { await rm(temporary, { force: true }); }
    },
    async remove() { await rm(path, { force: true }); },
  };
}

const spawnCloud: NonNullable<RemoteSupportServiceOptions["spawn"]> = (command) =>
  Bun.spawn([...command], { stdin: "ignore", stdout: "ignore", stderr: "pipe", windowsHide: true });

/** Drain both pipes throughout the bounded command; never invoke a shell. */
async function runCommand(command: readonly string[]): Promise<string> {
  let child: Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([...command], { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
  } catch (error) {
    throw new Error(`Could not execute ${command[0]}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let total = 0;
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return text + decoder.decode();
        total += value.byteLength;
        if (total > MAX_OUTPUT) throw new Error(`${command[0]} exceeded the command output limit`);
        text += decoder.decode(value, { stream: true });
      }
    } finally { reader.releaseLock(); }
  };
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
    timeout.reject(new Error(`${command[0]} timed out; check that the daemon is running and this user has permission`));
  }, COMMAND_TIMEOUT_MS);
  try {
    const [stdout, stderr, code] = await Promise.race([
      Promise.all([read(child.stdout), read(child.stderr), child.exited]), timeout.promise,
    ]);
    if (code !== 0) throw new Error(`${command[0]} exited with code ${code}: ${(stderr || stdout).trim().slice(-4096)}`);
    return stdout;
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  } finally { clearTimeout(timer); }
}

export class RemoteSupportService {
  private readonly port: number;
  private readonly target: string;
  private readonly binary: string;
  private readonly findBinary: NonNullable<RemoteSupportServiceOptions["findBinary"]>;
  private readonly spawn: NonNullable<RemoteSupportServiceOptions["spawn"]>;
  private readonly run: NonNullable<RemoteSupportServiceOptions["run"]>;
  private readonly store: OwnershipStore;
  private readonly startTimeoutMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private cloud: CloudSession | null = null;
  private tail: RemoteSupportOwnership | null = null;
  private blocker: string | null = null;
  private message: string | null = null;
  private readonly onExit = () => { this.dispose(); };
  private exitHook = false;

  constructor(options: RemoteSupportServiceOptions = {}) {
    this.port = options.port ?? resolvePort();
    this.target = `http://127.0.0.1:${this.port}`;
    this.binary = options.cloudflaredBinary ?? resolveCloudflaredBinary();
    this.findBinary = options.findBinary ?? ((name) => Bun.which(name));
    this.spawn = options.spawn ?? spawnCloud;
    this.run = options.run ?? runCommand;
    this.store = options.store ?? ownershipStore(resolve("data", `remote-support-${this.port}.json`));
    this.startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
  }

  status(): Promise<RemoteSupportStatus> {
    return this.serial(async () => {
      try { await this.reconcileTail(); }
      catch (error) { this.tail = null; this.blocker = "unavailable"; this.message = error instanceof Error ? error.message : String(error); }
      return this.snapshot();
    });
  }

  start(tool: RemoteSupportTool): Promise<RemoteSupportStatus> {
    return this.serial(async () => {
      if (tool !== "cloudflared" && tool !== "tailscale") throw new ConsoleDomainError("invalid_tool", 400, "Unsupported Remote Support tool");
      try {
        const installed = this.installed();
        if (!installed[tool]) throw new ConsoleDomainError("remote_support_not_installed", 409, `${tool} is not installed or not on PATH. Install it yourself, then retry.`);
        // A broken or absent Tailscale installation must not prevent Cloudflare.
        if (await this.store.read() !== null) await this.reconcileTail();
        if (this.cloud || this.tail) {
          if ((this.cloud ? "cloudflared" : "tailscale") === tool) return this.snapshot();
          throw new ConsoleDomainError("remote_support_conflict", 409, "Stop the active Remote Support session before selecting another tool");
        }
        this.blocker = null;
        this.message = null;
        if (tool === "cloudflared") await this.startCloud();
        else await this.startTail();
        return this.snapshot();
      } catch (error) {
        this.blocker = error instanceof ConsoleDomainError ? error.code.replace("remote_support_", "") : "unavailable";
        this.message = error instanceof Error ? error.message : String(error);
        if (error instanceof ConsoleDomainError) throw error;
        throw new ConsoleDomainError("remote_support_unavailable", 502, this.message);
      }
    });
  }

  stop(): Promise<RemoteSupportStatus> {
    return this.serial(async () => {
      try {
        if (this.cloud) await this.stopCloud();
        // Re-read the daemon before removing a handler: disk ownership alone is insufficient.
        await this.reconcileTail();
        if (this.tail) {
          await this.run(["tailscale", "serve", "--bg", "--https=443", "--set-path=/", "off"]);
          const remaining = await this.tailnet();
          if (this.matches(this.tail, remaining)) throw new Error("Tailscale still reports the owned handler after stop");
          await this.store.remove();
          this.tail = null;
        }
        this.blocker = null;
        this.message = null;
        setRuntimePublicBaseUrl(null);
        return this.snapshot();
      } catch (error) {
        this.blocker = "unavailable";
        this.message = error instanceof Error ? error.message : String(error);
        if (error instanceof ConsoleDomainError) throw error;
        throw new ConsoleDomainError("remote_support_unavailable", 502, this.message);
      }
    });
  }

  /** Cloudflare is process-owned; Tailscale's explicitly backgrounded handler persists. */
  dispose(): void {
    if (this.cloud) {
      this.cloud.stopping = true;
      this.cloud.ready.resolve(null);
      this.cloud.child.kill("SIGKILL");
      this.cloud = null;
      setRuntimePublicBaseUrl(null);
    }
    if (this.exitHook) { process.off("exit", this.onExit); this.exitHook = false; }
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    if (!isRemoteSupportEnabled()) return Promise.reject(new ConsoleDomainError("remote_support_disabled", 404, "Remote Support is available only in Local deployments"));
    const pending = this.queue.then(() => {
      if (!isRemoteSupportEnabled()) throw new ConsoleDomainError("remote_support_disabled", 404, "Remote Support is available only in Local deployments");
      return operation();
    });
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  private installed(): RemoteSupportStatus["installed"] {
    return { cloudflared: this.findBinary(this.binary) !== null, tailscale: this.findBinary("tailscale") !== null };
  }

  private snapshot(): RemoteSupportStatus {
    const url = this.cloud?.url ?? (this.tail ? `https://${this.tail.host}` : null);
    setRuntimePublicBaseUrl(url);
    return {
      active: this.cloud?.url ? "cloudflared" : this.tail ? "tailscale" : null,
      url, port: this.port, installed: this.installed(), blocker: this.blocker,
      message: this.message ?? (this.cloud?.url ? CLOUDFLARED_MESSAGE : this.tail ? TAILSCALE_MESSAGE : null),
    };
  }

  private async startCloud(): Promise<void> {
    const child = this.spawn([this.binary, "tunnel", "--url", this.target, "--no-autoupdate"]);
    const session: CloudSession = { child, ready: Promise.withResolvers<string | null>(), url: null, output: "", exited: false, stopping: false };
    this.cloud = session;
    if (!this.exitHook) { process.once("exit", this.onExit); this.exitHook = true; }
    void this.drainCloud(session);
    void child.exited.then(() => this.cloudExited(session), () => this.cloudExited(session));
    const timeout = Promise.withResolvers<null>();
    const timer = setTimeout(() => timeout.resolve(null), this.startTimeoutMs);
    try {
      const url = await Promise.race([session.ready.promise, timeout.promise]);
      if (!url || session.exited || this.cloud !== session) {
        throw new Error(`Cloudflare ${session.exited ? "exited" : "did not publish a URL before the timeout"}. ${session.output.trim().slice(-2048)}`);
      }
      session.url = url;
      setRuntimePublicBaseUrl(url);
    } catch (error) {
      await this.stopCloud();
      throw error;
    } finally { clearTimeout(timer); }
  }

  private async drainCloud(session: CloudSession): Promise<void> {
    if (!session.child.stderr) { session.ready.resolve(null); return; }
    const reader = session.child.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        session.output = (session.output + decoder.decode(value, { stream: true })).slice(-8192);
        for (const match of session.output.matchAll(/https:\/\/([a-z0-9-]+)\.trycloudflare\.com(?=[\s/"|]|$)/g)) {
          if (match[1] !== "api" && match[1] !== "www") { session.ready.resolve(match[0]); break; }
        }
      }
    } catch { /* Child exit owns the error; draining must never reject unobserved. */ }
    finally { reader.releaseLock(); session.ready.resolve(null); }
  }

  private cloudExited(session: CloudSession): void {
    session.exited = true;
    session.ready.resolve(null);
    if (this.cloud !== session) return;
    this.cloud = null;
    setRuntimePublicBaseUrl(null);
    if (!session.stopping) {
      this.blocker = "process_exited";
      this.message = `Cloudflare process exited. ${session.output.trim().slice(-2048)}`;
    }
  }

  private async stopCloud(): Promise<void> {
    const session = this.cloud;
    if (!session) return;
    session.stopping = true;
    session.ready.resolve(null);
    session.child.kill("SIGTERM");
    const deadline = Promise.withResolvers<void>();
    const timer = setTimeout(() => deadline.resolve(), 3000);
    try {
      await Promise.race([session.child.exited.catch(() => undefined), deadline.promise]);
      if (!session.exited) {
        session.child.kill("SIGKILL");
        const forced = Promise.withResolvers<void>();
        const forceTimer = setTimeout(() => forced.resolve(), 1000);
        try { await Promise.race([session.child.exited.catch(() => undefined), forced.promise]); }
        finally { clearTimeout(forceTimer); }
        if (!session.exited) throw new Error("Cloudflare process did not exit after termination; its owned handle is retained so Stop can be retried");
      }
      this.cloud = null;
      setRuntimePublicBaseUrl(null);
    } finally { clearTimeout(timer); }
  }

  private async tailnet(): Promise<TailnetState> {
    const status = record(JSON.parse(await this.run(["tailscale", "status", "--json"])));
    if (status.BackendState !== "Running") {
      throw new ConsoleDomainError("remote_support_auth_required", 409, `Tailscale is not connected (${String(status.BackendState ?? "unknown")}). Log in with the Tailscale app or run tailscale up, then retry.`);
    }
    const self = record(status.Self);
    const host = typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : "";
    const nodeId = typeof self.ID === "string" ? self.ID : "";
    if (!nodeId || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net$/i.test(host)) {
      throw new Error("Tailscale has no verified node identity or MagicDNS name; enable MagicDNS and HTTPS for this tailnet");
    }
    const config = record(JSON.parse(await this.run(["tailscale", "serve", "status", "--json"])));
    return { nodeId, host, config };
  }

  private matches(owned: RemoteSupportOwnership, live: TailnetState): boolean {
    if (owned.nodeId !== live.nodeId || owned.host !== live.host || owned.port !== this.port || owned.target !== this.target) return false;
    const web = record(record(live.config.Web)[`${owned.host}:443`]);
    const handler = record(record(web.Handlers)["/"]);
    return handler.Proxy === owned.target && handler.Path === undefined && handler.Text === undefined
      && handler.Redirect === undefined && record(record(live.config.TCP)["443"]).HTTPS === true;
  }

  private async reconcileTail(): Promise<void> {
    const owned = await this.store.read();
    if (!owned) { this.tail = null; return; }
    if (!this.findBinary("tailscale")) throw new Error("Tailscale is not installed or not on PATH; the saved handler cannot be verified");
    const live = await this.tailnet();
    if (!this.matches(owned, live)) {
      this.tail = null;
      await this.store.remove();
      this.blocker = "ownership_changed";
      this.message = "The saved Tailscale handler is no longer active or was changed outside LianRouter. No unrelated handler was modified.";
      setRuntimePublicBaseUrl(this.cloud?.url ?? null);
      return;
    }
    this.tail = owned;
    this.blocker = null;
    this.message = null;
    setRuntimePublicBaseUrl(`https://${owned.host}`);
  }

  private async startTail(): Promise<void> {
    const live = await this.tailnet();
    // Refuse a pre-existing listener, even if its proxy happens to match ours.
    // No persisted ownership means it is somebody else's resource.
    const occupied = record(live.config.TCP)["443"] !== undefined
      || Object.keys(record(live.config.Web)).some((host) => host.endsWith(":443"))
      || Object.keys(record(live.config.Foreground)).length > 0;
    if (occupied) throw new ConsoleDomainError("remote_support_conflict", 409, "Tailscale already has a Serve handler on HTTPS port 443. LianRouter will not overwrite it; remove or move it yourself first.");
    const owned: RemoteSupportOwnership = { version: 1, nodeId: live.nodeId, host: live.host, target: this.target, port: this.port };
    // Save first so an interrupted CLI call can be reconciled safely after restart.
    await this.store.write(owned);
    await this.run(["tailscale", "serve", "--bg", "--https=443", "--set-path=/", this.target]);
    const confirmed = await this.tailnet();
    if (!this.matches(owned, confirmed)) throw new Error("Tailscale did not confirm the requested HTTPS proxy handler");
    this.tail = owned;
    setRuntimePublicBaseUrl(`https://${owned.host}`);
  }
}

let sharedService: RemoteSupportService | undefined;
export function getRemoteSupportService(): RemoteSupportService {
  return sharedService ??= new RemoteSupportService();
}
