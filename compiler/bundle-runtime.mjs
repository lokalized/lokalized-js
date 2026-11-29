import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { pluralFunctions } from "./plural-functions.mjs";
import { decode as cardinals } from "../src/data/cardinal.js";
import { decode as ordinals } from "../src/data/ordinal-rules.js";
import { cardinalRangeData } from "../src/data/ranges.js";
import { localeUsesRightToLeftScript } from "../src/internal/bidi.js";
import { createRuleTable, PLURAL_DATA_RUNTIME } from "../src/internal/plural.js";

const compilerDirectory = dirname(fileURLToPath(import.meta.url));
const counts = ["ZERO", "ONE", "TWO", "FEW", "MANY", "OTHER"].map((category) => "CARDINALITY_" + category);
const notice = "/*! Contains data derived from Unicode CLDR. Copyright (c) 1991-2025 Unicode, Inc. All rights reserved. SPDX-License-Identifier: Unicode-3.0. https://www.unicode.org/copyright.html */";

function selectedRules(locales, source, fallback) {
  const table = createRuleTable(source);
  const indexByGroup = new Map();
  const groups = [];
  const assignments = [];
  for (const locale of locales) {
    let index = table.indexForLocale(locale);
    if (index < 0 && fallback?.has(locale)) index = table.indexForLocale("und");
    if (index < 0) continue;
    if (!indexByGroup.has(index)) {
      indexByGroup.set(index, groups.length);
      groups.push(source[index].rules.map(({ count, condition }) => [count, condition]));
    }
    assignments.push([locale, indexByGroup.get(index)]);
  }
  return { groups, assignments };
}

function selectedRanges(locales) {
  const classify = cardinalRangeData[PLURAL_DATA_RUNTIME].rangeCardinalityNameFor;
  return locales.map((locale) => {
    const changes = {};
    for (const start of counts) {
      for (const end of counts) {
        const selected = classify(start, end, locale);
        if (selected !== end) changes[start + "_" + end] = selected;
      }
    }
    return [locale, changes];
  });
}

/** Bundle browser helpers for the statically known translation donors and catalog features. */
export async function bundleRuntime({
  locales = [], features, cardinalLocales = locales, ordinalLocales = locales, rangeLocales = locales,
  rtlLocales = locales.filter(localeUsesRightToLeftScript),
}) {
  const empty = { groups: [], assignments: [] };
  // Ordinal fallback and range validation both use the cardinal data inventory.
  const numericLocales = [...new Set([...cardinalLocales, ...ordinalLocales, ...rangeLocales])].sort();
  const cardinal = features.cardinality || features.ordinality || features.ranges
    ? selectedRules(numericLocales, cardinals()) : empty;
  const supported = new Set(cardinal.assignments.map(([locale]) => locale));
  const ordinal = features.ordinality ? selectedRules(ordinalLocales, ordinals(), supported) : empty;
  const values = {
    COMPILED_RICH: !!features.rich,
    COMPILED_FLAT_CARDINALS: features.complexBindings === false && features.nestedExpansions === false,
    COMPILED_EXPRESSIONS: !!features.expressions,
    COMPILED_TEMPLATES: !!features.templates,
    COMPILED_ORDINALS: !!features.ordinality,
    COMPILED_RANGES: !!features.ranges,
    COMPILED_RANGE_ROWS: features.ranges ? selectedRanges(rangeLocales.filter((tag) => supported.has(tag))) : [],
    COMPILED_RTL_LOCALES: rtlLocales,
  };
  const { outputFiles } = await build({
    entryPoints: [resolve(compilerDirectory, "runtime.mjs")],
    format: "esm", platform: "browser", bundle: true, minify: true, write: false,
    target: ["safari16.4", "chrome111", "firefox111"],
    // Inline notices preserve attribution without esbuild's install-path-dependent
    // end-of-file package headings. The complete notices ship alongside the runtime.
    legalComments: "inline", banner: { js: notice },
    define: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, JSON.stringify(value)])),
    plugins: [{
      name: "compiled-donor-plurals",
      setup(builder) {
        builder.onResolve({ filter: /^lokalized:compiled-rules$/ }, () => ({
          path: "rules", namespace: "compiled-plurals",
        }));
        builder.onLoad({ filter: /.*/, namespace: "compiled-plurals" }, () => ({
          contents: pluralFunctions(cardinal, ordinal), resolveDir: compilerDirectory,
        }));
        builder.onResolve({ filter: /^\.\/plural\.js$/ }, ({ importer }) => {
          if (importer === resolve(compilerDirectory, "../src/internal/interpolate.js") ||
              importer === resolve(compilerDirectory, "../src/internal/expression.js"))
            return { path: resolve(compilerDirectory, "fixed-plurals.mjs") };
        });
      },
    }],
  });
  return outputFiles[0].text;
}
