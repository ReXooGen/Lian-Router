import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Server } from "bun";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUpdateRoutes } from "../../src/console/update/routes";
import { LIANROUTER_VERSION } from "../../src/transport/version";
import type { AccessDecision } from "../../src/security/access-control";
import type { UpdateSource } from "../../cli/update/contracts";
import { UpdateCheckUnavailableError } from "../../cli/update/github-source";
import { createUpdateOperations } from "../../src/console/update/contracts";
import { checkLauncherUpdate, fetchLauncherUpdateState, readLauncherHandshake, startLauncherUpdate } from "../../src/console/update/launcher-client";

/**
 * Update routes against a real fake launcher.
 *
 * The fake is an actual `Bun.serve` on 127.0.0.1 with a real `control.json` on
 * disk, not a stubbed client: the handshake parse, the bearer header, the status
 * mapping, and the 409 path only mean anything when a socket and a file are
 * really involved.
 */

const operator: AccessDecision = {
  id: "user-1",
  tenantId: "tenant-1",
  scopes: ["dashboard:read", "dashboard:write"],
  admissionIdentity: "user-1",
};
const reader: AccessDecision = { ...operator, scopes: ["dashboard:read"] };

const LAUNCHER_HOME_ENV = "LIANROUTER_LAUNCHER_HOME";

const homes: string[] = [];
const servers: Array<Server<unknown>> = [];
const originalHome = process.env[LAUNCHER_HOME_ENV];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
  for (const home of homes.splice(0)) {
    await rm(home, { recursive: true, force: true });
  }
  if (originalHome === undefined) {
    delete process.env[LAUNCHER_HOME_ENV];
  } else {
    process.env[LAUNCHER_HOME_ENV] = originalHome;
  }
});

interface FakeLauncherOptions {
  readonly state?: unknown;
  readonly startStatus?: number;
  readonly startBody?: unknown;
  readonly checkStatus?: number;
  readonly checkBody?: unknown;
}

interface FakeLauncher {
  readonly home: string;
  readonly requests: Array<{ readonly path: string; readonly token: string | null }>;
}

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "lianrouter-update-"));
  homes.push(home);
  await mkdir(join(home, "run"), { recursive: true });
  return home;
}

async function writeHandshake(home: string, port: number, token = "test-token"): Promise<void> {
  await writeFile(
    join(home, "run", "control.json"),
    `${JSON.stringify({ port, pid: 4242, startedAt: Date.now(), token }, null, 2)}\n`,
    "utf8",
  );
}

async function startLauncher(options: FakeLauncherOptions = {}): Promise<FakeLauncher> {
  const home = await makeHome();
  const requests: Array<{ readonly path: string; readonly token: string | null }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      requests.push({ path: pathname, token: request.headers.get("x-lianrouter-control") });
      if (pathname === "/update/state") {
        return Response.json(
          options.state ?? { snapshot: null, progress: null, running: false },
        );
      }
      if (pathname === "/update/check") {
        const status = options.checkStatus ?? 200;
        return Response.json(
          options.checkBody ?? {
            current: "2.0.0",
            latest: "2.0.5",
            available: true,
            notesUrl: "https://github.com/lianrouter/lianrouter/releases/tag/v2.0.5",
            publishedAt: "2026-10-20T10:00:00Z",
          },
          { status },
        );
      }
      if (pathname === "/update/start") {
        const status = options.startStatus ?? 202;
        return Response.json(options.startBody ?? { accepted: true }, { status });
      }
      return Response.json({ error: `unknown route ${pathname}` }, { status: 404 });
    },
  });
  servers.push(server);
  const port = server.port;
  if (port === undefined) {
    throw new Error("fake launcher bound without a TCP port");
  }
  await writeHandshake(home, port);
  process.env[LAUNCHER_HOME_ENV] = home;
  return { home, requests };
}

function app(
  access: AccessDecision | undefined,
  audited: Array<Record<string, unknown>> = [],
  releaseSource?: UpdateSource,
) {
  return createUpdateRoutes({
    accessResolver: () => access,
    ...(releaseSource === undefined ? {} : { releaseSource }),
    auditSink: {
      async record(entry) {
        audited.push({
          action: entry.action,
          target: entry.target,
          detail: entry.detail,
        });
      },
    },
  });
}

describe("update routes", () => {
  test("reports no launcher when LIANROUTER_LAUNCHER_HOME is unset", async () => {
    delete process.env[LAUNCHER_HOME_ENV];

    const response = await app(reader).handle(new Request("http://console.test/update"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      launcher: false,
      current: LIANROUTER_VERSION,
      latest: null,
      available: false,
      notesUrl: null,
      releaseNotes: null,
      publishedAt: null,
      running: false,
      progress: null,
    });
  });

  test("round-trips a launcher reporting an available update", async () => {
    const launcher = await startLauncher({
      state: {
        snapshot: {
          current: "1.0.0",
          latest: "99.0.0",
          available: true,
          notesUrl: "https://github.com/lianrouter/lianrouter/releases/tag/v2.0.5",
          releaseNotes: "## Changes\nFix updater discovery.",
          publishedAt: "2026-10-20T10:00:00Z",
        },
        progress: {
          phase: "downloading",
          percent: 41,
          message: "downloading lianrouter-windows-x64.zip",
          bytesReceived: 1234,
          bytesTotal: 5678,
        },
        running: true,
      },
    });

    const response = await app(reader).handle(new Request("http://console.test/update"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      launcher: true,
      current: LIANROUTER_VERSION,
      latest: "99.0.0",
      available: true,
      notesUrl: "https://github.com/lianrouter/lianrouter/releases/tag/v2.0.5",
      releaseNotes: "## Changes\nFix updater discovery.",
      publishedAt: "2026-10-20T10:00:00Z",
      running: true,
      progress: {
        phase: "downloading",
        percent: 41,
        message: "downloading lianrouter-windows-x64.zip",
        bytesReceived: 1234,
        bytesTotal: 5678,
        error: null,
      },
    });
    // The token never leaves the gateway: it is not in the body, and the
    // launcher received it on the header.
    expect(launcher.requests).toEqual([{ path: "/update/state", token: "test-token" }]);
  });

  test("treats a malformed control file as no launcher", async () => {
    const home = await makeHome();
    process.env[LAUNCHER_HOME_ENV] = home;

    for (const body of [
      "{ not json",
      JSON.stringify({ port: "not-a-port", token: "t" }),
      JSON.stringify({ port: 4242 }),
      JSON.stringify({ port: 0, token: "t" }),
      JSON.stringify([]),
    ]) {
      await writeFile(join(home, "run", "control.json"), body, "utf8");
      const response = await app(reader).handle(new Request("http://console.test/update"));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        launcher: false,
        available: false,
        running: false,
        progress: null,
      });
    }
  });

  test("accepts a start, audits it, and answers 202", async () => {
    const audited: Array<Record<string, unknown>> = [];
    await startLauncher({
      state: {
        snapshot: { current: "2.0.0", latest: "2.0.5", available: true },
        progress: null,
        running: false,
      },
    });

    const response = await app(operator, audited).handle(
      new Request("http://console.test/update/start", { method: "POST" }),
    );

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });
    expect(audited).toEqual([
      {
        action: "settings.update.started",
        target: LIANROUTER_VERSION,
        detail: { latest: "2.0.5" },
      },
    ]);
  });

  test("maps a launcher 409 to update_in_progress", async () => {
    const audited: Array<Record<string, unknown>> = [];
    await startLauncher({
      startStatus: 409,
      startBody: { error: "an update is already running" },
    });

    const response = await app(operator, audited).handle(
      new Request("http://console.test/update/start", { method: "POST" }),
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "update_in_progress",
      error: "lianrouter Error: an update is already running",
    });
    expect(audited).toEqual([]);
  });

  test("refuses a start with no launcher", async () => {
    delete process.env[LAUNCHER_HOME_ENV];

    const response = await app(operator).handle(
      new Request("http://console.test/update/start", { method: "POST" }),
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "launcher_unavailable" });
  });

  test("requires dashboard:write to start", async () => {
    const audited: Array<Record<string, unknown>> = [];
    await startLauncher();

    const response = await app(reader, audited).handle(
      new Request("http://console.test/update/start", { method: "POST" }),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "insufficient_scope" });
    expect(audited).toEqual([]);
  });

  test("rejects an unauthenticated caller", async () => {
    const response = await app(undefined).handle(new Request("http://console.test/update"));

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "unauthorized" });
  });
});

describe("POST /update/check", () => {
  test("proxies the launcher's check and returns the snapshot", async () => {
    const audited: Array<Record<string, unknown>> = [];
    const launcher = await startLauncher();

    const response = await app(reader, audited).handle(
      new Request("http://console.test/update/check", { method: "POST" }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      current: LIANROUTER_VERSION,
      latest: "2.0.5",
      available: false,
      notesUrl: "https://github.com/lianrouter/lianrouter/releases/tag/v2.0.5",
      releaseNotes: null,
      publishedAt: "2026-10-20T10:00:00Z",
    });
    expect(launcher.requests).toEqual([{ path: "/update/check", token: "test-token" }]);
    // Read-shaped: no audit row, unlike `start`.
    expect(audited).toEqual([]);
  });

  test("checks GitHub metadata without a launcher, caches status, and still refuses installation", async () => {
    delete process.env[LAUNCHER_HOME_ENV];
    const source: UpdateSource = {
      async fetchLatest(channel) {
        expect(channel).toBe("stable");
        return {
          version: "99.0.0",
          notesUrl: "https://github.com/ReXooGen/Lian-Router/releases/tag/v99.0.0",
          releaseNotes: "Fix update discovery.",
          assets: [{ name: `lianrouter-${process.platform}-${process.arch}.zip`, url: "https://example.invalid/archive.zip", size: 1 }],
        };
      },
    };
    const routes = app(operator, [], source);
    const response = await routes.handle(new Request("http://console.test/update/check", { method: "POST" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      current: LIANROUTER_VERSION,
      latest: "99.0.0",
      available: true,
      releaseNotes: "Fix update discovery.",
    });
    const status = await routes.handle(new Request("http://console.test/update"));
    expect(await status.json()).toMatchObject({ launcher: false, latest: "99.0.0", available: true, releaseNotes: "Fix update discovery." });
    const start = await routes.handle(new Request("http://console.test/update/start", { method: "POST" }));
    expect(start.status).toBe(503);
    expect(await start.json()).toMatchObject({ code: "launcher_unavailable" });
  });

  test("shares one manual metadata read and retains only the last successful result", async () => {
    delete process.env[LAUNCHER_HOME_ENV];
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let checks = 0;
    const source: UpdateSource = { async fetchLatest() {
      checks += 1;
      if (checks > 1) throw new UpdateCheckUnavailableError("release feed unreachable");
      started.resolve();
      await gate.promise;
      return { version: "99.0.0", releaseNotes: "Last successful notes", assets: [] };
    } };
    const operations = createUpdateOperations({ accessResolver: () => reader, releaseSource: source });
    const first = operations.check(reader);
    const second = operations.check(reader);
    await started.promise;
    gate.resolve();
    expect(await first).toMatchObject({ latest: "99.0.0" });
    expect(await second).toMatchObject({ latest: "99.0.0" });
    expect(checks).toBe(1);
    await expect(operations.check(reader)).rejects.toThrow("release feed unreachable");
    expect(await operations.status(reader)).toMatchObject({ latest: "99.0.0", releaseNotes: "Last successful notes" });
  });

  test("allows the synchronous check to outlast its ten-second release fetch without extending other control calls", async () => {
    const launcher = await startLauncher();
    const handshake = await readLauncherHandshake(launcher.home);
    if (handshake === undefined) throw new Error("fake launcher handshake missing");
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadlines: number[] = [];
    const deadlineSpy = spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      deadlines.push(milliseconds);
      return timeout(milliseconds);
    });
    try {
      expect((await checkLauncherUpdate(handshake)).ok).toBe(true);
      expect((await fetchLauncherUpdateState(handshake)).ok).toBe(true);
      expect((await startLauncherUpdate(handshake)).ok).toBe(true);
      expect(deadlines).toEqual([15_000, 5_000, 5_000]);
    } finally {
      deadlineSpy.mockRestore();
    }
  });

  test("passes launcher check notes as bounded inert text", async () => {
    await startLauncher({ checkBody: {
      current: "1.0.0", latest: "99.0.0", available: true,
      releaseNotes: "<script>literal text</script>\n" + "x".repeat(20_000),
    } });
    const routes = app(reader);
    const response = await routes.handle(new Request("http://console.test/update/check", { method: "POST" }));
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("releaseNotes" in body) || typeof body.releaseNotes !== "string") {
      throw new Error("check did not return text release notes");
    }
    expect(body.releaseNotes.startsWith("<script>literal text</script>")).toBe(true);
    expect(Buffer.byteLength(body.releaseNotes, "utf8")).toBeLessThanOrEqual(16_384);
    const status = await routes.handle(new Request("http://console.test/update"));
    expect(await status.json()).toMatchObject({ latest: "99.0.0", releaseNotes: body.releaseNotes });
  });

  test("uses the existing GitHub source by default for manual checks", async () => {
    delete process.env[LAUNCHER_HOME_ENV];
    // A fresh process is required: the source reads its endpoint at module load.
    const script = `
      import { createUpdateOperations } from ${JSON.stringify(new URL("../../src/console/update/contracts.ts", import.meta.url).href)};
      const operations = createUpdateOperations({ accessResolver: () => undefined });
      const result = await operations.check(${JSON.stringify(reader)});
      console.log(JSON.stringify(result));
    `;
    const feed = Bun.serve({ port: 0, fetch: () => Response.json([{
      tag_name: "v99.0.0", html_url: "https://example.invalid/release", body: "GitHub notes", prerelease: false, draft: false,
      assets: [{ name: `lianrouter-${process.platform}-${process.arch}.zip`, browser_download_url: "https://example.invalid/archive.zip", size: 1 }],
    }]) });
    servers.push(feed);
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, LIANROUTER_UPDATE_BASE_URL: `http://127.0.0.1:${feed.port}/releases`, LIANROUTER_LAUNCHER_HOME: "" },
      stdout: "pipe", stderr: "pipe",
    });
    const stdout = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited, stderr).toBe(0);
    expect(JSON.parse(stdout.trim())).toMatchObject({ latest: "99.0.0", available: true, releaseNotes: "GitHub notes" });
  });

  test("reports an unavailable manual check instead of claiming up to date", async () => {
    delete process.env[LAUNCHER_HOME_ENV];
    const source: UpdateSource = { async fetchLatest() { throw new UpdateCheckUnavailableError("release feed rate limited; try again later", 429); } };
    const routes = app(reader, [], source);
    const response = await routes.handle(new Request("http://console.test/update/check", { method: "POST" }));
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ code: "update_check_unavailable" });
    const status = await routes.handle(new Request("http://console.test/update"));
    expect(await status.json()).toMatchObject({ latest: null, available: false });
  });

  test("falls back to metadata when a stale launcher handshake cannot be reached", async () => {
    const home = await makeHome();
    await writeHandshake(home, 1);
    process.env[LAUNCHER_HOME_ENV] = home;
    const source: UpdateSource = { async fetchLatest() { return { version: "99.0.0", assets: [] }; } };
    const response = await app(reader, [], source).handle(new Request("http://console.test/update/check", { method: "POST" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ latest: "99.0.0", available: false, releaseNotes: null });
  });

  test("maps an in-flight install to 409 update_in_progress", async () => {
    await startLauncher({
      checkStatus: 409,
      checkBody: { error: "an update is already running" },
    });

    const response = await app(reader).handle(
      new Request("http://console.test/update/check", { method: "POST" }),
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "update_in_progress" });
  });

  test("maps a failed check to 502 launcher_error", async () => {
    await startLauncher({
      checkStatus: 502,
      checkBody: { error: "update check failed: release feed unreachable" },
    });

    const response = await app(reader).handle(
      new Request("http://console.test/update/check", { method: "POST" }),
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ code: "launcher_error" });
  });

  test("rejects a body that is not a snapshot instead of claiming up to date", async () => {
    await startLauncher({ checkBody: { current: "2.0.0" } });

    const response = await app(reader).handle(
      new Request("http://console.test/update/check", { method: "POST" }),
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ code: "launcher_error" });
  });

  test("requires dashboard:read, which the reader scope satisfies", async () => {
    await startLauncher();
    const response = await app(reader).handle(
      new Request("http://console.test/update/check", { method: "POST" }),
    );

    expect(response.status).toBe(200);
  });

  test("rejects an unauthenticated caller", async () => {
    const response = await app(undefined).handle(
      new Request("http://console.test/update/check", { method: "POST" }),
    );

    expect(response.status).toBe(401);
  });
});
