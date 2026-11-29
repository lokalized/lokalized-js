import { readFile } from "node:fs/promises";
import { brotliCompressSync, constants } from "node:zlib";
import { parseJsonDocument } from "../src/internal/json-parse.js";

// One portable directory component, compared case-insensitively for collisions.
const bundleName = /^[a-z0-9_-](?:[a-z0-9_.-]*[a-z0-9_-])?$/i;
const reservedDevice = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export async function readBundleSelections(file, catalogs) {
  const bytes = await readFile(file);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new Error(`${file}: bundle configuration must be UTF-8`, { cause });
  }
  const { members, duplicates } = parseJsonDocument(text, file);
  if (!members?.length) throw new Error(`${file}: expected a JSON object with at least one named bundle`);
  if (duplicates.length)
    throw new Error(`${file}: duplicate property '${duplicates[0].name}' in ${duplicates[0].path}`);

  const knownKeys = new Set();
  for (const catalog of Object.values(catalogs))
    for (const [key] of catalog.entries) knownKeys.add(key);
  const names = new Set();
  return members.map(([name, selectors]) => {
    const location = `${file}: bundle '${name}'`;
    if (name.length > 255 || !bundleName.test(name) || reservedDevice.test(name))
      throw new Error(`${location}: expected a portable directory name`);
    if (names.has(name.toLowerCase())) throw new Error(`${location}: duplicate bundle name ignoring case`);
    names.add(name.toLowerCase());
    if (selectors === null || typeof selectors !== "object" || Array.isArray(selectors))
      throw new Error(`${location}: expected an object with keys or prefixes`);

    const selected = new Set();
    for (const [field, values] of Object.entries(selectors)) {
      if (field !== "keys" && field !== "prefixes") throw new Error(`${location}: unknown selector '${field}'`);
      if (!Array.isArray(values) || values.some((value) => typeof value !== "string"))
        throw new Error(`${location}: ${field} must be an array of strings`);
      for (const value of values) {
        if (field === "keys") {
          if (!knownKeys.has(value)) throw new Error(`${location}: unknown message key '${value}'`);
          selected.add(value);
        } else {
          let matched = false;
          for (const key of knownKeys) {
            if (!key.startsWith(value)) continue;
            selected.add(key);
            matched = true;
          }
          if (!matched) throw new Error(`${location}: prefix '${value}' matches no message keys`);
        }
      }
    }
    if (!selected.size) throw new Error(`${location}: select at least one message using keys or prefixes`);
    return { name, selected };
  });
}

// Size each actual HTTP body independently. A catalog shared by two donors is
// fetched once at its content-addressed URL. The values module is a separate import.
export function bundleSizes(locales, plans, modules, runtimes, entry, assets, compressedSizes) {
  function size(text) {
    if (!compressedSizes.has(text)) {
      const bytes = brotliCompressSync(text, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
      compressedSizes.set(text, bytes);
    }
    return compressedSizes.get(text);
  }
  return locales.map((locale) => {
    const [runtime, , ...donors] = plans[locale.toLowerCase()];
    const files = new Set([runtimes[runtime], ...donors.map(([, index]) => modules[index])]);
    let brotliBytes = size(entry);
    for (const file of files) brotliBytes += size(assets.get(file));
    return { locale, requests: 1 + files.size, brotliBytes };
  });
}
