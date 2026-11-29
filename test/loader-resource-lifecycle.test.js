import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test } from "node:test";

import { loadEntireManifest } from "../src/load/index.js";
import {
  createStringsManifestFromDirectory, loadEntireManifestFromFiles, loadStringsFromDirectory,
  readStringsFromDirectory, readStringsManifest,
} from "../src/node/index.js";

const catalog = '{"hello":"Hello"}';
const bytes = new TextEncoder().encode(catalog);
const manifestOptions = { catalogVersion: "resource-regression", fallbackLocale: "en" };

function fixture(t) {
  const directory = fs.mkdtempSync(join(tmpdir(), "lokalized-resource-lifecycle-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(join(directory, "en.json"), catalog);
  return directory;
}

async function boundedWait(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("operation remained pending")), 2000); }),
    ]);
  } finally { clearTimeout(timer); }
}

// Observe actual filesystem bytes, not an allocation/timing heuristic or a source-code pattern.
async function measureReads(path, action) {
  const originals = Object.fromEntries(["openSync", "readSync", "readFileSync", "closeSync"].map((name) => [name, fs[name]]));
  const descriptors = new Set();
  let bytesRead = 0;
  fs.openSync = (...args) => {
    const fd = originals.openSync(...args);
    if (args[0] === path) descriptors.add(fd);
    return fd;
  };
  fs.readSync = (...args) => {
    const count = originals.readSync(...args);
    if (descriptors.has(args[0])) bytesRead += count;
    return count;
  };
  fs.readFileSync = (...args) => {
    const answer = originals.readFileSync(...args);
    if (args[0] === path) bytesRead += answer.byteLength;
    return answer;
  };
  fs.closeSync = (fd) => { originals.closeSync(fd); descriptors.delete(fd); };
  syncBuiltinESMExports();
  try {
    await action();
    assert.equal(descriptors.size, 0, "bounded reads must close their file handles");
    return bytesRead;
  } finally {
    Object.assign(fs, originals);
    syncBuiltinESMExports();
  }
}

for (const door of ["parse", "manifest"]) {
  const load = (directory, limits) => door === "parse"
    ? readStringsFromDirectory(directory, { limits })
    : createStringsManifestFromDirectory(directory, { ...manifestOptions, limits });

  test(`${door}: an oversized file is refused after at most the byte limit plus one`, async (t) => {
    const directory = fixture(t);
    const path = join(directory, "en.json");
    fs.truncateSync(path, 32 * 1024 * 1024);
    const count = await measureReads(path, () => assert.rejects(
      async () => load(directory, { maximumInputBytes: 1024 }), /maximum.*1024/,
    ));
    assert.ok(count > 0 && count <= 1025, `read ${count} bytes with a 1024-byte limit`);
  });

  test(`${door}: the remaining aggregate budget bounds the next file's read`, async (t) => {
    const directory = fixture(t);
    const path = join(directory, "fr.json");
    fs.writeFileSync(path, catalog);
    fs.truncateSync(path, 32 * 1024 * 1024);
    const count = await measureReads(path, () => assert.rejects(
      async () => load(directory, { maximumTotalInputBytes: bytes.length + 5 }), /input bytes|catalogs total/,
    ));
    assert.ok(count > 0 && count <= 6, `read ${count} bytes with five aggregate bytes remaining`);
  });

  test(`${door}: a file exactly at the byte limit remains valid`, async (t) => {
    await load(fixture(t), { maximumInputBytes: bytes.length, maximumTotalInputBytes: bytes.length });
  });
}

for (const door of ["fetch", "file"]) {
  test(`${door}: abort rejects before an uncooperative transport settles`, async (t) => {
    const manifest = await createStringsManifestFromDirectory(fixture(t), manifestOptions);
    const controller = new AbortController();
    const reason = new Error("cancel this load");
    let release;
    const transport = () => new Promise((resolve) => { release = resolve; });
    const pending = door === "fetch"
      ? loadEntireManifest({ ...manifest, baseUrl: "https://example.invalid/" }, { fetch: transport, signal: controller.signal })
      : loadEntireManifestFromFiles(manifest, { readFile: transport, signal: controller.signal });
    // Attach the rejection handler before abort, and do not release the transport
    // until the caller has actually received the abort.
    const rejected = assert.rejects(pending, (error) => error === reason);
    controller.abort(reason);
    let cancelled = 0;
    try {
      await boundedWait(rejected);
    } finally {
      release(door === "fetch" ? new Response(new ReadableStream({
        start(stream) { stream.enqueue(bytes); },
        cancel() { cancelled += 1; },
      })) : bytes);
      await nextTurn();
    }
    if (door === "fetch") assert.equal(cancelled, 1, "a response arriving after abort must be cancelled");
  });
}

test("abort releases a stalled custom response body", async (t) => {
  const manifest = await createStringsManifestFromDirectory(fixture(t), manifestOptions);
  const controller = new AbortController();
  const reason = new Error("cancel stalled body");
  let started;
  const reading = new Promise((resolve) => { started = resolve; });
  let cancelled = 0;
  const body = new ReadableStream({
    pull() { started(); },
    cancel() { cancelled += 1; },
  }, { highWaterMark: 0 });
  const pending = loadEntireManifest({ ...manifest, baseUrl: "https://example.invalid/" }, {
    signal: controller.signal, fetch: async () => new Response(body),
  });
  const rejected = assert.rejects(pending, (error) => error === reason);
  await boundedWait(reading);
  controller.abort(reason);
  await boundedWait(rejected);
  await nextTurn();
  assert.equal(cancelled, 1);
  assert.equal(body.locked, false);
});

test("abort closes a stalled custom file iterator without requesting another chunk", async (t) => {
  const manifest = await createStringsManifestFromDirectory(fixture(t), manifestOptions);
  const controller = new AbortController();
  const reason = new Error("cancel stalled iterator");
  let started;
  let release;
  let reads = 0;
  let returned = 0;
  const reading = new Promise((resolve) => { started = resolve; });
  const iterator = {
    [Symbol.asyncIterator]() { return this; },
    next() {
      reads += 1;
      started();
      return new Promise((resolve) => { release = resolve; });
    },
    return() { returned += 1; return new Promise(() => {}); },
  };
  const pending = loadEntireManifestFromFiles(manifest, {
    signal: controller.signal, readFile: async () => iterator,
  });
  const rejected = assert.rejects(pending, (error) => error === reason);
  await boundedWait(reading);
  controller.abort(reason);
  await boundedWait(rejected);
  await nextTurn();
  assert.equal(returned, 1);
  release({ value: bytes, done: false });
  await nextTurn();
  assert.equal(reads, 1, "late chunks must not resume the cancelled iteration");
});

test("HTTP errors cancel their body even if cancellation itself never settles", async (t) => {
  const manifest = await createStringsManifestFromDirectory(fixture(t), manifestOptions);
  let cancelled = 0;
  const response = new Response(new ReadableStream({
    cancel() { cancelled += 1; return new Promise(() => {}); },
  }), { status: 503 });
  await boundedWait(assert.rejects(
    loadEntireManifest({ ...manifest, baseUrl: "https://example.invalid/" }, { fetch: async () => response }),
    (error) => error.failures[0].stage === "fetch" && /responded 503/.test(error.failures[0].cause.message),
  ));
  assert.equal(cancelled, 1);
});

test("stream byte-limit errors do not wait for a stalled cancellation hook", async (t) => {
  const manifest = await createStringsManifestFromDirectory(fixture(t), manifestOptions);
  let cancelled = 0;
  const response = new Response(new ReadableStream({
    start(stream) { stream.enqueue(new Uint8Array(1025)); },
    cancel() { cancelled += 1; return new Promise(() => {}); },
  }));
  await boundedWait(assert.rejects(
    loadEntireManifest({ ...manifest, baseUrl: "https://example.invalid/" }, { fetch: async () => response }),
    (error) => error.failures[0].stage === "limit",
  ));
  assert.equal(cancelled, 1);
});

test("readStringsManifest honors a pre-aborted signal before filesystem access", async (t) => {
  const directory = fixture(t);
  const manifest = await createStringsManifestFromDirectory(directory, manifestOptions);
  const path = join(directory, "manifest.json");
  fs.writeFileSync(path, JSON.stringify(manifest));
  const reason = new Error("do not read");
  for (const target of [path, join(directory, "absent.json")]) {
    await assert.rejects(readStringsManifest(target, { signal: AbortSignal.abort(reason) }), (error) => error === reason);
  }
  assert.equal((await readStringsManifest(path)).catalogFingerprint, manifest.catalogFingerprint);
});

test("a pre-aborted composed directory load does not begin discovery", async (t) => {
  const reason = new Error("do not discover");
  await assert.rejects(loadStringsFromDirectory(join(fixture(t), "absent"), {
    ...manifestOptions, signal: AbortSignal.abort(reason),
  }), (error) => error === reason);
});
