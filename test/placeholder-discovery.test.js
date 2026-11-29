// @ts-check
import assert from "node:assert/strict";
import test from "node:test";
import { createStrings } from "../src/core/index.js";
import { PHONETIC_VOWEL } from "../src/index.js";
import { placeholderNamesIn } from "../src/internal/interpolate.js";

test("placeholder discovery preserves first occurrence and escaped references", () => {
  assert.deepEqual(
    placeholderNamesIn("{{z}} \\{{ignored}} {{a}} {{z}} {{é}} {{a}}"),
    ["z", "a", "é"],
  );
});

test("a large accepted template resolves every distinct caller placeholder in order", () => {
  const count = 40_000;
  const names = Array.from({ length: count }, (_, index) => `p${index}`);
  const values = Object.fromEntries(names.map((name, index) => [name, String(index % 10)]));
  const strings = createStrings({
    fallbackLocale: "en",
    localeSupplier: () => "en",
    localizedStringSupplier: () => ({ en: { K: names.map((name) => `{{${name}}}`).join("") } }),
  });
  const result = strings.getResult("K", values);
  assert.equal(result.status, "translated");
  assert.equal(result.translation, "0123456789".repeat(count / 10));
});

test("shared generated dependencies resolve once and retain breadth-first callback order", () => {
  const calls = [];
  const strings = createStrings({
    fallbackLocale: "en",
    localeSupplier: () => "en",
    phoneticResolver: (term) => { calls.push(term); return PHONETIC_VOWEL; },
    localizedStringSupplier: () => ({ en: { K: {
      translation: "{{left}}/{{right}}/{{left}}",
      placeholders: {
        left: { value: "leftInput", translations: { PHONETIC_VOWEL: "L{{shared}}" } },
        right: { value: "rightInput", translations: { PHONETIC_VOWEL: "R{{shared}}" } },
        shared: { value: "sharedInput", translations: { PHONETIC_VOWEL: "S" } },
      },
    } } }),
  });
  assert.equal(strings.get("K", { leftInput: "left", rightInput: "right", sharedInput: "shared" }), "LS/RS/LS");
  assert.deepEqual(calls, ["left", "right", "shared"]);
});
