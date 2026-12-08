import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { brotliCompressSync, constants } from "node:zlib";
import { compileDirectory } from "../compiler/build.mjs";
import { readBundleSelections } from "../compiler/bundles.mjs";

async function site(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lokalized-bundles-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalogs = join(root, "catalogs");
  await mkdir(catalogs);
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  return { root, catalogs, bundles: join(root, "bundles.json"), out: join(root, "out"), fallbackLocale: "en" };
}

async function measuredColdLoad(entry, locale, root) {
  // A fresh process records precisely which ESM URL bodies were evaluated for
  // this locale, independently of the compiler's static request calculation.
  const coverage = await mkdtemp(join(root, "coverage-"));
  execFileSync(process.execPath, ["--input-type=module", "-e",
    "const {loadStrings}=await import(process.argv[1]); await loadStrings(process.argv[2]);",
    pathToFileURL(entry).href, locale], { env: { ...process.env, NODE_V8_COVERAGE: coverage } });
  const prefix = pathToFileURL(dirname(entry)).href + "/";
  const urls = new Set();
  for (const snapshot of await readdir(coverage)) {
    const { result } = JSON.parse(await readFile(join(coverage, snapshot), "utf8"));
    for (const { url } of result) if (url.startsWith(prefix)) urls.add(url);
  }
  let brotliBytes = 0;
  for (const url of urls) {
    assert.ok(!url.endsWith("/values.js"));
    assert.ok(!url.endsWith("/choose-locale.js"));
    const bytes = await readFile(new URL(url));
    brotliBytes += brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
  }
  return { locale, requests: urls.size, brotliBytes };
}

test("named bundles retain per-key fallback, inventory and scoped types; report bytes from real cold imports", async (t) => {
  const options = await site(t);
  const same = { alternatives: [{ "n == 1": "one" }] };
  const sources = {
    en: { "table.action": "action", "table.unconditional": "unreachable English",
      "__unused__": "another page", shared: same },
    fr: { "table.action": { alternatives: [{ "n == 1": "one action" }] },
      "table.unconditional": "toujours", "seulement": "français", shared: same },
    ar: { "__unused__": "غير مستخدم" },
  };
  for (const [locale, catalog] of Object.entries(sources))
    await writeFile(join(options.catalogs, locale + ".json"), JSON.stringify(catalog));
  await writeFile(options.bundles, JSON.stringify({
    table: { prefixes: ["table."], keys: ["table.action", "seulement"] }, mini: { keys: ["shared"] },
  }));
  const result = await compileDirectory(options);
  assert.deepEqual((await readdir(options.out)).sort(), ["mini", "table"]);
  assert.deepEqual(result.locales, ["ar", "en", "fr"]);
  const [table, mini] = result.bundles;
  assert.deepEqual(result.bundles.map((bundle) => bundle.name), ["table", "mini"]);
  const { loadStrings, supportedLocales } = await import(pathToFileURL(table.entry));
  assert.deepEqual(supportedLocales, result.locales);
  const fr = await loadStrings("FR", { strict: true });
  assert.equal(fr.get("table.action", { n: 1 }), "one action");
  assert.equal(fr.get("table.action", { n: 2 }), "action");
  assert.equal(fr.get("table.unconditional"), "toujours");
  assert.equal(fr.get("seulement"), "français");
  assert.throws(() => fr.get("__unused__"), { code: "MISSING_TRANSLATION" });
  const ar = await loadStrings("ar");
  assert.equal(ar.get("table.action"), "action");
  assert.equal(ar.get("absent {{n}}", { n: 2 }), "absent \u20682\u2069");
  assert.throws(() => ar.get("absent", undefined, { strict: true }), { code: "MISSING_TRANSLATION", message: /locale 'ar'/ });
  const declarations = await readFile(join(options.out, "table", "strings.d.ts"), "utf8");
  assert.match(declarations, /"table\.action"/);
  assert.doesNotMatch(declarations, /"shared"|"__unused__"/);
  for (const file of await readdir(dirname(table.entry))) {
    if (file.startsWith("catalog-")) assert.doesNotMatch(await readFile(join(dirname(table.entry), file), "utf8"), /__unused__|shared/);
  }
  assert.equal(table.sizes.find(({ locale }) => locale === "fr").requests, 4);
  // Arabic gets the full table from English with just the entry, runtime, and English catalog.
  assert.equal(table.sizes.find(({ locale }) => locale === "ar").requests, 3);
  // Both French and English have a conditional donor, with the very same module URL.
  assert.equal(mini.sizes.find(({ locale }) => locale === "fr").requests, 3);
  for (const bundle of result.bundles) {
    const { chooseLocale } = await import(pathToFileURL(join(dirname(bundle.entry), "choose-locale.js")));
    assert.equal(chooseLocale(["de", "fr-CH"]), "fr");
    for (const size of bundle.sizes)
      assert.deepEqual(size, await measuredColdLoad(bundle.entry, size.locale, options.root));
  }
  assert.deepEqual(await compileDirectory({ ...options, check: true }), result);
  await rm(join(options.out, "mini", "values.d.ts"));
  await writeFile(join(options.out, "table", "strings.d.ts"), "stale");
  await assert.rejects(compileDirectory({ ...options, check: true }), (error) =>
    error.message.includes("Missing: " + join(options.out, "mini", "values.d.ts")) &&
    error.message.includes("Stale: " + join(options.out, "table", "strings.d.ts")));
  assert.equal(await readFile(join(options.out, "table", "strings.d.ts"), "utf8"), "stale");
});

test("a locale with no reachable messages loads only the entry and runtime", async (t) => {
  const options = await site(t);
  for (const [locale, catalog] of Object.entries({ ar: {}, en: {}, fr: { hello: "Bonjour" } }))
    await writeFile(join(options.catalogs, locale + ".json"), JSON.stringify(catalog));
  await writeFile(options.bundles, JSON.stringify({ greetings: { keys: ["hello"] } }));
  const { bundles: [bundle] } = await compileDirectory(options);
  const arSize = bundle.sizes.find(({ locale }) => locale === "ar");
  assert.equal(arSize.requests, 2);
  assert.deepEqual(arSize, await measuredColdLoad(bundle.entry, "ar", options.root));
  const files = await readdir(dirname(bundle.entry));
  assert.equal(files.filter((name) => name.startsWith("catalog-")).length, 1);
  const { loadStrings } = await import(pathToFileURL(bundle.entry));
  const ar = await loadStrings("AR");
  assert.equal(ar.get("Hello {{name}}", { name: "Ada" }), "Hello \u2068Ada\u2069");
  assert.throws(() => ar.get("hello", undefined, { strict: true }), { code: "MISSING_TRANSLATION", message: /locale 'ar'/ });
  assert.equal((await loadStrings("fr")).get("hello"), "Bonjour");
});

test("bad bundle names, selectors and ambiguous config fail before writing", async (t) => {
  const options = await site(t);
  const catalogs = { en: { entries: [["a", "A"], ["__proto__", "safe key"]] } };
  for (const [manifest, expected] of [
    ["{}", /at least one named bundle/], ["[]", /JSON object/],
    ['{"a":null}', /expected an object/], ['{"a":{"glob":["a"]}}', /unknown selector/],
    ['{"a":{"keys":[1]}}', /array of strings/], ['{"a":{"prefixes":"a"}}', /array of strings/],
    ['{"a":{"keys":["a","x"]}}', /unknown message key 'x'/], ['{"a":{"prefixes":["z"]}}', /matches no message keys/],
    ['{"a":{"keys":[]}}', /select at least one/], ['{"a":{"keys":["a"],"keys":[]}}', /duplicate property/],
    ['{"a":{"keys":["a"]},"a":{"keys":["a"]}}', /duplicate bundle name/],
    ['{"a":{"keys":["a"]},"A":{"keys":["a"]}}', /duplicate bundle name/],
    ...["", "..", "a/b", "a\\b", "a:dir", ".git", "trailing.", "CON", "lPt5.txt", "x".repeat(256)]
      .map((name) => [JSON.stringify({ [name]: { keys: ["a"] } }), /portable directory name/]),
  ]) {
    await writeFile(options.bundles, manifest);
    await assert.rejects(readBundleSelections(options.bundles, catalogs), expected);
  }
  await writeFile(options.bundles, Buffer.from([255]));
  await assert.rejects(readBundleSelections(options.bundles, catalogs), /UTF-8/);
  await writeFile(options.bundles, '{"__proto__":{"keys":["__proto__"]},"all":{"prefixes":[""]}}');
  assert.deepEqual(await readBundleSelections(options.bundles, catalogs), [
    { name: "__proto__", selected: new Set(["__proto__"]) }, { name: "all", selected: new Set(["a", "__proto__"]) },
  ]);

  await writeFile(join(options.catalogs, "en.json"), '{"a":"A"}');
  await mkdir(join(options.out, "second"), { recursive: true });
  const occupied = join(options.out, "second", "strings.js");
  await writeFile(occupied, "export default 'application-owned';");
  await writeFile(options.bundles, '{"first":{"keys":["a"]},"second":{"keys":["a"]}}');
  await assert.rejects(compileDirectory(options), /does not own/);
  assert.deepEqual(await readdir(options.out), ["second"]);
  assert.deepEqual(await readdir(join(options.out, "second")), ["strings.js"]);
  assert.equal(await readFile(occupied, "utf8"), "export default 'application-owned';");
});
