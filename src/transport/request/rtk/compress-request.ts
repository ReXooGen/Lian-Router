import type { ConsoleSettingsPreferences } from "../../../persistence/schema";
import type { CanonicalMessage, CanonicalRequest, ContentPart } from "../../canonical-model";
import { filterToolText } from "./rtk-filters";
import { RTK_RAW_CAP, RTK_REQUEST_CHAR_BUDGET, rtkLevel, rtkProfile } from "./rtk-constants";
import { isPonyTailPrompt, ponyTailPrompt } from "./ponytail-prompt";

type CompressionOptions = Pick<ConsoleSettingsPreferences,
  "rtkPruneEnabled" | "rtkPruneLevel" | "ponyTailEnabled" | "ponyTailLevel">;

/** Copy a content list only after a child actually changes. Never visit opaque payloads. */
function pruneToolContent(
  content: readonly ContentPart[] | string,
  compress: (text: string) => string,
): readonly ContentPart[] | string {
  if (typeof content === "string") return compress(content);
  let next: ContentPart[] | undefined;
  for (let i = 0; i < content.length; i++) {
    const part = content[i]!;
    if (part.kind !== "text") continue;
    const text = compress(part.text);
    if (text === part.text) continue;
    next ??= content.slice();
    next[i] = { ...part, text };
  }
  return next ?? content;
}

function pruneMessages(
  messages: readonly CanonicalMessage[],
  options: CompressionOptions,
): readonly CanonicalMessage[] {
  const profile = rtkProfile(options.rtkPruneLevel);
  let remaining = RTK_REQUEST_CHAR_BUDGET;
  const compress = (text: string): string => {
    if (text.length < profile.minSize || text.length > RTK_RAW_CAP || text.length > remaining) return text;
    remaining -= text.length;
    return filterToolText(text, profile.genericFallback, profile.secondPass);
  };
  let next: CanonicalMessage[] | undefined;
  for (let i = 0; i < messages.length && remaining >= profile.minSize; i++) {
    const message = messages[i]!;
    let content: ContentPart[] | undefined;
    for (let j = 0; j < message.content.length && remaining >= profile.minSize; j++) {
      const part = message.content[j]!;
      if (part.kind !== "toolResult" || part.is_error === true) continue;
      const pruned = pruneToolContent(part.content, compress);
      if (pruned === part.content) continue;
      content ??= message.content.slice();
      content[j] = { ...part, content: pruned };
    }
    if (!content) continue;
    next ??= messages.slice();
    next[i] = { ...message, content };
  }
  return next ?? messages;
}

const hasDirective = (parts: readonly ContentPart[] | undefined): boolean =>
  parts?.some((part) => part.kind === "text" && isPonyTailPrompt(part.text)) ?? false;

/** Append only: caller-supplied system/instructions and their ordering are preserved. */
function injectPonyTail(request: CanonicalRequest, options: CompressionOptions): CanonicalRequest {
  if (hasDirective(request.system) || hasDirective(request.instructions) || request.messages.some(
    (message) => (message.role === "system" || message.role === "developer") && hasDirective(message.content),
  )) return request;
  return {
    ...request,
    system: [...(request.system ?? []), { kind: "text", text: ponyTailPrompt(rtkLevel(options.ponyTailLevel)) }],
  };
}

/**
 * Tenant opt-in canonical shaping, once before provider attempts. Disabled and
 * unchanged paths retain identity; RTK changes successful tool-result text only.
 * Embeddings are not conversational and must never acquire system instructions.
 */
export function compressRequest(request: CanonicalRequest, options: CompressionOptions): CanonicalRequest {
  if ((!options.rtkPruneEnabled && !options.ponyTailEnabled) || request.source_surface === "embeddings") return request;
  let next = request;
  if (options.rtkPruneEnabled === true) {
    const messages = pruneMessages(request.messages, options);
    if (messages !== request.messages) next = { ...request, messages };
  }
  return options.ponyTailEnabled === true ? injectPonyTail(next, options) : next;
}
