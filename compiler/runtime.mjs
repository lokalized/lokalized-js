import { render, interpolateFailureKey, renderSimpleTemplate, renderFlatCardinals } from "../src/internal/interpolate.js";
import { outputLimitExceeded } from "../src/internal/bidi.js";
import { invalidState } from "../src/internal/resolution-error.js";
export { nullishThrow } from "../src/internal/resolution-error.js";
import { evaluate } from "../src/internal/expression.js";
import { ordinalityNameFor, ordinalCategoryForOperands, rangeCardinalityNameFor } from "./fixed-plurals.mjs";

const rtlLocales = new Set(COMPILED_RTL_LOCALES);

function isolateValues(locale, { bidiIsolation = "rtl-locales" } = {}) {
  return bidiIsolation === "always" || (bidiIsolation === "rtl-locales" && rtlLocales.has(locale));
}

function placeholder([axis, source, choices]) {
  if (axis === null) {
    return {
      kind: "expression",
      translation: source,
      alternatives: choices.map(([compiled, translation]) => ({
        expression: compiled.expression, compiled, translation,
      })),
    };
  }
  const isRange = Array.isArray(source);
  return {
    kind: "language-form", axis, translations: new Map(choices),
    value: isRange ? null : source,
    range: isRange ? { start: source[0], end: source[1] } : null,
  };
}

function definition(wire) {
  const [translation, bindings, alternatives] = Array.isArray(wire) ? wire : [wire, [], []];
  return {
    translation,
    placeholders: new Map(bindings.map(([name, value]) => [name, placeholder(value)])),
    alternatives: alternatives.map(([compiled, child]) => ({
      compiled, expression: compiled.expression, definition: definition(child),
    })),
  };
}

export function prepare(entries) {
  if (!COMPILED_RICH) return new Map(entries);
  return new Map(entries.map(([key, value]) => [
    key, Array.isArray(value) && value.length === 3 ? definition(value) : value,
  ]));
}

function defaultPhoneticResolver() {
  throw invalidState("No phoneticResolver was configured. Provide one via loadStrings(locale, { phoneticResolver })");
}

export function translate(catalog, key, values, locale, options = {}) {
  const entry = catalog.get(key);
  if (entry == null) return null;
  if (typeof entry === "string") {
    if (entry.length > 256 * 1024) throw outputLimitExceeded(256 * 1024);
    return entry;
  }
  if (COMPILED_TEMPLATES && Array.isArray(entry))
    return renderSimpleTemplate(entry[0], values, key, isolateValues(locale, options));
  if (COMPILED_RICH) {
    const phoneticResolver = options.phoneticResolver ?? defaultPhoneticResolver;
    const renderDefinition = COMPILED_FLAT_CARDINALS ? renderFlatCardinals : render;
    return renderDefinition(entry, values, {
      key, evaluationLocale: locale, isolateValues: isolateValues(locale, options), phoneticResolver,
      evaluateExpression: COMPILED_EXPRESSIONS
        ? (alternative, bindings) => evaluate(alternative.compiled, bindings, locale, {
          phoneticResolver,
          ordinalCategoryResolver: COMPILED_ORDINALS ? ordinalCategoryForOperands : null,
        })
        : undefined,
      ordinalityNameFor: COMPILED_ORDINALS ? ordinalityNameFor : undefined,
      rangeCardinalityNameFor: COMPILED_RANGES ? rangeCardinalityNameFor : undefined,
    });
  }
}

export function failureKey(key, values, locale, options) {
  return interpolateFailureKey(key, values, isolateValues(locale, options));
}
