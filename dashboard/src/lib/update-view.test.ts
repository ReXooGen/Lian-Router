import { describe, expect, test } from "bun:test";

import type { UpdateStatus } from "./contracts";
import { versionLabel } from "./update-view";

function status(overrides: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    launcher: true,
    current: "2.2.2",
    latest: null,
    available: false,
    notesUrl: null,
    publishedAt: null,
    running: false,
    progress: null,
    ...overrides,
  };
}

describe("versionLabel", () => {
  test("names the running gateway rather than the build constant", () => {
    expect(versionLabel(status({ current: "2.2.2" }), "v2.2.0")).toBe("v2.2.2");
  });

  test("does not double the prefix when the gateway already reports one", () => {
    expect(versionLabel(status({ current: "v2.2.2" }), "v2.2.0")).toBe("v2.2.2");
  });

  test("falls back to the build label while the status is unavailable", () => {
    expect(versionLabel(undefined, "v2.2.2")).toBe("v2.2.2");
    expect(versionLabel(status({ current: "  " }), "v2.2.2")).toBe("v2.2.2");
  });
});

