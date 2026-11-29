import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { bundleRuntime } from "../compiler/bundle-runtime.mjs";
import { compileDirectory } from "../compiler/build.mjs";
import { compileCatalog } from "../compiler/catalog.mjs";
import { cardinalityForNumber, createStrings, decimal, ORDINALITY_ONE, ORDINALITY_OTHER, pluralOperands } from "../src/index.js";
import { decode as cardinals } from "../src/data/cardinal.js";
import { decode as ordinals } from "../src/data/ordinal-rules.js";
import { ordinalData, ordinalityForNumber } from "../src/data/ordinal.js";

async function runtimeFor(locales, features) {
  const source = await bundleRuntime({ locales, features });
  const dir = await mkdtemp(join(tmpdir(), "lokalized-compiled-runtime-"));
  after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "runtime.mjs");
  await writeFile(file, source);
  return import(pathToFileURL(file).href);
}

test("compiled CLDR predicates agree with the SDK for every cardinal and ordinal group", async () => {
  const locales = [...new Set([
    ...cardinals().map((group) => group.locales[0]), ...ordinals().map((group) => group.locales[0]),
    "pt-BR", "pt-PT", "en-GB", "or", "ar-Latn", "zh-TW",
  ])];
  const categories = ["ZERO", "ONE", "TWO", "FEW", "MANY", "OTHER"];
  const entry = (axis) => ({
    translation: "{{result}}", placeholders: { result: { value: "n",
      translations: Object.fromEntries(categories.map((category) => [axis + "_" + category, category])),
    } },
  });
  const { features, entries } = compileCatalog(JSON.stringify({ cardinal: entry("CARDINALITY"), ordinal: entry("ORDINALITY") }),
    { locale: "en", source: "counts.json" });
  const runtime = await runtimeFor(locales, features);
  const compiled = runtime.prepare(entries);
  const numbers = [
    ...Array.from({ length: 122 }, (_, index) => index - 1), 141, 173, 1000, 1_000_000,
    1.9, -4.5, decimal("1.0"), decimal("3.14"), decimal("15.0000"), decimal("101.010"),
    decimal("9223372036854775809.500"), 9007199254740993n,
    pluralOperands("1.25", { compactExponent: 6 }), pluralOperands("1", { visibleDecimalPlaces: 2 }),
  ];
  for (const locale of locales) {
    for (const n of numbers) {
      assert.equal(runtime.translate(compiled, "cardinal", { n }, locale),
        cardinalityForNumber(n, locale).name.slice("CARDINALITY_".length), locale);
      assert.equal(runtime.translate(compiled, "ordinal", { n }, locale),
        ordinalityForNumber(n, locale).name.slice("ORDINALITY_".length), locale);
    }
  }
});

test("compiled range classification keeps the supplying locale's pinned endpoint rules", async () => {
  const fixture = JSON.parse(await readFile(new URL("../tools/scenarios-1-5/fixtures/ranges.json", import.meta.url)));
  const { entries, features } = compileCatalog(JSON.stringify(fixture.options.strings.or),
    { locale: "or", source: "or.json" });
  const runtime = await runtimeFor(["or"], features);
  assert.equal(runtime.translate(runtime.prepare(entries), fixture.call.key, fixture.call.values, "or"),
    fixture.expected);
});

test("compiled simple templates preserve escapes, isolation, tagged and missing values and output limits", async () => {
  const raw = { K: "{{word}} \\{{literal}} {{word}}", H: "fixed" };
  for (const locale of ["ar", "ar-Latn"]) {
    const { entries, features } = compileCatalog(JSON.stringify(raw), { locale, source: locale + ".json" });
    const runtime = await runtimeFor([locale], features);
    const catalog = runtime.prepare(entries);
    const sdk = createStrings({ fallbackLocale: locale, localeSupplier: () => locale,
      localizedStringSupplier: () => ({ [locale]: raw }) });
    const values = new Map([["word", decimal("1.00")]]);
    assert.equal(runtime.translate(catalog, "K", values, locale), sdk.get("K", values));
    assert.throws(() => runtime.translate(catalog, "K", {}, locale), /Missing value/);
    assert.equal(runtime.failureKey("miss {{word}}", values, locale), sdk.get("miss {{word}}", values));
    assert.throws(() => runtime.translate(catalog, "K", { word: "x".repeat(262144) }, locale), /maximum/);
    assert.equal(runtime.translate(catalog, "missing", {}, locale), null);
    // The literal fast path should still bypass interpolation in this mixed catalog.
    const unusedOptions = { get bidiIsolation() { assert.fail("literal lookup consulted interpolation options"); } };
    assert.equal(runtime.translate(catalog, "H", {}, locale, unusedOptions), "fixed");
    assert.throws(() => runtime.translate(runtime.prepare([["H", "x".repeat(262145)]]), "H", {}, locale), /maximum/);
  }
});

test("flat cardinal forms inherit into alternatives, remain unisolated and select lazily", async () => {
  const raw = { K: {
    translation: "{{v}} {{word}} {{word}}", placeholders: {
      word: { value: "n", translations: { CARDINALITY_ONE: "unic", CARDINALITY_OTHER: "mult" } },
      unused: { value: "absent", translations: { CARDINALITY_OTHER: "unused" } },
    },
    alternatives: [{ "n == 0": "fixed" }, { "n == 1": "{{word}} {{v}}" }],
  } };
  const locale = "en";
  const { entries, features } = compileCatalog(JSON.stringify(raw), { locale, source: "en.json" });
  const runtime = await runtimeFor([locale], features);
  const catalog = runtime.prepare(entries);
  const sdk = createStrings({ fallbackLocale: locale, localeSupplier: () => locale, bidiIsolation: "always",
    localizedStringSupplier: () => ({ [locale]: raw }) });
  for (const n of [0, 1, decimal("1.00"), 2, 9007199254740993n]) {
    const values = new Map([["n", n], ["v", "user"]]);
    assert.equal(runtime.translate(catalog, "K", values, locale, { bidiIsolation: "always" }), sdk.get("K", values));
  }
});

test("escaped and nested generated cardinal translations use the full rendering path", async () => {
  const raw = { K: { translation: "{{word}}", placeholders: {
    word: { value: "n", translations: {
      CARDINALITY_ONE: "\\{{literal}}", CARDINALITY_OTHER: "plural {{name}}",
    } },
  } } };
  const { entries, features } = compileCatalog(JSON.stringify(raw), { locale: "en", source: "en.json" });
  const runtime = await runtimeFor(["en"], features);
  const catalog = runtime.prepare(entries);
  assert.equal(runtime.translate(catalog, "K", { n: 1 }, "en"), "{{literal}}");
  assert.equal(runtime.translate(catalog, "K", { n: 2, name: "N" }, "en"), "plural N");
});

test("one catalog requiring recursive expansion keeps it available across a multi-locale build", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lokalized-compiled-donors-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalogs = join(root, "locales");
  await mkdir(catalogs);
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  const entry = (many) => ({ Count: { translation: "{{word}}", placeholders: {
    word: { value: "n", translations: { CARDINALITY_ONE: "one", CARDINALITY_OTHER: many } },
  } } });
  await writeFile(join(catalogs, "de.json"), JSON.stringify(entry("{{n}} Dinge")));
  await writeFile(join(catalogs, "en.json"), JSON.stringify(entry("many")));
  const output = await compileDirectory({ catalogs, out: join(root, "out"), fallbackLocale: "en" });
  const { loadStrings } = await import(pathToFileURL(output.entry).href);
  assert.equal((await loadStrings("de")).get("Count", { n: 3 }), "3 Dinge");
  assert.equal((await loadStrings("en")).get("Count", { n: 3 }), "many");
});

test("equality with a caller-supplied ordinal works in direct and fallback messages", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lokalized-compiled-bound-ordinal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalogs = join(root, "locales");
  await mkdir(catalogs);
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  const messages = {
    en: {
      rank: { translation: "regular", alternatives: [{ "place == wanted && place > 0": "first" }] },
      reverse: { translation: "equal", alternatives: [{ "wanted != place": "different" }] },
      number: { translation: "no", alternatives: [{ "21 == wanted": "yes" }] },
      zero: { translation: "no", alternatives: [{ "wanted == 0": "yes" }] },
    },
    de: { other: { translation: "normal", alternatives: [{ "n == ORDINALITY_ONE": "eins" }] } },
  };
  for (const [tag, catalog] of Object.entries(messages))
    await writeFile(join(catalogs, tag + ".json"), JSON.stringify(catalog));
  const { entry } = await compileDirectory({ catalogs, out: join(root, "out"), fallbackLocale: "en" });
  const { loadStrings } = await import(pathToFileURL(entry).href);
  for (const locale of ["en", "de"]) {
    const browser = await loadStrings(locale);
    const ordinary = createStrings({
      localizedStringSupplier: () => messages, localeSupplier: () => locale,
      fallbackLocale: "en", pluralData: { ordinal: ordinalData },
    });
    for (const [key, values, expected] of [
      ["rank", { place: 21, wanted: ORDINALITY_ONE }, "first"],
      ["reverse", { place: 22, wanted: ORDINALITY_ONE }, "different"],
      ["number", { wanted: ORDINALITY_ONE }, "yes"],
      ["zero", { wanted: ORDINALITY_OTHER }, "yes"],
    ]) {
      assert.equal(ordinary.get(key, values), expected);
      assert.equal(browser.get(key, values), expected);
    }
  }
  const ordering = compileCatalog('{"K":{"alternatives":[{"place > other":"yes"}]}}', { locale: "en", source: "en.json" });
  assert.equal(ordering.features.ordinality, false);
});
