import { expect, it } from "vitest";
import { firstDifferentLine } from "../src/hookComparison.js";

it("reports only the first changed line, including invisible changes", () => {
  expect(firstDifferentLine("a\nb", "a\nb")).toBe(0);
  expect(firstDifferentLine("a\nb\n", "a\nb")).toBe(2);
  expect(firstDifferentLine("a\n", "a\nb")).toBe(2);
  expect(firstDifferentLine("a\r\nb", "a\nb")).toBe(1);
  expect(firstDifferentLine("a\n \nc", "a\n\nc")).toBe(2);
});
