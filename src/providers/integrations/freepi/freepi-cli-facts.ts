/**
 * Per-model facts copied from each vendor detail page (`freepi.ai/models/<id>`),
 * fetched 2026-12-14. The CLI's own catalog endpoint publishes ids, names and
 * buckets only, so limits and modalities come from here instead of guessing a
 * default that would be wrong for most rows.
 *
 * Rows the vendor marks "Specifications not listed" keep no limits, and the
 * discovery layer leaves the helper defaults in place for them.
 */
export interface FreepiCliModelFacts {
  readonly ctx?: number;
  readonly out?: number;
  readonly vision: boolean;
  readonly document: boolean;
  readonly audio: boolean;
}

export const FREEPI_CLI_MODEL_FACTS: Readonly<Record<string, FreepiCliModelFacts>> = {
  "particle": {"vision":false,"document":false,"audio":false},
  "deepseek-v4.1-flash": {"ctx":1048576,"out":393216,"vision":true,"document":false,"audio":false},
  "glm-5.3-flash": {"ctx":1048576,"out":131072,"vision":true,"document":false,"audio":false},
  "abliterated-large-flash": {"vision":false,"document":false,"audio":false},
  "abliterated-large-v2": {"vision":false,"document":false,"audio":false},
  "amazon-ergo-1.0": {"ctx":1048576,"out":131072,"vision":false,"document":false,"audio":false},
  "deepseek-v4.1-flash-1017-ultrafast": {"vision":false,"document":false,"audio":false},
  "deepseek-v4.1-flash-abliterated": {"vision":false,"document":false,"audio":false},
  "deepseek-v4-pro": {"ctx":1048576,"out":393216,"vision":false,"document":false,"audio":false},
  "gemini-4-carbon": {"ctx":1048576,"out":943718,"vision":true,"document":true,"audio":true},
  "gemini-4-hydrogen": {"ctx":1048576,"out":943718,"vision":true,"document":true,"audio":true},
  "gemini-4-neon": {"ctx":1048576,"out":943718,"vision":true,"document":true,"audio":true},
  "gemma-4-uncensored": {"vision":false,"document":false,"audio":false},
  "glm-4.7-flash-heretic": {"vision":false,"document":false,"audio":false},
  "glm-5.4": {"ctx":1048576,"out":943718,"vision":true,"document":false,"audio":false},
  "gpt-6.2-astra": {"ctx":1050000,"out":128000,"vision":true,"document":true,"audio":false},
  "gpt-6.3-astra": {"ctx":1050000,"out":128000,"vision":true,"document":true,"audio":true},
  "gpt-oss-20b": {"ctx":131072,"out":117964,"vision":false,"document":false,"audio":false},
  "hy4-flash": {"ctx":1048576,"out":65536,"vision":true,"document":false,"audio":false},
  "inkling-2-mini": {"ctx":1048576,"out":65536,"vision":true,"document":false,"audio":false},
  "kimi-k3.1-pro": {"ctx":1048576,"out":693000,"vision":true,"document":false,"audio":false},
  "ling-3.0-flash": {"ctx":262144,"out":32768,"vision":false,"document":false,"audio":false},
  "ling-3.1-flash": {"ctx":1048576,"out":262144,"vision":false,"document":false,"audio":false},
  "mimo-v2.6-flash": {"ctx":1048576,"out":131072,"vision":true,"document":false,"audio":true},
  "qwen3.5-35b-darkbloom": {"vision":false,"document":false,"audio":false},
  "qwen3.6-plus-uncensored": {"vision":false,"document":false,"audio":false},
  "qwen3.7-flash": {"ctx":1000000,"out":65536,"vision":true,"document":false,"audio":false},
  "qwen4-35b-a3b": {"ctx":1048576,"out":65536,"vision":true,"document":false,"audio":false},
  "savant-1.4": {"ctx":1048576,"out":384000,"vision":false,"document":false,"audio":false},
  "solar-mini-4": {"vision":false,"document":false,"audio":false},
  "solar-pro-4": {"ctx":524288,"out":131072,"vision":false,"document":false,"audio":false},
  "ultra-ultra-fast-credits": {"vision":false,"document":false,"audio":false},
  "uncensored-1.2": {"vision":false,"document":false,"audio":false},
};
