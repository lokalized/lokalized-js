import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { lintDirectory } from "../compiler/lint.mjs";

function fixture(t, files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lokalized-lint-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, contents] of Object.entries(files))
    writeFileSync(join(dir, name), typeof contents === "string" ? contents : JSON.stringify(contents));
  return dir;
}

test("regional overlays may omit keys and inputs, add local messages, and choose different grammar", (t) => {
  const catalogs = fixture(t, {
    "en.json": {
      greeting: "Hello {{name}}", count: "{{n}} items", onlyInReference: "From the reference",
      escaped: "Literal text", conditional: "{{n}}",
    },
    "de.json": {
      greeting: "Hallo", count: { translation: "{{wort}}", placeholders: { wort: {
        value: "n", translations: { CARDINALITY_ONE: "Buch", CARDINALITY_OTHER: "Bücher" },
      } } },
      local: "{{locallyValid}}", escaped: String.raw`Wörtlich \{{keinEingabewert}}.`,
      conditional: { alternatives: [{ "n == 1": "eins" }] },
    },
  });
  const report = lintDirectory({ catalogs, referenceLocale: "EN" });
  assert.equal(report.ok, true);
  assert.equal(report.scanComplete, true);
  assert.equal(report.referenceLocale, "en");
  assert.deepEqual(report.locales, ["de", "en"]);
  assert.deepEqual(report.counts, { error: 0, warning: 0, info: 2 });
  assert.deepEqual(report.diagnostics.map(({ severity, code, key, locale, source }) => [severity, code, key, locale, source]), [
    ["info", "LOCALE_ONLY_KEY", "local", "de", join(catalogs, "de.json")],
    ["info", "MISSING_KEY", "onlyInReference", "de", join(catalogs, "de.json")],
  ]);
  const required = lintDirectory({ catalogs, referenceLocale: "en", requireComplete: ["DE"] });
  assert.equal(required.ok, false);
  assert.equal(required.scanComplete, true);
  assert.deepEqual(required.counts, { error: 1, warning: 0, info: 1 });
  assert.equal(required.diagnostics[0].key, "onlyInReference");
  assert.equal(required.diagnostics[0].severity, "error");
});

test("a nested fragment and a predicate report each new caller input once per key", (t) => {
  const catalogs = fixture(t, {
    en: { total: "Total {{formattedTotal}}", ["__proto__"]: "Hello {{name}}" },
    es: {
      total: { translation: "{{fragment}}", placeholders: {
        fragment: { translation: "{{formatedTotal}}", alternatives: [{ "qty == 0": "{{formatedTotal}}" }] },
      } },
      ["__proto__"]: "{{name}}",
    },
  });
  const report = lintDirectory({ catalogs, referenceLocale: "en" });
  assert.equal(report.ok, false);
  assert.equal(report.omittedDiagnostics, 0);
  assert.deepEqual(report.diagnostics.map(d => d.input).sort(), ["formatedTotal", "qty"]);
  for (const diagnostic of report.diagnostics) {
    assert.equal(diagnostic.code, "UNEXPECTED_INPUT");
    assert.equal(diagnostic.key, "total");
    assert.equal(diagnostic.locale, "es");
    assert.equal(diagnostic.severity, "error");
    assert.equal(diagnostic.source, join(catalogs, "es"));
    assert.ok(diagnostic.message.includes(diagnostic.input));
  }
});

test("translations can use a caller input from a readable reference key's soft fallback", (t) => {
  const key = "Visitors for {{name}}";
  const catalogs = fixture(t, {
    en: { [key]: { alternatives: [{ "n == 1": "Ready" }] } },
    fr: { [key]: "Visiteurs pour {{name}}" },
  });
  const report = lintDirectory({ catalogs, referenceLocale: "en", requireComplete: ["fr"] });
  assert.equal(report.ok, true);
  assert.deepEqual(report.diagnostics, []);
});

test("reference and completeness select a shipped tag or its source filename alias", (t) => {
  const catalogs = fixture(t, { "iw.json": { hello: "שלום" }, "en.json": { hello: "Hello", bye: "Goodbye" } });
  assert.equal(lintDirectory({ catalogs }).diagnostics[0].code, "REFERENCE_REQUIRED");
  assert.equal(lintDirectory({ catalogs, referenceLocale: "IW" }).referenceLocale, "he");
  assert.equal(lintDirectory({ catalogs, referenceLocale: "he" }).referenceLocale, "he");
  const required = lintDirectory({ catalogs, referenceLocale: "en", requireComplete: ["iW", "HE"] });
  assert.deepEqual(required.counts, { error: 1, info: 0, warning: 0 });
  assert.equal(required.diagnostics[0].locale, "he");
  const unknownRequired = lintDirectory({ catalogs, referenceLocale: "en", requireComplete: ["en-GB"] });
  assert.equal(unknownRequired.diagnostics[0].code, "UNKNOWN_LOCALE");
  assert.equal(unknownRequired.diagnostics[0].locale, "en-GB");
  assert.equal(lintDirectory({ catalogs, referenceLocale: "fr" }).ok, false);
  const canonical = fixture(t, { "he.json": { hello: "שלום" }, "en.json": { hello: "Hello", bye: "Goodbye" } });
  assert.equal(lintDirectory({ catalogs: canonical, referenceLocale: "IW" }).referenceLocale, "he");
  const canonicalRequired = lintDirectory({ catalogs: canonical, referenceLocale: "en", requireComplete: ["iW"] });
  assert.deepEqual(canonicalRequired.diagnostics.map(d => [d.code, d.locale, d.key]), [["MISSING_KEY", "he", "bye"]]);
  for (const tag of ["iw-IL", "not a tag"])
    assert.equal(lintDirectory({ catalogs: canonical, referenceLocale: tag }).diagnostics[0].code, "UNKNOWN_LOCALE");
  const single = fixture(t, { "en-GB.json": {} });
  assert.equal(lintDirectory({ catalogs: single }).referenceLocale, "en-GB");
  assert.equal(lintDirectory({ catalogs: single, referenceLocale: "en" }).diagnostics[0].code, "UNKNOWN_LOCALE");
  const empty = fixture(t, { README: "Ignored" });
  assert.equal(lintDirectory({ catalogs: empty }).diagnostics[0].code, "NO_CATALOGS");
});

test("CLDR diagnostics keep their source, missing forms and placeholder when the warning budget is zero", (t) => {
  const catalogs = fixture(t, { "en.json": { books: {
    translation: "{{label}}", placeholders: { label: { value: "n", translations: { CARDINALITY_OTHER: "books" } } },
  } } });
  const regular = lintDirectory({ catalogs });
  assert.equal(regular.ok, true);
  const warning = regular.diagnostics[0];
  assert.equal(warning.code, "INCOMPLETE_CARDINALITY_TRANSLATIONS");
  assert.equal(warning.severity, "warning");
  assert.equal(warning.locale, "en");
  assert.equal(warning.source, join(catalogs, "en.json"));
  assert.equal(warning.key, "books");
  assert.equal(warning.placeholder, "label");
  assert.deepEqual(warning.missingLanguageForms, ["CARDINALITY_ONE"]);
  const strict = lintDirectory({ catalogs, limits: { maximumWarnings: 0 } });
  assert.equal(strict.ok, false);
  assert.equal(strict.scanComplete, false);
  assert.deepEqual(strict.counts, { error: 1, warning: 0, info: 0 });
  const error = strict.diagnostics[0];
  assert.equal(error.warningCode, warning.code);
  assert.equal(error.code, "WARNING_LIMIT_EXCEEDED");
  for (const name of ["locale", "source", "key", "placeholder", "missingLanguageForms"])
    assert.deepEqual(error[name], warning[name]);
  assert.match(error.message, /0 warnings/);
});

test("an interrupted scan retains earlier warnings, completed locales and bounded counts", (t) => {
  const warning = { translation: "{{label}}", placeholders: {
    label: { value: "n", translations: { CARDINALITY_OTHER: "books" } },
  } };
  const catalogs = fixture(t, {
    "en.json": { books: warning },
    "fr.json": { arrivals: warning, invalid: 7 },
  });
  const options = { catalogs, referenceLocale: "en" };
  const report = lintDirectory(options);
  assert.equal(report.ok, false);
  assert.equal(report.scanComplete, false);
  assert.deepEqual(report.locales, ["en"]);
  assert.deepEqual(report.counts, { error: 1, warning: 2, info: 0 });
  assert.deepEqual(report.diagnostics.map(d => [d.code, d.locale, d.key]), [
    ["INVALID_CATALOG", "fr", undefined],
    ["INCOMPLETE_CARDINALITY_TRANSLATIONS", "en", "books"],
    ["INCOMPLETE_CARDINALITY_TRANSLATIONS", "fr", "arrivals"],
  ]);
  const capped = lintDirectory({ ...options, maximumLintDiagnostics: 1 });
  assert.deepEqual(capped.counts, report.counts);
  assert.equal(capped.omittedDiagnostics, 2);
  assert.equal(capped.diagnostics[0].code, "INVALID_CATALOG");

  writeFileSync(join(catalogs, "fr.json"), '{"broken": ]}');
  const syntax = lintDirectory(options);
  assert.equal(syntax.scanComplete, false);
  assert.deepEqual(syntax.counts, { error: 1, warning: 1, info: 0 });
});

test("syntax errors, invalid expressions and resource refusals reach JSON reports with their available locations", (t) => {
  const catalogs = fixture(t, { "fr.json": '{\n"broken": ]}' });
  const run = (options = {}) => JSON.parse(JSON.stringify(lintDirectory({ catalogs, ...options })));
  const malformed = run().diagnostics[0];
  assert.equal(malformed.code, "INVALID_CATALOG");
  assert.equal(malformed.locale, "fr");
  assert.equal(malformed.source, join(catalogs, "fr.json"));
  assert.equal(malformed.line, 2);
  assert.equal(malformed.column, 11);
  writeFileSync(join(catalogs, "fr.json"), '{"entry":{"alternatives":[{"n ==":"non"}]}}');
  const expression = run().diagnostics[0];
  assert.equal(expression.locale, "fr");
  assert.match(expression.message, /n ==/);
  const budget = run({ limits: { maximumInputBytes: 8 } });
  assert.equal(budget.ok, false);
  assert.equal(budget.diagnostics[0].severity, "error");
  assert.equal(budget.diagnostics[0].source, join(catalogs, "fr.json"));
  assert.match(budget.diagnostics[0].message, /maximum size of 8 bytes/);
});

test("sparse catalogs report exact totals while keeping late errors ahead of informational samples", (t) => {
  const reference = Object.fromEntries(Array.from({ length: 1050 }, (_, i) => [`message/${i}`, "OK"]));
  const catalogs = fixture(t, { en: reference, de: {}, fr: {}, es: { "message/0": "{{typo}}" } });
  const options = { catalogs, referenceLocale: "en" };
  const defaultReport = lintDirectory(options);
  assert.equal(defaultReport.diagnostics.length, 1000);
  assert.deepEqual(defaultReport.counts, { error: 1, warning: 0, info: 3149 });
  assert.equal(defaultReport.omittedDiagnostics, 2150);
  const small = lintDirectory({ ...options, maximumLintDiagnostics: 1 });
  assert.deepEqual(small.counts, defaultReport.counts);
  assert.equal(small.diagnostics[0].code, "UNEXPECTED_INPUT");
  assert.equal(small.omittedDiagnostics, 3149);
  const invalid = lintDirectory({ ...options, maximumLintDiagnostics: 0 });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.diagnostics[0].code, "INVALID_OPTION");
});

test("long catalog names compare by their complete spelling and have bounded diagnostics", (t) => {
  const prefix = "x".repeat(10000);
  const catalogs = fixture(t, { en: { [prefix + "a"]: "A" }, de: { [prefix + "b"]: "B" } });
  const { diagnostics } = lintDirectory({ catalogs, referenceLocale: "en" });
  assert.deepEqual(diagnostics.map(d => d.code), ["LOCALE_ONLY_KEY", "MISSING_KEY"]);
  assert.ok(diagnostics.every(d => d.key.length <= 256 && d.message.length < 1000));
});
