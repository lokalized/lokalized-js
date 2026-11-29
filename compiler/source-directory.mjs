import { normalizeTag } from "../src/internal/locale.js";
import { discoverCatalogFiles, keyedByRenderedTag } from "../src/node/discovery.js";
import { compileCatalog, createCatalogCompilationSession } from "./catalog.mjs";

/** Read each source once, charging all locales to the same loading budget. */
export function readCatalogDirectory({ catalogs, limits, maximumDiscoveryEntries, onWarning, onLocaleRead }) {
  const session = createCatalogCompilationSession(limits);
  const discovered = [];
  const aliases = new Map();
  const sources = new Map();
  const warnings = [];
  for (const file of discoverCatalogFiles(catalogs, {
    maximumDiscoveryEntries,
    maximumReadBytes: () => Math.min(session.limits.maximumInputBytes, session.limits.maximumTotalInputBytes - session.inputBytes),
  })) {
    // The directory loader renders the filename before ordinary SDK ingestion normalizes it.
    const tag = normalizeTag(file.tag);
    let catalog;
    try {
      catalog = compileCatalog(file.bytes, { locale: file.tag, source: file.canonicalPath, session, onWarning });
    } catch (error) {
      error.source ??= file.canonicalPath;
      error.locale = tag;
      throw error;
    }
    discovered.push({ tag, value: catalog });
    sources.set(tag, file.canonicalPath);
    onLocaleRead?.(tag);
    const spelling = file.fileName.replace(/\.json$/i, "").toLowerCase();
    if (spelling !== tag.toLowerCase()) aliases.set(spelling, tag);
    if (file.tag.toLowerCase() !== tag.toLowerCase()) aliases.set(file.tag.toLowerCase(), tag);
    for (const warning of catalog.warnings) warnings.push(warning);
  }
  const entries = keyedByRenderedTag(discovered, catalogs);
  return { entries, locales: Object.keys(entries), aliases, sources, warnings, limits: session.limits };
}
