import { boundedDiagnosticValue, boundedJsonPath } from "../src/internal/json-parse.js";
import { normalizeTag } from "../src/internal/locale.js";
import { readCatalogDirectory } from "./source-directory.mjs";

const defaultMaximumDiagnostics = 1000;
const severities = ["error", "warning", "info"];

function collector(maximum) {
  const counts = { error: 0, warning: 0, info: 0 };
  const samples = { error: [], warning: [], info: [] };
  return {
    room(severity) { return maximum - samples[severity].length; },
    skip(severity, count) { counts[severity] += count; },
    add(severity, diagnostic) {
      ++counts[severity];
      if (samples[severity].length < maximum) samples[severity].push({ severity, ...diagnostic });
    },
    report(referenceLocale, locales, scanComplete = true) {
      // A large informational backlog must never hide an error that appears later.
      const diagnostics = [];
      for (const severity of severities) {
        for (const diagnostic of samples[severity]) {
          if (diagnostics.length === maximum) break;
          diagnostics.push(diagnostic);
        }
      }
      const total = counts.error + counts.warning + counts.info;
      return { ok: counts.error === 0, scanComplete, referenceLocale, locales, diagnostics, counts, omittedDiagnostics: total - diagnostics.length };
    },
  };
}

function warningDiagnostic(warning) {
  return {
    code: warning.type, locale: warning.locale, source: warning.source,
    key: boundedDiagnosticValue(warning.key), placeholder: boundedDiagnosticValue(warning.placeholder),
    missingLanguageForms: warning.missingLanguageForms,
    message: boundedJsonPath("", "", warning.message, ""),
  };
}

function sourceFailure(error, catalogs) {
  if (error.warning) {
    return {
      ...warningDiagnostic(error.warning), code: "WARNING_LIMIT_EXCEEDED", warningCode: error.warning.type,
      message: boundedJsonPath("", "", error.message, ""),
    };
  }
  const diagnostic = {
    code: "INVALID_CATALOG", message: boundedJsonPath("", "", error.message, ""), source: error.source ?? catalogs,
  };
  for (const field of ["locale", "line", "column", "path"]) {
    if (error[field] != null) diagnostic[field] = error[field];
  }
  return diagnostic;
}

function compare(target, reference, { locale, referenceLocale, source, required, findings }) {
  let shared = 0;
  for (const [rawKey, inputs] of target) {
    const expected = reference.get(rawKey);
    if (!expected) {
      if (findings.room("info")) {
        const key = boundedDiagnosticValue(rawKey);
        findings.add("info", { code: "LOCALE_ONLY_KEY", locale, key, source,
          message: `${source}: key ${JSON.stringify(key)} in ${locale} has no entry in reference locale ${referenceLocale}.` });
      } else findings.skip("info", 1);
      continue;
    }
    ++shared;
    for (const name of inputs.all) {
      if (expected.all.has(name)) continue;
      if (findings.room("error")) {
        const key = boundedDiagnosticValue(rawKey);
        const input = boundedDiagnosticValue(name);
        findings.add("error", { code: "UNEXPECTED_INPUT", locale, key, input, source,
          message: `${source}: key ${JSON.stringify(key)} in ${locale} uses input ${JSON.stringify(input)} absent from the ${referenceLocale} entry.` });
      } else findings.skip("error", 1);
    }
  }

  // Count absences from the intersection. Once enough examples have been retained,
  // sparse regional overlays cost the number of keys they supply, not the size of the reference.
  let missing = reference.size - shared;
  const severity = required ? "error" : "info";
  if (missing && findings.room(severity)) {
    for (const rawKey of reference.keys()) {
      if (target.has(rawKey)) continue;
      const key = boundedDiagnosticValue(rawKey);
      findings.add(severity, { code: "MISSING_KEY", locale, key, source,
        message: `${source}: ${locale} has no local entry for reference key ${JSON.stringify(key)} from ${referenceLocale}.` });
      --missing;
      if (missing === 0 || !findings.room(severity)) break;
    }
  }
  findings.skip(severity, missing);
}

/** Compare parsed source catalogs without emitting modules or resolving fallback. */
export function lintDirectory({ catalogs, referenceLocale, requireComplete = [], limits, maximumDiscoveryEntries,
  maximumLintDiagnostics = defaultMaximumDiagnostics } = {}) {
  if (!Number.isSafeInteger(maximumLintDiagnostics) || maximumLintDiagnostics < 1) {
    const findings = collector(1);
    findings.add("error", { code: "INVALID_OPTION", source: catalogs, message: "maximumLintDiagnostics must be a positive safe integer." });
    return findings.report(null, [], false);
  }
  const findings = collector(maximumLintDiagnostics);
  if (typeof catalogs !== "string" || !Array.isArray(requireComplete)) {
    findings.add("error", { code: "INVALID_OPTION", source: catalogs,
      message: "Lint requires a catalog directory and an array of locales for requireComplete." });
    return findings.report(null, [], false);
  }
  let directory;
  const readLocales = new Set();
  try {
    directory = readCatalogDirectory({
      catalogs, limits, maximumDiscoveryEntries,
      onLocaleRead(tag) { readLocales.add(tag); },
      onWarning(warning) {
        if (findings.room("warning")) findings.add("warning", warningDiagnostic(warning));
        else findings.skip("warning", 1);
      },
    });
  } catch (error) {
    findings.add("error", sourceFailure(error, catalogs));
    return findings.report(null, [...readLocales].sort(), false);
  }
  const { aliases, entries, locales, sources } = directory;
  if (!locales.length) {
    findings.add("error", { code: "NO_CATALOGS", source: catalogs, message: `No locale catalogs found in ${catalogs}.` });
    return findings.report(null, locales);
  }

  const available = new Map(locales.map(tag => [tag.toLowerCase(), tag]));
  function resolveLocale(requested, option) {
    const spelling = typeof requested === "string" ? requested.toLowerCase() : "";
    const exact = available.get(spelling) ?? aliases.get(spelling);
    if (exact) return exact;
    try {
      const canonical = available.get(normalizeTag(requested).toLowerCase());
      if (canonical) return canonical;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
    const locale = boundedDiagnosticValue(String(requested));
    findings.add("error", { code: "UNKNOWN_LOCALE", locale, source: catalogs,
      message: `${catalogs}: locale ${JSON.stringify(locale)} specified for ${option} has no source catalog.` });
    return null;
  }

  let reference = null;
  if (referenceLocale != null) reference = resolveLocale(referenceLocale, "--reference");
  else if (locales.length === 1) reference = locales[0];
  else findings.add("error", { code: "REFERENCE_REQUIRED", source: catalogs,
    message: `${catalogs}: specify --reference with the source locale to compare multiple catalogs.` });
  const required = new Set();
  for (const requested of requireComplete) {
    const tag = resolveLocale(requested, "--require-complete");
    if (tag) required.add(tag);
  }
  if (reference) {
    for (const locale of locales) {
      if (locale === reference) continue;
      compare(entries[locale].inputs, entries[reference].inputs, {
        locale, referenceLocale: reference, source: sources.get(locale), required: required.has(locale), findings,
      });
    }
  }
  return findings.report(reference, locales);
}
