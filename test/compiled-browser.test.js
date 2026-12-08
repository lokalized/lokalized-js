import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync } from "node:zlib";
import { buildBookExample, compileDirectory } from "../compiler/build.mjs";
import { createCatalogLoader } from "../compiler/client.mjs";
import { THROW_EXCEPTION } from "../src/core/index.js";
import { fetchSet } from "../src/load/index.js";
import { createStringsManifestFromDirectory } from "../src/node/index.js";
import * as sdk from "../src/index.js";

const { createStrings, decimal } = sdk;

async function site(t) {
  const root = await mkdtemp(join(tmpdir(), "lokalized-compiled-browser-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  const catalogs = join(root, "locales");
  const out = join(root, "web");
  await mkdir(catalogs);
  return { root, catalogs, out, write: (tag, entries) =>
    writeFile(join(catalogs, tag + ".json"), JSON.stringify(entries)) };
}

test("the book-count page uses the ordinary catalog and stays small including all its JS responses", async (t) => {
  const { out } = await site(t);
  const catalogs = fileURLToPath(new URL("../examples/readme/books/", import.meta.url));
  const { entry, warnings } = await compileDirectory({ catalogs, out });
  assert.deepEqual(warnings, []);
  const raw = await readFile(join(catalogs, "pt-BR.json"));
  const ordinary = createStrings({
    fallbackLocale: "pt-BR", localeSupplier: () => "pt-BR", localizedStringSupplier: () => ({ "pt-BR": raw }),
  });
  // Leave both optional entries off the server for this ordinary app.
  await rm(join(out, "values.js"));
  await rm(join(out, "choose-locale.js"));
  const { loadStrings } = await import(pathToFileURL(entry).href);
  const compiled = await loadStrings("pt-BR");
  const key = "I read {{bookCount}} books.";
  assert.equal(compiled.get(key, { bookCount: 1_000_000 }), "Li 1000000 livros.");
  for (const bookCount of [0, 1, 3, 1_000_000, 3n, decimal("1.00")])
    assert.equal(compiled.get(key, { bookCount }), ordinary.get(key, { bookCount }));
  const files = (await readdir(out)).filter((file) => file.endsWith(".js"));
  let brotli = 0;
  for (const file of files) {
    const size = brotliCompressSync(await readFile(join(out, file))).length;
    t.diagnostic(`${file}: ${size} Brotli bytes`);
    brotli += size;
  }
  const html = await readFile(new URL("../examples/precompiled/index.html", import.meta.url));
  t.diagnostic(`JavaScript: ${brotli} bytes; HTML + JavaScript: ${brotli + brotliCompressSync(html).length} bytes`);
  assert.ok(brotli < 11000, `the standalone example downloads ${brotli} Brotli bytes of JS`);
});

test("the selected locale loads only its donor chain and applies the ordinary default fallback policy", async (t) => {
  const { catalogs, out, write } = await site(t);
  await write("en", { K: "English {{name}}", Z: "fallback {{n}}", NoMatch: "from fallback", Broken: "unused" });
  await write("ar", { K: "Arabic {{name}}", NoMatch: { alternatives: [{ "n == 5": "five" }] }, Broken: "{{missing}}" });
  await write("fr", { FrenchOnly: "keep this catalog off the Arabic page" });
  const { entry } = await compileDirectory({ catalogs, out, fallbackLocale: "en" });
  for (const file of await readdir(out))
    if (file.startsWith("catalog-") && (await readFile(join(out, file), "utf8")).includes("FrenchOnly"))
      await rm(join(out, file));
  const { loadStrings } = await import(pathToFileURL(entry).href);
  const ar = await loadStrings("ar");
  const en = await loadStrings();
  assert.equal(ar.get("K", { name: "Ada" }), "Arabic \u2068Ada\u2069");
  assert.equal(en.get("K", { name: "Ada" }), "English Ada");
  assert.equal(ar.get("Z", { n: "1" }), "fallback 1");
  assert.equal(ar.get("missing {{n}}", { n: "1" }), "missing \u20681\u2069");
  assert.equal(ar.get("NoMatch", { n: 3 }), "from fallback");
  assert.equal(ar.get("NoMatch", { n: 5 }), "five");
  assert.equal(ar.get("Broken"), "Broken");
  assert.equal((await loadStrings("AR", { bidiIsolation: "none" })).get("K", { name: "Ada" }), "Arabic Ada");
  await assert.rejects(loadStrings("fr"), /Cannot find module/);
  await assert.rejects(loadStrings("constructor"), /Unknown compiled locale/);
  await assert.rejects(loadStrings("en", { bidiIsolation: "typo" }), /bidiIsolation/);
});

test("strict lookups exhaust missing translations and surface resolution errors at the failing donor", async (t) => {
  const { catalogs, out, write } = await site(t);
  const conditional = { alternatives: [{ "count == 1": "one" }] };
  const en = { Fallback: "English", ConditionalFallback: "English alternative", Broken: "unused" };
  const pt = {
    Conditional: conditional, ConditionalFallback: conditional,
    Broken: { translation: "{{unit}}", placeholders: { unit: {
      value: "count", translations: { CARDINALITY_ONE: "muffin", CARDINALITY_OTHER: "muffins" },
    } } },
  };
  await write("en", en);
  await write("pt-BR", pt);
  const { entry } = await compileDirectory({ catalogs, out, fallbackLocale: "en" });
  const { loadStrings } = await import(pathToFileURL(entry));
  const options = { strict: true };
  const pending = loadStrings("pt-br", options);
  options.strict = false;
  const strict = await pending;
  const soft = await loadStrings("pt-BR");
  const ordinary = createStrings({
    localizedStringSupplier: () => ({ en, "pt-BR": pt }), localeSupplier: () => "pt-BR",
    fallbackLocale: "en", translationFailureHandler: () => THROW_EXCEPTION,
  });
  assert.equal(strict.get("Fallback"), "English");
  assert.equal(soft.get("Fallback", undefined, { strict: true }), "English");
  assert.equal(strict.get("Conditional", { count: 1 }), "one");
  assert.equal(strict.get("ConditionalFallback", { count: 2 }), "English alternative");
  assert.equal(soft.get("ConditionalFallback", { count: 2 }, { strict: true }), "English alternative");
  for (const key of ["Conditional", "Missing {{name}}"]) {
    const values = { count: 2, name: "Ada" };
    assert.throws(() => strict.get(key, values), {
      code: "MISSING_TRANSLATION", message: `No match for '${key}' was found for locale 'pt-BR'.`,
    });
  }
  // One million selects the Portuguese MANY form. English has the key, but
  // a resolution failure in Portuguese ends the walk in both output modes.
  const values = { count: decimal("1000000") };
  const invalidState = { code: "RESOLUTION_INVALID_STATE", name: "ResolutionError" };
  assert.throws(() => ordinary.get("Broken", values), { ...invalidState, message: /Missing Cardinality translation for MANY/ });
  assert.throws(() => strict.get("Broken", values), { ...invalidState, message: /Missing CARDINALITY_MANY for 'unit' in 'Broken'/ });
  assert.throws(() => soft.get("Broken", values, { strict: true }), invalidState);
  assert.equal(strict.get("Broken", values, { strict: false }), "Broken");
  assert.equal(soft.get("Broken", values), "Broken");
  await assert.rejects(loadStrings("pt-BR", { strict: "true" }), /strict must be a boolean/);
  await assert.rejects(loadStrings("pt-BR", { strict: true, phoneticResolver: false }), /phoneticResolver must be a function/);
  await assert.rejects(loadStrings("pt-BR", { strictt: true }), /Unknown loadStrings option 'strictt'/);
});

test("each compiled lookup inherits its instance default and can override it for one call", async (t) => {
  const { catalogs, out, write } = await site(t);
  await write("en", { Known: "Hello" });
  const { entry } = await compileDirectory({ catalogs, out });
  const { loadStrings } = await import(pathToFileURL(entry));
  const soft = await loadStrings("en");
  const strict = await loadStrings("en", { strict: true });
  const key = "Welcome, {{name}}!";
  const values = { name: "Ada" };
  const missing = { code: "MISSING_TRANSLATION" };

  assert.throws(() => soft.get(key, values, { strict: true }), missing);
  assert.equal(strict.get(key, values, { strict: false }), "Welcome, Ada!");
  assert.equal(soft.get(key, values), "Welcome, Ada!");
  assert.throws(() => strict.get(key, values), missing);
  for (const inherited of [undefined, {}, { strict: undefined }]) {
    assert.equal(soft.get(key, values, inherited), "Welcome, Ada!");
    assert.throws(() => strict.get(key, values, inherited), missing);
  }
  // A real placeholder can be named 'strict'. Options belong in the third argument.
  assert.equal(soft.get("{{strict}}", { strict: true }), "true");
  for (const invalid of [null, false, []])
    assert.throws(() => soft.get("Known", undefined, invalid), TypeError);
  for (const invalid of [null, "true", 1])
    assert.throws(() => soft.get("Known", undefined, { strict: invalid }), { name: "TypeError", message: /strict/ });
  for (const name of ["strictt", "locale", "bidiIsolation", "phoneticResolver"])
    assert.throws(() => soft.get("Known", undefined, { [name]: true }), { name: "TypeError", message: new RegExp(name) });
  assert.throws(() => soft.get("Known", undefined, {}, undefined), TypeError);
});

test("strict lookups preserve thrown values from application code and normalize nullish throws", async (t) => {
  const { catalogs, out, write } = await site(t);
  await write("en", {
    Value: "{{value}}",
    Article: { translation: "{{article}} {{noun}}", placeholders: { article: {
      value: "noun", translations: { PHONETIC_VOWEL: "an", PHONETIC_CONSONANT: "a" },
    } } },
  });
  const { entry } = await compileDirectory({ catalogs, out });
  const { loadStrings } = await import(pathToFileURL(entry));
  const strict = await loadStrings("en", { strict: true });
  const resolverFailure = new Error("pronunciation dictionary offline");
  const phonetic = await loadStrings("en", {
    phoneticResolver() { throw resolverFailure; },
  });
  assert.throws(() => phonetic.get("Article", { noun: "apple" }, { strict: true }), (error) => error === resolverFailure);
  assert.equal(phonetic.get("Article", { noun: "apple" }), "Article");
  assert.throws(() => strict.get("Article", { noun: "apple" }), {
    code: "RESOLUTION_INVALID_STATE",
    message: /No phoneticResolver was configured\. Provide one via loadStrings\(locale, \{ phoneticResolver \}\)/,
  });
  for (const thrown of [new Error("application error"), 0, null, undefined]) {
    const values = { get value() { throw thrown; } };
    assert.throws(() => strict.get("Value", values), (error) => {
      if (thrown == null) {
        assert.equal(error.code, "RESOLUTION_INVALID_STATE");
        assert.equal(error.thrownValue, String(thrown));
      } else {
        assert.equal(error, thrown);
      }
      return true;
    });
  }
});

test("rebuilds are deterministic and readers can finish loading an earlier publication", async (t) => {
  const { catalogs, out, write } = await site(t);
  await write("en", { K: "old" });
  const options = { catalogs, out };
  const { entry } = await compileDirectory(options);
  const first = await readFile(entry, "utf8");
  const { loadStrings: loadOld } = await import(pathToFileURL(entry).href);
  const files = await readdir(out);
  await compileDirectory(options);
  assert.equal(await readFile(entry, "utf8"), first);
  assert.deepEqual(await readdir(out), files);
  await writeFile(join(catalogs, "en.json"), '{"K": {"alternatives": [{"foo !! bar": "never"}]}}');
  await assert.rejects(compileDirectory(options), /en\.json.*K.*foo !! bar/s);
  assert.equal(await readFile(entry, "utf8"), first);
  await write("en", { K: "new" });
  await Promise.all([compileDirectory(options), compileDirectory(options)]);
  const { loadStrings } = await import(pathToFileURL(entry).href + "?next");
  assert.equal((await loadStrings()).get("K"), "new");
  assert.equal((await loadOld()).get("K"), "old");
  await writeFile(entry, "// app-owned\n");
  await assert.rejects(compileDirectory(options), /Refusing to replace/);
  assert.equal(await readFile(entry, "utf8"), "// app-owned\n");
});

test("the compiler validates the fallback and tiebreaker order through the standard resolver", async (t) => {
  const { catalogs, out, write } = await site(t);
  for (const [tag, entries] of [["fr-CA", {}], ["fr", { K: "parent" }], ["en", { K: "fallback" }]])
    await write(tag, entries);
  await assert.rejects(compileDirectory({ catalogs, out }), /--fallback/);
  await assert.rejects(compileDirectory({ catalogs, out, fallbackLocale: "en" }), (error) => {
    assert.match(error.message, /--tiebreaker/);
    assert.doesNotMatch(error.message, /createStrings|tiebreakerLocalesByLanguageCode/);
    return true;
  });
  const { entry } = await compileDirectory({ catalogs, out, fallbackLocale: "en", tiebreakers: [["fr", "fr-CA"]] });
  const { loadStrings } = await import(pathToFileURL(entry).href);
  assert.equal((await loadStrings("fr-CA")).get("K"), "parent");
});

test("the manifest planner and compiled fallback elect the same catalog across alias collisions", async (t) => {
  const profile = JSON.parse(await readFile(new URL("./fixtures/locale-alias-selection-v1.json", import.meta.url), "utf8"));
  for (const row of profile.cases) {
    await t.test(row.id, async t => {
      const { catalogs, out, write } = await site(t);
      for (const [tag, entries] of Object.entries(row.catalogs)) await write(tag, entries);
      const manifest = await createStringsManifestFromDirectory(catalogs, {
        catalogVersion: "v1", fallbackLocale: row.fallbackLocale,
        tiebreakerLocalesByLanguageCode: row.tiebreakerLocalesByLanguageCode,
      });
      assert.equal(fetchSet(manifest, row.requestedLocale)[0].locale, row.expected.matchedLocale);

      // An application may configure the fallback using an equivalent spelling.
      // The generated entry supports both that spelling and a no-argument load.
      const { entry } = await compileDirectory({ catalogs, out, fallbackLocale: row.requestedLocale,
        tiebreakers: Object.values(row.tiebreakerLocalesByLanguageCode) });
      const { loadStrings } = await import(pathToFileURL(entry).href);
      for (const tag of [undefined, row.requestedLocale]) {
        const strings = await loadStrings(tag);
        assert.equal(strings.get(profile.key), row.expected.translation);
      }
    });
  }
});

test("the generated locale list uses canonical tags and the loader accepts source and fallback spellings", async (t) => {
  const { catalogs, out, write } = await site(t);
  await write("iw", { Welcome: "שלום" });
  await write("ja", { Welcome: "ようこそ" });
  const { entry } = await compileDirectory({ catalogs, out, fallbackLocale: "iw" });
  const { supportedLocales, loadStrings } = await import(pathToFileURL(entry).href);
  assert.deepEqual(supportedLocales, ["he", "ja"]);
  assert.ok(Object.isFrozen(supportedLocales));
  for (const tag of [undefined, "iw", "IW", "he"])
    assert.equal((await loadStrings(tag)).get("Welcome"), "שלום");
  await assert.rejects(loadStrings("en"), /Unknown compiled locale/);
  // An accepted spelling of the fallback can also differ from every filename.
  const canonical = await site(t);
  await canonical.write("he", { Welcome: "שלום" });
  const second = await compileDirectory({ catalogs: canonical.catalogs, out: canonical.out, fallbackLocale: "iw" });
  const api = await import(pathToFileURL(second.entry).href);
  assert.equal((await api.loadStrings("iw")).get("Welcome"), "שלום");
});

test("the optional chooser resolves browser preferences to loadable compiled tags", async (t) => {
  const { catalogs, out, write } = await site(t);
  for (const tag of ["en", "fr", "fr-CA", "he", "x-test"])
    await write(tag, { K: tag });
  const options = { catalogs, out, fallbackLocale: "en", tiebreakers: [["fr-CA", "fr"]] };
  const { entry } = await compileDirectory(options);
  const { loadStrings } = await import(pathToFileURL(entry));
  const chooser = join(out, "choose-locale.js");
  const { chooseLocale } = await import(pathToFileURL(chooser));
  for (const [preferences, expected] of [
    [["de", "FR-ca"], "fr-CA"], [["fr-CH", "fr-CA"], "fr"],
    [["fr-CA-u-ca-gregory"], "fr-CA"], [["fr-CA-x-device"], "fr-CA"],
    [["iw-IL"], "he"], [["und-x-test"], "x-test"], [["x-test-beta"], "x-test"],
    [["fr--CH", "de", "fr-CA"], "fr-CA"], [["de", "*"], "en"], [[], "en"],
  ]) {
    assert.equal(chooseLocale(preferences), expected);
    assert.equal((await loadStrings(chooseLocale(preferences))).get("K"), expected);
  }
  assert.throws(() => chooseLocale("fr-CA"), TypeError);
  await assert.rejects(loadStrings("fr-CH"), /Unknown compiled locale/);
  await writeFile(chooser, "// Edited chooser");
  await assert.rejects(compileDirectory({ ...options, check: true }), /Stale: .*choose-locale\.js/);
  assert.equal(await readFile(chooser, "utf8"), "// Edited chooser");
});

test("private-use filenames use the SDK's lookup identity in every advertised and configured plan", async (t) => {
  const { catalogs, out, write } = await site(t);
  await write("UND-x-test", { Welcome: "Private" });
  const first = await compileDirectory({ catalogs, out });
  const single = await import(pathToFileURL(first.entry));
  assert.deepEqual(single.supportedLocales, ["x-test"]);
  for (const spelling of [undefined, "x-test", "und-x-test", "UND-x-test"])
    assert.equal((await single.loadStrings(spelling)).get("Welcome"), "Private");

  await write("en", { Welcome: "English", Fallback: "Fallback" });
  await compileDirectory({ catalogs, out, fallbackLocale: "UND-x-test" });
  const configured = await import(pathToFileURL(first.entry).href + "?private");
  assert.equal((await configured.loadStrings()).get("Welcome"), "Private");
  await compileDirectory({ catalogs, out, fallbackLocale: "en" });
  const multi = await import(pathToFileURL(first.entry).href + "?english");
  assert.deepEqual(multi.supportedLocales, ["en", "x-test"]);
  const privateStrings = await multi.loadStrings("UND-x-test");
  assert.equal(privateStrings.get("Welcome"), "Private");
  assert.equal(privateStrings.get("Fallback"), "Fallback");

  await write("x-test", { Welcome: "Conflicting" });
  await assert.rejects(compileDirectory({ catalogs, out, fallbackLocale: "en" }), /Duplicate.*locale/);
});

test("the CLI accepts SDK loading and discovery limits and rejects unknown or repeated budgets", async (t) => {
  const { catalogs, out, write } = await site(t);
  await write("en", { A: "English" });
  await write("fr", { A: "Français" });
  const cli = fileURLToPath(new URL("../compiler/cli.mjs", import.meta.url));
  const compile = (...options) => execFileSync(process.execPath, [cli, "compile", "--catalogs", catalogs,
    "--fallback", "en", "--out", out, ...options], { stdio: "pipe" });
  assert.throws(() => compile("--limit", "maximumTranslationNodes=1"), /1 translation nodes/);
  assert.throws(() => compile("--limit", "maximumDiscoveryEntries=1"), /1 discovery entries/);
  assert.throws(() => compile("--limit", "unknown=42"), /does not take \[unknown\]/);
  assert.throws(() => compile("--limit", "maximumJsonNestingDepth=999999"), /between 1 and/);
  assert.throws(() => compile("--limit", "maximumInputBytes=1e6"), /NAME=INTEGER/);
  assert.throws(() => compile("--limit", "maximumWarnings=0", "--limit", "maximumWarnings=1"), /Repeated --limit/);
  const budgets = ["--limit", "maximumTranslationNodes=2", "--limit", "maximumDiscoveryEntries=2"];
  compile(...budgets);
  compile(...budgets, "--check");
  const { loadStrings } = await import(pathToFileURL(join(out, "strings.js")));
  assert.equal((await loadStrings("fr")).get("A"), "Français");
});

test("compile and --check identify the first warning beyond the aggregate budget", async (t) => {
  const { catalogs, out, write } = await site(t);
  const incomplete = { translation: "{{unit}}", placeholders: { unit: {
    value: "count", translations: { CARDINALITY_ONE: "muffin", CARDINALITY_OTHER: "muffins" },
  } } };
  await write("pt-BR", { "quantity.each": incomplete, "quantity.dozen": incomplete });
  const cli = fileURLToPath(new URL("../compiler/cli.mjs", import.meta.url));
  const compile = (...options) => execFileSync(process.execPath, [cli, "compile", "--catalogs", catalogs,
    "--out", out, ...options], { stdio: "pipe" });
  for (const [limit, key] of [[0, "quantity.each"], [1, "quantity.dozen"]]) {
    for (const extra of [[], ["--check"]]) {
      assert.throws(() => compile("--limit", `maximumWarnings=${limit}`, ...extra), (error) => {
        assert.equal(error.status, 1);
        const diagnostic = error.stderr.toString();
        assert.ok(diagnostic.includes(`aggregate maximum of ${limit} warnings`));
        assert.ok(diagnostic.includes(`pt-BR.json: placeholder 'unit' for key '${key}'`));
        assert.match(diagnostic, /CARDINALITY_MANY/);
        return true;
      });
    }
  }
  await assert.rejects(stat(out), { code: "ENOENT" });
  compile("--limit", "maximumWarnings=2");
  compile("--limit", "maximumWarnings=2", "--check");
});

test("fully shadowed fallback catalogs and their rendering helpers stay off the page", async (t) => {
  const { catalogs, out, write } = await site(t);
  const key = "I read {{bookCount}} books.";
  await write("ja", { [key]: "{{bookCount}}冊" });
  const jaOnly = await site(t);
  await compileDirectory({ catalogs, out: jaOnly.out });
  const japaneseFiles = new Set(await readdir(jaOnly.out));
  await copyFile(new URL("../examples/readme/books/pt-BR.json", import.meta.url), join(catalogs, "pt-BR.json"));
  const { entry } = await compileDirectory({ catalogs, out, fallbackLocale: "pt-BR" });
  for (const file of await readdir(out)) {
    if (/^(?:runtime|catalog)-/.test(file) && !japaneseFiles.has(file)) await rm(join(out, file));
  }
  const { loadStrings } = await import(pathToFileURL(entry).href);
  const japanese = await loadStrings("ja");
  assert.equal(japanese.get(key, { bookCount: 3 }), "3冊");
  assert.equal(japanese.get(key), key); // A rendering failure stops default fallback.
  await assert.rejects(loadStrings("pt-BR"), /Cannot find module/);
});

test("a matched branch with no matching child still reaches the fallback catalog", async (t) => {
  const { catalogs, out, write } = await site(t);
  await write("en", { K: "fallback" });
  await write("de", { K: { translation: "default", alternatives: [
    { "n == 1": { alternatives: [{ "m == 1": "nested" }] } },
  ] } });
  const { entry } = await compileDirectory({ catalogs, out, fallbackLocale: "en" });
  const { loadStrings } = await import(pathToFileURL(entry).href);
  const de = await loadStrings("de");
  assert.equal(de.get("K", { n: 2, m: 0 }), "default");
  assert.equal(de.get("K", { n: 1, m: 1 }), "nested");
  assert.equal(de.get("K", { n: 1, m: 0 }), "fallback");
});

test("one uncovered fallback key only transfers that key and its reachable render features", async (t) => {
  const { catalogs, out, write } = await site(t);
  const rich = { translation: "default", alternatives: [{ "count == 0": "zero" }, { "count == 0": "again" }] };
  await write("en", { Covered: rich, Extra: "Only in English" });
  await write("ar", { Covered: "محلي" });
  await write("fr", { Covered: "français" });
  const { entry } = await compileDirectory({ catalogs, out, fallbackLocale: "en" });
  let partialDonors = 0;
  for (const file of await readdir(out)) {
    if (!/^(runtime|catalog)-/.test(file)) continue;
    const data = await readFile(join(out, file), "utf8");
    if (data.includes("count == 0") || (file.startsWith("runtime-") && brotliCompressSync(data).length > 5000)) {
      await rm(join(out, file)); // The full English catalog and expression runtime are unavailable.
    } else if (file.startsWith("catalog-") && data.includes("Only in English")) {
      const { default: entries } = await import(pathToFileURL(join(out, file)));
      assert.deepEqual(entries(), [["Extra", "Only in English"]]);
      partialDonors++;
    }
  }
  assert.equal(partialDonors, 1, "both selected locales share one immutable fallback slice");
  const { loadStrings } = await import(pathToFileURL(entry));
  const [ar, fr] = await Promise.all([loadStrings("ar"), loadStrings("fr")]);
  assert.equal(ar.get("Covered"), "محلي");
  assert.equal(fr.get("Covered"), "français");
  assert.equal(ar.get("Extra"), fr.get("Extra"));
  assert.equal(fr.get("Extra"), "Only in English");
  assert.equal(ar.get("Missing {{n}}", { n: 1 }), "Missing \u20681\u2069");
  await assert.rejects(loadStrings("en"), /Cannot find module/);
});

test("a reachable literal fallback adds no plural rules to a locale that uses its own plurals", async (t) => {
  const { catalogs, out, write } = await site(t);
  const plural = (one, other) => ({ translation: "{{word}}", placeholders: {
    word: { value: "n", translations: { CARDINALITY_ONE: one, CARDINALITY_OTHER: other } },
  } });
  await write("fr", { Total: plural("un", "plusieurs") });
  const frenchOnly = await site(t);
  await compileDirectory({ catalogs, out: frenchOnly.out });
  const runtimes = (await readdir(frenchOnly.out)).filter((name) => name.startsWith("runtime-"));
  assert.equal(runtimes.length, 1);
  await write("en", { Total: plural("one", "several"), Extra: "fallback" });
  const { entry } = await compileDirectory({ catalogs, out, fallbackLocale: "en" });
  for (const file of await readdir(out))
    if (file.startsWith("runtime-") && file !== runtimes[0]) await rm(join(out, file));
  const { loadStrings } = await import(pathToFileURL(entry));
  const fr = await loadStrings("fr");
  assert.equal(fr.get("Total", { n: 0 }), "un");
  assert.equal(fr.get("Total", { n: 2 }), "plusieurs");
  assert.equal(fr.get("Extra"), "fallback");
  await assert.rejects(loadStrings("en"), /Cannot find module/);
});

test("concurrent locale loads prepare a shared fallback once across rendering runtimes", async () => {
  let preparations = 0;
  const english = { default: () => { preparations++; return [["K", "Welcome"]]; } };
  const german = { default: () => [["Z", "Hallo"]] };
  const runtime = () => ({ prepare: (entries) => new Map(entries), translate: (map, key) => map.get(key) ?? null });
  const load = createCatalogLoader("en", ["en", "de"], { en: [0, "en", ["en", 0]], de: [1, "de", ["de", 1], ["en", 0]] },
    [() => english, () => german], [runtime, runtime]);
  const [en, de] = await Promise.all([load("en"), load("de")]);
  assert.equal(en.get("K"), "Welcome");
  assert.equal(de.get("K"), "Welcome");
  assert.equal(de.get("Z"), "Hallo");
  assert.equal(preparations, 1);
});

test("a literal locale can load without the runtime used by a sibling with plural expressions", async (t) => {
  const { catalogs, out, write } = await site(t);
  const books = new URL("../examples/readme/books/pt-BR.json", import.meta.url);
  await write("en", { Welcome: "Welcome" });
  await copyFile(books, join(catalogs, "pt-BR.json"));
  const { entry } = await compileDirectory({ catalogs, out, fallbackLocale: "en" });
  const files = await readdir(out);
  const runtimes = [];
  for (const file of files.filter((name) => name.startsWith("runtime-"))) {
    const contents = await readFile(join(out, file));
    runtimes.push({ file, contents, brotli: brotliCompressSync(contents).length });
  }
  runtimes.sort((a, b) => a.brotli - b.brotli);
  assert.equal(runtimes.length, 2);
  const [simple, rich] = runtimes;
  await rm(join(out, rich.file));
  const { loadStrings } = await import(pathToFileURL(entry).href);
  assert.equal((await loadStrings("en")).get("Welcome"), "Welcome");
  await writeFile(join(out, rich.file), rich.contents);
  const pt = await loadStrings("pt-BR");
  assert.equal(pt.get("I read {{bookCount}} books.", { bookCount: 3 }), "Li 3 livros.");
  assert.equal(pt.get("Welcome"), "Welcome");

  const catalogFiles = files.filter((name) => name.startsWith("catalog-"));
  assert.equal(catalogFiles.length, 2, "both profiles can import the same English fallback file");
  const catalogBytes = await Promise.all(catalogFiles.map((file) => readFile(join(out, file))));
  const english = catalogBytes.find((bytes) => bytes.toString().includes("Welcome"));
  const cold = simple.brotli + brotliCompressSync(english).length + brotliCompressSync(await readFile(entry)).length;
  t.diagnostic(`English cold load with a Portuguese sibling: ${cold} Brotli bytes`);
  assert.ok(cold < 4000);

  // With a rich fallback, the literal catalog must be able to render its messages too.
  await compileDirectory({ catalogs, out, fallbackLocale: "pt-BR" });
  const switched = await import(pathToFileURL(entry).href + "?switched");
  const en = await switched.loadStrings("en");
  assert.equal(en.get("I read {{bookCount}} books.", { bookCount: 1 }), "Li 1 livro.");
});

test("--check compares the current publication byte for byte and never writes", async (t) => {
  const { catalogs, out, write } = await site(t);
  const options = { catalogs, out };
  const check = () => compileDirectory({ ...options, check: true });
  await write("en", { K: "Hello \uFFFD" });
  await assert.rejects(check(), /Missing: .*strings\.js/);
  await assert.rejects(stat(out), { code: "ENOENT" });
  const { entry } = await compileDirectory(options);
  const mtime = (await stat(entry, { bigint: true })).mtimeNs;
  await check();
  assert.equal((await stat(entry, { bigint: true })).mtimeNs, mtime);

  const catalogName = (await readdir(out)).find((name) => name.startsWith("catalog-"));
  const catalogPath = join(out, catalogName);
  const good = await readFile(catalogPath);
  const damaged = Buffer.concat([good.subarray(0, good.indexOf("�")), Buffer.from([255]),
    good.subarray(good.indexOf("�") + Buffer.byteLength("�"))]);
  assert.equal(damaged.toString(), good.toString());
  await writeFile(catalogPath, damaged);
  await rm(join(out, "strings.d.ts"));
  await assert.rejects(check(), (error) => error.message.includes("Stale: " + catalogPath) &&
    error.message.includes("Missing: " + join(out, "strings.d.ts")));
  assert.deepEqual(await readFile(catalogPath), damaged);
  await assert.rejects(stat(join(out, "strings.d.ts")), { code: "ENOENT" });

  await writeFile(catalogPath, good);
  await write("en", { K: "changed" });
  await assert.rejects(check(), /Stale: .*strings\.js/);
  await compileDirectory(options);
  await check();
  assert.deepEqual(await readFile(catalogPath), good, "old content-addressed assets stay available");
});

test("--check also validates the books page", async (t) => {
  const { out } = await site(t);
  await buildBookExample({ out });
  await buildBookExample({ out, check: true });
  const page = join(out, "index.html");
  await writeFile(page, "edited page");
  await assert.rejects(buildBookExample({ out, check: true }), /Stale: .*index\.html/);
  assert.equal(await readFile(page, "utf8"), "edited page");
});

test("standalone named values match SDK constructors, validation and all language form tags", async (t) => {
  const { out, catalogs, write } = await site(t);
  await write("en", { Hi: "{{person}} {{n}}" });
  const { entry } = await compileDirectory({ out, catalogs });
  const values = await import(pathToFileURL(join(out, "values.js")));
  const formNames = Object.keys(sdk).filter((name) => sdk[name]?.$lokalized === "language-form");
  assert.deepEqual(Object.keys(values).sort(), [...formNames, "decimal", "pluralOperands"].sort());
  for (const name of formNames) {
    assert.deepEqual(values[name], sdk[name]);
    assert.ok(Object.isFrozen(values[name]));
  }
  for (const [create, args] of [["decimal", ["9007199254740993.00"]], ["pluralOperands", ["1.00", { compactExponent: 2 }]]]) {
    assert.deepEqual(values[create](...args), sdk[create](...args));
    assert.ok(Object.isFrozen(values[create](...args)));
  }
  assert.throws(() => values.decimal(" 1"), /versioned decimal grammar/);
  assert.throws(() => values.pluralOperands("1", { compactExponent: 65 }), /exceeds the maximum/);
  assert.throws(() => values.pluralOperands("1", { compact: 2 }), /compact/);
  const { loadStrings } = await import(pathToFileURL(entry));
  const strings = await loadStrings("en");
  assert.equal(strings.get("Hi", { person: values.GENDER_FEMININE, n: values.decimal("9007199254740993.00") }),
    "FEMININE 9007199254740993.00");
  await writeFile(join(out, "values.js"), "// app owned");
  await rm(join(out, "values.d.ts"));
  await assert.rejects(compileDirectory({ out, catalogs, check: true }), /Stale: .*values\.js[\s\S]*Missing: .*values\.d\.ts/);
  await assert.rejects(compileDirectory({ out, catalogs }), /Refusing to replace.*values\.js/);
});

test("the compiler refuses a different resolved esbuild version before publishing files", async (t) => {
  const { root, out, catalogs, write } = await site(t);
  await write("en", { K: "Hello" });
  await cp(new URL("../compiler/", import.meta.url), join(root, "compiler"), { recursive: true });
  for (const name of ["src", "node_modules"])
    await symlink(fileURLToPath(new URL("../" + name, import.meta.url)), join(root, name), "junction");
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module", dependencies: { esbuild: "0.0.0" } }));
  assert.throws(() => execFileSync(process.execPath, [join(root, "compiler", "cli.mjs"), "compile",
    "--catalogs", catalogs, "--out", out], { stdio: "pipe" }), /requires esbuild 0\.0\.0; resolved [\d.]+/);
  await assert.rejects(stat(out), { code: "ENOENT" });
});

test("rebuilding a Git CRLF checkout restores the exact original bytes", async (t) => {
  const { out } = await site(t);
  await buildBookExample({ out });
  const generated = ["index.html", ...(await readdir(join(out, "i18n"))).map((name) => join("i18n", name))];
  const original = new Map();
  for (const name of generated) {
    const path = join(out, name);
    const text = await readFile(path, "utf8");
    original.set(path, text);
    await writeFile(path, text.replaceAll("\n", "\r\n"));
  }
  await assert.rejects(buildBookExample({ out, check: true }), /Stale/);
  await buildBookExample({ out });
  await buildBookExample({ out, check: true });
  for (const [path, text] of original) assert.equal(await readFile(path, "utf8"), text);
});

test("the guide's esbuild recipe keeps languages lazy and emits their referenced notices", async (t) => {
  const { root, catalogs, write } = await site(t);
  await write("en", { Welcome: "English greeting" });
  await write("fr", { Welcome: "French greeting" });
  const generated = join(root, "public", "i18n");
  await compileDirectory({ catalogs, out: generated, fallbackLocale: "en" });
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "app.js"), 'export { loadStrings } from "../public/i18n/strings.js";\n');
  const sdkDependencies = fileURLToPath(new URL("../node_modules/", import.meta.url));
  await symlink(sdkDependencies, join(root, "node_modules"), "junction");
  const guide = await readFile(new URL("../Documentation/JAVASCRIPT-GUIDE.md", import.meta.url), "utf8");
  const recipe = /#### Bundling the generated modules with esbuild[\s\S]*?```js\n([\s\S]+?)```/.exec(guide)[1];
  await writeFile(join(root, "bundle.mjs"), recipe);
  execFileSync(process.execPath, ["bundle.mjs"], { cwd: root, stdio: "pipe" });

  const dist = join(root, "dist");
  const files = await readdir(dist);
  let notices = 0;
  let french;
  for (const file of files.filter((name) => name.endsWith(".js"))) {
    const text = await readFile(join(dist, file), "utf8");
    for (const [, notice] of text.matchAll(/License and notices: \.\/(licenses-[\da-f]+\.txt)/g)) {
      assert.deepEqual(await readFile(join(dist, notice)), await readFile(join(generated, notice)));
      notices++;
    }
    if (text.includes("French greeting")) french = file;
  }
  assert.ok(notices > 0, "bundled runtimes retain their legal comment");
  assert.ok(french && french !== "app.js", "French is in a dynamic chunk");
  await rm(join(dist, french));
  const { loadStrings } = await import(pathToFileURL(join(dist, "app.js")));
  assert.equal((await loadStrings("en")).get("Welcome"), "English greeting");
  await assert.rejects(loadStrings("fr"), /Cannot find module/);
});

test("generated declarations typecheck in a standalone TypeScript frontend", async (t) => {
  const { root, catalogs, out, write } = await site(t);
  await write("en", {
    Hi: "Hi",
    Welcome: {
      translation: "{{recipient}} {{extra}}",
      placeholders: { recipient: { translation: "{{name}}" } },
      alternatives: [{ "count == 0": "{{name}}" }],
    },
    Other: "{{different}}",
    ItemLabel: {
      translation: "Next",
      alternatives: [{ "showCount == 1": "{{count}} items" }, { "count == 0": "Empty" }],
    },
    ItemSummary: {
      translation: "{{display}}",
      placeholders: { display: {
        translation: "{{count}} items",
        alternatives: [{ "showCount == 1 && count == 0": "Empty" }],
      } },
    },
    OptionalCount: { translation: "Next", alternatives: [{ "showCount == 1 && count == 0": "Empty" }] },
    Salutation: {
      translation: "{{style}}",
      placeholders: {
        style: { translation: "{{formal}}", alternatives: [{ "casual == 1": "{{short}}" }] },
        short: { translation: "Hi {{name}}" }, formal: { translation: "Welcome, {{name}}" },
      },
    },
    "Visitors for {{name}}": { alternatives: [{ "ready == 1": "Ready" }] },
    ["__proto__"]: "special",
    ['key "with"\nquotes']: "{{é}}",
  });
  await write("fr", { Welcome: "{{name}} {{count}} {{titre}}", French: "français" });
  await compileDirectory({ catalogs, out, fallbackLocale: "en" });
  const { loadStrings } = await import(pathToFileURL(join(out, "strings.js")));
  const english = await loadStrings("en", { strict: true });
  for (const showCount of [0, 1]) {
    assert.throws(() => english.get("ItemLabel", { showCount }), /count/);
    assert.throws(() => english.get("ItemSummary", { showCount }), /count/);
  }
  assert.equal(english.get("ItemLabel", { showCount: 1, count: 4 }), "4 items");
  assert.equal(english.get("ItemLabel", { showCount: 0, count: 0 }), "Empty");
  assert.equal(english.get("ItemSummary", { showCount: 0, count: 4 }), "4 items");
  assert.equal(english.get("OptionalCount", { showCount: 0 }), "Next");
  for (const casual of [0, 1]) assert.throws(() => english.get("Salutation", { casual }), /name/);
  assert.equal(english.get("Salutation", { casual: 1, name: "Ada" }), "Hi Ada");
  assert.equal(english.get("Visitors for {{name}}", { ready: 0, name: "Ada" }, { strict: false }), "Visitors for Ada");
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  await writeFile(join(root, "app.ts"), `
    import { loadStrings, supportedLocales, type SupportedLocale, type MessageKey,
      type MessageInputs, type TypedStrings } from "./web/strings.js";
    import { chooseLocale } from "./web/choose-locale.js";
    import { PHONETIC_OTHER, GENDER_FEMININE, decimal, pluralOperands } from "./web/values.js";
    const api = await loadStrings("en", { strict: true, bidiIsolation: "always", phoneticResolver: () => PHONETIC_OTHER });
    const axis: "gender" = GENDER_FEMININE.axis;
    const name: "FEMININE" = GENDER_FEMININE.renderName;
    api.get("Hi", { count: decimal("1.50"), shown: pluralOperands("1", { visibleDecimalPlaces: 2 }) });
    const text: string = api.get("Hi", new Map([["count", 3]]), { strict: false });
    api.get("Hi", undefined, { strict: true });
    api.get("Hi", undefined, { strict: undefined });
    // @ts-expect-error Per-call strictness must be a boolean.
    api.get("Hi", undefined, { strict: "false" });
    // @ts-expect-error The locale is chosen when loading the instance.
    api.get("Hi", undefined, { locale: "fr" });
    // @ts-expect-error The resolver returns a tagged form.
    await loadStrings("en", { phoneticResolver: () => "OTHER" });
    // @ts-expect-error The strict option must be a boolean.
    await loadStrings("en", { strict: "true" });
    const locales: readonly ["en", "fr"] = supportedLocales;
    const locale: SupportedLocale = chooseLocale(["de", "fr-CH"] as const);
    // @ts-expect-error The chooser takes an ordered list of locale tags.
    chooseLocale("fr-CH");
    // @ts-expect-error Unsupported locale in this build.
    const unavailable: SupportedLocale = "de";
    const authored: MessageKey = "__proto__";
    const record: MessageInputs["Welcome"] = { name: "Ada", count: 0, titre: "Dr" };
    const checked: TypedStrings = api;
    checked.get("ItemLabel", { showCount: 1, count: 4 });
    // @ts-expect-error Either the first match renders count or the second predicate reads it.
    checked.get("ItemLabel", { showCount: 1 });
    checked.get("ItemSummary", { showCount: 0, count: 4 });
    // @ts-expect-error When the fragment predicate skips count, the default still renders it.
    checked.get("ItemSummary", { showCount: 0 });
    checked.get("OptionalCount", { showCount: 0 });
    checked.get("Welcome", record);
    // @ts-expect-error French always requires titre even though English omits it.
    checked.get("Welcome", { name: "Ada", count: 2 });
    checked.get("Salutation", { casual: 1, name: "Ada" });
    // @ts-expect-error Both the formal and casual fragment require name.
    checked.get("Salutation", { casual: 1 });
    checked.get("Visitors for {{name}}", { ready: 0, name: "Ada" }, { strict: false });
    checked.get("Visitors for {{name}}", { ready: 1 });
    checked.get("Welcome", { name: "Ada", count: 5, extra: "!", titre: "Dr" }, { strict: true });
    checked.get("Welcome", new Map<string, unknown>([["name", "Ada"], ["count", 5]]));
    checked.get("Hi", null, { strict: undefined });
    checked.get(authored);
    checked.get('key "with"\\nquotes', { é: true });
    checked.get("French");
    // @ts-expect-error Unknown message key.
    checked.get("Hii");
    // @ts-expect-error The message requires values.
    checked.get("Welcome");
    // @ts-expect-error The required record cannot be null.
    checked.get("Welcome", null);
    // @ts-expect-error A required placeholder is missing.
    checked.get("Welcome", { count: 3 });
    // @ts-expect-error Generated names are not caller inputs.
    checked.get("Welcome", { name: "Ada", count: 3, titre: "Dr", recipient: "Ada" });
    // @ts-expect-error A literal has no caller inputs.
    checked.get("Hi", { unused: true });
    declare const uncertainKey: "Welcome" | "Other";
    // @ts-expect-error This key might need the other message's inputs.
    checked.get(uncertainKey, record);
    checked.get(uncertainKey, { name: "Ada", count: 3, titre: "Dr", different: true });
    declare const possiblyLiteral: "Hi" | "Welcome";
    checked.get(possiblyLiteral, record);
    // @ts-expect-error One of the keys needs a record.
    checked.get(possiblyLiteral);
    // Dynamic keys and per-call options remain available on the ordinary instance.
    api.get("User-supplied {{name}}", { name: "Ada" }, { strict: false });
  `);
  for (const [module, resolution] of [["nodenext", "nodenext"], ["esnext", "bundler"]])
    execFileSync(process.execPath, [tsc, "--strict", "--exactOptionalPropertyTypes", "--noEmit", "--target", "es2022", "--module", module,
      "--moduleResolution", resolution, "app.ts"], { cwd: root, stdio: "inherit" });
});
