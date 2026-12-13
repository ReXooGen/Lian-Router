import type { ModelDefinition } from "../provider-registry";
import { isRecord } from "../../protocol/primitives";
import {
  boundedUpstreamArray,
  boundedUpstreamNumber,
  providerBaseUrl,
  sanitizeUpstreamLabel,
} from "../provider-metadata";
import { modelsDevCatalog } from "./models-dev-catalog";
import { FREEPI_FLASH } from "./freepi-metadata";
import { isResponsesNativeModelId } from "../model-definition";
interface FetchModelsOptions {
  readonly baseUrl: string;
  /**
   * Canonical provider id for this discovery run. Passed through to the base
   * catalog so a model's context/output limits and pricing come from the row
   * for the provider actually serving it; omitting it opts into the
   * unambiguous-bare lookup, which fails closed when the catalog disagrees.
   */
  readonly providerId?: string;
  /** Per-model metadata policy; object baselines apply only to a matching exact id. */
  readonly metadataFallback?: (modelId: string) => "catalog" | "none" | OpenAICompatibleMetadataFallback;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
}

interface OpenAICompatibleMetadataFallback {
  readonly contextLimit: number;
  readonly outputLimit: number;
  readonly modalities: { readonly input: readonly string[]; readonly output: readonly string[] };
  readonly reasoning: boolean;
  readonly toolCall: boolean;
  readonly webSearch: boolean;
}

// Exact official model specifications, checked 2026-12-13 against models.dev.
//
// Xingchi's `/v1/models` answers a bare id and nothing else, so every row
// would otherwise land on the bare-id catalog fallback. That fallback fails
// closed whenever resellers disagree, and they do: `gpt-6-luna` has 32 rows
// agreeing on 1,050,000/128,000 and one stating 50,000 output, which was enough
// to send the whole model to the fabricated 200K/64K default with every
// capability flag off. `gpt-6.2-sol` and `gpt-6.2-astra` are not filed under a
// bare id at all, so they had no catalog row to fall back to.
//
// The baseline below states what the published specifications agree on. A
// vendor row that declares its own limits or capabilities still wins over it
// (see the `declared*` branches), so a narrower serving is not overstated.
//
// Keyed by exact id, never by prefix: `gpt-6.3-astra-healthcare` and other
// variants keep their own catalog row instead of inheriting this one.
const XINGCHI_GPT_METADATA: Readonly<Record<string, OpenAICompatibleMetadataFallback>> = {
  "gpt-6": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-6-astra": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-6-luna": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-6-sol": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-6.1-sol": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-6.1-terra": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-6.2-sol": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-6.2-astra": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-6.3-astra": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  // The gpt-5 generation has the same failure mode and the same remedy: a bare
  // id from the vendor, no catalog row under a bare key, and the fabricated
  // 200K/64K default advertising a capable model as one fifth its size with
  // reasoning off. Values below are the first-party `openai` row in models.dev.
  //
  // Deliberately absent: `gpt-5.3-codex-spark` has a single reseller row and no
  // first-party filing, and the `gpt-image-*` rows publish no context window at
  // all. Guessing a window for those would repeat the exact bug this table
  // exists to fix, so they keep whatever the vendor declares.
  "gpt-5.2": {
    contextLimit: 400_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-5.4": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-5.4-mini": {
    contextLimit: 400_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-5.5": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-5.6": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-5.6-luna": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-5.6-sol": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
  "gpt-5.6-terra": {
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  },
};

/** Exact-id Xingchi GPT-6 baseline, or `undefined` for every other id. */
function xingchiGptBaseline(providerId: string | undefined, id: string): OpenAICompatibleMetadataFallback | undefined {
  if (providerId !== "xingchi") return undefined;
  return Object.hasOwn(XINGCHI_GPT_METADATA, id) ? XINGCHI_GPT_METADATA[id] : undefined;
}

// An id-only roster row inherits the documented serving. The baseline path
// below, unlike ordinary catalog enrichment, respects explicit false flags.
function freepiBaseline(providerId: string | undefined, id: string): OpenAICompatibleMetadataFallback | undefined {
  return providerId === "freepi" && id === FREEPI_FLASH.id ? FREEPI_FLASH : undefined;
}

/**
 * Tolerant OpenAI-compatible `/models` fetcher — provider-specific
 * `src/providers/discovery/openai-model-discovery.ts`. Handles `data|models|items`, various
 * pricing/context shapes, and responses wire family detection.
 */
export async function fetchOpenAICompatibleModels(
  options: FetchModelsOptions,
): Promise<readonly ModelDefinition[] | null> {
  const fetcher = options.fetcher ?? fetch;
  let base = options.baseUrl.replace(/\/+$/, "");
  if (options.providerId === "freepi") {
    const origin = providerBaseUrl("freepi");
    if (base !== origin && base !== `${origin}/v1`) return null;
    base = `${origin}/v1`;
  }
  const url = `${base}/models`;
  const timeoutSignal = AbortSignal.timeout(10_000);
  const signal = options.signal === undefined ? timeoutSignal : AbortSignal.any([options.signal, timeoutSignal]);
  try {
    const response = await fetcher(url, {
      headers: {
        ...(options.headers ?? {}),
        accept: "application/json",
      },
      signal,
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as unknown;
    const entries = extractEntries(payload);
    if (entries === null) return null;
    const byId = new Map<string, ModelDefinition>();
    for (const entry of entries) {
      const id = sanitizeUpstreamLabel(entry.id);
      if (id === undefined) continue;
      const metadataPolicy = options.metadataFallback?.(id) ??
        (xingchiGptBaseline(options.providerId, id) ?? freepiBaseline(options.providerId, id) ?? "catalog");
      const baseline = typeof metadataPolicy === "object" ? metadataPolicy : undefined;
      const upstreamOnly = metadataPolicy === "none";
      const fallback = baseline ?? (upstreamOnly ? undefined : modelsDevCatalog.resolve(options.providerId ?? "", id));
      const parsedContext =
        positiveNumber(entry.context_length) ??
        positiveNumber((entry as Record<string, unknown>).input_token_limit) ??
        positiveNumber(entry.contextWindow) ??
        positiveNumber(entry.max_input_tokens);
      const contextWindow = parsedContext ?? fallback?.contextLimit ?? (upstreamOnly ? null : 200_000);

      const parsedOutput =
        positiveNumber(entry.max_output_tokens) ??
        positiveNumber((entry as Record<string, unknown>).max_completion_tokens) ??
        positiveNumber(entry.maxTokens);
      const maxOutputTokens = parsedOutput ?? fallback?.outputLimit ?? (upstreamOnly ? null : 64_192);
      const outputTokens = maxOutputTokens === null || contextWindow === null
        ? maxOutputTokens
        : Math.min(maxOutputTokens, contextWindow);

      const cost = modelsDevCatalog.costFor(options.providerId ?? "", id);

      // Capability comes from the upstream's own fields, never from
      // the base catalog: that lookup is keyed by bare model id and keeps only
      // the first provider row, so it would attribute a stranger's capabilities
      // to this gateway's serving. An undeclared capability is left to the
      // routing ladder's filter → degrade path.
      const rawModality = typeof entry.modality === "string" ? entry.modality : "";
      const hasImage = rawModality.includes("image");
      // An OpenAI-style `/models` entry may declare what it *generates*, not
      // only what it accepts. The `kind` discriminant (image/video/chat) is the
      // unambiguous form; `output_modalities` is the OpenRouter-style array.
      // Without this, a text-to-image model was recorded as text-out, so the
      // generation catalog could not tell it apart from a chat model.
      const rawKind = typeof entry.kind === "string" ? entry.kind.trim().toLowerCase() : "";
      const declaredOutput = Array.isArray(entry.output_modalities)
        ? entry.output_modalities.filter((value): value is string => typeof value === "string")
        : Array.isArray(entry.outputModalities)
          ? entry.outputModalities.filter((value): value is string => typeof value === "string")
          : [];
      const output: string[] = rawKind === "image" ? ["image"] : rawKind === "video" ? ["video"] : ["text"];
      for (const modality of declaredOutput) {
        const normalized = modality.trim().toLowerCase();
        if ((normalized === "image" || normalized === "video") && !output.includes(normalized)) {
          output.push(normalized);
        }
      }
      // Input modalities beyond the `modality` string: OpenRouter-style
      // `architecture.input_modalities`, Ollama-style
      // `capabilities: ["vision","tools","thinking"]`, and generic
      // `input_modalities`. A model the upstream declares image-capable must
      // not lose that flag just because its `/models` row uses a different
      // field name than the convention the code happened to read.
      const archInput = (entry as Record<string, unknown>).architecture;
      const archInputList = isRecord(archInput) && Array.isArray(archInput.input_modalities)
        ? archInput.input_modalities.filter((v): v is string => typeof v === "string")
        : Array.isArray((entry as Record<string, unknown>).input_modalities)
          ? ((entry as Record<string, unknown>).input_modalities as unknown[]).filter(
              (v): v is string => typeof v === "string",
            )
          : [];
      // OpenAI-style nested object: `capabilities: { input: [...], output: [...] }`
      const nestedCaps = (entry as Record<string, unknown>).capabilities;
      const nestedInput = isRecord(nestedCaps) && Array.isArray(nestedCaps.input)
        ? nestedCaps.input.filter((v): v is string => typeof v === "string")
        : [];
      // Router-style nested object may also carry boolean flags directly.
      const nestedReasoning = isRecord(nestedCaps) && nestedCaps.reasoning === true;
      const nestedToolCall = isRecord(nestedCaps) && nestedCaps.tool_call === true;
      const declaredCaps = Array.isArray((entry as Record<string, unknown>).capabilities)
        ? ((entry as Record<string, unknown>).capabilities as unknown[]).filter(
            (v): v is string => typeof v === "string",
          )
        : [];
      const supportsImageInput =
        hasImage ||
        archInputList.some((v) => v.trim().toLowerCase() === "image") ||
        nestedInput.some((v) => v.trim().toLowerCase() === "image") ||
        declaredCaps.some((v) => v.trim().toLowerCase() === "vision");
      // Reasoning: `reasoning: true` / `thinking` capability, or OpenRouter's
      // `supported_parameters` carrying `reasoning`/`include_reasoning`.
      const supportedParams = Array.isArray((entry as Record<string, unknown>).supported_parameters)
        ? ((entry as Record<string, unknown>).supported_parameters as unknown[]).filter(
            (v): v is string => typeof v === "string",
          )
        : [];
      const paramsLower = supportedParams.map((v) => v.trim().toLowerCase());
      const supportsReasoning =
        entry.reasoning === true ||
        nestedReasoning ||
        (entry as Record<string, unknown>).thinking === true ||
        declaredCaps.some((v) => v.trim().toLowerCase() === "thinking") ||
        paramsLower.some((v) => v === "reasoning" || v === "include_reasoning");
      // Tool calling: explicit flag or the two ecosystem parameter spellings.
      const supportsTools =
        entry.tool_call === true ||
        nestedToolCall ||
        entry.tools === true ||
        declaredCaps.some((v) => v.trim().toLowerCase() === "tools") ||
        paramsLower.some((v) => v === "tools" || v === "tool_call" || v === "function_calling");
      const responsesWire = isResponsesNativeModelId(id);
      // A model the upstream's `/models` row does not describe still has a
      // published shape. Falling back to `false` for every capability made a
      // capable model look crippled: `xingchi/gpt-6.1-sol` answered real tool
      // calls, reasoning and image input while the catalog advertised none of
      // them, because that reseller's `/models` row carries only an id.
      //
      // The base catalog is the honest second opinion here, and it is safe for
      // capability even though it is unsafe for limits: 32 rows agree that this
      // model reasons and calls tools. It is read per capability, so a row that
      // declares nothing still inherits nothing.
      const capability = fallback;
      // Explicit vendor restrictions override this exact-model baseline only;
      // existing catalog fallback behavior for every other row is unchanged.
      const declaredReasoning = typeof entry.reasoning === "boolean" ? entry.reasoning
        : isRecord(nestedCaps) && typeof nestedCaps.reasoning === "boolean" ? nestedCaps.reasoning
        : typeof entry.thinking === "boolean" ? entry.thinking : undefined;
      const declaredTools = typeof entry.tool_call === "boolean" ? entry.tool_call
        : isRecord(nestedCaps) && typeof nestedCaps.tool_call === "boolean" ? nestedCaps.tool_call
        : typeof entry.tools === "boolean" ? entry.tools
        : isRecord(nestedCaps) && typeof nestedCaps.tools === "boolean" ? nestedCaps.tools : undefined;
      const declaredVision = typeof entry.vision === "boolean" ? entry.vision
        : isRecord(nestedCaps) && typeof nestedCaps.vision === "boolean" ? nestedCaps.vision : undefined;
      const declaresInput = typeof entry.modality === "string" || Array.isArray(entry.input_modalities) ||
        (isRecord(archInput) && Array.isArray(archInput.input_modalities)) ||
        (isRecord(nestedCaps) && Array.isArray(nestedCaps.input));
      const reasoning = baseline ? declaredReasoning ?? (supportsReasoning || baseline.reasoning)
        : supportsReasoning || capability?.reasoning === true;
      const toolCall = baseline ? declaredTools ?? (supportsTools || baseline.toolCall)
        : supportsTools || capability?.toolCall === true;
      const imageInput = baseline ? declaredVision ?? (declaresInput ? supportsImageInput : baseline.modalities.input.includes("image"))
        : supportsImageInput || capability?.modalities.input.includes("image") === true;
      const declaredWebSearch = typeof entry.web_search === "boolean" ? entry.web_search
        : typeof entry.webSearch === "boolean" ? entry.webSearch
        : isRecord(nestedCaps) && typeof nestedCaps.web_search === "boolean" ? nestedCaps.web_search : undefined;
      const webSearch = baseline ? declaredWebSearch ?? baseline.webSearch : false;
      byId.set(id, {
        modelId: id,
        wireFamily: responsesWire ? "responses" : "chat",
        endpointPath: responsesWire ? "/v1/responses" : "/v1/chat/completions",
        contextLimit: contextWindow,
        outputLimit: outputTokens,
        modalities: {
          input: imageInput ? ["text", "image"] : ["text"],
          output,
        },
        reasoning,
        toolCall,
        webSearch,
        cost,
      });
    }
    return [...byId.values()].sort((a, b) => a.modelId.localeCompare(b.modelId));
  } catch {
    return null;
  }
}

function positiveNumber(value: unknown): number | null {
  return boundedUpstreamNumber(value, { min: 1, max: 1_000_000_000 }) ?? null;
}




function extractEntries(payload: unknown): readonly Record<string, unknown>[] | null {
  if (Array.isArray(payload)) return payload.filter(isRecord);
  if (typeof payload !== "object" || payload === null) return null;
  const rec = payload as Record<string, unknown>;
  for (const key of ["data", "models", "items"] as const) {
    const value = rec[key];
    const bounded = boundedUpstreamArray(value);
    if (bounded) return bounded.filter(isRecord) as Record<string, unknown>[];
  }
  return null;
}
