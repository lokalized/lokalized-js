// @ts-check

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStrings } from "../src/core/index.js";
import { jdkLocaleWellFormed } from "../src/internal/locale-jdk-tag.js";

const chains = {
  "en-US-x-lvariant-POSIX": ["en-US-POSIX", "en-US", "en", "fr"],
  "ja-JP-x-lvariant-JP": ["ja-JP-u-ca-japanese-x-lvariant-JP", "ja-JP-u-ca-japanese-x-lvariant",
    "ja-JP-u-ca-japanese", "ja-JP-u-ca", "ja-JP", "ja", "fr"],
  "th-TH-x-lvariant-TH": ["th-TH-u-nu-thai-x-lvariant-TH", "th-TH-u-nu-thai-x-lvariant",
    "th-TH-u-nu-thai", "th-TH-u-nu", "th-TH", "th", "fr"],
};

const base = {
  fallbackLocale: "fr",
  localeSupplier: () => "fr",
  localizedStringSupplier: () => ({ fr: { Hello: "bonjour" } }),
};

describe("fallback through JDK legacy variants", () => {
  for (const [locale, attempts] of Object.entries(chains)) {
    it(`uses each valid catalog candidate once for ${locale}, with or without an observer`, () => {
      for (const observed of [false, true]) {
        /** @type {import("../src/core/index.js").TranslationFallbackEvent[]} */
        const events = [];
        const strings = createStrings({ ...base, ...(observed && {
          translationFallbackObserver: (event) => { events.push(event); },
        }) });
        const hit = strings.getResult("Hello", undefined, { locale });
        assert.equal(hit.translation, "bonjour");
        assert.equal(hit.resolvedLocale, "fr");
        assert.deepEqual(hit.attemptedLocales, attempts);
        const miss = strings.getResult("Absent", undefined, { locale });
        assert.equal(miss.status, "returned-key");
        assert.equal(miss.translation, "Absent");
        assert.equal(miss.failureReason, "missing-translation");
        assert.deepEqual(miss.attemptedLocales, attempts);
        assert.equal(events.length, observed ? 1 : 0);
        if (observed) {
          assert.deepEqual(events[0].attemptedLocales, attempts);
          assert.deepEqual(events[0].precedingFailures.map((failure) => failure.locale), attempts.slice(0, -1));
        }
      }
    });
    it(`uses the configured failure response for a genuine miss in ${locale}`, () => {
      const throwing = createStrings({ ...base, translationFailureHandler: () => ({ action: "throw" }) });
      assert.throws(() => throwing.get("Absent", undefined, { locale }), { name: "MissingTranslationError" });
      const custom = createStrings({ ...base, translationFailureHandler: (failure) => {
        assert.deepEqual(failure.attemptedLocales, attempts);
        assert.equal(failure.cause, null);
        return { action: "return-string", translation: "custom" };
      } });
      assert.equal(custom.get("Absent", undefined, { locale }), "custom");
    });
  }

  it("prefers the loaded variant spelling over an equivalent alias and records it exactly once", () => {
    const strings = createStrings({ ...base, tiebreakerLocalesByLanguageCode: { en: ["eng-US-posix", "en-US-posix"] }, localizedStringSupplier: () => ({
      "eng-US-posix": { Hello: "alias" }, "en-US-posix": { Hello: "exact" }, fr: { Hello: "bonjour" },
    }) });
    const result = strings.getResult("Hello", undefined, { locale: "en-US-x-lvariant-POSIX" });
    assert.equal(result.translation, "exact");
    assert.deepEqual(result.attemptedLocales, ["en-US-posix"]);
  });
});

describe("jdkLocaleWellFormed models Locale.Builder#setLocale, not tag well-formedness", () => {
  it("accepts every candidate of the three chains except the lowercased legacy variant", () => {
    // Every tag here is well-formed BCP 47 — that is the trap the function exists for. The refused
    // pair differ from the accepted pair in the CASE of the lifted variant and in nothing else.
    for (const tag of ["ja-JP-u-ca-japanese-x-lvariant-JP", "ja-JP-u-ca-japanese-x-lvariant",
      "ja-JP-u-ca-japanese", "ja-JP-u-ca", "ja-JP", "ja", "th-TH-u-nu-thai-x-lvariant-TH",
      "en-US-POSIX", "en-US-posix", "en-US", "en", "nn-NO", "no-NO-x-lvariant-NY", "de-1901", "fr"])
      assert.equal(jdkLocaleWellFormed(tag), true, tag);

    for (const tag of ["ja-JP-u-ca-japanese-x-lvariant-jp", "th-TH-u-nu-thai-x-lvariant-th",
      "en-US-x-lvariant-A-B", "en-x-lvariant-a"])
      assert.equal(jdkLocaleWellFormed(tag), false, tag);
  });

  it("applies the three legacy exceptions to the WHOLE variant, as setLocale does", () => {
    // `ja_JP_JP` is excused; `ja_JP_JP_POSIX` is not the same variant and is not excused. Without
    // this the exception would swallow any variant merely BEGINNING with `JP`.
    assert.equal(jdkLocaleWellFormed("ja-JP-u-ca-japanese-x-lvariant-JP"), true);
    assert.equal(jdkLocaleWellFormed("ja-JP-POSIX-x-lvariant-JP"), false);
    assert.equal(jdkLocaleWellFormed("th-TH-u-nu-thai-x-lvariant-TH"), true);
    assert.equal(jdkLocaleWellFormed("en-US-x-lvariant-JP"), false);
  });
});
