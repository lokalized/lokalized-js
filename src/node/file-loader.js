// @ts-check
/**
 * `lokalized/node`'s manifest-mediated file loaders — plan section 6.2's Node door.
 *
 * **IT IS THE SAME LOADER AS THE BROWSER'S, WITH A DIFFERENT TRANSPORT.** Plan order, the
 * eight-at-a-time cap, the partial-failure policy, abort, digest-before-parse and the whole
 * `LoadedStrings` shape all come from `src/load/run-plan.js`; what lives here is how bytes arrive and
 * how they are hashed. That split is not tidiness — those ordering rules are a specification neither
 * door states on its own, and this project has already measured what happens when two implementations
 * of one unstated rule drift apart.
 *
 * **THE DIGEST IS INCREMENTAL HERE, AND THAT IS WHY THE TRANSPORT OWNS IT.** `SubtleCrypto.digest` is
 * one-shot, so the Fetch door assembles a bounded body and then hashes it. Node has a streaming hash,
 * so this door feeds each chunk to `createHash` as it arrives and never walks the body twice. **Said
 * plainly so the benefit is not over-read:** the bytes are still retained, because the parser needs
 * them. What incremental hashing buys is one pass and no WebCrypto dependency — not bounded memory,
 * which is what `maximumInputBytes` is for.
 *
 * **NON-`file:` URLs ARE REFUSED BEFORE ANY READER RUNS.** Plan 6.2: these loaders "reject any
 * resolved non-`file:` URL", and "HTTP callers use Fetch plus `parseStringsManifest` rather than
 * hiding network I/O in the Node helper". The check is in the transport's PREFLIGHT rather than in
 * its read, so a manifest with one `https:` entry loads nothing at all — not "everything except that
 * one". `test/node-file-loader.test.js` proves it with an injected reader that RECORDS EVERY CALL and
 * must record none.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { configurationError, refuseUnknownOptions } from "../internal/configuration-error.js";
import { resolveLimits } from "../internal/catalog.js";
import { parseStringsManifest, validateStringsManifest } from "../load/manifest.js";
import { awaitWithAbort, loadEntireValidatedManifest, loadLookup, readBoundedStream, snapshotLoadOptions } from "../load/run-plan.js";
import { isUint8Array } from "../internal/json-parse.js";
import { createStringsManifestFromDirectory, directoryPath } from "./manifest-directory.js";

/** @typedef {import("../load/index.js").StringsManifestV1} StringsManifestV1 */
/** @typedef {import("../load/index.js").FetchEntry} FetchEntry */

/**
 * Options for `loadStringsFromFiles` and `loadEntireManifestFromFiles`.
 *
 * `readFile` supplies catalog bytes as a complete `Uint8Array` or an async stream
 * of byte chunks. `partialFailure` defaults to `"reject"`; `"allow-partial"`
 * retains successful catalogs and reports failures. The fallback catalog must load.
 *
 * @typedef {object} LoadStringsFromFilesOptions
 * @property {(url: string, signal?: AbortSignal) => Promise<Uint8Array | AsyncIterable<Uint8Array>>} [readFile]
 * @property {AbortSignal} [signal]
 * @property {import("../internal/catalog.js").ParseLimits} [limits]
 * @property {import("../load/index.js").PartialFailurePolicy} [partialFailure]
 */

/** The default reader: a real stream, so a body is bounded as it arrives rather than after. */
async function* streamFile(/** @type {string} */ url, /** @type {AbortSignal | undefined} */ signal) {
  const stream = createReadStream(fileURLToPath(url), signal ? { signal } : {});
  for await (const chunk of stream) yield new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

/** A reader's answer, in either declared shape, as one async iterable. */
async function* chunksOf(/** @type {any} */ answer, /** @type {AbortSignal | undefined} */ signal) {
  if (isUint8Array(answer)) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    yield answer;
    return;
  }
  const iterator = answer?.[Symbol.asyncIterator]?.() ?? answer?.[Symbol.iterator]?.();
  if (!iterator)
    throw new TypeError("`readFile` must resolve to a Uint8Array or an async iterable of them");
  let completed = false;
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      const chunk = await awaitWithAbort(Promise.resolve(iterator.next()), signal);
      if (chunk.done) { completed = true; return; }
      yield chunk.value;
    }
  } finally {
    // A custom iterator can ignore abort or stall its cleanup. Request closure,
    // consume any rejection, and let the caller's cancellation finish promptly.
    if (!completed) {
      try { void Promise.resolve(iterator.return?.()).catch(() => {}); } catch {}
    }
  }
}

/**
 * `fetch` and `request` are OMITTED from these doors' options types. Refused rather than ignored: a
 * caller who passed one believes network loading is happening, and silently dropping it is the
 * failure mode that gets discovered in production.
 *
 * **IT LIVES HERE, SEPARATE FROM THE GENERIC UNKNOWN-OPTION GUARD, BECAUSE IT NAMES A REMEDY.** The
 * generic refusal says which names a door takes; this one says where to go instead, and a caller
 * reaching for `fetch` on a file loader has a real question the shorter sentence does not answer.
 * Every door runs THIS first and the generic guard second, so the tailored message wins — measured,
 * because running them the other way round silently replaced it and `test/node-file-loader.test.js`
 * was the only thing that noticed.
 *
 * It ALSO stays in `FILE_TRANSPORT.preflight`, which is not redundancy: preflight is reached by
 * every path into `runPlan`, including any future door, so removing the call there would leave a new
 * door to remember this on its own.
 *
 * @param {Record<string, unknown> | null | undefined} options
 */
function refuseNetworkOptions(options) {
  for (const networkOnly of ["fetch", "request"])
    if (options?.[networkOnly] !== undefined)
      throw configurationError(
        `\`${networkOnly}\` is not an option of the Node file loaders; they read \`file:\` URLs. ` +
        `An HTTP caller uses \`loadStrings\` from lokalized/load with Fetch instead`);
}

/** @type {import("../load/run-plan.js").LoadTransport} */
const FILE_TRANSPORT = {
  defaultStage: "read",
  preflight(options, plan) {
    refuseNetworkOptions(options);

    for (const entry of plan) {
      let protocol;
      try {
        protocol = new URL(entry.url).protocol;
      } catch {
        protocol = null;
      }
      if (protocol !== "file:")
        throw configurationError(
          `The Node file loaders read \`file:\` URLs only, and '${entry.locale}' resolves to ` +
          `'${entry.url}'. Fetch the manifest's files with \`loadStrings\` from lokalized/load, or ` +
          `point \`baseUrl\` at the directory holding them`);
    }
  },
  async read(entry, options, limits) {
    const hash = createHash("sha256");
    let bytes;
    try {
      const answer = options.readFile
        ? await options.readFile(entry.url, options.signal)
        : streamFile(entry.url, options.signal);
      bytes = await readBoundedStream(chunksOf(answer, options.signal), entry, limits, (chunk) => hash.update(chunk));
    } catch (cause) {
      // A `{stage}` thrown by the bounded reader is already classified — a limit refusal is not a
      // read failure, and relabelling it would collapse two stages the taxonomy keeps apart.
      if (cause && typeof cause === "object" && "stage" in cause) throw cause;
      throw { stage: "read", cause };
    }
    return { bytes, digest: hash.digest("hex") };
  },
};

/**
 * What each Node file door reads. Measured with a runtime census over the whole suite — 247 door
 * invocations across four doors — rather than by scanning, and cross-checked against the declared
 * option types in this file.
 */
const NODE_FILE_OPTIONS = /** @type {const} */ (["limits", "partialFailure", "readFile", "signal"]);
const READ_MANIFEST_OPTIONS = /** @type {const} */ (["limits", "signal"]);

/**
 * The composed door's surface is the UNION of the generator's and the file loaders' — minus
 * `publicationBaseUrl`, which it refuses by name with its own remedy just below.
 */
const DIRECTORY_DOOR_OPTIONS = /** @type {const} */ ([
  "catalogVersion", "fallbackLocale", "limits", "maximumDiscoveryEntries", "partialFailure",
  "readFile", "signal", "tiebreakerLocalesByLanguageCode",
]);

/** `fetch` and `request` are refused by name at these doors, with a remedy; see FILE_TRANSPORT. */
const NODE_NEAR_MISSES = /** @type {const} */ ({ loadingLimits: "limits" });

/**
 * Read and parse a manifest from a filesystem path or `file:` URL.
 * For an HTTP resource, fetch the bytes and pass them to `parseStringsManifest`.
 *
 * @param {string | URL} path
 * @param {{ signal?: AbortSignal, limits?: import("../internal/catalog.js").ParseLimits }} [options]
 * @returns {Promise<Readonly<StringsManifestV1>>}
 */
export async function readStringsManifest(path, options = {}) {
  // ABOVE the path/URL resolution and above `resolveLimits`, both of which mask: measured,
  // `readStringsManifest('nope.json', { limits: { maximumInputBytes: -1 } })` reports the RangeError
  // and an `https:` path reports the scheme refusal.
  refuseNetworkOptions(options);
  options = refuseUnknownOptions("readStringsManifest", options, READ_MANIFEST_OPTIONS, NODE_NEAR_MISSES);

  // A single-letter prefix is a Windows drive, including C:// paths. A colon
  // can also occur in a relative filename. Explicit URL objects are unambiguous.
  let url;
  if (path instanceof URL) url = path;
  else if (/^(?:file:|https?:|[a-z][a-z\d+.-]+:\/\/)/i.test(path)) url = new URL(path);
  else url = pathToFileURL(path);
  if (url.protocol !== "file:")
    throw configurationError(
      `readStringsManifest reads a filesystem path or a \`file:\` URL, not '${url.protocol}'. Fetch ` +
      `the bytes and hand them to \`parseStringsManifest\` instead`);

  const { signal } = options;
  const limits = resolveLimits(options.limits);
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  const file = await open(fileURLToPath(url), "r");
  try {
    // Bounded the same way a catalog is, and by the same number: a manifest is caller-supplied input
    // arriving over the same trust boundary, and `parseStringsManifest` would otherwise be handed a
    // whole file before any limit applied.
    const { size } = await file.stat();
    if (size > limits.maximumInputBytes)
      throw new RangeError(
        `${url.href}: manifest is ${size} bytes, over the maximum of ${limits.maximumInputBytes}`);
    // A file may grow after stat. Read only the budget plus one sentinel byte so
    // the parser retains its size-limit diagnostic without allocating the rest.
    const chunks = [];
    let total = 0;
    while (total <= limits.maximumInputBytes) {
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      const chunk = Buffer.allocUnsafe(Math.min(8192, limits.maximumInputBytes - total + 1));
      // FileHandle.read has no signal option. Let this bounded read settle before
      // checking cancellation and closing its handle in finally.
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    const bytes = Buffer.concat(chunks, total);
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    return parseStringsManifest(bytes, { limits, source: url.href });
  } finally {
    await file.close();
  }
}

/** @param {LoadStringsFromFilesOptions} options @param {string} door */
function fileOptions(options, door) {
  return { ...snapshotLoadOptions(options, door), readFile: options.readFile };
}

/**
 * Load a manifest's lookup subset, read from disk.
 *
 * @param {StringsManifestV1} manifest @param {string} lookupLocale
 * @param {LoadStringsFromFilesOptions} [options]
 */
export async function loadStringsFromFiles(manifest, lookupLocale, options = {}) {
  refuseNetworkOptions(options);
  options = refuseUnknownOptions("loadStringsFromFiles", options, NODE_FILE_OPTIONS, NODE_NEAR_MISSES);
  return loadLookup(manifest, lookupLocale, fileOptions(options, "loadStringsFromFiles"), FILE_TRANSPORT);
}

/**
 * Load every file a manifest declares, read from disk, in normalized-tag order.
 *
 * @param {StringsManifestV1} manifest @param {LoadStringsFromFilesOptions} [options]
 */
export async function loadEntireManifestFromFiles(manifest, options = {}) {
  refuseNetworkOptions(options);
  options = refuseUnknownOptions("loadEntireManifestFromFiles", options, NODE_FILE_OPTIONS, NODE_NEAR_MISSES);
  const snapshot = fileOptions(options, "loadEntireManifestFromFiles");
  const validated = validateStringsManifest(manifest, { limits: snapshot.limits });
  return loadEntireValidatedManifest(validated, snapshot, FILE_TRANSPORT);
}

/**
 * Options for directory loading, including parsing limits, cancellation,
 * partial failures, and an optional custom reader for the loading step.
 *
 * @typedef {object} LoadStringsFromDirectoryOptions
 * @property {string} catalogVersion
 * @property {string} fallbackLocale
 * @property {Readonly<Record<string, readonly string[]>> | ReadonlyMap<string, readonly string[]>} [tiebreakerLocalesByLanguageCode]
 * @property {import("../internal/catalog.js").ParseLimits} [limits]
 * @property {number} [maximumDiscoveryEntries]
 * @property {(url: string, signal?: AbortSignal) => Promise<Uint8Array | AsyncIterable<Uint8Array>>} [readFile]
 * @property {AbortSignal} [signal]
 * @property {import("../load/index.js").PartialFailurePolicy} [partialFailure]
 */

/**
 * Load all catalogs from a directory using an internal `file:` manifest and
 * verify each file against its digest. Files are read during manifest generation
 * and again during loading, so changes between those steps are detected.
 *
 * `publicationBaseUrl` is not accepted for this local load. An injected `readFile`
 * is used during loading; directory discovery and manifest generation use the
 * filesystem directly.
 *
 * @param {string | URL} directory
 * @param {LoadStringsFromDirectoryOptions} options
 */
export async function loadStringsFromDirectory(directory, options) {
  if (/** @type {any} */ (options)?.publicationBaseUrl !== undefined)
    throw configurationError(
      "`publicationBaseUrl` is not an option of loadStringsFromDirectory; it generates an internal " +
      "manifest against the directory's own `file:` URL. Use createStringsManifestFromDirectory to " +
      "produce a manifest for publication");

  // THE BESPOKE REFUSAL ABOVE RUNS FIRST, deliberately: it names a remedy, and a generic
  // "unknown option" would replace a sentence that tells the publisher where to go with one that
  // does not. `fetch` and `request` are refused the same way by FILE_TRANSPORT's preflight — but
  // ONLY on the calls that reach it, which is why this door needs its own arm below.
  refuseNetworkOptions(options);
  options = refuseUnknownOptions("loadStringsFromDirectory", options, DIRECTORY_DOOR_OPTIONS, NODE_NEAR_MISSES);
  const snapshot = fileOptions(options, "loadStringsFromDirectory");
  if (snapshot.signal?.aborted) throw snapshot.signal.reason ?? new Error("aborted");

  const path = directoryPath(directory);

  // The generator accepts discovery options and returns a validated manifest.
  // Use that snapshot for the disk read with the caller's loading limits.
  const manifest = await createStringsManifestFromDirectory(path, {
    catalogVersion: options.catalogVersion,
    fallbackLocale: options.fallbackLocale,
    ...(options.tiebreakerLocalesByLanguageCode === undefined ? {} : { tiebreakerLocalesByLanguageCode: options.tiebreakerLocalesByLanguageCode }),
    limits: snapshot.limits,
    ...(options.maximumDiscoveryEntries === undefined
      ? {} : { maximumDiscoveryEntries: options.maximumDiscoveryEntries }),
  });
  return loadEntireValidatedManifest(manifest, snapshot, FILE_TRANSPORT);
}
