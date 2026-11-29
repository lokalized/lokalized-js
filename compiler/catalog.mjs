import { supportedOrdinalitiesForLocale } from "../src/data/ordinal.js";
import { LoadingSession, parseCatalogSource } from "../src/internal/catalog.js";
import { compile } from "../src/internal/expression.js";
import { placeholderNamesInLeniently } from "../src/internal/interpolate.js";
import { TokenType } from "../src/internal/expression-tokenizer.js";
import { incompleteLanguageFormReporter } from "../src/internal/parse-warnings.js";
import { inputsForDefinition } from "./inputs.mjs";

/** Share the normal source, node and warning budgets across a directory of catalogs. */
export function createCatalogCompilationSession(limits) {
  return new LoadingSession(limits);
}

// A numeric operand can be compared with an ordinal category supplied by the
// caller. Only equality comparisons permit that conversion.
function mayCompareBoundOrdinal({ token, left, right }) {
  if (token.type === TokenType.AND || token.type === TokenType.OR)
    return mayCompareBoundOrdinal(left) || mayCompareBoundOrdinal(right);
  if (token.type !== TokenType.EQUAL_TO && token.type !== TokenType.NOT_EQUAL_TO) return false;
  const lhs = left.token.type;
  const rhs = right.token.type;
  return (lhs === TokenType.VARIABLE && (rhs === TokenType.NUMBER || rhs === TokenType.VARIABLE)) ||
    (lhs === TokenType.NUMBER && rhs === TokenType.VARIABLE);
}

// The first matching alternative selects its child, even when the child cannot
// supply any translation. Every selectable node needs a default to cover this key.
function alwaysSuppliesKey(node) {
  return node.translation !== null && node.alternatives.every(({ definition }) => alwaysSuppliesKey(definition));
}

// Keep observations with the message that needs them. A projected fallback
// must carry neither a hidden message's helpers nor its shared predicates.
function analyzeEntries(entries, metadata) {
  const features = {
    templates: false, rich: false, languageForms: false, expressions: false,
    cardinality: false, ordinality: false, ranges: false, complexBindings: false, nestedExpansions: false,
  };
  const predicateUses = new Map();
  for (const [key] of entries) {
    const usage = metadata.get(key);
    if (!usage) continue;
    Object.assign(features, usage.features);
    for (const compiled of usage.predicates) predicateUses.set(compiled, (predicateUses.get(compiled) ?? 0) + 1);
  }
  return { entries, features, predicateUses };
}

export function projectCatalog(catalog, coveredKeys) {
  if (!coveredKeys.size) return catalog;
  const remaining = catalog.entries.filter(([key]) => !coveredKeys.has(key));
  if (!remaining.length) return null;
  return remaining.length === catalog.entries.length ? catalog : analyzeEntries(remaining, catalog.metadata);
}

// A named bundle keeps each locale, including locales with zero selected keys.
// Recompute runtime features and predicate counts before planning fallback donors.
export function selectCatalog(catalog, selectedKeys) {
  const entries = catalog.entries.filter(([key]) => selectedKeys.has(key));
  if (entries.length === catalog.entries.length) return catalog;
  const unconditionalKeys = new Set(entries.map(([key]) => key).filter((key) => catalog.unconditionalKeys.has(key)));
  return { ...catalog, ...analyzeEntries(entries, catalog.metadata), unconditionalKeys };
}

/**
 * Compile an ordinary strings file for a known supplying locale. Entries stay in
 * declaration order. User-defined keys are carried in pairs so even "__proto__"
 * has the same meaning in a generated module as it had in the source JSON.
 */
export function compileCatalog(input, { locale, source, session = createCatalogCompilationSession(), onWarning }) {
  const warnings = [];
  const predicates = new Map();
  const metadata = new Map();
  let features = {};
  let usedPredicates = [];

  const definitions = parseCatalogSource(input, {
    locale, source, session,
    // Validate at the declaration site: the parser supplies the filename, root
    // key, placeholder and offending expression if compilation fails.
    validateExpression(expression) {
      if (!predicates.has(expression)) predicates.set(expression, compile(expression));
    },
    onRootParsed: incompleteLanguageFormReporter({
      locale, source,
      supportedOrdinalityNamesFor: (tag) => supportedOrdinalitiesForLocale(tag).map((form) => form.name),
      emit(warning) {
        try {
          session.warn(warning);
        } catch (cause) {
          const error = new Error(`${cause.message}\n${warning.message}`, { cause });
          error.warning = warning;
          throw error;
        }
        warnings.push(warning);
        onWarning?.(warning);
      },
    }),
  });

  function template(text, generated = false, simpleRoot = false) {
    const syntax = text !== null && (text.includes("{{") || text.includes("}}") || text.includes("\\"));
    if (syntax) features.templates = true;
    // A generated literal in the specialized renderer must fit one interpolation's output limit.
    if (generated && text !== null && (syntax || text.length > 256 * 1024)) features.nestedExpansions = true;
    // Root literals remain plain strings. A singleton tuple marks a simple
    // template, so even a mixed catalog can return literals without scanning.
    return syntax && simpleRoot ? [text] : text;
  }

  function predicate(expression) {
    const compiled = predicates.get(expression);
    features.expressions = true;
    // An expression can compare a runtime cardinality binding with a number,
    // even if its authored text contains no CARDINALITY_* literal.
    features.cardinality = true;
    if (compiled.usesOrdinality || mayCompareBoundOrdinal(compiled.root)) features.ordinality = true;
    usedPredicates.push(compiled);
    return compiled;
  }

  function placeholder(binding) {
    if (binding.kind === "expression") {
      features.complexBindings = true;
      return [
        null,
        template(binding.translation, true),
        binding.alternatives.map((item) => [predicate(item.expression), template(item.translation, true)]),
      ];
    }

    features.languageForms = true;
    if (binding.axis !== "cardinality" || binding.range !== null) features.complexBindings = true;
    if (binding.axis === "cardinality") features.cardinality = true;
    if (binding.axis === "ordinality") features.ordinality = true;
    if (binding.range !== null) features.ranges = true;

    return [
      binding.axis,
      binding.range === null ? binding.value : [binding.range.start, binding.range.end],
      Array.from(binding.translations, ([name, text]) => [name, template(text, true)]),
    ];
  }

  function definition(node, isRoot = false) {
    if (node.placeholders.size === 0 && node.alternatives.length === 0)
      return template(node.translation, false, isRoot);

    features.rich = true;
    return [
      template(node.translation),
      Array.from(node.placeholders, ([name, binding]) => [name, placeholder(binding)]),
      node.alternatives.map((item) => [predicate(item.expression), definition(item.definition)]),
    ];
  }

  // Commentary is authoring metadata. The renderer only observes translation,
  // placeholders and ordered alternatives.
  const entries = [];
  const inputs = new Map();
  const unconditionalKeys = new Set();
  for (const [key, node] of definitions) {
    const wire = definition(node, true);
    entries.push([key, wire]);
    const contract = inputsForDefinition(node, predicates);
    // Soft lookups can interpolate the readable key when a translation is unavailable.
    if (key.includes("{{"))
      for (const name of placeholderNamesInLeniently(key)) contract.all.add(name);
    inputs.set(key, contract);
    if (Array.isArray(wire)) {
      metadata.set(key, { features, predicates: usedPredicates });
      features = {};
      usedPredicates = [];
    }
    if (alwaysSuppliesKey(node)) unconditionalKeys.add(key);
  }
  return { ...analyzeEntries(entries, metadata), warnings, unconditionalKeys, metadata, inputs };
}

/** Emit shared expression trees once per catalog alongside its factory. */
export function catalogModuleSource({ entries, predicateUses }) {
  const aliases = new Map();
  const declarations = [];
  for (const [compiled, uses] of predicateUses) {
    if (uses < 2) continue;
    const name = "p" + aliases.size;
    aliases.set(compiled, name);
    declarations.push(`${name}=${JSON.stringify(compiled)}`);
  }
  if (!aliases.size) return `export default () => ${JSON.stringify(entries)};\n`;

  function source(value) {
    if (Array.isArray(value)) return "[" + value.map(source).join(",") + "]";
    return aliases.get(value) ?? JSON.stringify(value);
  }
  return `export default () => {const ${declarations.join(",")};return ${source(entries)};};\n`;
}
