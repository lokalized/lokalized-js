import { operandsForPluralValue, unsupportedLocaleError } from "../src/internal/plural.js";
import { ordinalCategoryForOperands } from "lokalized:compiled-rules";
export { cardinalCategoryFor, ordinalCategoryForOperands } from "lokalized:compiled-rules";
export { operandsForPluralValue, operandsFromDecimalText, operandsFromNumber } from "../src/internal/plural.js";

export function ordinalityNameFor(value, locale) {
  return "ORDINALITY_" + ordinalCategoryForOperands(operandsForPluralValue(value), locale).toUpperCase();
}

const rangeRows = /* @__PURE__ */ new Map(COMPILED_RANGE_ROWS);
export function rangeCardinalityNameFor(start, end, locale) {
  const choices = rangeRows.get(locale);
  if (!choices) throw unsupportedLocaleError(locale);
  return choices[start + "_" + end] ?? end;
}
