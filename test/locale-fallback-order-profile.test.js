// @ts-check
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createStrings, forLocale, forLocaleMatch } from "../src/core/index.js";
import { createLocaleMatcher, parseLanguageRanges, forLanguageRanges, forAcceptLanguage } from "../src/negotiate/index.js";

const bytes = readFileSync(new URL("./fixtures/locale-fallback-order-v1.json", import.meta.url));
assert.equal(createHash("sha256").update(bytes).digest("hex"), "a0874968f43ab3baee52d3d11e89554aafa4fcbc54feb80ab7ebe7975f84e299");
const profile = JSON.parse(bytes.toString("utf8"));
assert.equal(profile.profileID, "locale-fallback-order-v1");
assert.equal(profile.profileVersion, "1.0.0");
assert.equal(profile.cases.length, 11);
const selectionBytes = readFileSync(new URL("./fixtures/locale-selection-v1.json", import.meta.url));
assert.equal(createHash("sha256").update(selectionBytes).digest("hex"), "dc7a730b9ddf529df1a73e1beca85c86b3f5fcf3527c71c7886ae16797e398bc");
const selection = JSON.parse(selectionBytes.toString("utf8"));
assert.equal(selection.profileID, "locale-selection-v1");
assert.equal(selection.cases.length, 6);
const aliasBytes = readFileSync(new URL("./fixtures/locale-alias-selection-v1.json", import.meta.url));
assert.equal(createHash("sha256").update(aliasBytes).digest("hex"), "b52f55ce0483a18d1670dcceb421f518084202b7d15daa0db5ffe7bbddc4a36d");
const aliases = JSON.parse(aliasBytes.toString("utf8"));
assert.equal(aliases.profileID, "locale-alias-selection-v1");
assert.equal(aliases.cases.length, 4);

describe("shared locale fallback distance profile", () => {
  for (const row of [...profile.cases, ...selection.cases, ...aliases.cases]) {
    it(row.id, () => {
      const options = {
        fallbackLocale: row.fallbackLocale,
        localizedStringSupplier: () => row.catalogs,
        tiebreakerLocalesByLanguageCode: row.tiebreakerLocalesByLanguageCode,
      };
      const strings = createStrings({ ...options, localeSupplier: () => row.requestedLocale });
      const matcher = createLocaleMatcher(strings.getLocaleConfiguration());
      const directMatch = matcher.matchFor(row.requestedLocale);
      const rangeMatch = matcher.matchForLanguageRanges(parseLanguageRanges(row.requestedLocale));
      for (const match of [directMatch, rangeMatch]) {
        assert.equal(match.locale, row.expected.matchedLocale);
        assert.equal(match.matchType, row.expected.matchType);
      }

      const direct = strings.getResult(profile.key, undefined, forLocale(row.requestedLocale));
      const ranged = strings.getResult(profile.key, undefined, forLocaleMatch(rangeMatch));
      const negotiated = createStrings({ ...options, localeMatchSupplier: () => directMatch }).getResult(profile.key);
      for (const result of [direct, ranged, negotiated,
        strings.getResult(profile.key, undefined, forLanguageRanges(matcher, parseLanguageRanges(row.requestedLocale))),
        strings.getResult(profile.key, undefined, forAcceptLanguage(matcher, row.requestedLocale)),
      ]) {
        assert.equal(result.status, "translated");
        assert.equal(result.translation, row.expected.translation);
        assert.equal(result.resolvedLocale, row.expected.matchedLocale);
      }
      assert.deepEqual(direct.attemptedLocales, row.expected.directAttemptedLocales);
      assert.deepEqual(ranged.attemptedLocales, [row.expected.matchedLocale]);
      assert.deepEqual(negotiated.attemptedLocales, [row.expected.matchedLocale]);
    });
  }
});

it("an overridden alias region cannot retain CLDR-parent specificity during scoring", () => {
  const strings = createStrings({
    fallbackLocale: "fr",
    localeSupplier: () => "prs-GB",
    localizedStringSupplier: () => ({ "fa-IR": { K: "Iran" }, "fa-AF": { K: "Afghanistan" }, fr: { K: "France" } }),
    tiebreakerLocalesByLanguageCode: { fa: ["fa-IR", "fa-AF"] },
  });
  const matcher = createLocaleMatcher(strings.getLocaleConfiguration());
  for (const match of [matcher.matchFor("prs-GB"), matcher.matchForLanguageRanges(parseLanguageRanges("prs-GB"))]) {
    // The stripped raw ancestor prs donates AF only when no region was explicit.
    // Neither fa-AF nor fa-IR is a parent of fa-GB, so the configured tie wins.
    assert.equal(match.locale, "fa-IR");
    assert.equal(match.matchType, "likely-subtag");
    assert.equal(strings.getResult("K", undefined, forLocaleMatch(match)).translation, "Iran");
  }
});

it("parser-owned alias positions survive diagnostics while independently supplied ranges keep their own order", () => {
  const matcher = createLocaleMatcher({
    fallbackLocale: "fr", supportedLocales: ["he", "he-GB", "fr"],
    tiebreakerLocalesByLanguageCode: { he: ["he", "he-GB"] },
  });
  const parsed = parseLanguageRanges("iw-GB,fr");
  const match = matcher.matchForLanguageRanges(parsed);
  assert.equal(match.locale, "he-GB");
  assert.deepEqual(match.languageRange, { range: "he-gb", weight: 1 });
  assert.equal(matcher.matchForLanguageRanges(match.requestedLanguageRanges).locale, "he-GB");
  assert.equal(matcher.matchForLanguageRanges([...parsed]).locale, "he");
  assert.equal(matcher.bestMatchForAcceptLanguage("fr,iw-GB"), "fr");
  assert.equal(matcher.bestMatchForAcceptLanguage("fr;q=0.9,iw-GB;q=0.5"), "fr");
  assert.equal(matcher.bestMatchForAcceptLanguage("iw-GB;q=0,he;q=1"), "he");
  assert.equal(matcher.bestMatchForAcceptLanguage("iw-GB;q=0,*;q=1"), "fr");
});

it("parser provenance survives separately loaded packages in both directions", async () => {
  const other = await import(new URL("../src/negotiate/index.js?independent-bundle", import.meta.url).href);
  const config = { fallbackLocale: "fr", supportedLocales: ["he", "he-GB", "fr"],
    tiebreakerLocalesByLanguageCode: { he: ["he", "he-GB"] } };
  const local = createLocaleMatcher(config);
  const independent = other.createLocaleMatcher(config);
  for (const [parse, first, second] of [[parseLanguageRanges, independent, local],
    [other.parseLanguageRanges, local, independent]]) {
    const ranges = parse("iw-GB;q=0.8,fr;q=0.4");
    const match = first.matchForLanguageRanges(ranges);
    assert.equal(match.locale, "he-GB");
    assert.equal(second.matchForLanguageRanges(match.requestedLanguageRanges).locale, "he-GB");
    assert.equal(first.matchForLanguageRanges([...ranges]).locale, "he");
    assert.equal(first.matchForLanguageRanges(parse("iw-GB;q=0,*")).locale, "fr");
    assert.equal(JSON.stringify(match.requestedLanguageRanges), JSON.stringify([...ranges]));
  }
});

it("a missing regional message can still be supplied by the other matching-script catalog", () => {
  const strings = createStrings({
    fallbackLocale: "en",
    localeSupplier: () => "sr-RS",
    localizedStringSupplier: () => ({
      "sr-Cyrl-BA": { regional: "BA", missingInSerbia: "from BA" },
      "sr-Cyrl-RS": { regional: "RS" },
      "sr-Latn": { missingInSerbia: "Latin" },
      en: { missingInSerbia: "English" },
    }),
    tiebreakerLocalesByLanguageCode: { sr: ["sr-Cyrl-BA", "sr-Latn", "sr-Cyrl-RS"] },
  });
  assert.equal(strings.get("regional"), "RS");
  const result = strings.getResult("missingInSerbia");
  assert.equal(result.translation, "from BA");
  assert.deepEqual(result.attemptedLocales, ["sr-RS", "sr", "sr-Cyrl-RS", "sr-Cyrl-BA"]);
});
