# Changelog

All notable changes to lokalized are recorded here. The conformance suite retains the [lokalized-java](https://github.com/lokalized/lokalized-java) 3.1.0 baseline.
[DIVERGENCES.md](DIVERGENCES.md) records historical differences and subsequent corrections.

## 1.1.0 - 2026-11-28

For deployments using strict SSR stamps, upgrade the server and browser package together.
Stamp validation compares the producer's package version with the local runtime version.

### Added

- Select a compiled browser locale with `chooseLocale(navigator.languages)` from the optional generated `choose-locale.js` module. It honors preference order, can match a parent such as `fr` for `fr-CH`, and returns the configured fallback when none match.
- Compile named browser bundles from exact message keys or prefixes with `--bundles`. Each bundle has its own entry, fallback translations and per-locale cold transfer report. A locale supplied entirely by fallback skips its empty catalog download.
- Run `lokalized lint` directly on source catalogs to compare caller inputs, check required locale coverage, and report language-form warnings as text or JSON. An interrupted scan retains earlier warnings and reports `scanComplete: false`.
- Generate catalog-specific `MessageKey`, `MessageInputs`, `SupportedLocale` and `TypedStrings` declarations alongside each browser entry. They track inputs through nested fragments, include readable-key fallback inputs and cover the requirements of every supported language.
  Ordered alternatives and short-circuit conditions contribute the caller inputs read on each path.
- Install `lokalized-compiler@1.1.0` as a development dependency for the compile and lint commands. The SDK ships without esbuild.
- Compile locale JSON files for the browser with `lokalized compile --catalogs DIR --out DIR`.
  The generated ES module loads the selected locale and its fallback catalogs and provides
  synchronous `strings.get(key, values)` lookups with pinned plural rules.
- Set build-time loading limits with repeatable options such as `--limit maximumTranslationNodes=120000`.
  The generated TypeScript declarations also work in apps that receive the compiled files separately.
- Choose a failure mode for a compiled instance with `loadStrings(locale, { strict: true })`.
  Override it for one lookup using `strings.get(key, values, { strict: true })` or `{ strict: false }`.
  Builds using `--limit maximumWarnings=0` report the translation warning that exceeded the limit.
- Share browser runtimes across locales with the same rendering features. The compiler
  emits only reachable fallback entries and the rendering code those entries use.
  It returns literal messages directly and shares repeated expression trees within each catalog.
- Import language-form constants, `decimal`, and `pluralOperands` from the generated
  `values.js`. The module has standalone TypeScript declarations and loads on demand.
- The generated module exports a frozen `supportedLocales` list and accepts both a
  catalog's original filename spelling and its canonical locale tag.
- Check deployed or tracked compiler output with `lokalized compile --check` and the same
  build arguments. CI reports missing and stale files without rewriting the output directory.

### Migration

- SDK construction and locale choosers now reject region-specific tiebreaker keys and incomplete orders.
  For example, with `en-US` and `en-GB` loaded, use `{ en: ["en-US", "en-GB"] }`.
  Pass `strings.getLocaleConfiguration()` to a browser chooser to reuse the validated order.

### Fixed

- Preserve translated and returned-key results when a locale fallback walk encounters legacy locale variants.
- Preserve ordinal comparisons with caller-supplied values in compiled messages,
  including messages supplied by a fallback locale.
- Produce identical compiler output in workspace checkouts and installed npm packages.
  The compiler verifies its pinned esbuild version before generating files.
- Resolve private-use locale filenames consistently in the generated locale list, default selection,
  and per-key fallback. The compiler can repair Git line-ending conversions when regenerating files.
- Fingerprint directory-generated manifests using the normalized locale tags they publish,
  while keeping each original filename in its resource URL.
- Pack a standalone source checkout with `npm ci` and `npm pack`. Release verification checks the
  packaged divergence report against the reference data.
- Accept Windows drive paths and relative filenames containing colons in `readStringsManifest`.
  Manifest loads retain their initial failure policy, transport, cancellation signal and limits
  when the caller reuses the options. Aborting the original signal still cancels its load.
- Accept read-only maps across JavaScript realms for message values and catalog configuration.
  Reject duplicate canonical tiebreaker language keys in manifests before computing their fingerprint.
- Accept map placeholders in the TypeScript declarations for `get`, `t`, and `getResult`.
  Catalog bytes created in another realm work in the SDK and with a custom Node file reader.
- Preserve streamed catalog bytes when a file reader reuses its buffer. Each manifest
  load validates one snapshot, honors custom file limits through result construction,
  and records the same normalized lookup locale in Node and Fetch.
- Bound directory catalog reads by the per-file and remaining aggregate byte
  budgets before allocating complete files, including manifest generation, and
  keep manifest reads bounded when a file grows after its size check.
- Reject aborted loads promptly even when a custom transport stalls, close
  active response bodies and file iterators, and honor manifest-read cancellation.
- Cancel unsuccessful HTTP response bodies without waiting for custom cleanup
  hooks that never settle.
- Make placeholder discovery and generated-fragment queues linear in the number
  of references while preserving first-appearance order.
- Reject optional ordinal/range modules whose CLDR version or data fingerprint
  differs from the rendering core, including separately bundled package copies.
- Detect ordinal requirements from compiled tokens, allowing ordinary Unicode
  and hyphenated variable names containing `ORDINALITY_`.
- Prefer catalogs preserving requested subtags when several candidates share a
  likely language and script. Direct lookup and manifest planning for `zh-HK`
  now try `zh-Hant-HK` before `zh-TW`.
- Preserve the source preference of parser-generated header aliases. Passing
  `parseLanguageRanges("iw-GB")` directly to the matcher selects `he-GB`
  ahead of `he`, including when the parser and matcher come from separate bundles.
  Explicitly constructed lists retain independent range positions.
- Honor the configured order in direct lookup and negotiation when several catalogs
  are canonically equivalent to the request. For example, a `ro-MD` request with
  `ron-MD` ahead of `mo-MD` selects `ron-MD` through both paths.
- Prefer a nearer canonical-equivalent parent catalog over a farther exact
  parent while preserving explicit request regions and scripts during alias fallback.

## 1.0.0 - 2026-10-05

First stable release. ESM for Node 20+, modern browsers and the qualified
Cloudflare `workerd` runtime, with zero runtime dependencies.

- Share JSON catalog syntax with the Java and Swift ports: expressions, recursive
  fragments, cardinal/ordinal/range plural selection and all ten language-form axes.
- Ship pinned CLDR 48.2 and IANA locale data, exact plural arithmetic, locale
  negotiation, bidi isolation and structured translation/fallback diagnostics.
- Provide browser, Node filesystem and caller-supplied catalog delivery, manifest
  validation and identity helpers, and SSR hand-off validation.
- Publish nine documented entry points, TypeScript declarations, browser ESM and
  classic-script distributions, and a generated API reference.

- Follow shared manifest-normalization profile 1.1.0: private-use-only
  `UND-x-foo` / `und-x-foo` claims and lookups stabilize as `x-foo` across
  validation, identity projection, planning and loader coverage. Loaded rendering
  and SSR compare coverage using that spelling while preserving core locale
  contexts. Republish affected manifests with fingerprints computed from normalized
  keys/values and regenerate SSR stamps. Wire format 1, the current tiebreaker name
  and arbitrary raw identity keys retain their contracts; no legacy alias is added.

- Follow shared diagnostic-text profile 1.1.0: repair a surrogate pair split by
  bounded diagnostic truncation with U+FFFD before the ellipsis, and cap nested
  manifest duplicate-member displays at the catalog’s existing 256 UTF-16 units.
  Paths retain the 4,096-unit cap. All 36 shared public-parser cases are digest
  pinned; native error/path field representations and public APIs are preserved.

- Align public configuration, matching, and translation callback names with Java's vocabulary
- Supply catalogs through `localizedStringSupplier`, called once during synchronous construction
- Use the same option names in manifests, returned configuration records, and per-call options
- Use `"always"` for the bidi mode corresponding to Java's `BidiIsolation.ALWAYS`
- Remove the earlier candidate spellings before freezing the stable public API
- Use `localeMatchResult` consistently in lookup diagnostics, options, helpers, and SSR stamps
- Rename the loading error to `LocalizedStringLoadingError`
- Export shared result, callback, bidi, and language-form type names from the root and core
- Type `PhoneticResolver` to return a phonetic form
