// CLDR 48's cardinal and ordinal rules use finite lists and ranges of nonnegative
// integers. Validate the grammar before generating any code from a pinned row.
function relation(source, operands) {
  const match = /^([nivwftec])(?:\s*%\s*([1-9]\d*))?\s*(!=|=)\s*(\d+(?:\.\.\d+)?(?:\s*,\s*\d+(?:\.\.\d+)?)*)$/.exec(source.trim());
  if (!match) throw new Error(`Unsupported pinned CLDR plural relation: ${source}`);

  const [, operand, modulus, operator, list] = match;
  operands.add(operand);
  // Only the n operand may have a fractional part. An integer modulus preserves
  // that part, so a fractional n cannot belong to any of these integer ranges.
  const variable = operand === "n" ? "i" : operand;
  const value = modulus ? `(${variable} % ${BigInt(modulus)}n)` : variable;
  const tests = list.split(",").map((item) => {
    const [low, high] = item.trim().split("..").map(BigInt);
    return high === undefined || high === low
      ? `${value} === ${low}n`
      : `(${value} >= ${low}n && ${value} <= ${high}n)`;
  });
  const integerMatch = `(${tests.join(" || ")})`;
  const matches = operand === "n" ? `(o.t === "0" && ${integerMatch})` : integerMatch;
  return operator === "!=" ? `!${matches}` : matches;
}

function ruleFunction(group) {
  const operands = new Set();
  const body = [];
  for (const [name, condition] of group) {
    if (!condition) {
      body.push(`return ${JSON.stringify(name)};`);
      break;
    }
    const predicate = condition.split(/\s+or\s+/).map((term) =>
      term.split(/\s+and\s+/).map((source) => relation(source, operands)).join(" && ")).join(" || ");
    body.push(`if (${predicate}) return ${JSON.stringify(name)};`);
  }
  if (operands.delete("n")) operands.add("i");
  const declarations = Array.from(operands, (name) => `const ${name} = BigInt(o.${name});`);
  return `(o) => { ${declarations.join(" ")} ${body.join(" ")} }`;
}

function categoryExport(name, { groups, assignments }) {
  const table = name + "Rules";
  const locales = name + "Locales";
  return [
    `const ${table} = [${groups.map(ruleFunction).join(", ")}];`,
    `const ${locales} = /* @__PURE__ */ new Map(${JSON.stringify(assignments)});`,
    `export function ${name}(operands, locale) {`,
    `  const classify = ${table}[${locales}.get(locale)];`,
    "  if (!classify) throw unsupportedLocaleError(locale);",
    "  return classify(operands);",
    "}",
  ].join("\n");
}

export function pluralFunctions(cardinal, ordinal) {
  return [
    'import { unsupportedLocaleError } from "../src/internal/plural.js";',
    categoryExport("cardinalCategoryFor", cardinal),
    categoryExport("ordinalCategoryForOperands", ordinal),
  ].join("\n");
}
