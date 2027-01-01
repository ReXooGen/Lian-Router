import { describe, expect, test } from "bun:test";
import { createElement, type ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { createXingchiSessionGuard } from "./xingchi-reconnect";
import { xingchiSessionError } from "./xingchi-session-errors";
import { jsonResponse } from "../../lib/test-helpers";
import type { ProviderAccountResponse } from "../../lib/contracts";
import type { XingchiVendorKeyCandidate } from "../../lib/hooks/xingchi-key-creation";
import { useImportXingchiVendorKeys, useXingchiVendorKeys } from "../../lib/hooks/xingchi-key-creation";
import {
  importableXingchiKeyIds,
  selectedXingchiImportKeyIds,
  toggleAllImportableXingchiKeys,
  XingchiImportKeyRows,
  XingchiImportKeySelectAll,
} from "./XingchiImportKeysDialog";
import {
  toggleAllXingchiProviderAccounts,
  XingchiProviderAccountsSelectAll,
  XingchiVendorAccountsBulkToolbar,
} from "./XingchiVendorSessionsList";
import { toggleExternalAccountSelection } from "./Accounts";
import { XingchiVendorSessionsList } from "./XingchiVendorSessionsList";

function renderWithClient(element: ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, element));
}


describe("selected vendor-key import", () => {
  test("defaults to no selected keys and submits only explicitly selected importable ids", () => {
    const candidates: readonly XingchiVendorKeyCandidate[] = [
      { id: "candidate-a", name: "Alpha", importable: true },
      { id: "candidate-b", name: "Unavailable", importable: false },
      { id: "candidate-c", name: "Gamma", importable: true },
    ];
    expect(selectedXingchiImportKeyIds(candidates, new Set())).toEqual([]);
    expect(selectedXingchiImportKeyIds(candidates, new Set(["candidate-c", "candidate-b", "foreign-id"]))).toEqual(["candidate-c"]);
    expect(selectedXingchiImportKeyIds(candidates.slice(0, 1), new Set(["candidate-c"]))).toEqual([]);
    expect(selectedXingchiImportKeyIds([...candidates, candidates[0]!], new Set(["candidate-a"]))).toEqual(["candidate-a"]);
  });

  test("preview loads metadata only for its exact session and import POST sends subset keyIds", async () => {
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (String(input).includes("/keys")) return jsonResponse({ keys: [{ id: "only-this-id", name: "Safe name", importable: true }] });
      return jsonResponse({ imported: 1, duplicates: 0, unavailable: 0, failed: 0, results: [{ name: "Safe name", status: "imported" }] });
    }) as typeof fetch;

    try {
      let refetch: (() => Promise<unknown>) | undefined;
      let mutate: ((variables: unknown) => Promise<unknown>) | undefined;
      function Capture(): null {
        refetch = useXingchiVendorKeys("session-exact").refetch as unknown as () => Promise<unknown>;
        mutate = useImportXingchiVendorKeys().mutateAsync as unknown as (variables: unknown) => Promise<unknown>;
        return null;
      }
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Capture)));
      if (!refetch || !mutate) throw new Error("Xingchi import hooks were not captured");
      await refetch();
      await mutate({ sessionId: "session-exact", keyIds: ["only-this-id"] });
      expect(requests).toHaveLength(2);
      expect(requests[0]!.url).toContain("/quota/xingchi-vendor-sessions/session-exact/keys");
      expect(requests[0]!.method).toBe("GET");
      expect(requests[1]!.url).toContain("/quota/xingchi-vendor-sessions/session-exact/import-keys");
      expect(requests[1]!.method).toBe("POST");
      expect(requests[1]!.body).toEqual({ keyIds: ["only-this-id"] });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("shared guard rejects other session operations until selection is released", () => {
    const guard = createXingchiSessionGuard();
    expect(guard.acquire()).toBe(true);
    expect(guard.acquire()).toBe(false);
    guard.release();
    expect(guard.acquire()).toBe(true);
  });

  test("metadata queries are session-scoped and a failed import remains rejected with safe view", async () => {
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return jsonResponse({ code: "invalid_key_selection", message: "DO_NOT_RENDER_VENDOR_BODY" }, 400);
    }) as typeof fetch;
    try {
      let importKeys: ((variables: { sessionId: string; keyIds: readonly string[] }) => Promise<unknown>) | undefined;
      function Capture(): null {
        useXingchiVendorKeys(null);
        importKeys = useImportXingchiVendorKeys().mutateAsync;
        return null;
      }
      renderWithClient(createElement(Capture));
      expect(requests).toEqual([]);
      if (!importKeys) throw new Error("Import hook missing");
      await expect(importKeys({ sessionId: "other-session", keyIds: ["selected-only"] })).rejects.toMatchObject({ code: "invalid_key_selection" });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain("/other-session/import-keys");
      const view = xingchiSessionError("import", { status: 400, code: "invalid_key_selection", message: "DO_NOT_RENDER_VENDOR_BODY" });
      expect(view.text).not.toContain("DO_NOT_RENDER");
      expect(view.suggestReconnect).toBe(false);
      expect(view.retryable).toBe(true);
    } finally { globalThis.fetch = originalFetch; }
  });

  test("empty or duplicate selection never sends an import POST", async () => {
    const originalFetch = globalThis.fetch;
    let posted = 0;
    globalThis.fetch = Object.assign(async () => { posted++; return jsonResponse({}); }, { preconnect: originalFetch.preconnect });
    try {
      let importKeys: ((variables: { sessionId: string; keyIds: readonly string[] }) => Promise<unknown>) | undefined;
      function Capture(): null {
        importKeys = useImportXingchiVendorKeys().mutateAsync;
        return null;
      }
      renderWithClient(createElement(Capture));
      if (!importKeys) throw new Error("Import hook missing");
      for (const keyIds of [[], ["same", "same"]]) {
        await expect(importKeys({ sessionId: "exact-session", keyIds })).rejects.toMatchObject({ code: "invalid_request" });
      }
      expect(posted).toBe(0);
    } finally { globalThis.fetch = originalFetch; }
  });
});

describe("vendor group display in the import dialog", () => {
  const grouped: readonly XingchiVendorKeyCandidate[] = [
    { id: "a", name: "Alpha", importable: true, groupId: "3", groupName: "openAI" },
    { id: "b", name: "Beta", importable: true, groupId: null, groupName: "claude" },
    { id: "c", name: "Gamma", importable: false, groupId: null, groupName: null },
  ];

  test("group chip renders next to the key name only when groupName is present", () => {
    const html = renderToStaticMarkup(createElement(XingchiImportKeyRows, {
      keys: grouped,
      selected: new Set<string>(),
      busy: false,
      isFetching: false,
      onToggle: () => {},
    }));
    expect(html).toContain("openAI");
    expect(html).toContain("claude");
    expect(html).toContain("Available to import");
    expect(html).toContain("Unavailable from vendor; cannot be selected");
    // section heading + chip + aria-label for the single openAI row
    expect(html.match(/openAI/g)).toHaveLength(3);
    expect(html).not.toContain("group null");
  });

  test("no group markup is emitted when every candidate has a null group", () => {
    const html = renderToStaticMarkup(createElement(XingchiImportKeyRows, {
      keys: [{ id: "a", name: "Alpha", importable: true, groupId: null, groupName: null }],
      selected: new Set<string>(),
      busy: false,
      isFetching: false,
      onToggle: () => {},
    }));
    expect(html).toContain("Alpha");
    expect(html).not.toContain("(group");
    expect(html.match(/border-radius:9999px/g) ?? []).toHaveLength(0);
  });

  test("checkbox aria-label carries the group and selection stays id-only", () => {
    const html = renderToStaticMarkup(createElement(XingchiImportKeyRows, {
      keys: grouped,
      selected: new Set(["a"]),
      busy: false,
      isFetching: false,
      onToggle: () => {},
    }));
    expect(html).toContain('aria-label="Select Alpha (group openAI)"');
    expect(html).toContain('aria-label="Gamma unavailable"');
    expect(selectedXingchiImportKeyIds(grouped, new Set(["a", "b", "c"]))).toEqual(["a", "b"]);
  });
});

describe("select all persisted Xingchi API keys", () => {
  const ids = ["session-a-key-1", "session-a-key-2", "session-b-key-1"];

  test("select-all is rendered above persisted keys inside multiple vendor sessions", () => {
    const sessions = [
      { id: "session-a", email: "a@example.test", status: "connected" as const, connectedAt: "2026-01-01T00:00:00Z" },
      { id: "session-b", email: "b@example.test", status: "connected" as const, connectedAt: "2026-01-02T00:00:00Z" },
    ];
    const accounts: ProviderAccountResponse[] = ids.map((id, index) => ({
      id,
      vendorSessionId: index < 2 ? "session-a" : "session-b",
    } as ProviderAccountResponse));
    const html = renderWithClient(createElement(XingchiVendorSessionsList, {
      providerId: "xingchi",
      sessions,
      providerAccounts: accounts,
      localAllowed: false,
      browserAvailable: false,
      onCreateKey: () => {},
      onImport: async () => ({ imported: 0, duplicates: 0, unavailable: 0, failed: 0, results: [] }),
      onReconnectComplete: async () => {},
      renderAccounts: (group) => createElement("div", null, ...group.map((account) => createElement("input", {
        key: account.id,
        type: "checkbox",
        "aria-label": `Select account ${account.id}`,
      }))),
    }));
    const control = html.indexOf('aria-label="Select all API keys"');
    expect(control).toBeGreaterThan(html.indexOf("Vendor accounts"));
    expect(control).toBeLessThan(html.indexOf("a@example.test"));
    expect(html).toContain("a@example.test");
    expect(html).toContain("b@example.test");
    expect(html.match(/aria-label="Select all API keys"/g)).toHaveLength(1);
  });

  test("shows bulk actions above sessions whenever any persisted API key is selected", () => {
    const selected = new Set(["session-b-key-1"]);
    const html = renderToStaticMarkup(createElement(XingchiVendorAccountsBulkToolbar, {
      selectedCount: selected.size,
      onClear: () => {},
    }));
    expect(html).toContain("Recover");
    expect(html).toContain("Enable");
    expect(html).toContain("Disable");
    expect(html).toContain("Export JSON");
    expect(html).toContain("Delete");
    expect(html).toContain("Clear");
  });

  test("selection stays synchronized across two sessions, row toggles, partial selection, and clear", () => {
    let selected = new Set<string>();
    const selectAll = () => { selected = new Set(toggleAllXingchiProviderAccounts(ids, selected)); };
    const toggleRow = (id: string, checked: boolean) => {
      const next = new Set(selected);
      if (checked) next.add(id);
      else next.delete(id);
      selected = next;
    };
    const allControl = () => renderToStaticMarkup(createElement(XingchiProviderAccountsSelectAll, {
      accountIds: ids,
      selected,
      onToggleAll: selectAll,
    }));

    selectAll();
    expect(selected.size).toBe(3);
    // Session A's header can uncheck a row without changing the other session.
    selected = new Set(toggleExternalAccountSelection(["session-a-key-1", "session-a-key-2"], selected));
    expect(selected.has("session-a-key-1")).toBe(false);
    expect(selected.has("session-b-key-1")).toBe(true);
    expect(allControl()).not.toContain('checked=""');
    // Session A's header then completes its partial selection through shared state.
    selected = new Set(toggleExternalAccountSelection(["session-a-key-1", "session-a-key-2"], selected));
    expect(selected.size).toBe(3);
    expect(allControl()).toContain('checked=""');
    expect(selected.has("session-a-key-1")).toBe(true);
    expect(selected.has("session-b-key-1")).toBe(true);

    toggleRow("session-b-key-1", false);
    expect(allControl()).not.toContain('checked=""');
    selectAll();
    expect([...selected].sort()).toEqual([...ids].sort());

    selectAll();
    expect(selected.size).toBe(0);
    expect(allControl()).not.toContain('checked=""');
  });
});

describe("select all importable vendor keys", () => {
  const keys: readonly XingchiVendorKeyCandidate[] = [
    { id: "k1", name: "Alpha", importable: true },
    { id: "k2", name: "Blocked", importable: false },
    { id: "k3", name: "Gamma", importable: true },
    { id: "k4", name: "Delta", importable: true },
  ];

  test("importable ids exclude non-importable entries and dedupe by id", () => {
    expect(importableXingchiKeyIds(keys)).toEqual(["k1", "k3", "k4"]);
    expect(importableXingchiKeyIds([...keys, keys[0]!])).toEqual(["k1", "k3", "k4"]);
    expect(importableXingchiKeyIds(keys.filter((key) => !key.importable))).toEqual([]);
  });

  test("toggle all selects every importable key and then clears them", () => {
    const all = toggleAllImportableXingchiKeys(keys, new Set());
    expect([...all].sort()).toEqual(["k1", "k3", "k4"]);
    expect(selectedXingchiImportKeyIds(keys, all)).toEqual(["k1", "k3", "k4"]);

    const cleared = toggleAllImportableXingchiKeys(keys, all);
    expect([...cleared]).toEqual([]);
    expect(selectedXingchiImportKeyIds(keys, cleared)).toEqual([]);
  });

  test("toggle all never selects a non-importable id and completes a partial selection", () => {
    const partial = toggleAllImportableXingchiKeys(keys, new Set(["k1", "k2"]));
    expect(partial.has("k1")).toBe(true);
    expect(partial.has("k2")).toBe(true);
    expect(partial.has("k3")).toBe(true);
    expect(partial.has("k4")).toBe(true);
    expect(selectedXingchiImportKeyIds(keys, partial)).toEqual(["k1", "k3", "k4"]);
  });

  test("select-all control shows the importable count and is checked only when all are selected", () => {
    const partial = renderToStaticMarkup(createElement(XingchiImportKeySelectAll, {
      keys,
      selected: new Set(["k1"]),
      busy: false,
      isFetching: false,
      onToggleAll: () => {},
    }));
    expect(partial).toContain("Select all (3)");
    expect(partial).toContain('aria-label="Select all importable vendor keys"');
    expect(partial).not.toContain("checked");

    const full = renderToStaticMarkup(createElement(XingchiImportKeySelectAll, {
      keys,
      selected: new Set(["k1", "k3", "k4"]),
      busy: false,
      isFetching: false,
      onToggleAll: () => {},
    }));
    expect(full).toContain("checked");

    const disabled = renderToStaticMarkup(createElement(XingchiImportKeySelectAll, {
      keys,
      selected: new Set<string>(),
      busy: false,
      isFetching: true,
      onToggleAll: () => {},
    }));
    expect(disabled).toContain("disabled");

    const none = renderToStaticMarkup(createElement(XingchiImportKeySelectAll, {
      keys: [{ id: "k2", name: "Blocked", importable: false }],
      selected: new Set<string>(),
      busy: false,
      isFetching: false,
      onToggleAll: () => {},
    }));
    expect(none).toBe("");
  });
});
