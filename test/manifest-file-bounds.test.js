import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createStringsManifestFromDirectory, readStringsManifest } from "../src/node/index.js";

async function fixture(t, padding = 0) {
  const directory = fs.mkdtempSync(join(tmpdir(), "lokalized-manifest-bounds-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(join(directory, "en.json"), '{"hello":"Hello"}');
  const manifest = await createStringsManifestFromDirectory(directory, {
    catalogVersion: "bounded-manifest-regression", fallbackLocale: "en",
  });
  const path = join(directory, "strings.manifest.json");
  const bytes = Buffer.from(JSON.stringify(manifest) + " ".repeat(padding));
  fs.writeFileSync(path, bytes);
  return { path, bytes, manifest };
}

// Wrap a real file handle: count bytes returned by the operating system and
// inject growth or cancellation at deterministic boundaries, without timing races.
async function observeFile(path, hooks, action) {
  const originalOpen = fsp.open;
  const observed = { bytesRead: 0, readCalls: 0, maximumReadLength: 0, closes: 0 };
  fsp.open = async (...args) => {
    const file = await originalOpen(...args);
    if (args[0] !== path) return file;
    const stat = file.stat.bind(file);
    const read = file.read.bind(file);
    const readFile = file.readFile.bind(file);
    const close = file.close.bind(file);
    file.stat = async (...statArgs) => {
      const result = await stat(...statArgs);
      hooks.afterStat?.();
      return result;
    };
    file.read = async (...readArgs) => {
      observed.readCalls += 1;
      observed.maximumReadLength = Math.max(observed.maximumReadLength, readArgs[2]);
      hooks.beforeRead?.();
      const result = await read(...readArgs);
      observed.bytesRead += result.bytesRead;
      hooks.afterRead?.();
      return result;
    };
    file.readFile = async (...readArgs) => {
      const result = await readFile(...readArgs);
      observed.bytesRead += result.byteLength;
      return result;
    };
    file.close = async () => { await close(); observed.closes += 1; };
    return file;
  };
  syncBuiltinESMExports();
  try {
    await action();
    assert.equal(observed.closes, 1, "the manifest file handle must be closed");
    return observed;
  } finally {
    fsp.open = originalOpen;
    syncBuiltinESMExports();
  }
}

test("manifest growth after stat stops at the byte limit plus one", async (t) => {
  const { path, bytes } = await fixture(t);
  assert.ok(bytes.length < 1024);
  const observed = await observeFile(path, {
    afterStat: () => fs.truncateSync(path, 32 * 1024 * 1024),
  }, () => assert.rejects(
    readStringsManifest(path, { limits: { maximumInputBytes: 1024 } }),
    (error) => error.constructor === Error && /localized strings resource exceeds the maximum size of 1024 bytes/.test(error.message),
  ));
  assert.equal(observed.bytesRead, 1025);
});

test("a manifest exactly at its byte limit reads successfully across chunks", async (t) => {
  const { path, bytes, manifest } = await fixture(t, 20_000);
  const observed = await observeFile(path, {}, async () => {
    const result = await readStringsManifest(path, { limits: { maximumInputBytes: bytes.length } });
    assert.deepEqual(result, manifest);
  });
  assert.equal(observed.bytesRead, bytes.length);
  assert.ok(observed.readCalls > 2);
  assert.ok(observed.maximumReadLength <= 8192);
});

test("a manifest already over its byte limit retains the stat diagnostic", async (t) => {
  const { path } = await fixture(t);
  const observed = await observeFile(path, {}, () => assert.rejects(
    readStringsManifest(path, { limits: { maximumInputBytes: 32 } }),
    (error) => error instanceof RangeError && /manifest is \d+ bytes, over the maximum of 32/.test(error.message),
  ));
  assert.equal(observed.bytesRead, 0);
});

test("abort during a manifest read preserves the reason and closes without another read", async (t) => {
  const { path } = await fixture(t, 20_000);
  const controller = new AbortController();
  const reason = new Error("cancel manifest during read");
  const observed = await observeFile(path, { afterRead: () => controller.abort(reason) }, () => assert.rejects(
    readStringsManifest(path, { signal: controller.signal }), (error) => error === reason,
  ));
  assert.equal(observed.readCalls, 1);
  assert.ok(observed.bytesRead > 0 && observed.bytesRead <= 8192);
});

test("a manifest read failure preserves the error and closes the handle", async (t) => {
  const { path } = await fixture(t);
  const reason = new Error("filesystem read failed");
  const observed = await observeFile(path, { beforeRead: () => { throw reason; } }, () => assert.rejects(
    readStringsManifest(path), (error) => error === reason,
  ));
  assert.equal(observed.readCalls, 1);
  assert.equal(observed.bytesRead, 0);
});
