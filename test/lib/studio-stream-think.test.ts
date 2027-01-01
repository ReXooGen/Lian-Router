import { describe, expect, test } from "bun:test";
import { createChatStreamAccumulator, applyChatFrame, splitThinkTagChunk, flushThinkTagTail } from "../../dashboard/src/lib/studio-stream";

describe("Studio reasoning parsing", () => {
  test("splits inline <think> tags split across SSE chunks", () => {
    let st = splitThinkTagChunk(undefined, "<th");
    expect(st.text).toBe("");
    st = splitThinkTagChunk(st.state, "ink>planning...");
    expect(st.thought).toBe("planning...");
    st = splitThinkTagChunk(st.state, " more</thi");
    expect(st.thought).toBe(" more");
    st = splitThinkTagChunk(st.state, "nk>Final answer");
    expect(st.text).toBe("Final answer");
    expect(flushThinkTagTail(st.state)).toEqual({ text: "", thought: "" });
  });

  test("accumulator reads delta.reasoning_content and strips <think> from content", () => {
    const acc = createChatStreamAccumulator();
    applyChatFrame(acc, JSON.stringify({ choices: [{ delta: { reasoning_content: "think A" } }] }));
    applyChatFrame(acc, JSON.stringify({ choices: [{ delta: { content: "<think>think B</think>Hello" } }] }));
    expect(acc.reasoning).toBe("think Athink B");
    expect(acc.text).toBe("Hello");
  });
});
