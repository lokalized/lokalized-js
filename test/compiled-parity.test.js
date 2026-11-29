import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as sdk from "../src/index.js";
import { normalizeTag } from "../src/internal/locale.js";
import { ordinalData } from "../src/data/ordinal.js";
import { cardinalRangeData } from "../src/data/ranges.js";
import { compileDirectory } from "../compiler/build.mjs";

const spec = process.env.LOKALIZED_SPEC_DIR ?? fileURLToPath(new URL("../../lokalized-spec/", import.meta.url));
const lookupFields = new Set([
  "key", "locale", "placeholders", "bidiIsolation", "nullPlaceholderName", "languageRanges",
  "perCallOverrideOrder", "translationFailureHandler", "translationFallbackPolicy",
]);

function exclusion(fixture, input) {
  for (const name of Object.keys(input)) assert.ok(lookupFields.has(name), `Unhandled lookup field '${name}'`);
  if (fixture.pathShape !== "directory" || fixture.loadOnly || fixture.loadingOptions || fixture.runtimeLimits || fixture.constructionOverrides ||
      Object.keys(fixture.rawFiles).length || Object.keys(fixture.rawFilesBase64).length || Object.keys(fixture.entries).length)
    return "custom loading, limits or resource shape";
  if (input.languageRanges || input.perCallOverrideOrder || fixture.localeSupplier || fixture.localeMatchSupplier)
    return "negotiation or supplier callbacks";
  const handler = input.translationFailureHandler ?? fixture.translationFailureHandler;
  const policy = input.translationFallbackPolicy ?? fixture.translationFallbackPolicy;
  if ((handler && handler.behavior !== "return-key") || (policy && policy !== "missing-or-no-match"))
    return "custom failure handler or fallback policy";
  const locale = input.locale ?? fixture.instanceLocale ?? fixture.fallbackLocale;
  if (typeof locale !== "string" || !Object.keys(fixture.files).some((tag) => normalizeTag(tag).toLowerCase() === locale.toLowerCase()))
    return "request outside the compiled locale set";
  return null;
}

function valueOf(value) {
  if (value === null || typeof value !== "object") return value;
  switch (value.$lokalized) {
    case "integer": case "double": case "float": return Number(value.value);
    case "long": case "bigint": return BigInt(value.value);
    case "language-form": {
      assert.ok(Object.hasOwn(sdk, value.name), value.name);
      return sdk[value.name];
    }
    case "decimal": return sdk.decimal(value.value);
    case "plural-operands": return sdk.pluralOperands(value.value, {
      visibleDecimalPlaces: value.visibleDecimalPlaces, compactExponent: value.compactExponent,
    });
    default: throw new Error(`Unknown corpus placeholder kind '${value.$lokalized}'`);
  }
}

function argumentsFor(input) {
  const pairs = Object.entries(input.placeholders ?? {}).map(([name, value]) => [name, valueOf(value)]);
  if (input.nullPlaceholderName) return new Map([...pairs, [null, "ignored"]]);
  return Object.fromEntries(pairs);
}

function phonetics(spec, calls) {
  if (!spec) return undefined;
  assert.ok(["constant", "by-term", "by-locale", "first-letter-vowel", "return-null", "throw"].includes(spec.behavior),
    `Unhandled corpus resolver '${spec.behavior}'`);
  return (term, locale) => {
    calls.push([term, locale]);
    switch (spec.behavior) {
      case "constant": return sdk[spec.phonetic];
      case "by-term": case "by-locale": {
        const key = spec.behavior === "by-term" ? term : locale;
        return sdk[Object.hasOwn(spec.mapping, key) ? spec.mapping[key] : spec.default] ?? null;
      }
      case "first-letter-vowel": return /^[aeiou]/i.test(term) ? sdk.PHONETIC_VOWEL : sdk.PHONETIC_CONSONANT;
      case "return-null": return null;
      case "throw": throw new RangeError(spec.message ?? "phonetic resolver failed deliberately");
      default: throw new Error(`Unknown corpus resolver '${spec.behavior}'`);
    }
  };
}

function outcome(strings, key, values, calls) {
  calls.length = 0;
  try {
    return { value: strings.get(key, values), calls: [...calls] };
  } catch (error) {
    return { error: error.name, message: error.message, calls: [...calls] };
  }
}

async function checkFixture(dir, fixture, cases) {
  const catalogs = join(dir, "locales");
  await mkdir(catalogs, { recursive: true });
  for (const [tag, catalog] of Object.entries(fixture.files)) {
    assert.match(tag, /^[\w-]+$/u, `Expected a locale-named catalog: ${tag}`);
    await writeFile(join(catalogs, tag + ".json"), JSON.stringify(catalog));
  }

  const { entry } = await compileDirectory({
    catalogs, out: join(dir, "out"), fallbackLocale: fixture.fallbackLocale,
    tiebreakers: Object.values(fixture.tiebreakers ?? {}),
  });
  const { loadStrings } = await import(pathToFileURL(entry).href);
  const pairs = new Map();
  for (const { row: { input, id, operation, expected }, values } of cases) {
    const locale = input.locale ?? fixture.instanceLocale ?? fixture.fallbackLocale;
    const bidiIsolation = (input.bidiIsolation ?? fixture.bidiIsolation ?? "RTL_LOCALES").toLowerCase().replaceAll("_", "-");
    const cacheKey = locale + "/" + bidiIsolation;
    if (!pairs.has(cacheKey)) {
      const ordinaryCalls = [], compiledCalls = [];
      const ordinary = sdk.createStrings({
        fallbackLocale: fixture.fallbackLocale, localeSupplier: () => locale,
        localizedStringSupplier: () => fixture.files,
        tiebreakerLocalesByLanguageCode: fixture.tiebreakers ?? {},
        bidiIsolation, phoneticResolver: phonetics(fixture.phoneticResolver, ordinaryCalls),
        pluralData: { ordinal: ordinalData, ranges: cardinalRangeData },
      });
      const compiled = await loadStrings(locale, { bidiIsolation, phoneticResolver: phonetics(fixture.phoneticResolver, compiledCalls) });
      pairs.set(cacheKey, { ordinary, compiled, ordinaryCalls, compiledCalls });
    }
    const pair = pairs.get(cacheKey);
    const actual = outcome(pair.compiled, input.key, values, pair.compiledCalls);
    const reference = outcome(pair.ordinary, input.key, values, pair.ordinaryCalls);
    assert.deepEqual(actual, reference, id);
    if (expected.resolverCalls)
      assert.deepEqual(actual.calls, expected.resolverCalls.map(({ term, locale }) => [term, locale]), id);
    const recorded = operation === "get" ? expected.translation : expected.result?.translation;
    if (expected.thrown) assert.ok(actual.error, id);
    else {
      assert.equal(typeof recorded, "string", id);
      assert.equal(actual.value, recorded, id);
    }

  }
}

test("compiled browser get reproduces applicable lookups from the shared behavioral corpus", async (t) => {
  const vectors = resolve(spec, "generated/behavioral-vectors.json");
  let corpus;
  try {
    corpus = JSON.parse(await readFile(vectors, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" || process.env.LOKALIZED_SPEC_DIR) throw error;
    t.skip(`Shared behavioral corpus not found at ${vectors}`);
    return;
  }
  const groups = new Map();
  const omitted = new Map();
  let count = 0;
  for (const row of corpus.cases) {
    if (row.operation !== "get" && row.operation !== "getResult") continue;
    let reason = exclusion(corpus.fixtures[row.fixture], row.input);
    let values;
    if (!reason) {
      // Some vectors fail while constructing a public decimal/operand argument, before get is called.
      try { values = argumentsFor(row.input); }
      catch (error) {
        if (!row.expected.thrown || !(error instanceof RangeError)) throw error;
        reason = "invalid lookup argument construction";
      }
    }
    if (reason) {
      omitted.set(reason, (omitted.get(reason) ?? 0) + 1);
      continue;
    }
    if (!groups.has(row.fixture)) groups.set(row.fixture, []);
    groups.get(row.fixture).push({ row, values });
    ++count;
  }
  const direct = [...groups.values()].flat().filter(({ row }) => row.operation === "get").length;
  assert.ok(count >= 808 && groups.size >= 141, `Only ${count} lookups across ${groups.size} fixtures were selected`);
  const root = await mkdtemp(join(tmpdir(), "lokalized-compiled-corpus-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  let index = 0;
  for (const [name, cases] of groups) {
    try {
      await checkFixture(join(root, String(++index)), corpus.fixtures[name], cases);
    } catch (cause) {
      throw new Error(`Compiled lookup parity failed for fixture '${name}'`, { cause });
    }
  }
  t.diagnostic(`${count} public lookups (${direct} get, ${count - direct} getResult text projections) across ${groups.size} fixtures. Excluded: ${JSON.stringify(Object.fromEntries(omitted))}`);
});
