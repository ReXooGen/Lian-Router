import { afterEach, describe, expect, test, vi } from "bun:test";
import { RemoteSupportService, type RemoteChildProcess, type RemoteSupportOwnership, type RemoteSupportServiceOptions } from "../../../src/console/remote-support/service";
import { getRuntimePublicBaseUrl, setRuntimePublicBaseUrl } from "../../../src/runtime/public-base-url";

const TARGET = "http://127.0.0.1:12800";
const URL = "https://actual-support-host.trycloudflare.com";
class Child implements RemoteChildProcess {
  private readonly exit = Promise.withResolvers<number>();
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  readonly stderr = new ReadableStream<Uint8Array>({ start: (controller) => { this.controller = controller; } });
  readonly stdout = null;
  readonly exited = this.exit.promise;
  kills = 0;
  private done = false;
  emit(text: string) { this.controller.enqueue(new TextEncoder().encode(text)); }
  finish(code: number) { if (this.done) return; this.done = true; this.controller.close(); this.exit.resolve(code); }
  kill() { this.kills++; this.finish(143); }
}
const created: RemoteSupportService[] = [];
const originalMode = process.env.LIANROUTER_DEPLOYMENT_MODE;
afterEach(() => {
  vi.useRealTimers();
  for (const service of created.splice(0)) service.dispose();
  setRuntimePublicBaseUrl(null);
  if (originalMode === undefined) delete process.env.LIANROUTER_DEPLOYMENT_MODE;
  else process.env.LIANROUTER_DEPLOYMENT_MODE = originalMode;
});
function harness(overrides: RemoteSupportServiceOptions = {}) {
  process.env.LIANROUTER_DEPLOYMENT_MODE = "local";
  const children: Child[] = [];
  const commands: string[][] = [];
  const spawned = Promise.withResolvers<Child>();
  let ownership: RemoteSupportOwnership | null = null;
  let serving = false;
  let foreign = false;
  let connected = true;
  let stopFails = false;
  const store = {
    async read() { return ownership; },
    async write(value: RemoteSupportOwnership) { ownership = value; },
    async remove() { ownership = null; },
  };
  const make = () => {
    const service = new RemoteSupportService({
      port: 12800, cloudflaredBinary: "custom-cloudflared", findBinary: (name) => name,
      store, startTimeoutMs: 30,
      spawn(command) { commands.push([...command]); const child = new Child(); children.push(child); spawned.resolve(child); return child; },
      async run(command) {
        commands.push([...command]);
        if (stopFails && command.at(-1) === "off") throw new Error("Access denied while disabling Serve");
        if (command[1] === "status") return JSON.stringify({ BackendState: connected ? "Running" : "NeedsLogin", Self: { ID: "node-id", DNSName: "my-node.tailnet.ts.net." } });
        if (command[2] === "status") return JSON.stringify({
          ...(serving || foreign ? { TCP: { "443": { HTTPS: true } }, Web: { "my-node.tailnet.ts.net:443": { Handlers: { "/": { Proxy: foreign ? "http://127.0.0.1:9999" : TARGET } } } } } : {}),
        });
        if (command.at(-1) === "off") serving = false;
        else serving = true;
        return "";
      },
      ...overrides,
    });
    created.push(service);
    return service;
  };
  return { service: make(), make, children, commands, store, spawned: spawned.promise, setForeign: () => { foreign = true; }, disconnect: () => { connected = false; }, failStop: () => { stopFails = true; } };
}

describe("remote support lifecycle", () => {
  test("VPS service methods never probe binaries, run commands, or spawn", async () => {
    const { service, commands } = harness({ findBinary() { throw new Error("must not probe"); } });
    process.env.LIANROUTER_DEPLOYMENT_MODE = "vps";
    for (const operation of [() => service.status(), () => service.start("cloudflared"), () => service.stop()]) {
      await expect(operation()).rejects.toMatchObject({ code: "remote_support_disabled" });
    }
    expect(commands).toEqual([]);
  });
  test("serializes duplicate cloudflared starts and stop, using argument arrays", async () => {
    const { service, children, commands, spawned } = harness();
    const first = service.start("cloudflared");
    const second = service.start("cloudflared");
    await spawned;
    children[0]!.emit(`api https://api.trycloudflare.com\n${URL}\n`);
    expect((await first).url).toBe(URL);
    expect((await second).url).toBe(URL);
    expect(getRuntimePublicBaseUrl()).toBe(URL);
    expect(commands).toEqual([["custom-cloudflared", "tunnel", "--url", TARGET, "--no-autoupdate"]]);
    expect((await service.stop()).active).toBeNull();
    expect(children[0]!.kills).toBe(1);
    expect(getRuntimePublicBaseUrl()).toBeNull();
  });
  test("stop queued during handshake wins after bounded start finishes", async () => {
    const { service, children, spawned } = harness();
    const started = service.start("cloudflared");
    const stopped = service.stop();
    await spawned;
    children[0]!.emit(URL);
    await started;
    expect((await stopped).active).toBeNull();
    expect(children[0]!.kills).toBe(1);
  });
  test("clears URL when the owned child exits", async () => {
    const { service, spawned } = harness();
    const started = service.start("cloudflared");
    const child = await spawned; child.emit(URL); await started;
    child.finish(1); await child.exited;
    const status = await service.status();
    expect(status.active).toBeNull();
    expect(status.message).toContain("exited");
    expect(getRuntimePublicBaseUrl()).toBeNull();
  });
  test("times out without treating Cloudflare API URL as a tunnel", async () => {
    vi.useFakeTimers();
    const { service, children, spawned } = harness();
    const started = service.start("cloudflared");
    const child = await spawned; child.emit("https://api.trycloudflare.com/tunnel");
    vi.advanceTimersByTime(31);
    await expect(started).rejects.toMatchObject({ code: "remote_support_unavailable" });
    expect(children[0]!.kills).toBe(1);
    expect((await service.status()).url).toBeNull();
  });
  test("missing one tool does not block the installed tool", async () => {
    const { service } = harness({ findBinary: (name) => name === "custom-cloudflared" ? null : name });
    expect((await service.status()).installed).toEqual({ cloudflared: false, tailscale: true });
    await expect(service.start("cloudflared")).rejects.toMatchObject({ code: "remote_support_not_installed" });
    expect((await service.start("tailscale")).active).toBe("tailscale");
  });
  test("restores only its verified persistent Tailscale handler across service restart", async () => {
    const { service, make, commands } = harness();
    const started = await service.start("tailscale");
    expect(started.url).toBe("https://my-node.tailnet.ts.net");
    expect(getRuntimePublicBaseUrl()).toBe(started.url);
    service.dispose();
    const restarted = make();
    expect((await restarted.status()).active).toBe("tailscale");
    await restarted.stop();
    expect(commands).toContainEqual(["tailscale", "serve", "--bg", "--https=443", "--set-path=/", TARGET]);
    expect(commands).toContainEqual(["tailscale", "serve", "--bg", "--https=443", "--set-path=/", "off"]);
    expect(commands.some((command) => command.includes("reset"))).toBe(false);
  });
  test("does not overwrite or stop an unrelated Tailscale handler", async () => {
    const { service, setForeign, commands } = harness();
    setForeign();
    await expect(service.start("tailscale")).rejects.toMatchObject({ code: "remote_support_conflict" });
    await service.stop();
    expect(commands.some((command) => command.at(-1) === "off")).toBe(false);
  });
  test("ownership change clears active URL and never disables replacement handler", async () => {
    const { service, setForeign, commands } = harness();
    await service.start("tailscale");
    setForeign();
    expect((await service.status()).active).toBeNull();
    expect(getRuntimePublicBaseUrl()).toBeNull();
    await service.stop();
    expect(commands.some((command) => command.at(-1) === "off")).toBe(false);
  });
  test("shows login requirement rather than advertising node DNS without a handler", async () => {
    const { service, disconnect, commands } = harness();
    disconnect();
    await expect(service.start("tailscale")).rejects.toMatchObject({ code: "remote_support_auth_required" });
    expect(commands.some((command) => command.includes("--bg"))).toBe(false);
  });
  test("reports daemon permission errors without claiming an active URL", async () => {
    const { service } = harness({ async run() { throw new Error("Access denied: configure Tailscale operator permissions"); } });
    await expect(service.start("tailscale")).rejects.toMatchObject({ code: "remote_support_unavailable" });
    expect((await service.status()).active).toBeNull();
    expect((await service.status()).message).toContain("Access denied");
    expect(getRuntimePublicBaseUrl()).toBeNull();
  });
  test("preserves ownership when disabling a live Tailscale handler fails", async () => {
    const { service, make, store, failStop } = harness();
    await service.start("tailscale");
    const owned = await store.read();
    expect(owned).not.toBeNull();
    failStop();
    await expect(service.stop()).rejects.toMatchObject({ code: "remote_support_unavailable" });
    service.dispose();
    expect((await make().status()).url).toBe("https://my-node.tailnet.ts.net");
    expect(await store.read()).toEqual(owned);
  });
});
