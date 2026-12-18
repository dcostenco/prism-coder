import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pickModel } from "../prism-agent.mjs";

const mib = 1024 ** 2;
// The synthetic catalogue's tiers under its registry namespace, as convergeNames() names them from a served catalogue.
const { ollama } = JSON.parse(readFileSync(new URL("../../tests/fixtures/model-catalogue.synthetic.json", import.meta.url), "utf8"));
const sourceOf = (sizeClass) => {
  const entry = ollama.models.find(e => e.sizeClass === sizeClass && e.roles.includes("tier"));
  return entry ? ollama.registry_namespace + entry.tag.slice(ollama.local_family.length) : null;
};

// Synthetic tiers and memory floors (the real ones are the decision module's, tested privately).
const TIERS = [["27b", 20_000], ["9b", 8_000], ["4b", 4_000], ["2b", 1_000]].map(([sizeClass, floorMib]) => ({ sizeClass, minFreeBytes: floorMib * mib }));

test("picks the first fitting tier from the start the module gives", () => {
  assert.equal(pickModel(TIERS, 0, 21_000 * mib, sourceOf), "fixture-registry/fixture-coder:xl");
  assert.equal(pickModel(TIERS, 1, 21_000 * mib, sourceOf), "fixture-registry/fixture-coder:lg");
  assert.equal(pickModel(TIERS, 0, 5_000 * mib, sourceOf), "fixture-registry/fixture-coder:md");
  assert.equal(pickModel(TIERS, 0, 1_000 * mib, sourceOf), "fixture-registry/fixture-coder:sm");
});

test("refuses automatic loading when the RAM measurement is invalid or too small", () => {
  for (const bytes of [NaN, Infinity, -1, 0, 1_000 * mib - 1]) {
    assert.equal(pickModel(TIERS, 0, bytes, sourceOf), null);
  }
});

test("names nothing without a served catalogue", () => {
  assert.equal(pickModel(TIERS, 0, 21_000 * mib, () => null), null);
});
