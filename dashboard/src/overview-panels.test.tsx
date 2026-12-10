import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider, type UseMutationResult } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import Overview from "./routes/Overview";
import { CompressionPanel } from "./components/CompressionPanel";
import { RemoteSupportPanel } from "./components/RemoteSupportPanel";
import { useRemoteSupportStatus, useStartRemoteSupport, useStopRemoteSupport } from "./lib/hooks/remote-support";
import { useUpdateRuntimeSettings } from "./lib/hooks/settings";
import { queryKeys } from "./lib/query-keys";
import type { RuntimeSettingsResponse } from "./lib/contracts";
import type { RemoteSupportStatus } from "../../src/console/remote-support/contracts";
import type { ApiErrorShape } from "./lib/api";
import type { UpdateRuntimeSettingsRequest } from "./lib/contracts";
import type { RemoteSupportTool } from "../../src/console/remote-support/contracts";

const originalFetch = globalThis.fetch;
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

const settings: RuntimeSettingsResponse = {
  redisModeActual: "single_instance_local",
  tenantConcurrencyLimit: null,
  thinkingNormalizationEnabled: false,
  responsesReasoningSummary: "auto",
  telemetryPayloads: "bounded",
  privacyMode: "masked",
  rtkPruneEnabled: true,
  rtkPruneLevel: "lite",
  ponyTailEnabled: false,
  ponyTailLevel: "ultra",
  updatedAt: "2026-12-11T00:00:00.000Z",
};
const status: RemoteSupportStatus = {
  active: null, url: null, blocker: null, message: null, port: 12800,
  installed: { cloudflared: true, tailscale: false },
};
function client(): QueryClient {
  // SSR never mounts an observer or settles its automatic mount refetch. Preserve
  // preloaded error snapshots so these tests exercise the consumer's error UI.
  return new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity }, mutations: { retry: false } } });
}
function render(queryClient: QueryClient, child: ReactNode): string {
  return renderToStaticMarkup(<QueryClientProvider client={queryClient}>{child}</QueryClientProvider>);
}
function local(queryClient: QueryClient): void {
  queryClient.setQueryData(queryKeys.capabilities.current, { remoteSupport: true, deploymentMode: "local" });
  queryClient.setQueryData(queryKeys.remoteSupport.status, status);
}

describe("Overview compression", () => {
  test("renders persisted independent switches and levels with a quality warning", () => {
    const queryClient = client();
    queryClient.setQueryData(queryKeys.settings.runtime, settings);
    const html = render(queryClient, <CompressionPanel />);
    expect(html).toContain("Compression");
    expect(html).toMatch(/aria-checked="true" aria-label="Prune tool output \(RTK\)"/);
    expect(html).toMatch(/aria-checked="false" aria-label="PonyTail \(system directive\)"/);
    expect(html).toContain("Lite");
    expect(html).toContain("Ultra");
    expect(html).toContain("quality");
  });

  test("keeps a loading state rather than inventing settings", () => {
    const html = render(client(), <CompressionPanel />);
    expect(html).toContain("Loading compression settings");
    expect(html).not.toContain('role="switch"');
  });

  test("renders a settings failure and a retry action", async () => {
    const queryClient = client();
    await queryClient.fetchQuery({ queryKey: queryKeys.settings.runtime, queryFn: () => Promise.reject({ message: "Settings are unavailable" }) }).catch(() => undefined);
    const html = render(queryClient, <CompressionPanel />);
    expect(html).toContain("Settings are unavailable");
    expect(html).toContain("Retry");
  });

  test("persists one field without optimistic success on rejection", async () => {
    const queryClient = client();
    queryClient.setQueryData(queryKeys.settings.runtime, settings);
    let mutation!: UseMutationResult<RuntimeSettingsResponse, ApiErrorShape, UpdateRuntimeSettingsRequest>;
    function Probe() { mutation = useUpdateRuntimeSettings(); return null; }
    render(queryClient, <Probe />);
    let body: string | undefined;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      body = init?.body as string;
      return Response.json({ error: "Compression permission denied" }, { status: 400 });
    }) as typeof fetch;
    await expect(mutation.mutateAsync({ ponyTailEnabled: true })).rejects.toMatchObject({ message: "Compression permission denied" });
    expect(JSON.parse(body!)).toEqual({ ponyTailEnabled: true });
    expect(queryClient.getQueryData<RuntimeSettingsResponse>(queryKeys.settings.runtime)).toEqual(settings);
  });
});

function renderOverview(queryClient: QueryClient): string {
  Object.defineProperty(globalThis, "window", { value: { location: { origin: "http://127.0.0.1:12800" } }, configurable: true });
  return render(queryClient, <MemoryRouter><Overview /></MemoryRouter>);
}

describe("Overview remote support", () => {
  test.each([undefined, { remoteSupport: false, deploymentMode: "vps" }, { remoteSupport: false, deploymentMode: "local" }, { remoteSupport: true, deploymentMode: "vps" }])("hides remote UI and disables the endpoint query without local capability (%j)", (capability) => {
    const queryClient = client();
    if (capability) queryClient.setQueryData(queryKeys.capabilities.current, capability);
    let enabled: boolean | undefined;
    function Probe() { enabled = useRemoteSupportStatus().isEnabled; return <RemoteSupportPanel />; }
    expect(render(queryClient, <Probe />)).toBe("");
    expect(enabled).toBe(false);
  });

  test("advertises the cached active remote URL only on Local without a duplicate Tunnel control", () => {
    const queryClient = client();
    local(queryClient);
    queryClient.setQueryData(queryKeys.remoteSupport.status, { ...status, active: "cloudflared", url: "https://example.trycloudflare.com" });
    const html = renderOverview(queryClient);
    expect(html).toContain("https://example.trycloudflare.com/v1");
    expect(html).not.toContain('aria-label="Tunnel"');
    queryClient.setQueryData(queryKeys.capabilities.current, { remoteSupport: false, deploymentMode: "vps" });
    const vps = renderOverview(queryClient);
    expect(vps).toContain("http://127.0.0.1:12800/v1");
    expect(vps).not.toContain("example.trycloudflare.com");
    expect(vps).not.toContain("Remote Support");
  });

  test("shows a remote status error with retry rather than claiming readiness", async () => {
    const queryClient = client();
    queryClient.setQueryData(queryKeys.capabilities.current, { remoteSupport: true, deploymentMode: "local" });
    await queryClient.fetchQuery({ queryKey: queryKeys.remoteSupport.status, queryFn: () => Promise.reject({ message: "Remote status unavailable" }) }).catch(() => undefined);
    const html = render(queryClient, <RemoteSupportPanel />);
    expect(html).toContain("Remote status unavailable");
    expect(html).toContain("Retry");
    expect(html).not.toContain("Installed · inactive");
  });

  test("renders local readiness without offering automatic installation", () => {
    const queryClient = client();
    local(queryClient);
    const html = render(queryClient, <RemoteSupportPanel />);
    expect(html).toContain("Remote Support");
    expect(html).toContain("cloudflared");
    expect(html).toContain("Tailscale");
    expect(html).toContain("Not installed");
    expect(html).toContain("trusted proxy");
    expect(html).not.toContain("Install now");
  });

  test("shows the active URL, stop action, and recorded server blocker", () => {
    const queryClient = client();
    local(queryClient);
    queryClient.setQueryData(queryKeys.remoteSupport.status, { ...status, active: "cloudflared", url: "https://example.trycloudflare.com", blocker: "Tailscale needs authentication" });
    const html = render(queryClient, <RemoteSupportPanel />);
    expect(html).toContain("https://example.trycloudflare.com");
    expect(html).toContain("Copy URL");
    expect(html).toContain("Stop");
    expect(html).toContain("Tailscale needs authentication");
  });

  test("start and stop use the shared status cache and stop has no body", async () => {
    const queryClient = client();
    local(queryClient);
    let start!: UseMutationResult<RemoteSupportStatus, ApiErrorShape, RemoteSupportTool>;
    let stop!: UseMutationResult<RemoteSupportStatus, ApiErrorShape, void>;
    function Probe() { start = useStartRemoteSupport(); stop = useStopRemoteSupport(); return null; }
    render(queryClient, <Probe />);
    const calls: Array<{ path: string; method?: string; body: BodyInit | null | undefined }> = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      calls.push({ path: String(input), method: init?.method, body: init?.body });
      return Response.json(String(input).endsWith("/start") ? { ...status, active: "cloudflared", url: "https://example.trycloudflare.com" } : status);
    }) as typeof fetch;
    await start.mutateAsync("cloudflared");
    expect(queryClient.getQueryData<RemoteSupportStatus>(queryKeys.remoteSupport.status)?.active).toBe("cloudflared");
    await stop.mutateAsync();
    expect(calls).toEqual([
      { path: "/console/api/remote-support/start", method: "POST", body: JSON.stringify({ tool: "cloudflared" }) },
      { path: "/console/api/remote-support/stop", method: "POST", body: undefined },
    ]);
    expect(queryClient.getQueryData<RemoteSupportStatus>(queryKeys.remoteSupport.status)).toEqual(status);
  });

  test("preserves the server's start failure instead of claiming success", async () => {
    const queryClient = client();
    local(queryClient);
    let start!: UseMutationResult<RemoteSupportStatus, ApiErrorShape, RemoteSupportTool>;
    function Probe() { start = useStartRemoteSupport(); return null; }
    render(queryClient, <Probe />);
    globalThis.fetch = (async () => Response.json({ error: "Tailscale is not logged in" }, { status: 409 })) as unknown as typeof fetch;
    await expect(start.mutateAsync("tailscale")).rejects.toMatchObject({ message: "Tailscale is not logged in" });
    expect(queryClient.getQueryData<RemoteSupportStatus>(queryKeys.remoteSupport.status)?.active).toBeNull();
  });
});
