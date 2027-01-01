/**
 * WorkBuddy live model catalog reader (`/v3/config`).
 *
 * Reads the desktop picker's own model table so LianRouter's model rows carry
 * the vendor's real limits and capabilities (context window, max output,
 * vision, tool calling, reasoning, credit rate) instead of stale defaults.
 * Only chat-capable rows (carrying `maxInputTokens` / `maxOutputTokens`) are
 * returned; image/video generation-only entries are excluded from chat sync.
 */
import { defineModel, type ModelDefinition } from "../../model-definition";
import { providerBaseUrl } from "../../provider-metadata";

export const WORKBUDDY_CHAT_ENDPOINT = "/v2/chat/completions";

export interface WorkBuddyModelMeta {
  readonly modelId: string;
  readonly name: string;
  readonly contextLimit: number | null;
  readonly outputLimit: number | null;
  readonly vision: boolean;
  readonly toolCall: boolean;
  readonly reasoning: boolean;
  readonly creditsLabel: string | null;
  readonly isFreeRate: boolean;
}

export interface WorkBuddyModelCatalogResponse {
  readonly ok: boolean;
  readonly fetchedAt: string;
  readonly models: readonly WorkBuddyModelMeta[];
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null);
const posInt = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
};

export function parseWorkBuddyConfigModels(configData: unknown): WorkBuddyModelMeta[] {
  const root = rec(configData);
  const list = root && Array.isArray(root.models) ? (root.models as unknown[]) : [];
  const out: WorkBuddyModelMeta[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const m = rec(raw);
    if (!m) continue;
    const modelId = typeof m.id === "string" ? m.id.trim() : "";
    if (!modelId || seen.has(modelId)) continue;
    const ctx = posInt(m.maxInputTokens);
    const outLimit = posInt(m.maxOutputTokens);
    // Exclude pure media generation rows (image/video) that carry no chat limits.
    if (ctx === null && outLimit === null) continue;
    seen.add(modelId);
    const creditsLabel = typeof m.credits === "string" && m.credits.trim().length > 0 ? m.credits.trim() : null;
    const isFreeRate = creditsLabel !== null && /^x\s*0(?:\.0+)?(?:\s*credits)?$/i.test(creditsLabel);
    out.push({
      modelId,
      name: typeof m.name === "string" && m.name ? m.name : modelId,
      contextLimit: ctx,
      outputLimit: outLimit,
      vision: m.supportsImages === true && m.disabledMultimodal !== true,
      toolCall: m.supportsToolCall === true,
      reasoning: m.supportsReasoning === true || m.onlyReasoning === true || m.reasoning === true || (m.reasoning !== null && typeof m.reasoning === "object"),
      creditsLabel,
      isFreeRate,
    });
  }
  return out;
}

export function workBuddyConfigUrl(): string {
  const base = providerBaseUrl("workbuddy").replace(/\/+$/, "");
  const origin = base.endsWith("/v2") ? base.slice(0, -3) : base;
  return `${origin}/v3/config`;
}

export async function fetchWorkBuddyModelMetas(
  credential: string,
  fetcher: typeof fetch = fetch,
): Promise<WorkBuddyModelMeta[]> {
  const clean = credential.trim().replace(/^(?:Bearer\s+)+/i, "");
  const res = await fetcher(workBuddyConfigUrl(), {
    headers: {
      Authorization: `Bearer ${clean}`,
      "User-Agent": "WorkBuddy/5.13.4",
      "X-Product": "SaaS",
      "X-Domain": new URL(workBuddyConfigUrl()).hostname,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`WorkBuddy /v3/config answered HTTP ${res.status}`);
  const json = rec(await res.json().catch(() => null));
  if (!json || (json.code !== undefined && Number(json.code) !== 0)) {
    throw new Error(`WorkBuddy /v3/config business error code=${String(json?.code ?? "?")}`);
  }
  const metas = parseWorkBuddyConfigModels(json.data);
  if (metas.length === 0) throw new Error("WorkBuddy /v3/config returned no chat models");
  return metas;
}

/** ModelDefinition rows for LianRouter's ModelDiscovery contract. */
export async function discoverWorkBuddyModelsFromConfig(args: {
  readonly credential: string;
  readonly fetcher?: typeof fetch;
}): Promise<readonly ModelDefinition[]> {
  const metas = await fetchWorkBuddyModelMetas(args.credential, args.fetcher ?? fetch);
  return metas.map((m) =>
    defineModel({
      id: m.modelId,
      providerId: "workbuddy",
      endpoint: WORKBUDDY_CHAT_ENDPOINT,
      ctx: m.contextLimit,
      out: m.outputLimit,
      vision: m.vision,
      reasoning: m.reasoning,
      toolCall: m.toolCall,
    }),
  );
}
import { getDb } from "../../../persistence/postgres";
import { models } from "../../../persistence/schema";
import { sql } from "drizzle-orm";

/**
 * Upserts live `/v3/config` metadata into existing WorkBuddy rows (any source)
 * and inserts newly published chat models so a sync pass fills NULL metadata.
 * `enabled` and USD `cost` are never overwritten for rows the operator already owns.
 */
export async function enrichWorkBuddyModelMetadata(
  credential: string,
  fetcher: typeof fetch = fetch,
): Promise<{ synced: number; total: number }> {
  const metas = await fetchWorkBuddyModelMetas(credential, fetcher);
  const db = getDb();
  const now = new Date();
  for (let offset = 0; offset < metas.length; offset += 50) {
    const chunk = metas.slice(offset, offset + 50);
    await db
      .insert(models)
      .values(
        chunk.map((m) => ({
          providerId: "workbuddy",
          modelId: m.modelId,
          wireFamily: "chat" as const,
          endpointPath: WORKBUDDY_CHAT_ENDPOINT,
          contextLimit: m.contextLimit,
          outputLimit: m.outputLimit,
          modalities: { input: m.vision ? ["text", "image"] : ["text"], output: ["text"] },
          reasoning: m.reasoning,
          toolCall: m.toolCall,
          webSearch: false,
          cost: null,
          source: "discovered",
          sourceUpdatedAt: now,
          enabled: true,
        })),
      )
      .onConflictDoUpdate({
        target: [models.providerId, models.modelId, models.endpointPath],
        set: {
          contextLimit: sql`excluded.context_limit`,
          outputLimit: sql`excluded.output_limit`,
          modalities: sql`excluded.modalities`,
          reasoning: sql`excluded.reasoning`,
          toolCall: sql`excluded.tool_call`,
          webSearch: sql`false`,
          sourceUpdatedAt: sql`excluded.source_updated_at`,
        },
      });
  }
  return { synced: metas.length, total: metas.length };
}
