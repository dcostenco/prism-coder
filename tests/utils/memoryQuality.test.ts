import { describe, expect, it } from "vitest";
import { isGreetingOnlyMemoryEntry } from "../../src/utils/memoryQuality.js";

describe("Prism memory quality", () => {

  it("preserves substantive or structured work", () => {
    expect(isGreetingOnlyMemoryEntry({ summary: "Implemented browser approval policy" })).toBe(false);
    expect(isGreetingOnlyMemoryEntry({ summary: "Hello", decisions: ["Use the local worker"] })).toBe(false);
    expect(isGreetingOnlyMemoryEntry({ summary: "Hi", todos: ["Run integration tests"] })).toBe(false);
    expect(isGreetingOnlyMemoryEntry({ summary: "Hey", files_changed: ["src/app.ts"] })).toBe(false);
    expect(isGreetingOnlyMemoryEntry({ summary: "Hello", event_type: "validation" })).toBe(false);
  });
});
