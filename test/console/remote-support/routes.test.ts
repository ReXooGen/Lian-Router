import { afterEach, describe, expect, test } from "bun:test";
import { createRemoteSupportRoutes } from "../../../src/console/remote-support/routes";
import type { RemoteSupportStatus } from "../../../src/console/remote-support/contracts";
import type { AccessDecision } from "../../../src/security/access-control";
import { isRemoteSupportEnabled, resolveDeploymentMode } from "../../../src/runtime/deployment-mode";

const originalMode = process.env.LIANROUTER_DEPLOYMENT_MODE;
afterEach(() => {
  if (originalMode === undefined) delete process.env.LIANROUTER_DEPLOYMENT_MODE;
  else process.env.LIANROUTER_DEPLOYMENT_MODE = originalMode;
});
const operator: AccessDecision = {
  id: "operator", tenantId: "tenant", admissionIdentity: "operator",
  scopes: ["platform:admin", "dashboard:read", "dashboard:write"],
};
const status: RemoteSupportStatus = {
  active: null, url: null, blocker: null, message: null, port: 12800,
  installed: { cloudflared: true, tailscale: false },
};
function app(access: AccessDecision | undefined) {
  const calls: string[] = [];
  const audited: string[] = [];
  const routes = createRemoteSupportRoutes({
    accessResolver: () => access,
    service: {
      async status() { calls.push("status"); return status; },
      async start(tool) { calls.push(tool); return { ...status, active: tool }; },
      async stop() { calls.push("stop"); return status; },
    },
    auditSink: { async record(entry) { audited.push(entry.action); } },
  });
  return { routes, calls, audited };
}
function request(path: string, body?: unknown) {
  return new Request(`http://console.test${path}`, body === undefined ? {} : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

describe("remote support authorization", () => {
  test("deployment mode fails closed unless explicitly local", () => {
    for (const mode of [undefined, "", "LOCAL", "vps", "typo"]) {
      if (mode === undefined) delete process.env.LIANROUTER_DEPLOYMENT_MODE;
      else process.env.LIANROUTER_DEPLOYMENT_MODE = mode;
      expect(resolveDeploymentMode()).toBe("vps");
      expect(isRemoteSupportEnabled()).toBe(false);
    }
    process.env.LIANROUTER_DEPLOYMENT_MODE = "local";
    expect(resolveDeploymentMode()).toBe("local");
    expect(isRemoteSupportEnabled()).toBe(true);
  });
  test("every VPS endpoint refuses access without invoking service", async () => {
    process.env.LIANROUTER_DEPLOYMENT_MODE = "vps";
    const { routes, calls } = app(operator);
    for (const req of [request("/remote-support"), request("/remote-support/start", { tool: "cloudflared" }),
      new Request("http://console.test/remote-support/stop", { method: "POST" })]) {
      const response = await routes.handle(req);
      expect(response.status).toBe(404);
      expect((await response.json()).code).toBe("remote_support_disabled");
    }
    expect(calls).toEqual([]);
  });
  test("requires tenant-bound platform administrator, not recipient keys", async () => {
    process.env.LIANROUTER_DEPLOYMENT_MODE = "local";
    for (const access of [undefined, { ...operator, scopes: ["dashboard:read", "dashboard:write"] },
      { ...operator, tenantId: null }] as (AccessDecision | undefined)[]) {
      const { routes, calls } = app(access);
      for (const req of [request("/remote-support"), request("/remote-support/start", { tool: "tailscale" }),
        new Request("http://console.test/remote-support/stop", { method: "POST" })]) {
        expect((await routes.handle(req)).status).toBe(access ? 403 : 401);
      }
      expect(calls).toEqual([]);
    }
  });
  test("returns status and audits typed start and stop", async () => {
    process.env.LIANROUTER_DEPLOYMENT_MODE = "local";
    const { routes, calls, audited } = app(operator);
    expect(await (await routes.handle(request("/remote-support"))).json()).toEqual(status);
    expect((await routes.handle(request("/remote-support/start", { tool: "tailscale" }))).status).toBe(200);
    expect((await routes.handle(new Request("http://console.test/remote-support/stop", { method: "POST" }))).status).toBe(200);
    expect(calls).toEqual(["status", "tailscale", "stop"]);
    expect(audited).toEqual(["remote_support.started", "remote_support.stopped"]);
  });
  test("rejects arbitrary command names", async () => {
    process.env.LIANROUTER_DEPLOYMENT_MODE = "local";
    const { routes, calls } = app(operator);
    expect((await routes.handle(request("/remote-support/start", { tool: "tailscale; rm -rf /" }))).status).toBe(422);
    expect(calls).toEqual([]);
  });
});
