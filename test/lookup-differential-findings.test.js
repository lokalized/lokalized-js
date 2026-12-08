// @ts-check

// Focused regressions for JDK language tags, locale ingress and resolver failures.

import assert from "node:assert/strict";
import { describe, it, test } from "node:test";

import { createStrings } from "../src/core/index.js";
import { normalizeTag } from "../src/internal/locale.js";
import { jdkLanguageSubtag, jdkLanguageTag, parseJdkTag, renderJdkTag } from "../src/internal/locale-jdk-tag.js";

describe("`und` is dropped case-SENSITIVELY, and only as a primary language subtag", () => {
  /**
   * `InternalLocaleBuilder.setLanguageTag` compares the parsed primary language against the constant
   * `"und"` with `equals`, not `equalsIgnoreCase`. Only that comparison produces the empty language.
   *
   * MEASURED, `Locale.forLanguageTag(tag).toLanguageTag()` on the pinned Corretto 21:
   *
   *   und-x-a          -> x-a              UND-x-a          -> und-x-a
   *   und-x-private    -> x-private        UND-X-PRIVATE    -> und-x-private
   *   und-x-lvariant   -> x-lvariant       UND-X-LVARIANT   -> und-x-lvariant
   */
  it("a lowercase primary `und` becomes the empty language; any other casing does not", () => {
    for (const [tag, expected] of /** @type {[string, string][]} */ ([
      ["und-x-a", "x-a"],
      ["UND-x-a", "und-x-a"],
      ["und-X-A", "x-a"],
      ["UND-X-A", "und-x-a"],
      ["Und-x-a", "und-x-a"],
      ["uND-x-a", "und-x-a"],
      ["und-x-private", "x-private"],
      ["UND-X-PRIVATE", "und-x-private"],
      ["und-x-lvariant", "x-lvariant"],
      ["UND-X-LVARIANT", "und-x-lvariant"],
      ["und-x-lvariant-NY", "x-lvariant-NY"],
      ["UND-X-LVARIANT-NY", "und-x-lvariant-NY"],
    ]))
      assert.equal(normalizeTag(tag), expected, tag);
  });

  it("CONTROLS: with a script, a region or a variant present, both spellings agree", () => {
    // `toLanguageTag` re-emits `und` whenever any other subtag is present, so the distinction is
    // unobservable here — which is exactly why `tools/direct-tag-diff/`'s language x script x region
    // sweep could not find the defect and why these rows never moved.
    for (const [tag, expected] of /** @type {[string, string][]} */ ([
      ["und-Latn-x-a", "und-Latn-x-a"],
      ["UND-LATN-X-A", "und-Latn-x-a"],
      ["und-US-x-a", "und-US-x-a"],
      ["UND-US-X-A", "und-US-x-a"],
      ["und-1901", "und-1901"],
      ["und", "und"],
      ["UND", "und"],
      ["x-private", "x-private"],
    ]))
      assert.equal(normalizeTag(tag), expected, tag);
  });

  it("`Locale#getLanguage()` answers `und` for every spelling but the lowercase primary one", () => {
    // The second half of the same defect, and it was wrong in BOTH directions before the fix: this
    // function blanked `und` unconditionally. MEASURED — `Locale.forLanguageTag(t).getLanguage()`:
    //   und -> ""        UND -> "und"      uND -> "und"      unD -> "und"
    //   und-x-a -> ""    UND-x-a -> "und"  zh-und -> "und"   zh-UND -> "und"
    assert.equal(jdkLanguageSubtag("und"), "");
    assert.equal(jdkLanguageSubtag("und-x-a"), "");
    for (const tag of ["UND", "uND", "unD", "UND-x-a", "Und-x-a"])
      assert.equal(jdkLanguageSubtag(tag), "und", tag);

    // An EXTLANG `und` replaces the primary language and is never treated as "no language" at all,
    // whatever its casing. This is the control that keeps the rule scoped to the primary subtag.
    for (const tag of ["zh-und", "zh-UND"]) assert.equal(jdkLanguageSubtag(tag), "und", tag);
  });

  it("`parseJdkTag` records the distinction on the parts, not on the lowercased subtag", () => {
    // The flag is what makes the three consumers agree; asserting it directly means a future
    // consumer cannot silently re-introduce a `language === \"und\"` test and pass these rows.
    assert.equal(parseJdkTag("und-x-a").undetermined, true);
    assert.equal(parseJdkTag("UND-x-a").undetermined, false);
    assert.equal(parseJdkTag("und-x-a").language, "und");
    assert.equal(parseJdkTag("UND-x-a").language, "und");
    // Both parse to the same lowercased language; only the flag separates them, which is the whole
    // point — a port that compared `parts.language` could not tell these two apart.
    assert.notEqual(renderJdkTag(parseJdkTag("und-x-a")), renderJdkTag(parseJdkTag("UND-x-a")));
  });

  it("END TO END: the distinction survives into the lookup locale, and the CHAIN drops it as Java does", () => {
    // MEASURED on the pinned Corretto 21 against `lokalized-3.0.0.jar`, catalogs {fr, nb, nn},
    // fallback fr, per-call locale, key `Hello`:
    //
    //   UND-X-A  lookup=und-x-a  resolved=fr  attempted=[x-a, und, fr]
    //   und-x-a  lookup=x-a      resolved=fr  attempted=[x-a, und, fr]
    //
    // The second line is the one worth keeping: Java's own candidate chain drops the `und` even
    // where its `lookupLocale` keeps it, so the two rows share an attempted list and differ only in
    // the lookup locale. A port that "fixed" this by keeping `und` in the chain would match Java on
    // the first field and diverge on the third.
    const strings = createStrings({
      fallbackLocale: "fr",
      localeSupplier: () => "fr",
      localizedStringSupplier: () => ({ fr: { Hello: "bonjour" }, nb: { Hello: "B" }, nn: { Hello: "N" } }),
    });

    const upper = strings.getResult("Hello", undefined, { locale: "UND-X-A" });
    assert.equal(upper.lookupLocale, "und-x-a");
    assert.deepEqual([...upper.attemptedLocales], ["x-a", "und", "fr"]);

    const lower = strings.getResult("Hello", undefined, { locale: "und-x-a" });
    assert.equal(lower.lookupLocale, "x-a");
    assert.deepEqual([...lower.attemptedLocales], ["x-a", "und", "fr"]);

    assert.notEqual(upper.lookupLocale, lower.lookupLocale);
  });
});

describe("a throwing failure handler", () => {
  it("rethrows a retained resolver cause by identity for a legacy variant", () => {
    const sentinel = new Error("resolver refuses");
    const strings = createStrings({
      fallbackLocale: "fr",
      localeSupplier: () => "fr",
      localizedStringSupplier: () => ({
        fr: {
          Hello: {
            translation: "[{{a}}]",
            placeholders: { a: { value: "term", translations: { PHONETIC_VOWEL: "an", PHONETIC_CONSONANT: "a" } } },
          },
        },
        nb: { Hello: "B" },
        nn: { Hello: "N" },
      }),
      translationFailureHandler: () => ({ action: "throw" }),
      phoneticResolver: () => {
        throw sentinel;
      },
    });

    assert.throws(
      () => strings.get("Hello", { term: "x" }, { locale: "en-US-x-lvariant-POSIX" }),
      (/** @type {unknown} */ error) =>
        // THE SENTINEL ITSELF, not a wrapper carrying it. This read
        // `error.cause === sentinel && error.message.startsWith("Unable to resolve generated
        // placeholder 'a'")` until the four-arm ladder landed: the port contextualized an
        // unrecognized APPLICATION error, and Java does not — arm 4 returns it unchanged, measured
        // on the pinned JDK as chain length 1 with the app's class and message intact.
        error === sentinel &&
        /** @type {Error} */ (error).cause === undefined,
    );
  });

});

describe("`jdkLanguageSubtag` models JDK 17+, not the pre-17 storage conversion", () => {
  /**
   * **MEASURED ON THE PINNED CORRETTO 21, 2026-09-15, and the literals below ARE the measurement.**
   *
   *     tag          toLanguageTag   getLanguage   "specific"
   *     he           he              he            false
   *     iw           he              he            false
   *     id           id              id            false
   *     in           id              id            false
   *     iw-Latn-US   he-Latn-US      he            true
   *
   * `java.locale.useOldISOCodes` stopped defaulting to true in JDK 17, so a `Locale` stores the
   * CURRENT code. The port mapped the other way — `he -> iw` — until this test existed, and the
   * comment that justified it asserted the inverse of the measurement.
   *
   * THIS IS THE JDK-LESS HALF. `diff:direct-tag`'s `getLanguage` column is what FOUND it and is the
   * thorough gate — 46,483 probes against the real JDK — but it needs the pinned toolchain and runs
   * in neither `verify` nor CI. These rows need neither, so a regression fails `npm test`.
   */
  const MEASURED = /** @type {[string, string][]} */ ([
    ["he", "he"], ["iw", "he"], ["id", "id"], ["in", "id"], ["yi", "yi"], ["ji", "yi"],
    ["iw-Latn-US", "he"], ["he-IL", "he"], ["in-ID", "id"],
  ]);

  test("both spellings of a superseded code answer the MODERN one", () => {
    for (const [tag, expected] of MEASURED)
      assert.equal(jdkLanguageSubtag(tag), expected, tag);
  });

  test("and a bare superseded tag is therefore NOT 'specific', as Java scores it", () => {
    // `DefaultStrings.java:1905` — `!locale.toLanguageTag().equalsIgnoreCase(locale.getLanguage())`
    // — ported at `src/internal/locale.js`. The predicate decides whether candidates narrow to the
    // structurally filtered set, so getting it wrong can change which catalog answers.
    //
    // **THE INPUT IS THE NORMALIZED CANDIDATE, WHICH IS WHAT PRODUCTION PASSES, and a first draft of
    // this test got that wrong.** Java's own left-hand side is `toLanguageTag()`, not the caller's
    // spelling; the port's is a supported catalog tag, and every one of those has been through
    // `normalizeTag`, which canonicalizes `iw -> he`. Feeding the RAW spelling here would exercise a
    // comparison the predicate never makes.
    const specific = (/** @type {string} */ tag) => {
      const candidate = normalizeTag(tag);
      return candidate.toLowerCase() !== jdkLanguageSubtag(candidate).toLowerCase();
    };
    for (const tag of ["he", "iw", "id", "in", "yi", "ji"])
      assert.equal(specific(tag), false, `${tag} must not count as specific`);
    // THE CONTROL: a tag that really IS more specific than its language must still say so, or the
    // assertion above is satisfied by a predicate that answers false for everything.
    for (const tag of ["iw-Latn-US", "he-IL", "en-US", "fr-CA"])
      assert.equal(specific(tag), true, `${tag} must count as specific`);
  });

  test("the round trip is untouched: `toLanguageTag` still renders the modern spelling", () => {
    // The port collapses both spellings onto one INTERNAL representative and `renderJdkTag` inverts
    // it. That choice is invisible from outside and must stay invisible — `diff:direct-tag` compares
    // 46,400 well-formed tags on this very field.
    for (const [tag] of MEASURED)
      assert.equal(jdkLanguageTag(tag), jdkLanguageTag(tag.replace(/^iw/, "he").replace(/^in/, "id").replace(/^ji/, "yi")),
        `${tag} and its modern spelling must render identically`);
    assert.equal(jdkLanguageTag("iw"), "he");
    assert.equal(jdkLanguageTag("in-ID"), "id-ID");
  });
});
