// @ts-check
/**
 * `lokalized/node`'s manifest-mediated file loaders — plan section 6.2's Node door.
 *
 * **THE ORACLE, STATED FIRST.** Java has no manifest, no digest and no file-URL loader, so nothing
 * here is corpus-arbitrated: the plan is the only specification these functions have. What this file
 * can do honestly is (a) check the rules the plan states in words, and (b) check that this door and
 * the Fetch door — which share a runner and differ only in transport — actually agree, which is an
 * internal consistency property and is labelled as one where it is asserted.
 *
 * **THE SCHEME BOUNDARY IS TESTED BY NON-INVOCATION, not by the error.** Plan 6.2 says these loaders
 * "reject any resolved non-`file:` URL". An implementation that checked the scheme inside its reader
 * would produce the same rejection while having already read every other file — so the reader here
 * RECORDS EVERY CALL and the assertion is that it recorded none.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { after, test } from "node:test";

import { createStrings } from "../src/core/index.js";
import { computeCatalogIdentity } from "../src/load/index.js";
import { catalogIdentityInputFor } from "../src/load/identity.js";
import { loadEntireManifest, loadStrings } from "../src/load/fetch-loader.js";
import {
  loadEntireManifestFromFiles, loadStringsFromDirectory, loadStringsFromFiles, readStringsManifest,
} from "../src/node/index.js";
import { decode as pinnedProvenance } from "../src/data/provenance.js";
import { sha256Hex } from "../src/internal/sha256.js";
import { BUILD_IDENTITY } from "../tools/test-support/build-identity.js";

const utf8 = new TextEncoder();
const root = mkdtempSync(join(tmpdir(), "lokalized-files-"));
after(() => rmSync(root, { recursive: true, force: true }));

const bodyFor = (/** @type {string} */ tag) => JSON.stringify({ Hi: `hello ${tag}` });

/**
 * Write a catalog per tag into a fresh directory and return a manifest pointing at it.
 * @param {string[]} tags @param {{ corrupt?: string, omit?: string, big?: string }} [flaws]
 */
function directoryManifest(tags, flaws = {}) {
  const directory = mkdtempSync(join(root, "m-"));
  /** @type {Record<string, any>} */
  const files = {};
  for (const tag of tags) {
    const text = flaws.big === tag ? JSON.stringify({ Hi: "x".repeat(200_000) }) : bodyFor(tag);
    const bytes = utf8.encode(text);
    if (flaws.omit !== tag) writeFileSync(join(directory, `${tag}.json`), text);
    files[tag] = {
      url: `${tag}.json`,
      // A corrupt entry declares a digest for DIFFERENT bytes, so the file on disk is intact and the
      // manifest's claim about it is not — which is the failure a digest exists to catch.
      sha256: flaws.corrupt === tag ? sha256Hex(utf8.encode("something else")) : sha256Hex(bytes),
    };
  }
  const draft = {
    formatVersion: 1, catalogVersion: "2026.09.11", catalogFingerprint: "0".repeat(64),
    ...BUILD_IDENTITY,
    fallbackLocale: "en", baseUrl: pathToFileURL(`${directory}/`).href, files, tiebreakerLocalesByLanguageCode: {},
  };
  draft.catalogFingerprint = computeCatalogIdentity(catalogIdentityInputFor(draft)).catalogFingerprint;
  return { directory, manifest: /** @type {any} */ (draft) };
}

test("a whole-manifest file load constructs a Strings, through the DEFAULT streaming reader", async () => {
  const { manifest } = directoryManifest(["fr", "en", "de"]);
  const loaded = await loadEntireManifestFromFiles(manifest);

  assert.deepEqual(loaded.requestedFiles.map((/** @type {any} */ e) => e.locale), ["de", "en", "fr"]);
  assert.equal(loaded.complete, true);
  assert.deepEqual(loaded.coverage, { kind: "entire-manifest" });

  const strings = createStrings({ loaded, localeSupplier: () => "fr" });
  assert.equal(strings.get("Hi"), "hello fr");
  assert.deepEqual(strings.getSupportedLocales(), ["de", "en", "fr"]);
});

test("catalog suppliers and file readers accept byte views from another realm", async () => {
  const ForeignBytes = runInNewContext("Uint8Array");
  const bytes = new ForeignBytes([0xff, ...utf8.encode(bodyFor("en")), 0xff]).subarray(1, -1);
  assert.equal(bytes instanceof Uint8Array, false);
  const options = { fallbackLocale: "en", localeSupplier: () => "en" };
  assert.equal(createStrings({ ...options, localizedStringSupplier: () => ({ en: bytes }) }).get("Hi"), "hello en");

  const { manifest } = directoryManifest(["en"]);
  for (const readFile of [async () => bytes, async () => (async function* () { yield bytes; })()]) {
    const loaded = await loadEntireManifestFromFiles(manifest, { readFile });
    assert.equal(createStrings({ loaded, localeSupplier: () => "en" }).get("Hi"), "hello en");
  }

  const catalog = { [Symbol.toStringTag]: "Uint8Array", Hi: "from object" };
  assert.equal(createStrings({ ...options, localizedStringSupplier: () => ({ en: catalog }) }).get("Hi"), "from object");
});

test("an unknown partial failure policy is rejected before reading a file", async () => {
  const { manifest } = directoryManifest(["en"]);
  let reads = 0;
  await assert.rejects(
    () => loadEntireManifestFromFiles(manifest, {
      readFile: async () => { ++reads; throw new Error("unexpected read"); },
      partialFailure: /** @type {any} */ ("allow_partial"),
    }),
    /partialFailure must be 'reject' or 'allow-partial'/,
  );
  assert.equal(reads, 0);
});

test("a lookup-subset file load plans and records exactly what the browser door would", async () => {
  const { manifest } = directoryManifest(["fr", "en", "de"]);
  const loaded = await loadStringsFromFiles(manifest, "FR");
  assert.deepEqual(loaded.coverage, { kind: "lookup", lookupLocale: "fr" });
  assert.deepEqual(loaded.requestedFiles.map((/** @type {any} */ e) => e.locale), ["fr", "en"]);
  assert.deepEqual(Object.keys(loaded.catalogs).sort(), ["en", "fr"]);
});

test("the default reader handles a body far larger than one filesystem chunk", async () => {
  // 200 KB through the streaming path: the digest is accumulated chunk by chunk, so a reader that
  // reassembled badly or hashed only the first chunk fails here rather than silently in production.
  const { manifest } = directoryManifest(["en"], { big: "en" });
  const loaded = await loadEntireManifestFromFiles(manifest, {
    limits: { maximumInputBytes: 1_000_000, maximumTotalInputBytes: 1_000_000 },
  });
  assert.equal(loaded.complete, true);
});

test("a reader can reuse its chunk buffer while the loader hashes and parses the same bytes", async () => {
  const { manifest } = directoryManifest(["en"]);
  /** @type {string[]} */
  const calls = [];
  const loaded = await loadEntireManifestFromFiles(manifest, {
    readFile: async (url) => {
      calls.push(url);
      const bytes = utf8.encode(bodyFor("en"));
      return (async function* () {
        const scratch = Buffer.alloc(4);
        for (let start = 0; start < bytes.length; start += scratch.length) {
          const chunk = bytes.subarray(start, start + scratch.length);
          scratch.set(chunk);
          yield scratch.subarray(0, chunk.length);
        }
      })();
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(loaded.complete, true);
  assert.equal(createStrings({ loaded, localeSupplier: () => "en" }).get("Hi"), "hello en");
});

// ------------------------------------------------------------- the scheme boundary

test("a non-file: URL is refused BEFORE the reader is invoked even once", async () => {
  const { manifest } = directoryManifest(["en", "fr"]);
  const remote = { ...manifest, files: { ...manifest.files, fr: { ...manifest.files.fr, url: "https://cdn.example/fr.json" } } };

  /** @type {string[]} */
  const calls = [];
  await assert.rejects(
    () => loadEntireManifestFromFiles(/** @type {any} */ (remote), {
      readFile: async (url) => { calls.push(url); return utf8.encode(bodyFor("en")); },
    }),
    /read `file:` URLs only, and 'fr' resolves to 'https:\/\/cdn\.example\/fr\.json'/);

  // **THE ASSERTION THIS TEST EXISTS FOR.** The rejection is not enough: a loader that checked the
  // scheme inside its reader would produce the identical error having already read `en`.
  assert.deepEqual(calls, [], "no file may be read when any entry resolves off the file: scheme");

  // **AND UNDER `allow-partial` IT MUST STILL REFUSE THE WHOLE LOAD.** This is where a scheme check
  // placed inside the reader stops being a wording difference and becomes a defect: the `https:`
  // entry would degrade into one `LoadFailure`, the partial policy would accept the rest, and the
  // caller would receive a successful load that had silently skipped a file it asked for. Measured
  // by ablation — moving the check into `read` produces exactly `LocalizedStringLoadingError: 1 catalog
  // file(s) failed to load` here instead of a refusal.
  await assert.rejects(
    () => loadEntireManifestFromFiles(/** @type {any} */ (remote), { partialFailure: "allow-partial" }),
    /read `file:` URLs only/);

  // The control: the same manifest with every entry on `file:` reads exactly its two files.
  const ok = [];
  await loadEntireManifestFromFiles(manifest, {
    readFile: async (url) => { ok.push(url); return utf8.encode(bodyFor(url.endsWith("fr.json") ? "fr" : "en")); },
  });
  assert.equal(ok.length, 2);
});

test("network options are refused rather than ignored, before any read — at EVERY file door", async () => {
  // **THIS LOOPED OVER ONE DOOR AND THE REMEDY IS SHARED BY FOUR.** Measured by ablation: deleting
  // the `refuseNetworkOptions` call at `loadStringsFromDirectory` left the suite at exit 0 — the
  // refusal survived through the generic unknown-option guard, but its TAILORED SENTENCE, the one
  // that tells an HTTP caller where to go instead, was replaced in silence and nothing noticed.
  // A generic "does not take the option(s) [fetch]" is a worse answer to a real question.
  const { directory, manifest } = directoryManifest(["en"]);
  const manifestPath = join(directory, "network-options-manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const reader = (/** @type {string[]} */ calls) =>
    async (/** @type {string} */ url) => { calls.push(url); return utf8.encode(bodyFor("en")); };

  /** @type {[string, (options: any) => Promise<unknown>][]} */
  const DOORS = [
    ["loadEntireManifestFromFiles", (o) => loadEntireManifestFromFiles(manifest, o)],
    ["loadStringsFromFiles", (o) => loadStringsFromFiles(manifest, "en", o)],
    ["readStringsManifest", (o) => readStringsManifest(manifestPath, o)],
    ["loadStringsFromDirectory", (o) =>
      loadStringsFromDirectory(directory, { catalogVersion: "v1", fallbackLocale: "en", ...o })],
  ];

  for (const [name, door] of DOORS)
    for (const networkOnly of ["fetch", "request"]) {
      /** @type {string[]} */
      const calls = [];
      await assert.rejects(
        () => door({ [networkOnly]: () => { throw new Error("unreachable"); }, readFile: reader(calls) }),
        new RegExp(`\`${networkOnly}\` is not an option of the Node file loaders`),
        `${name} must keep the tailored remedy for \`${networkOnly}\`, not fall back to the generic refusal`);
      assert.deepEqual(calls, [], `${name}: the refusal must precede every read`);
    }
});

// ------------------------------------------------------------- failures

test("a digest that does not match the file on disk fails at the DIGEST stage", async () => {
  const { manifest } = directoryManifest(["en"], { corrupt: "en" });
  const error = await loadEntireManifestFromFiles(manifest).then(() => null, (e) => e);
  assert.equal(error?.name, "LocalizedStringLoadingError");
  assert.equal(error.failures.length, 1);
  assert.equal(error.failures[0].stage, "digest");
});

test("a missing file fails at the READ stage, and a limit refusal stays a LIMIT", async () => {
  const { manifest } = directoryManifest(["en", "fr"], { omit: "fr" });
  const missing = await loadEntireManifestFromFiles(manifest).then(() => null, (e) => e);
  assert.equal(missing.failures[0].stage, "read", "an absent file is I/O, not a parse problem");

  // A body over the byte cap is a `limit` failure, NOT a read failure: the taxonomy keeps them apart
  // and the transport must not relabel a classified throw as its own default stage.
  const { manifest: big } = directoryManifest(["en"], { big: "en" });
  const over = await loadEntireManifestFromFiles(big, { limits: { maximumInputBytes: 500 } })
    .then(() => null, (e) => e);
  assert.equal(over.failures[0].stage, "limit");
});

test("allow-partial keeps a load whose fallback arrived, and refuses one whose fallback did not", async () => {
  const { manifest } = directoryManifest(["en", "fr"], { omit: "fr" });
  const partial = await loadEntireManifestFromFiles(manifest, { partialFailure: "allow-partial" });
  assert.equal(partial.complete, false);
  assert.deepEqual(Object.keys(partial.catalogs), ["en"]);
  assert.equal(partial.failures.length, 1);
  // And it still constructs — the loaded branch accepts an incomplete result, and refuses to stamp it.
  assert.equal(createStrings({ loaded: partial, localeSupplier: () => "en" }).get("Hi"), "hello en");

  const { manifest: noFallback } = directoryManifest(["en", "fr"], { omit: "en" });
  await assert.rejects(
    () => loadEntireManifestFromFiles(noFallback, { partialFailure: "allow-partial" }),
    /resolved fallback-locale file is among them/);
});

test("an already-aborted signal stops the load before anything is read", async () => {
  const { manifest } = directoryManifest(["en"]);
  const controller = new AbortController();
  controller.abort();
  const calls = [];
  await assert.rejects(() => loadEntireManifestFromFiles(manifest, {
    signal: controller.signal,
    readFile: async (url) => { calls.push(url); return utf8.encode(bodyFor("en")); },
  }));
  assert.deepEqual(calls, []);
});

// ------------------------------------------------------------- readStringsManifest

test("readStringsManifest accepts a path and a file: URL, and refuses a network one", async () => {
  const { directory, manifest } = directoryManifest(["en", "fr"]);
  const path = join(directory, "strings.manifest.json");
  writeFileSync(path, JSON.stringify(manifest));

  const fromPath = await readStringsManifest(path);
  const fromUrl = await readStringsManifest(pathToFileURL(path));
  assert.deepEqual(fromPath, fromUrl);
  assert.deepEqual(await readStringsManifest(pathToFileURL(path).href), fromUrl);
  assert.equal(fromPath.catalogFingerprint, manifest.catalogFingerprint);

  await assert.rejects(() => readStringsManifest("https://cdn.example/strings.manifest.json"),
    /reads a filesystem path or a `file:` URL/);
  // The remedy is named, because the alternative is a real one the plan points at.
  await assert.rejects(() => readStringsManifest("https://cdn.example/m.json"), /parseStringsManifest/);
});

test("readStringsManifest recognizes drive paths and relative filenames containing a colon", async () => {
  // URL classification happens before the abort check, so this also exercises drive paths on POSIX.
  const signal = AbortSignal.abort(new Error("before opening the path"));
  for (const path of ["C:\\app\\manifest.json", "C:/app/manifest.json", "C://app/manifest.json", "C:manifest.json", "draft:manifest.json"])
    await assert.rejects(readStringsManifest(path, { signal }), (error) => error === signal.reason);
  await assert.rejects(readStringsManifest(new URL("urn:example:strings"), { signal }), /filesystem path/);
});

test("readStringsManifest is bounded by the same byte limit a catalog is", async () => {
  const { directory, manifest } = directoryManifest(["en"]);
  const path = join(directory, "big.manifest.json");
  writeFileSync(path, JSON.stringify(manifest));
  await assert.rejects(() => readStringsManifest(path, { limits: { maximumInputBytes: 32 } }),
    /manifest is \d+ bytes, over the maximum of 32/);
});

test("a manifest read from disk loads through the same door it describes", async () => {
  const { directory, manifest } = directoryManifest(["en", "fr"]);
  const path = join(directory, "strings.manifest.json");
  writeFileSync(path, JSON.stringify(manifest));
  const loaded = await loadEntireManifestFromFiles(await readStringsManifest(path));
  assert.equal(createStrings({ loaded, localeSupplier: () => "fr" }).get("Hi"), "hello fr");
});

// ------------------------------------------------------------- the two doors agree

test("the file door and the Fetch door produce the SAME result from the same manifest", async () => {
  // **AN INTERNAL CONSISTENCY CHECK, not external evidence.** Both doors drive one runner, so this
  // proves the two transports deliver the same bytes and classify them the same way — it says
  // nothing about whether the shared rules are right. What it WOULD catch is a transport that
  // reordered, renamed or re-staged anything, which is the whole risk of adding a second one.
  // **ONE MANIFEST CANNOT DRIVE BOTH DOORS, and that is the rule rather than a limitation.** Plan
  // 6.2:2035 has each door refuse the other's scheme BEFORE any I/O, so the comparison is between two
  // manifests that differ in `baseUrl` and in nothing else. Their `catalogFingerprint`s are asserted
  // EQUAL below, which is what makes them the same catalog set: the identity projection covers
  // {formatVersion, catalogVersion, resolvedFallbackLocale, localeToSha256, tiebreakerLocalesByLanguageCode} and neither
  // `baseUrl` nor any file URL, so a scheme change is invisible to identity by design.
  //
  // This test used to hand the file-scheme manifest to BOTH doors, which the Fetch door accepted
  // because its half of the scheme rule had no implementation. It does now.
  const { manifest } = directoryManifest(["fr", "en", "de"]);
  const served = /** @type {any} */ ({ ...manifest, baseUrl: "https://cdn.example/v1/" });
  assert.equal(served.catalogFingerprint, manifest.catalogFingerprint,
    "the two manifests must be the same catalog set, or nothing below is a comparison");

  const viaFiles = await loadEntireManifestFromFiles(manifest);
  const viaFetch = await loadEntireManifest(served, {
    fetch: async (/** @type {string} */ url) => {
      const tag = /** @type {string} */ (url.split("/").pop()).replace(/\.json$/, "");
      let sent = false;
      return { ok: true, status: 200, body: { getReader: () => ({
        read: async () => (sent ? { done: true } : (sent = true, { done: false, value: utf8.encode(bodyFor(tag)) })),
        cancel: async () => {},
      }) } };
    },
  });

  for (const field of ["catalogIdentity", "manifestLocaleConfiguration", "coverage", "complete"])
    assert.deepEqual(/** @type {any} */ (viaFiles)[field], /** @type {any} */ (viaFetch)[field], field);
  assert.deepEqual(Object.keys(viaFiles.catalogs), Object.keys(viaFetch.catalogs));

  // `requestedFiles` carries ABSOLUTE urls, so it is compared on everything except the origin — the
  // plan ORDER and each entry's digest, which is what "the same result" means once the scheme is
  // necessarily different.
  const planShape = (/** @type {any} */ result) =>
    result.requestedFiles.map((/** @type {any} */ entry) =>
      ({ locale: entry.locale, sha256: entry.sha256, name: entry.url.split("/").pop() }));
  assert.deepEqual(planShape(viaFiles), planShape(viaFetch), "plan order and per-entry digests");

  // And the identical lookup subset, where the plan is a candidate walk rather than a sort.
  const subsetFiles = await loadStringsFromFiles(manifest, "fr-BE");
  const subsetFetch = await loadStrings(served, "fr-BE", {
    fetch: async (/** @type {string} */ url) => {
      const tag = /** @type {string} */ (url.split("/").pop()).replace(/\.json$/, "");
      let sent = false;
      return { ok: true, status: 200, body: { getReader: () => ({
        read: async () => (sent ? { done: true } : (sent = true, { done: false, value: utf8.encode(bodyFor(tag)) })),
        cancel: async () => {},
      }) } };
    },
  });
  assert.deepEqual(planShape(subsetFiles), planShape(subsetFetch));
  assert.deepEqual(subsetFiles.coverage, subsetFetch.coverage);
});

test("in-flight loads honor the original failure policy at every public loader", async () => {
  const { manifest, directory } = directoryManifest(["en", "fr"]);
  const readFile = async url => {
    if (url.endsWith("fr.json")) throw new Error("unavailable");
    return utf8.encode(bodyFor("en"));
  };
  const fetch = async url => new Response(await readFile(url));
  const http = { ...manifest, baseUrl: "https://catalogs.example.test/" };
  for (const [load, transport] of [
    [options => loadEntireManifest(http, options), { fetch }],
    [options => loadStrings(http, "fr", options), { fetch }],
    [options => loadEntireManifestFromFiles(manifest, options), { readFile }],
    [options => loadStringsFromFiles(manifest, "fr", options), { readFile }],
    [options => loadStringsFromDirectory(directory, options), { catalogVersion: "v1", fallbackLocale: "en", readFile }],
  ]) {
    for (const policy of ["reject", "allow-partial"]) {
      const options = { ...transport, partialFailure: policy };
      const loading = load(options);
      options.partialFailure = policy === "reject" ? "allow-partial" : "reject";
      if (policy === "reject") await assert.rejects(loading, { name: "LocalizedStringLoadingError" });
      else assert.equal((await loading).complete, false);
    }
  }
});

test("directory loading snapshots its reader, signal and nested limits before discovery resolves", async () => {
  const { directory } = directoryManifest(["en"]);
  const controller = new AbortController();
  const options = {
    catalogVersion: "v1", fallbackLocale: "en", limits: { maximumLocalizedStringsFiles: 1 },
    signal: controller.signal,
    readFile: async (_url, signal) => {
      assert.equal(signal, controller.signal);
      return utf8.encode(bodyFor("en"));
    },
  };
  const loading = loadStringsFromDirectory(directory, options);
  options.limits.maximumLocalizedStringsFiles = 0;
  options.readFile = () => { throw new Error("replaced reader"); };
  options.signal = AbortSignal.abort(new Error("replaced signal"));
  assert.equal((await loading).complete, true);
});

test("reading a manifest keeps the caller's original live cancellation signal", async () => {
  const { manifest, directory } = directoryManifest(["en"]);
  const path = join(directory, "manifest.json");
  writeFileSync(path, JSON.stringify(manifest));
  const original = new AbortController();
  const options = { signal: original.signal };
  const reading = readStringsManifest(path, options);
  options.signal = new AbortController().signal;
  original.abort(new Error("original signal"));
  await assert.rejects(reading, error => error === original.signal.reason);
});

test("later file reads use the reader and signal selected when the load began", async () => {
  const locales = ["en", "fr", "de", "it", "es", "sv", "nl", "fi", "pt"];
  const { manifest } = directoryManifest(locales);
  const controller = new AbortController();
  const calls = [];
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const options = {
    signal: controller.signal,
    readFile: async (url, signal) => {
      const tag = new URL(url).pathname.split("/").pop().replace(".json", "");
      calls.push([tag, signal]);
      await waiting;
      return utf8.encode(bodyFor(tag));
    },
  };
  const loading = loadEntireManifestFromFiles(manifest, options);
  assert.equal(calls.length, 8);
  options.signal = new AbortController().signal;
  options.readFile = () => { throw new Error("replaced reader"); };
  release();
  assert.equal((await loading).complete, true);
  assert.deepEqual(calls, locales.sort().map(tag => [tag, controller.signal]));
});
