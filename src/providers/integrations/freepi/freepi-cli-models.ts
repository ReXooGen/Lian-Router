/**
 * Freepi CLI model discovery.
 *
 * The CLI origin publishes its roster at `/client-version` without auth, so
 * discovery does not need to probe `/v1/models` (which answers 404 on this
 * origin). Every advertised id is a chat-wire model with reasoning and tool
 * calls, matching what the CLI registers in its own client config; vision is
 * off because the CLI declares `input: ["text"]`.
 *
 * Limits stay unset on purpose: the payload carries no context window, and
 * inventing one per id would put guessed numbers in the registry.
 */
import type { ProviderModelDiscovery } from "../../discovery/discovery-types";
import type { ModelDefinition } from "../../model-definition";
import { defineModel } from "../../model-definition";
import { fetchFreepiClientVersion } from "./freepi-client-version";
import { FREEPI_CLI_MODEL_FACTS } from "./freepi-cli-facts";

/** The CLI caps a single response at 32k tokens (`MAX_OUTPUT_TOKENS`). */
export const FREEPI_CLI_OUTPUT_LIMIT = 32_768;

export const discoverFreepiCliModels: ProviderModelDiscovery = async ({ fetcher }) => {
  // Discovery runs through the tenant's egress when one is configured. That
  // path can fail for a public, credential-free catalog (proxy DNS or policy),
  // and a failed catalog read must not look like "this provider serves
  // nothing", so a null answer is retried once over the direct transport.
  const proxied = await fetchFreepiClientVersion(fetcher === undefined ? {} : { fetcher });
  const rows = proxied === null && fetcher !== undefined ? await fetchFreepiClientVersion({}) : proxied;
  if (rows === null) return null;
  return rows.map((row) => {
    const facts = FREEPI_CLI_MODEL_FACTS[row.id];
    return defineModel({
      id: row.id,
      providerId: "freepi-cli",
      wireFamily: "chat",
      // The bare origin serves under `/v1`; the helper's default
      // `/chat/completions` would land on a 404 at this host.
      endpoint: "/v1/chat/completions",
      // Limits and modalities come from the vendor's own detail page. Rows it
      // publishes no facts for keep the vendor's 32k response cap only.
      ...(facts?.ctx === undefined ? {} : { ctx: facts.ctx }),
      out: facts?.out ?? FREEPI_CLI_OUTPUT_LIMIT,
      vision: facts?.vision ?? false,
      document: facts?.document ?? false,
      audio: facts?.audio ?? false,
      reasoning: true,
      toolCall: true,
      free: true,
    });
  });
};

/** Empty on purpose: a discovered roster is the only truthful list here. */
export const FREEPI_CLI_FALLBACK_MODELS: readonly ModelDefinition[] = [];
