// @ts-check
/**
 * Tiebreaker tags are compared NORMALIZED, on both sides.
 *
 * `resolveTiebreakers` used to copy caller-supplied tags verbatim and compare them against
 * `sortedSupported`, which holds already-normalized tags. A caller who wrote `en-gb` rather than
 * `en-GB` therefore got a tiebreaker that PASSED construction-time validation and then matched
 * nothing — resolution fell through to a different order and returned a different catalog's
 * translation, with no error anywhere.
 *
 * That is the shape of defect this port exists to prevent: silent, plausible, and wrong. It had no
 * corpus coverage because the corpus fixtures all spell tiebreakerLocalesByLanguageCode canonically, which is exactly
 * why it survived. Found by a sibling session auditing the locale kernel.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseLocaleForPreferredLanguages, createStrings } from "../src/core/index.js";
import { createLocaleMatcher } from "../src/negotiate/index.js";

/** Two catalogs of one language, neither matching a bare `en` request exactly, so the tiebreaker decides. */
const CATALOGS = { "en-US": { "K": "from-US" }, "en-GB": { "K": "from-GB" } };

test("only complete permutations of supported locales are accepted as explicit orders", () => {
  const config = { fallbackLocale: "fr", supportedLocales: ["en-GB", "en-US", "fr"] };
  const doors = [
    orders => createLocaleMatcher({ ...config, tiebreakerLocalesByLanguageCode: orders }),
    orders => chooseLocaleForPreferredLanguages({ ...config, tiebreakerLocalesByLanguageCode: orders }, []),
    orders => createStrings({ fallbackLocale: "fr", localeSupplier: () => "fr",
      localizedStringSupplier: () => ({ fr: {}, ...CATALOGS }), tiebreakerLocalesByLanguageCode: orders }),
  ];
  for (const configure of doors) {
    assert.throws(() => configure({ en: ["en-GB", "en-gb"] }), /Duplicate tiebreaker locale 'en-GB'/);
    assert.throws(() => configure({ en: ["en-US"] }), /missing: \[en-GB\]; unrelated: \[\]/);
    assert.throws(() => configure({ en: ["en-US", "en-GB", "fr"] }), /missing: \[\]; unrelated: \[fr\]/);
    assert.throws(() => configure({ es: ["es"] }), /language code 'es' has no localized strings locales/);
    assert.throws(() => configure({ en: [] }), /missing: \[en-GB, en-US\]/);
  }
});

test("standalone matching allows omitted language orders and applies supplied normalized orders", () => {
  const config = { fallbackLocale: "en-US", supportedLocales: ["en-GB", "en-US", "fr"] };
  for (const orders of [undefined, {}, { fr: ["fr"] }, { eng: ["en-gb", "en-us"] }]) {
    const configuration = { ...config, tiebreakerLocalesByLanguageCode: orders };
    const expected = orders && "eng" in orders ? "en-GB" : "en-US";
    assert.equal(createLocaleMatcher(configuration).bestMatchFor("en"), expected);
    assert.equal(chooseLocaleForPreferredLanguages(configuration, ["en"]), expected);
  }
  assert.throws(() => served(undefined), /must specify tiebreaker locales/);
});

const served = (tiebreakerLocalesByLanguageCode) =>
  createStrings({ fallbackLocale: "en-US", localeSupplier: () => "en", localizedStringSupplier: () => (CATALOGS), tiebreakerLocalesByLanguageCode })
    .get("K", undefined, { locale: "en" });

test("the tiebreaker decides which catalog serves an ambiguous request", () => {
  // The control. Without this the case below could pass while proving nothing, because a tiebreaker
  // that never applies still returns SOMETHING.
  assert.equal(served({ en: ["en-GB", "en-US"] }), "from-GB");
  assert.equal(served({ en: ["en-US", "en-GB"] }), "from-US");
});

test("a case-variant tiebreaker tag behaves identically to its canonical spelling", () => {
  assert.equal(served({ en: ["en-gb", "en-us"] }), "from-GB", "en-gb must resolve as en-GB");
  assert.equal(served({ en: ["en-us", "en-gb"] }), "from-US", "en-us must resolve as en-US");
});

test("normalization applies to the whole list, not just its first entry", () => {
  assert.equal(served({ en: ["en-GB", "en-us"] }), "from-GB");
  assert.equal(served({ en: ["en-us", "en-GB"] }), "from-US");
});

test("a malformed tiebreaker tag is rejected at CONSTRUCTION, not at lookup", () => {
  // Where the rejection happens is the point. Construction-time validation refuses the tag before
  // the matcher is ever reached, which is what Java does — a bad tiebreaker is a configuration
  // error, not a per-lookup surprise.
  //
  // `resolveTiebreakers` still falls back to the verbatim tag if normalization fails, so a tag that
  // somehow reached the matcher would fail to match rather than crash every lookup. That path is
  // defence-in-depth and is unreachable through `createStrings`; this test pins the reachable
  // behavior, and asserting the lenient one here would have been asserting a fiction.
  assert.throws(
    () => createStrings({
      fallbackLocale: "en-US",
      localeSupplier: () => "en",
      localizedStringSupplier: () => (CATALOGS),
      tiebreakerLocalesByLanguageCode: { en: ["en-GB", "en-US", "!!not-a-tag!!"] },
    }),
    /not a well-formed IETF BCP 47 locale/,
  );
});
