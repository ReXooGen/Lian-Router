import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { queryKeys } from "../lib/query-keys";
import type { ProviderAccountResponse, ProviderResponse } from "../lib/contracts";
import type { XingchiVendorSessionListResponse } from "../lib/hooks/quota";
import ProviderDetail from "./ProviderDetail";

/**
 * A saved vendor session is not an account row, so the Accounts card used to
 * fall through to "No accounts connected" while a live, claimable session sat
 * in the balance card with no import path. These tests pin the session list to
 * the Accounts card: without it the operator has no way to turn a login into a
 * routing credential.
 */

const provider: ProviderResponse = {
  providerId: "xingchi",
  label: "Xingchi",
  enabled: true,
  isBuiltIn: true,
  requiresAccount: true,
  supportsModelDiscovery: true,
};

const sessions: XingchiVendorSessionListResponse = {
  sessions: [
    {
      id: "session-1",
      email: "operator@example.com",
      status: "connected",
      connectedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
};

const importedAccount: ProviderAccountResponse = {
  id: "account-1",
  providerId: "xingchi",
  tenantId: "tenant-1",
  label: "imported-key",
  accountEmail: null,
  credentialKind: "api_key",
  status: "active",
  maxInflight: null,
  vendorSessionId: "session-1",
  networkPoolId: null,
  bypassProxy: false,
  usageToday: { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  usageAllTime: { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  createdAt: "2026-01-01T00:00:00.000Z",
};

function renderPage(accounts: readonly ProviderAccountResponse[]): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.providers.all, [provider]);
  client.setQueryData(queryKeys.providers.accounts("xingchi"), accounts);
  client.setQueryData(queryKeys.providers.models("xingchi"), []);
  client.setQueryData(queryKeys.quota.xingchiVendorSessions(), sessions);
  client.setQueryData(queryKeys.quota.xingchiKeyCreationCapabilities(), {
    browserAvailable: true,
    localOnly: true,
    remoteBrowserEnabled: false,
  });
  const element: ReactElement = createElement(
    QueryClientProvider,
    { client },
    createElement(
      MemoryRouter,
      { initialEntries: ["/providers/xingchi"] },
      createElement(
        Routes,
        null,
        createElement(Route, {
          path: "/providers/:providerId",
          element: createElement(ProviderDetail),
        }),
      ),
    ),
  );
  return renderToStaticMarkup(element);
}

describe("provider detail vendor sessions", () => {
  test("a saved session with no imported key still renders the import path", () => {
    const markup = renderPage([]);
    expect(markup).toContain("Vendor accounts");
    expect(markup).toContain("operator@example.com");
    expect(markup).toContain("Import Existing Keys");
    expect(markup).toContain("Create API Key");
    expect(markup).not.toContain("No accounts connected");
  });

  test("a session-bound account renders under its session, not as an unlinked row", () => {
    const markup = renderPage([importedAccount]);
    expect(markup).toContain("Vendor accounts");
    expect(markup).toContain("1 API keys");
    expect(markup).toContain("1 total · 1 active · 0 disabled");
  });
});
