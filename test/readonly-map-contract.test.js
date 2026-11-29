import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { compileDirectory } from "../compiler/build.mjs";
import { createStrings } from "../src/core/index.js";
import { validateStringsManifest } from "../src/load/manifest.js";
import { createLocaleMatcher } from "../src/negotiate/index.js";
import { createStringsManifestFromDirectory } from "../src/node/index.js";
import { defineLocalizedString } from "../src/parse/index.js";

const ForeignMap = runInNewContext("Map");
function readonly(entries) {
  const map = new Map(entries);
  return Object.freeze({
    get size() { return map.size; },
    get: map.get.bind(map), has: map.has.bind(map),
    entries: map.entries.bind(map), keys: map.keys.bind(map), values: map.values.bind(map),
    forEach: map.forEach.bind(map), [Symbol.iterator]: map[Symbol.iterator].bind(map),
  });
}
const factories = [entries => new ForeignMap(entries), readonly];
const messages = {
  K: { translation: "default", alternatives: [{ "n == 0": { translation: "Hello {{who}}" } }] },
};

test("catalog suppliers, tiebreakers, definitions and lookup values accept both readonly map forms", () => {
  for (const map of factories) {
    let failed;
    const orders = map([["en", ["en-GB", "en-US"]]]);
    const strings = createStrings({
      fallbackLocale: "en-US", localeSupplier: () => "en-GB",
      localizedStringSupplier: () => map([["en-GB", messages], ["en-US", {}]]),
      tiebreakerLocalesByLanguageCode: orders,
      translationFailureHandler: failure => { failed = failure; return { action: "return-key" }; },
    });
    const values = map([["n", 0], ["who", "Ada"]]);
    assert.equal(strings.get("K", values), "Hello Ada");
    assert.equal(strings.get("K", { n: 0, who: "record", get() {}, has() {}, entries() {} }), "Hello record");
    assert.equal(strings.get("Missing {{who}}", values), "Missing Ada");
    assert.deepEqual({ ...failed.placeholders }, { n: 0, who: "Ada" });
    assert.throws(() => strings.get("K", map([[null, 1]])), /Placeholder names must not be null/);
    assert.equal(createLocaleMatcher({
      supportedLocales: ["en-US", "en-GB"], fallbackLocale: "en-US", tiebreakerLocalesByLanguageCode: orders,
    }).matchFor("en").locale, "en-GB");
    const entry = defineLocalizedString({
      key: "K", translation: "{{frag}}", placeholders: map([["frag", { kind: "expression", translation: "ok" }]]),
    });
    assert.equal(entry.placeholders.frag.translation, "ok");
  }
});

test("published manifests and compiled browser lookups respect readonly maps", async t => {
  const root = await mkdtemp(join(tmpdir(), "lokalized-readonly-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalogs = join(root, "locales");
  await mkdir(catalogs);
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(catalogs, "en.json"), JSON.stringify(messages));
  const { entry } = await compileDirectory({ catalogs, out: join(root, "out") });
  const { loadStrings } = await import(pathToFileURL(entry).href);
  const strings = await loadStrings("en");
  for (const map of factories) {
    assert.equal(strings.get("K", map([["n", 0], ["who", "Ada"]])), "Hello Ada");
    assert.throws(() => strings.get("K", map([[null, 1]])), /Placeholder names must not be null/);
    const orders = map([["eng", ["en"]]]);
    const manifest = await createStringsManifestFromDirectory(catalogs, {
      catalogVersion: "v1", fallbackLocale: "en", tiebreakerLocalesByLanguageCode: orders,
    });
    assert.deepEqual(manifest.tiebreakerLocalesByLanguageCode, { en: ["en"] });
    assert.throws(() => validateStringsManifest({ ...manifest, tiebreakerLocalesByLanguageCode: orders }),
      /tiebreakerLocalesByLanguageCode must be an object/);
  }
});
