import type { ApiKeyProviderSpec } from "./configured-provider";

/** 12ZX exposes a credential-scoped OpenAI-compatible Responses API. */
export const ZX_SPEC: ApiKeyProviderSpec = {
  provider_id: "zx",
  supported_wire_families: ["responses"],
  endpoint_paths_by_wire_family: { responses: "/v1/responses" },
  // 12ZX rejects `prompt_cache_breakpoint` with 400 on its models.
  promptCache: false,
  // 12ZX's non-stream path intermittently answers 400 `request_rejected`
  // ("这次请求没有被接受") even for a one-word prompt; the same body streamed
  // succeeds. Keep the upstream leg streaming and re-aggregate for buffered
  // clients.
  force_stream: true,
  prePayload: (payload) => {
    // Claude Code sends `defer_loading: true` on tool definitions; 12ZX's
    // Responses implementation answers 400 "Invalid request parameters".
    if (Array.isArray(payload["tools"])) {
      payload["tools"] = payload["tools"].map((tool) => {
        if (tool === null || typeof tool !== "object" || Array.isArray(tool)) return tool;
        const copy = { ...(tool as Record<string, unknown>) };
        delete copy["defer_loading"];
        return copy;
      });
    }
    // 12ZX validates every tool's `parameters` against its schema and rejects
    // the whole request with 400 `invalid_function_parameters` when a property
    // value is not a schema object. Claude Code's `Artifact` tool ships a
    // `page_token` property that the local credential scrubber rewrote into a
    // bare string; normalize any such entry to a plain string schema.
    if (Array.isArray(payload["tools"])) {
      payload["tools"] = payload["tools"].map((tool) => {
        if (tool === null || typeof tool !== "object" || Array.isArray(tool)) return tool;
        const copy = { ...(tool as Record<string, unknown>) };
        const parameters = copy["parameters"];
        if (parameters !== null && typeof parameters === "object" && !Array.isArray(parameters)) {
          const schema = { ...(parameters as Record<string, unknown>) };
          const properties = schema["properties"];
          if (properties !== null && typeof properties === "object" && !Array.isArray(properties)) {
            let changed = false;
            const fixed: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(properties as Record<string, unknown>)) {
              if (value === null || typeof value !== "object" || Array.isArray(value)) {
                fixed[key] = { type: "string" };
                changed = true;
              } else {
                fixed[key] = value;
              }
            }
            if (changed) schema["properties"] = fixed;
          }
          copy["parameters"] = schema;
        }
        return copy;
      });
    }
    // 12ZX's Go decoder types `reasoning` as an object; a bare string (some
    // OpenAI-compatible clients send the effort name directly) fails the whole
    // request with `cannot unmarshal string ... into dto.Reasoning`.
    const reasoning = payload["reasoning"];
    if (
      reasoning !== undefined &&
      (reasoning === null || typeof reasoning !== "object" || Array.isArray(reasoning))
    ) {
      delete payload["reasoning"];
    }
  },
};
