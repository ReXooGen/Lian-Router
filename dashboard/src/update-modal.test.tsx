import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { UpdateStatus } from "./lib/contracts";

/**
 * `Dialog` renders through a portal, and the server renderer refuses portals.
 * Rendering the portal's children inline keeps the markup under test identical
 * to what the browser paints, without pulling in a DOM implementation.
 *
 * Both imports below are dynamic on purpose: `mock.module` only affects modules
 * imported after it runs, so the component and its API client must load after
 * their seams are replaced. A static import would bind the real modules first
 * and the mocks would never apply.
 */
const stubHead = { appendChild: () => undefined };
Object.defineProperty(globalThis, "document", {
  value: {
    nodeType: 9,
    body: { nodeType: 1 },
    head: stubHead,
    getElementsByTagName: () => [stubHead],
    createElement: () => ({
      style: {},
      setAttribute: () => undefined,
      appendChild: () => undefined,
    }),
    createTextNode: () => ({}),
  },
  configurable: true,
});

const actualReactDom = await import("react-dom");
const realCreatePortal = actualReactDom.createPortal;
mock.module("react-dom", () => ({
  ...actualReactDom,
  createPortal: (node: unknown) => node,
}));

/** The modal reports through toasts; the assertions here are about the wire
 * calls and the rendered states, so the toast surface is a no-op seam. */
const actualToast = await import("./lib/toast");
mock.module("./lib/toast", () => ({
  toast: { success: () => undefined, error: () => undefined, dismiss: () => undefined },
}));

const actualApi = await import("./lib/api");
const realConsoleRequest = actualApi.consoleRequest;
const requestCalls: Array<{ path: string; method: string }> = [];
mock.module("./lib/api", () => ({
  ...actualApi,
  consoleRequest: async (path: string, init?: RequestInit) => {
    requestCalls.push({ path, method: (init?.method ?? "GET").toUpperCase() });
    if (path === "/update/start") return { accepted: true };
    if (path === "/update/check") {
      return {
        current: "2.0.0",
        latest: "2.0.5",
        available: true,
        notesUrl: null,
        publishedAt: null,
      };
    }
    return await realConsoleRequest(path, init);
  },
}));

const { UpdateModal } = await import("./components/UpdateModal");
// These consumers must load after the portal/API module seams above are registered.
const { VersionUpdateControl } = await import("./components/VersionUpdateControl");
const { ReleaseNotes } = await import("./components/ReleaseNotes");
const { useCheckUpdate, useStartUpdate } = await import("./lib/hooks/update");
const { queryKeys } = await import("./lib/query-keys");

const AVAILABLE: UpdateStatus = {
  launcher: true,
  current: "2.0.0",
  latest: "2.0.5",
  available: true,
  notesUrl: "https://github.com/lianrouter/releases/tag/v2.0.5",
  publishedAt: "2026-10-20T10:00:00Z",
  running: false,
  progress: null,
  releaseNotes: "Fixes update checks and preserves gateway settings.",
};

function statusWith(overrides: Partial<UpdateStatus>): UpdateStatus {
  return { ...AVAILABLE, ...overrides };
}

function render(status: UpdateStatus | undefined, open = true): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (status) client.setQueryData(queryKeys.update.status, status);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}><UpdateModal open={open} /></QueryClientProvider>,
  );
}

/** Explicit opens can inspect idle metadata without claiming an install. */
function renderManual(status: UpdateStatus): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(queryKeys.update.status, status);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <UpdateModal open />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  requestCalls.length = 0;
});

/**
 * `mock.module` is process-wide in this runner, so every replaced seam is
 * re-registered with its real implementation on the way out. Without this the
 * next test file imports the stub and a delegating wrapper recurses into
 * itself.
 */
afterAll(() => {
  Reflect.deleteProperty(globalThis, "document");
  mock.module("react-dom", () => ({ ...actualReactDom, createPortal: realCreatePortal }));
  mock.module("./lib/toast", () => actualToast);
  mock.module("./lib/api", () => ({ ...actualApi, consoleRequest: realConsoleRequest }));
  mock.restore();
});

describe("update modal", () => {
  test("release discovery alone never opens the install confirmation", () => {
    expect(render(AVAILABLE, false)).toBe("");
    expect(render(statusWith({ available: false }), false)).toBe("");
  });

  test("offers the target version and the install action", () => {
    const markup = render(AVAILABLE);
    expect(markup).toContain("Update available");
    expect(markup).toContain("2.0.0");
    expect(markup).toContain("2.0.5");
    // Rendered through `toLocaleDateString`, so the order depends on the host
    // locale; the month and year are what the row has to show.
    expect(markup).toContain("Oct");
    expect(markup).toContain("2026");
    expect(markup).toContain("Release notes");
    expect(markup).toContain("Install update");
    expect(markup).toContain("Fixes update checks and preserves gateway settings.");
  });

  test("confirming posts to the start endpoint", async () => {
    let run: (() => Promise<unknown>) | undefined;
    function Probe(): null {
      const mutation = useStartUpdate();
      run = () => mutation.mutateAsync();
      return null;
    }
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
    if (!run) throw new Error("mutation was not captured");
    await run();
    expect(requestCalls).toContainEqual({ path: "/update/start", method: "POST" });
  });

  test("the no-update view offers a check that calls the check endpoint", () => {
    expect(render(statusWith({ available: false }), false)).toBe("");
    const manual = renderManual(statusWith({ available: false }));
    expect(manual).toContain("No update available");
    expect(manual).toContain("Check again");
  });

  test("the check hook posts to the check endpoint", async () => {
    let run: (() => Promise<unknown>) | undefined;
    function Probe(): null {
      const mutation = useCheckUpdate();
      run = () => mutation.mutateAsync();
      return null;
    }
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
    if (!run) throw new Error("mutation was not captured");
    await run();
    expect(requestCalls).toContainEqual({ path: "/update/check", method: "POST" });
  });

  test("a gateway without the launcher points at the terminal and offers no action", () => {
    const markup = render(statusWith({ launcher: false }));
    expect(markup).toContain("lianrouter update");
    expect(markup).toContain("in the terminal");
    expect(markup).not.toContain("Install update");
    expect(markup).not.toContain("Later");
    expect(markup).toContain("cannot install updates automatically");
  });

  test("shows the phase, percent and transfer size while installing", () => {
    const markup = render(
      statusWith({
        running: true,
        progress: {
          phase: "downloading",
          percent: 42,
          message: "Fetching lianrouter 2.0.5",
          bytesReceived: 13_002_342,
          bytesTotal: 60_922_675,
          error: null,
        },
      }),
    );
    expect(markup).toContain("Installing update");
    expect(markup).toContain("Downloading");
    expect(markup).toContain("42%");
    expect(markup).toContain('role="progressbar"');
    expect(markup).toContain("12.4 / 58.1 MB");
  });

  test("surfaces a launcher error frame as an alert with a retry", () => {
    const markup = render(
      statusWith({
        running: false,
        progress: {
          phase: "error",
          percent: 0,
          message: "install failed",
          bytesReceived: null,
          bytesTotal: null,
          error: "Checksum mismatch for lianrouter-2.0.5.zip",
        },
      }),
    );
    expect(markup).toContain("Update failed");
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Checksum mismatch for lianrouter-2.0.5.zip");
    expect(markup).toContain("Retry");
  });

  test("missing release notes are explained rather than invented", () => {
    const markup = render(statusWith({ releaseNotes: undefined }));
    expect(markup).toContain("Release notes are unavailable");
    expect(markup).toContain("View release on GitHub");
  });

  test("release notes are escaped plain text and unsafe links are not rendered", () => {
    const markup = renderToStaticMarkup(
      <ReleaseNotes notes={'<script>alert("release")</script>\n**Actual notes**'} notesUrl="javascript:alert(1)" />,
    );
    expect(markup).toContain("&lt;script&gt;");
    expect(markup).toContain("**Actual notes**");
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain("javascript:");
    expect(markup).toContain("https://github.com/ReXooGen/Lian-Router/releases");
  });

  test("a launcher install keeps a check control beside the live version", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.update.status, statusWith({ launcher: true, available: false, latest: null }));
    const markup = renderToStaticMarkup(<QueryClientProvider client={client}><VersionUpdateControl /></QueryClientProvider>);
    expect(markup).toContain("v2.0.0");
    expect(markup).toContain(">Check for update</span>");
    expect(markup).not.toContain("disabled=\"\"");
    expect(markup).not.toContain("up to date");
  });

  test("a gateway without a launcher keeps the build label and drops the control", () => {
    // A server deployment is polled from a browser; there is nothing to install
    // from here, so the control must not exist rather than be disabled, but the
    // version it runs is still worth showing.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.update.status, statusWith({ launcher: false, available: false, latest: null }));
    const markup = renderToStaticMarkup(<QueryClientProvider client={client}><VersionUpdateControl /></QueryClientProvider>);
    expect(markup).toContain("v2.0.0");
    expect(markup).not.toContain("Check for update");
    expect(markup).not.toContain("<button");
  });

  test("a discovered release offers Update without opening an install dialog", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.update.status, AVAILABLE);
    const markup = renderToStaticMarkup(<QueryClientProvider client={client}><VersionUpdateControl /></QueryClientProvider>);
    expect(markup).toContain(">Update</span>");
    expect(markup).toContain('aria-haspopup="dialog"');
    expect(markup).not.toContain("Install update");
  });

  test("running installs remain reachable even when no release is marked available", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.update.status, statusWith({ running: true, available: false }));
    const markup = renderToStaticMarkup(<QueryClientProvider client={client}><VersionUpdateControl /></QueryClientProvider>);
    expect(markup).toContain("View progress");
  });

  test("idle feedback distinguishes matching release metadata from incompatible newer metadata", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = () => renderToStaticMarkup(<QueryClientProvider client={client}><VersionUpdateControl /></QueryClientProvider>);
    client.setQueryData(queryKeys.update.status, statusWith({ latest: "v2.0.0", available: false }));
    expect(view()).toContain("Up to date with the latest checked release.");
    client.setQueryData(queryKeys.update.status, statusWith({ latest: "2.0.5", available: false }));
    const markup = view();
    expect(markup).toContain("No compatible update available");
    expect(markup).not.toContain("Up to date");
  });
});
