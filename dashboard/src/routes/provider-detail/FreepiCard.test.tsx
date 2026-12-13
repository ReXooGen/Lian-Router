import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { queryKeys } from "../../lib/query-keys";
import type { ProviderAccountResponse } from "../../lib/contracts";
import ProviderDetail from "../ProviderDetail";
import { supportsFreepi } from "./FreepiCard";
import { parseAllowance } from "./FreepiAllowance";

const usage = { requests: 17, errors: 0, inputTokens: 70, outputTokens: 31, totalTokens: 101 };
const account: ProviderAccountResponse = {
  id: "key-a", providerId: "freepi", tenantId: "sample", label: "Primary", accountEmail: "one@example.test",
  credentialKind: "api_key", status: "active", maxInflight: null, networkPoolId: null, bypassProxy: false,
  usageToday: usage, usageAllTime: { ...usage, requests: 29, totalTokens: 202 }, createdAt: "2026-01-01T00:00:00Z",
};

function renderPage(accounts: ProviderAccountResponse[], models: readonly {
  modelId: string; source: string; enabled: boolean; provider?: string;
}[] | null = []) {
  const client = new QueryClient();
  client.setQueryData(queryKeys.providers.all, [{ providerId: "freepi", enabled: true, isBuiltIn: true, requiresAccount: true }]);
  client.setQueryData(queryKeys.providers.accounts("freepi"), accounts);
  if (models) client.setQueryData(queryKeys.providers.models("freepi"), models.map((model) => ({
    provider: "freepi", route: "/v1/chat/completions", wireFamily: "chat", contextLimit: null, outputLimit: null,
    ...model,
  })));
  client.setQueryData(queryKeys.quota.freepiSessions(), {
    sessions: [],
    registration: {
      signUpUrl: "https://freepi.ai/?ref=6vmehfcm", signInUrl: "https://freepi.ai/sign-in",
      dashboardUrl: "https://freepi.ai/dashboard/api", referralCode: "6vmehfcm",
    },
  });
  client.setQueryData(queryKeys.quota.freepiCatalog(), {
    groups: [
      { id: "unlimited", title: "Free, no daily limit", models: [
        { id: "particle", group: "unlimited", name: "Particle-1", served: false, contextLimit: null, allowanceMultiplier: null, intelligence: null },
        { id: "deepseek-v4.1-flash", group: "unlimited", name: "DeepSeek V4.1 Flash", served: true, contextLimit: 1050000, intelligence: 32, allowanceMultiplier: null },
        { id: "glm-5.3-flash", group: "unlimited", name: "GLM 5.3 Flash", maker: "Z.ai", served: false, contextLimit: 1050000, intelligence: 28, allowanceMultiplier: null },
      ] },
      { id: "allowance", title: "Free in your daily allowance", models: [
        { id: "gpt-oss-20b", group: "allowance", name: "GPT-OSS 20B", served: false, contextLimit: 131000, intelligence: null, allowanceMultiplier: 0.2 },
      ] },
      { id: "credits", title: "With premium credits", models: [
        { id: "gpt-6.3-astra", group: "credits", name: "GPT-6.3 Astra", allowanceMultiplier: 51 },
      ] },
      { id: "defense", title: "Defense", models: [
        { id: "abliterated-large-flash", group: "defense", name: "Abliterated Large Flash", allowanceMultiplier: 24 },
      ] },
    ],
  });
  return renderToStaticMarkup(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={["/providers/freepi"]}>
      <Routes><Route path="/providers/:providerId" element={<ProviderDetail />} /></Routes>
    </MemoryRouter>
  </QueryClientProvider>);
}

test("Freepi onboarding is external; manual import remains available without accounts", () => {
  expect(supportsFreepi(" Freepi ")).toBe(true);
  expect(supportsFreepi("xingchi")).toBe(false);
  const html = renderPage([]);
  expect(html).toContain("Freepi");
  expect(html).toContain("freepi.svg");
  expect(html.match(/href="https:\/\/freepi.ai\/\?ref=6vmehfcm"/g)).toHaveLength(1);
  expect(html.match(/href="https:\/\/freepi.ai\/sign-in"/g)).toHaveLength(1);
  for (const action of ["Register Account", "Login", "Add Account", "Import Existing Keys", "Create API Key"]) expect(html).toContain(action);
  expect(html).not.toContain("Show API key");
  expect(html).toContain("API keys (0)");
  expect(html).toContain("API keys authenticate model requests.");
  expect(html).not.toContain("Freepi usage summary");
});

test("groups real keys by tenant and email; independent label fallback keeps controls and usage", () => {
  const html = renderPage([account, { ...account, id: "second", label: "Backup", status: "disabled" },
    { ...account, id: "third", accountEmail: null, label: "Personal" },
    { ...account, id: "fourth", tenantId: null }]);
  for (const value of ["API keys (4)", "2 API keys", "1 API key", "Personal", "Active", "Disabled",
    "17 requests", "101 tokens", "29 requests", "202 tokens", "Health for Primary", "Probe Primary", "Egress for Primary",
    "https://freepi.ai/dashboard/api", "https://freepi.ai/dashboard/usage", 'aria-expanded="true"']) expect(html).toContain(value);
  expect(html.match(/Show API key<\/a>/g)).toHaveLength(4);
  expect(html).toMatch(/Show API key<\/a><button[^>]+aria-label="Delete Primary"/);
  expect(html).toContain("Link session");
  expect(html).toContain("No Freepi session linked");
  expect(html).not.toMatch(/>Linked<|>Connected<|Reconnect|Unlinked API keys/);
  expect(html).toContain("Freepi usage summary");
  expect(html).toContain("Gateway usage");
  expect(html).toContain("Manual snapshot");
  expect(html).toContain("Daily allowance unavailable");
  expect(html).toContain("Check /usage in the Freepi CLI");
  expect(html).toContain('href="https://freepi.ai/docs/models-and-limits"');
  expect(html).not.toContain("credits left");
  expect(html.match(/class="fp-key-actions"/g)).toHaveLength(4);
  expect(html.match(/class="fp-key-controls"/g)).toHaveLength(4);
  expect(html.match(/class="fp-allowance"/g)).toHaveLength(3);
  expect(html).toContain("34 requests");
  expect(html).toContain("58 requests");
  expect(html).toContain("404 tokens");
  expect(html).toContain("No local snapshot");
});

test("the website and bundled default alone do not prove API availability", () => {
  const html = renderPage([]);
  const catalog = html.slice(html.indexOf(">Freepi models<"), html.indexOf(">Models<"));
  expect(catalog.match(/aria-pressed="true"/g)).toHaveLength(1);
  expect(catalog.match(/aria-pressed="false"/g)).toHaveLength(3);
  expect(catalog.match(/class="fp-grid"/g)).toHaveLength(1);
  expect(catalog.match(/class="model-card fp-model"/g)).toHaveLength(3);
  expect(catalog).not.toMatch(/<details|<summary|GPT-OSS 20B|GPT-6.3 Astra|Abliterated Large Flash|>Test<|>Disable</);
  expect(catalog).toContain("GLM 5.3 Flash");
  expect(catalog).toContain("Particle-1");
  for (const text of ["Free, no daily limit", "No daily limit", "DeepSeek V4.1 Flash", "Intelligence 32",
    "1.05M context", "Premium credits", "Defense", "--ref 6vmehfcm --model particle", "Copy CLI", "badge-default\">Catalog only", "Free", "Daily allowance"]) {
    expect(catalog).toContain(text);
  }
});

test("catalog status reflects enabled discovery, separate from manual, disabled, and other providers", () => {
  const html = renderPage([account], [
    { modelId: "particle", source: "discovered", enabled: true },
    { modelId: "deepseek-v4.1-flash", source: "discovered", enabled: false },
    { modelId: "glm-5.3-flash", source: "manual", enabled: true },
    { modelId: "glm-5.3-flash", source: "discovered", enabled: true, provider: "other" },
  ]);
  expect(html.match(/>Discovered<\/span>/g)).toHaveLength(1);
  expect(html).toContain("badge-warn\">Disabled");
  expect(html).toContain("badge-info\">Manual");
  expect(html).not.toContain(">served</span>");
  const seeded = renderPage([], [{ modelId: "deepseek-v4.1-flash", source: "builtin", enabled: true }]);
  expect(seeded).toContain("badge-info\">Bundled");
  expect(seeded).not.toContain(">Discovered</span>");
  expect(renderPage([], null)).toContain("Status unknown");
});

test("API portal and delete stay adjacent for Freepi keys only; a non-key never gets the portal", () => {
  const html = renderPage([account]);
  expect(html).toMatch(/class="fp-key-actions"><a [^>]*href="https:\/\/freepi.ai\/dashboard\/api"[^>]*rel="noopener noreferrer"[^>]*>Show API key<\/a><button[^>]*aria-label="Delete Primary"/);
  expect(renderPage([{ ...account, credentialKind: "oauth" }])).not.toContain("Show API key");
});

test("snapshot parses visible allowance text into bounded numeric values only", () => {
  expect(parseAllowance("Today's free allowance\n1,250 of 4,000 credits left today\nRequests today 14")).toEqual({ left: 1250, cap: 4000 });
  expect(parseAllowance("Left 0\nUsed today 4000\nDaily cap 4,000")).toEqual({ left: 0, cap: 4000 });
  expect(parseAllowance("Used today: 125\nDaily cap: 300")).toEqual({ left: 175, cap: 300 });
  for (const text of ["Used today 500\nDaily cap 100", "Left 4\nUsed today 8\nDaily cap 10", "not usage", "41 of 40 credits left", "0 of 0 credits left", "-1 of 30 credits left", "3.5 of 30 credits left", "1 of 2 items"]) {
    expect(parseAllowance(text)).toBeNull();
  }
});
