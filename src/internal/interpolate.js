// @ts-check

/**
 * Internal: `{{placeholder}}` scanning/substitution and language-form selection.
 *
 * Port of `StringInterpolator` plus the generated-placeholder resolution loop of
 * `DefaultStrings.getInternal`/`interpolateTemplate` from lokalized-java 3.0.0.
 *
 * Scope (see MODULE-CONTRACTS.md):
 * - whole-message and generated-fragment `alternatives`, selected first-match by compiled
 *   expressions supplied through the render context;
 * - language-form selection on all ten axes: `CARDINALITY_*` and `ORDINALITY_*` computed under the
 *   SUPPLYING locale, the nominal axes by exact tagged value;
 * - substitution of caller-supplied values, including the backslash escape forms;
 * - bidi isolation of caller-supplied values, decided by the caller and applied here because this is
 *   the only place that knows which substitutions came from the caller and which from the catalog.
 *
 * TWO SERVICES ARRIVE THROUGH THE CONTEXT rather than by import, and for the same reason in both
 * cases: this module sits in the ROOT graph, whose module count and source bytes `npm run
 * scenario:0a` and `npm run subpath:graphs` both ratchet. (This sentence used to name the count. It
 * said 19; the graph passed 30 five milestones ago and nothing re-read it.)
 * `evaluateExpression` keeps the expression evaluator's own edges out of here, and
 * `ordinalityNameFor`/`rangeCardinalityNameFor` keep the OPTIONAL `lokalized/data/ordinal` and
 * `lokalized/data/ranges` tables out of the root entirely — `createStrings` detects catalog use of
 * either eagerly and refuses construction when the consumer did not supply them, so a missing table
 * is a construction-time error and never a late lookup surprise.
 *
 * THREE RUNTIME BUDGETS are enforced here, at the fixed defaults plan 4.6 gives v1 (there is no way
 * to change them; `createStrings` refuses a `runtimeLimits` option outright). They are three
 * different numbers measuring three different things, and the corpus distinguishes all three:
 *
 * - `maximumGeneratedPlaceholderDepth` bounds the RECURSION;
 * - `maximumInterpolatedOutputCharacters` bounds ONE interpolation's output — every append is
 *   checked, isolate marks included, and each nesting level is measured against it separately;
 * - `maximumGeneratedExpansionCharacters` bounds the CUMULATIVE size of every generated expansion
 *   in one render, charged once per distinct placeholder and only below the top level.
 *
 * A port enforcing only the first two proceeds on
 * `generated-placeholders.limits.cumulative-expansion-exceeds-character-budget`, whose six chains
 * total 1,572,858 characters while no single expansion reaches 131,073.
 */

import { isReadonlyMap } from "./readonly-map.js";
import { isolate, outputLimitExceeded } from "./bidi.js";
import { LANGUAGE_FORM_NAMES } from "./catalog.js";
// The ERROR CLASS only, from the tokenizer that declares it — not the evaluator, whose edges stay
// out of here by the rule above. `expression-tokenizer.js` is already in both measured graphs
// (`expression.js` re-exports this class and `core/index.js` imports the evaluator), so this edge
// adds no module, measured with `npm run scenario:0a` before and after the edge was added.
// `contextualizePlaceholderFailure` needs it to reproduce `DefaultStrings.java:1270-1281`, which
// preserves the failing exception's TYPE rather than flattening every cause into one class.
import { ExpressionEvaluationError, expressionEvaluationError } from "./expression-tokenizer.js";
import { cardinalCategoryFor, operandsFromDecimalText, operandsFromNumber } from "./plural.js";
import { ResolutionError, invalidArgument, invalidState } from "./resolution-error.js";

const PLACEHOLDER_START = "{{";
const PLACEHOLDER_END = "}}";
const ESCAPE_CHARACTER = "\\";

/** `LocalizedStringUtils.localizedStringIdentifierPattern()`. */
const IDENTIFIER_PATTERN = /^[\p{L}_][\p{L}\p{N}\p{M}_-]*$/u;

/** `TranslationRuntimeLimits.DEFAULT_MAXIMUM_GENERATED_PLACEHOLDER_DEPTH`. */
const DEFAULT_MAXIMUM_GENERATED_PLACEHOLDER_DEPTH = 32;

/**
 * `TranslationRuntimeLimits.DEFAULT_MAXIMUM_INTERPOLATED_OUTPUT_CHARACTERS`.
 *
 * Java bounds a phonetic TERM with this same limit rather than a limit of its own — see
 * `DefaultStrings.java:1163`, where `CharSequenceUtils.toString` is handed
 * `getRuntimeLimits().getMaximumInterpolatedOutputCharacters()`.
 */
const DEFAULT_MAXIMUM_INTERPOLATED_OUTPUT_CHARACTERS = 256 * 1024;

/** `TranslationRuntimeLimits.DEFAULT_MAXIMUM_GENERATED_EXPANSION_CHARACTERS`. */
const DEFAULT_MAXIMUM_GENERATED_EXPANSION_CHARACTERS = 1024 * 1024;

/**
 * `DefaultStrings.GeneratedExpansionBudget` — the cumulative cost of one render's expansions.
 *
 * Constructed in `render`, which is what makes it per-CANDIDATE for free: a walk that fails over
 * `fr` and then succeeds over `en` gives `en` a fresh budget, because the failed candidate's render
 * call has already returned. `expansion.fallback.fr-under-any-failure-reaches-en-on-a-fresh-budget`
 * is the case that sees a budget hoisted onto the instance or onto a per-`getResult` closure.
 */
class GeneratedExpansionBudget {
  /** @param {number} maximumCharacters */
  constructor(maximumCharacters) {
    /** @type {number} */
    this.maximumCharacters = maximumCharacters;
    /** @type {number} */
    this.consumedCharacters = 0;
  }

  /**
   * @param {number} characters
   * @param {string} key
   * @returns {void}
   */
  consume(characters, key) {
    this.consumedCharacters += characters;

    if (this.consumedCharacters > this.maximumCharacters)
      throw invalidState(
        `Generated placeholder expansion for key '${key}' exceeds the cumulative limit of ` +
          `${this.maximumCharacters} characters`,
      );
  }
}

/**
 * @typedef {import("./catalog.js").Definition} Definition
 * @typedef {import("./catalog.js").PlaceholderDefinition} PlaceholderDefinition
 * @typedef {Readonly<Record<string, unknown>> | ReadonlyMap<string, unknown> | null | undefined} Placeholders
 */

/**
 * One placeholder definition together with the JSON path of the node that declared it.
 *
 * `LocalizedString.PlaceholderBinding`. The path is diagnostic only — it is what
 * `contextualizePlaceholderFailure` reports as "declared at" — but it must follow the SELECTED path,
 * so a definition inherited from the root reports the root even when the failure happens three
 * alternatives deep.
 *
 * @typedef {object} PlaceholderBinding
 * @property {PlaceholderDefinition} definition
 * @property {string} declaringPath
 */

/** The empty inherited binding table a root definition starts from. */
const NO_BINDINGS = /** @type {ReadonlyMap<string, PlaceholderBinding>} */ (new Map());

/**
 * @typedef {object} RenderContext
 * @property {string} key the translation key, used for diagnostics
 * @property {string} evaluationLocale the SUPPLYING locale — the catalog the entry came from
 * @property {number} [maximumGeneratedPlaceholderDepth]
 * @property {(alternative: object, values: Placeholders) => boolean} [evaluateExpression]
 *   evaluates the alternative's EAGERLY COMPILED expression against RAW caller input. The raw bag is
 *   passed, not the renderer's lookup function, because an absent binding and an explicit `null` are
 *   different authoring mistakes and a lookup collapses them
 * @property {(value: unknown, locale: string) => string} [ordinalityNameFor]
 *   `lokalized/data/ordinal`'s classifier, as a language-form NAME (`"ORDINALITY_TWO"`)
 * @property {(startName: string, endName: string, locale: string) => string} [rangeCardinalityNameFor]
 *   `lokalized/data/ranges`'s classifier, over and returning language-form NAMEs
 * @property {(term: string, locale: string) => unknown} [phoneticResolver]
 *   the caller's `PhoneticResolver`, handed the EVALUATION locale. Absent here means the renderer
 *   was driven directly: `createStrings` always installs one, defaulting to the throwing resolver
 *   that reproduces `DefaultStrings.DEFAULT_PHONETIC_RESOLVER`
 * @property {number} [maximumInterpolatedOutputCharacters]
 *   `TranslationRuntimeLimits.maximumInterpolatedOutputCharacters`, which is also what bounds one
 *   phonetic TERM before it reaches the resolver
 * @property {number} [maximumGeneratedExpansionCharacters]
 *   `TranslationRuntimeLimits.maximumGeneratedExpansionCharacters` — the CUMULATIVE budget across
 *   every generated expansion of one render, which is a different number from the per-output cap
 *   above and is charged in addition to it
 * @property {boolean} [isolateValues] wrap caller-supplied values in FSI…PDI. ALREADY DECIDED by the
 *   caller, because the decision needs the isolation MODE and the evaluation locale together and
 *   only `createStrings` holds the mode; passing the answer rather than the inputs also keeps the
 *   renderer from having to know that a returned failure key uses a different locale than a
 *   translation does
 */

/**
 * Determines whether a string is a legal Lokalized placeholder/expression identifier.
 *
 * @param {string} value
 * @returns {boolean}
 */
export function isValidIdentifier(value) {
  return IDENTIFIER_PATTERN.test(value);
}

/**
 * @param {string} text
 * @param {number} index
 * @param {string} prefix
 * @returns {boolean}
 */
function startsWith(text, index, prefix) {
  return index >= 0 && text.startsWith(prefix, index);
}

/**
 * A caller-supplied value marked for bidi isolation — `BidiUtils.BoundedIsolatedValue`.
 *
 * A WRAPPER rather than an eagerly isolated string, and Java's reason is the one that matters here
 * too: the interpolation context holds caller values and translation-owned generated expansions
 * side by side, and only the caller's get isolated. Deciding at the point the context is BUILT and
 * carrying the decision on the value keeps `interpolate` from having to guess which is which, which
 * is exactly the guess `bidi-isolation.generated.file-defined-value-not-isolated` catches.
 *
 * Isolation happens after conversion, not before: Java's `render` calls `String.valueOf` and hands
 * the result to `isolate`, so a tagged language form is isolated as `FEMININE`, not as its record.
 *
 * MEMOIZED, like Java's — and MEASURED to be an optimization only, which is worth writing down
 * because it reads like a behavioral rule. One wrapper is built per placeholder NAME, so a template
 * naming the same value twice isolates once and then re-checks the memoized length against what is
 * left of the budget. Isolating afresh instead would check the raw length against the same
 * remainder and then overrun in the append loop, throwing the identical diagnostic: deleting the
 * memo changes NO row of the corpus and no outcome of the four bounded shapes in
 * `test/runtime-budgets.test.js` (ablated, both). It is kept because it is Java's shape and because
 * re-isolating a large value per occurrence is exactly the repeated work the limit exists to
 * bound — not because any answer depends on it.
 */
class IsolatedValue {
  /**
   * @param {unknown} value
   * @param {number} maximumOutputCharacters the whole budget, which the diagnostic names
   */
  constructor(value, maximumOutputCharacters) {
    if (maximumOutputCharacters <= 0)
      throw new RangeError("maximumOutputCharacters must be positive");

    /** @type {unknown} */
    this.value = value;
    /** @type {number} */
    this.maximumOutputCharacters = maximumOutputCharacters;
    /** @type {string | null} */
    this.rendered = null;
  }

  /**
   * `BidiUtils.BoundedIsolatedValue.render`.
   *
   * @param {number} maximumCharacters what remains of the budget, or -1 for no limit
   * @returns {string}
   */
  render(maximumCharacters) {
    if (this.rendered !== null) {
      if (maximumCharacters >= 0 && this.rendered.length > maximumCharacters)
        throw outputLimitExceeded(this.maximumOutputCharacters);

      return this.rendered;
    }

    this.rendered = isolate(
      stringifyValue(this.value),
      maximumCharacters,
      this.maximumOutputCharacters,
    );
    return this.rendered;
  }
}

/**
 * Marks a caller-supplied value for isolation, leaving `null`/`undefined` alone.
 *
 * The null guard is Java's `value != null` at DefaultStrings.java:1367 and it is load-bearing: an
 * unbound name must stay unbound so the strict interpolator can report it, and wrapping it would
 * make `{{value}}` with an explicit `null` interpolate to a pair of isolate marks instead of
 * failing.
 *
 * @param {unknown} value
 * @param {boolean} isolateValues
 * @param {number} maximumOutputCharacters
 * @returns {unknown}
 */
function markForIsolation(value, isolateValues, maximumOutputCharacters) {
  if (!isolateValues || value === null || value === undefined) return value;
  return new IsolatedValue(value, maximumOutputCharacters);
}

/**
 * Faithful port of `StringInterpolator.interpolate`.
 *
 * Every append goes through one of the two checked appenders, and the two are NOT the same test.
 * Java appends a single character only when the buffer is strictly below the limit
 * (`length >= maximum` refuses), and a run of `n` only when `n <= maximum - length` — so a run of
 * length 0 is always allowed, even at the limit. Both are reproduced literally, because a message
 * landing exactly on the limit passes and one character past it fails, and
 * `runtime-limits.interpolated-output.default.*` pins that pair from both sides.
 *
 * `maximumOutputCharacters` of 0 means NO LIMIT, which is Java's convention here and not a limit of
 * zero: `placeholderNamesIn` scans with 0 precisely so a name scan can never overrun.
 *
 * @param {string} text
 * @param {(name: string) => unknown} lookup returns `undefined`/`null` when a name is unbound
 * @param {boolean} strict
 * @param {number} [maximumOutputCharacters] 0 for no limit
 * @returns {{ value: string, unresolved: string[] }}
 */
function interpolate(text, lookup, strict, maximumOutputCharacters = 0) {
  let out = "";
  /** @type {string[]} */
  const unresolved = [];
  /** @type {Set<string>} */
  const unresolvedNames = new Set();
  let index = 0;

  /** `StringInterpolator.appendChecked(StringBuilder, char, int)`. */
  const appendCharacter = (/** @type {string} */ character) => {
    if (maximumOutputCharacters > 0 && out.length >= maximumOutputCharacters)
      throw outputLimitExceeded(maximumOutputCharacters);

    out += character;
  };

  /** `StringInterpolator.appendChecked(StringBuilder, CharSequence, int, int, int)`. */
  const appendSequence = (/** @type {string} */ value) => {
    if (maximumOutputCharacters > 0 && value.length > maximumOutputCharacters - out.length)
      throw outputLimitExceeded(maximumOutputCharacters);

    out += value;
  };

  while (index < text.length) {
    if (text.charAt(index) === ESCAPE_CHARACTER) {
      if (startsWith(text, index + 1, ESCAPE_CHARACTER)) {
        appendCharacter(ESCAPE_CHARACTER);
        index += 2;
        continue;
      }

      if (startsWith(text, index + 1, PLACEHOLDER_START)) {
        const escapedStart = index + 1;
        const escapedEnd = text.indexOf(PLACEHOLDER_END, escapedStart + PLACEHOLDER_START.length);

        if (escapedEnd < 0) {
          appendSequence(text.slice(escapedStart));
          break;
        }

        appendSequence(text.slice(escapedStart, escapedEnd + PLACEHOLDER_END.length));
        index = escapedEnd + PLACEHOLDER_END.length;
        continue;
      }

      if (startsWith(text, index + 1, PLACEHOLDER_END)) {
        appendSequence(PLACEHOLDER_END);
        index += 1 + PLACEHOLDER_END.length;
        continue;
      }

      appendCharacter(ESCAPE_CHARACTER);
      ++index;
      continue;
    }

    if (startsWith(text, index, PLACEHOLDER_END)) {
      if (strict)
        throw invalidArgument(
          `Unexpected placeholder closing delimiter '${PLACEHOLDER_END}' at index ${index}`,
        );

      appendSequence(PLACEHOLDER_END);
      index += PLACEHOLDER_END.length;
      continue;
    }

    if (!startsWith(text, index, PLACEHOLDER_START)) {
      appendCharacter(text.charAt(index));
      ++index;
      continue;
    }

    const placeholderStart = index;
    const placeholderEnd = text.indexOf(
      PLACEHOLDER_END,
      placeholderStart + PLACEHOLDER_START.length,
    );

    if (placeholderEnd < 0) {
      if (strict) throw invalidArgument(`Unclosed placeholder starting at index ${placeholderStart}`);

      appendSequence(text.slice(placeholderStart));
      break;
    }

    const name = text.slice(placeholderStart + PLACEHOLDER_START.length, placeholderEnd);

    if (!isValidIdentifier(name)) {
      if (strict)
        throw invalidArgument(
          `Malformed placeholder '${PLACEHOLDER_START}${name}${PLACEHOLDER_END}'. Placeholder names ` +
            "must start with a Unicode letter or underscore and contain only Unicode letters, " +
            "Unicode numbers, Unicode combining marks, underscores, or hyphens",
        );

      appendSequence(text.slice(placeholderStart, placeholderEnd + PLACEHOLDER_END.length));
      index = placeholderEnd + PLACEHOLDER_END.length;
      continue;
    }

    const value = lookup(name);

    if (value === null || value === undefined) {
      if (!unresolvedNames.has(name)) {
        unresolvedNames.add(name);
        unresolved.push(name);
      }
      // THREE checked appends, not one concatenation: Java charges the delimiters and the name
      // separately, so a name that overruns is reported after the opening delimiter is already in.
      appendSequence(PLACEHOLDER_START);
      appendSequence(name);
      appendSequence(PLACEHOLDER_END);
    } else if (value instanceof IsolatedValue) {
      // `StringInterpolator.BoundedReplacementValue`: the wrapper is told what is LEFT of the
      // budget so it can refuse before materializing, and the result is charged again on the way
      // in. 0 means no limit here, and -1 means no limit there.
      appendSequence(
        value.render(
          maximumOutputCharacters === 0 ? -1 : maximumOutputCharacters - out.length,
        ),
      );
    } else {
      appendSequence(stringifyValue(value));
    }

    index = placeholderEnd + PLACEHOLDER_END.length;
  }

  return { value: out, unresolved };
}

/**
 * The placeholder names referenced by a template, in first-appearance order.
 *
 * Strict: throws on an unclosed placeholder, a stray closing delimiter, or a malformed name, which
 * is exactly what `LocalizedStringLoader.validatePlaceholderReferences` relies on.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function placeholderNamesIn(text) {
  return interpolate(text, () => undefined, true).unresolved;
}

/**
 * Caller inputs read by readable-key fallback, in first-appearance order.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function placeholderNamesInLeniently(text) {
  return interpolate(text, () => undefined, false).unresolved;
}

/**
 * `DefaultStrings.interpolateFailureKey` — a returned key rendered with the caller's values.
 *
 * The key is a TEMPLATE, and the scanner it gets is the lenient one. That is the whole difference
 * from a catalog translation: a key is whatever string the caller passed, not text an author was
 * validated on, so a stray `}}`, an unclosed `{{`, a malformed name and an unsupplied placeholder
 * all stay literal instead of raising. The escape rules do NOT relax — only the error branches
 * differ between the two modes, which `interpolation-escapes.lenient.escape-sequences-behave-as-in-
 * strict-mode` pins on a key with no bindings at all.
 *
 * Isolation applies here too, and under the REQUESTED locale rather than a supplying one: by
 * definition no catalog supplied this entry. `bidi-isolation.rtl-request-ltr-donor.returned-key-
 * uses-requested-locale` is the case where the two answers differ — the same request resolves an
 * English donor without isolation and returns an isolated key.
 *
 * Total by contract: Java wraps the whole thing in `catch (RuntimeException e) { return key; }`
 * (DefaultStrings.java:1417), so a conversion, isolation or limit failure downgrades to the raw key
 * rather than turning a missing translation into a thrown render.
 *
 * @param {string} key
 * @param {Placeholders} placeholders
 * @param {boolean} isolateValues
 * @param {number} [maximumOutputCharacters]
 * @returns {string}
 */
export function interpolateFailureKey(key, placeholders, isolateValues, maximumOutputCharacters) {
  try {
    const maximum = maximumOutputCharacters ?? DEFAULT_MAXIMUM_INTERPOLATED_OUTPUT_CHARACTERS;
    const lookup = lookupFor(placeholders);
    // A CONTEXT MAP built up front, one entry per name, the way Java builds it
    // (DefaultStrings.java:1399-1412), rather than a lookup closure marking each occurrence as it
    // is reached. One wrapper per name is the shape `interpolateTemplate` already uses, so the two
    // interpolation entry points isolate the same way; see `IsolatedValue` on why the memo it
    // enables is an optimization and not a behavior.
    const interpolationContext = new Map();

    for (const name of placeholderNamesInLeniently(key))
      interpolationContext.set(name, markForIsolation(lookup(name), isolateValues, maximum));

    return interpolate(key, (name) => interpolationContext.get(name), false, maximum).value;
  } catch {
    return key;
  }
}

/**
 * Render a compiled definition which has no file-defined placeholders or alternatives.
 * @param {string} text
 * @param {Placeholders} placeholders
 * @param {string} key
 * @param {boolean} isolateValues
 * @param {ReadonlyMap<string,string>} [generated] literal translations supplied by the catalog
 */
export function renderSimpleTemplate(text, placeholders, key, isolateValues, generated) {
  const lookup = lookupFor(placeholders);
  const maximum = DEFAULT_MAXIMUM_INTERPOLATED_OUTPUT_CHARACTERS;
  const replacements = new Map();
  for (const name of placeholderNamesIn(text))
    replacements.set(name, generated?.get(name) ?? markForIsolation(lookup(name), isolateValues, maximum));
  const result = interpolate(text, (name) => replacements.get(name), true, maximum);
  if (result.unresolved.length > 0)
    throw invalidArgument(`Missing value for placeholder(s) [${result.unresolved.join(", ")}] in key '${key}'`);
  return result.value;
}

/**
 * Specialized render for compiled catalogs whose generated placeholders only select literal
 * cardinal forms. The compiler verifies that the forms contain no escapes or nested templates.
 * @param {Definition} node
 * @param {Placeholders} values
 * @param {RenderContext} context
 */
export function renderFlatCardinals(node, values, context) {
  const selected = selectDefinition(node, values, context, NO_BINDINGS, context.key);
  if (selected === null) return null;
  const generated = new Map();
  const lookup = lookupFor(values);
  const budget = new GeneratedExpansionBudget(DEFAULT_MAXIMUM_GENERATED_EXPANSION_CHARACTERS);
  for (const name of placeholderNamesIn(selected.translation)) {
    const binding = selected.bindings.get(name)?.definition;
    if (!binding) continue;
    if (binding.kind !== "language-form" || binding.value === null)
      throw invalidState("Expected a compiled cardinal placeholder");
    const category = cardinalityNameForValue(lookup(binding.value), context.evaluationLocale);
    const text = binding.translations.get(category);
    if (text === undefined) throw invalidState(`Missing ${category} for '${name}' in '${context.key}'`);
    budget.consume(text.length, context.key);
    generated.set(name, text);
  }
  return renderSimpleTemplate(selected.translation, values, context.key, context.isolateValues === true, generated);
}

/**
 * Java's `String.valueOf` for an interpolated replacement value.
 *
 * A tagged language-form value renders as its `renderName` (Java renders the enum constant name).
 * A tagged `decimal` renders its own digit string, trailing zeros and all — the corpus pins
 * `[1.0]` for a tagged decimal against `[1.5]` for a Java `double` of `1.50`, so the exact scale is
 * carried by the record, not recovered from a float.
 *
 * KNOWN DIVERGENCE, unpinned by the corpus: a plain JS `number` renders as `String(value)`. Java
 * renders a `Double` with `Double.toString`, which always keeps a `.0` and switches to `1.0E21`
 * form outside [1e-3, 1e7) where JS produces `1e+21`. No corpus expectation contains an
 * exponential or `.0` rendering of a raw number, so nothing pins the difference; a caller that
 * needs Java's exact spelling should pass a tagged `decimal`. Likewise a tagged `plural-operands`
 * renders its number, where Java would render the class's debug `toString`.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function stringifyValue(value) {
  if (typeof value === "string") return value;
  if (typeof value === "bigint") return value.toString();

  const tag = taggedKindOf(value);

  if (tag === "language-form") {
    const record = /** @type {{ name: string, renderName?: unknown }} */ (value);
    if (typeof record.renderName === "string") return record.renderName;
    return renderNameFor(record.name);
  }

  if (tag === "decimal" || tag === "plural-operands") {
    const record = /** @type {{ value: unknown }} */ (value);
    if (typeof record.value === "string") return record.value;
  }

  return String(value);
}

/**
 * Catalog name -> Java enum member name, built from the one generated table.
 *
 * LAZY, and not as an optimization: `catalog.js` imports this module, so a top-level read of
 * `LANGUAGE_FORM_NAMES` would hit the temporal dead zone whenever `catalog.js` is the module the
 * cycle is entered through. Building on first use defers the read past both modules' evaluation,
 * which ESM live bindings make safe.
 *
 * @type {Map<string, string> | null}
 */
let RENDER_NAMES = null;

/** @returns {Map<string, string>} */
function renderNames() {
  if (RENDER_NAMES !== null) return RENDER_NAMES;

  const names = new Map();

  for (const [, prefix, members] of LANGUAGE_FORM_NAMES)
    for (const member of members) names.set(`${prefix}${member}`, member);

  RENDER_NAMES = names;
  return names;
}

/**
 * The text a tagged language form renders as in a plain `{{slot}}`.
 *
 * The corpus pins Java's `String.valueOf(Gender.FEMININE)`: `GENDER_FEMININE` renders as
 * `FEMININE`, `CARDINALITY_ONE` as `ONE`.
 *
 * TABLE LOOKUP, never prefix stripping. The derivation is ruled out entirely, and the
 * reason is that the two agree only by accident of the current 61 names: nothing in the format stops
 * a future axis from being a prefix of another, and `renderName` is defined as the Java member's own
 * name rather than as whatever is left after removing some characters. The catalog names reaching
 * here are validated against this same table by the parser, so the fallback is unreachable through
 * `createStrings`; it returns the name unchanged rather than throwing, because this function is also
 * on the diagnostic path that builds a failure message.
 *
 * @param {string} name
 * @returns {string}
 */
export function renderNameFor(name) {
  return renderNames().get(name) ?? name;
}

/**
 * The `$lokalized` discriminator of a tagged record, or null for anything else.
 *
 * Recognition is structural so values survive JSON, RSC, workers and structured clone. A raw string
 * is ALWAYS text and is never sniffed, even when it spells a language form exactly.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function taggedKindOf(value) {
  if (typeof value !== "object" || value === null) return null;
  const tag = /** @type {{ $lokalized?: unknown }} */ (value).$lokalized;
  return typeof tag === "string" ? tag : null;
}

/**
 * Normalizes the caller-supplied placeholder bag into a lookup function.
 *
 * @param {Placeholders} placeholders
 * @returns {(name: string) => unknown}
 */
function lookupFor(placeholders) {
  if (placeholders === null || placeholders === undefined) return () => undefined;
  if (isReadonlyMap(placeholders)) return (name) => placeholders.get(name);
  const record = /** @type {Readonly<Record<string, unknown>>} */ (placeholders);
  return (name) => (Object.hasOwn(record, name) ? record[name] : undefined);
}

/**
 * Cardinal plural operands for a caller-supplied value.
 *
 * @param {unknown} value
 * @returns {import("./plural.js").Operands}
 */
function operandsForValue(value) {
  if (typeof value === "number" || typeof value === "bigint") return operandsFromNumber(value);

  const tag = taggedKindOf(value);

  if (tag === "decimal") {
    const text = /** @type {{ value: unknown }} */ (value).value;
    if (typeof text !== "string") throw invalidArgument("A decimal value must carry a decimal string");
    return operandsFromDecimalText(text, {});
  }

  if (tag === "plural-operands") {
    const record = /** @type {{ value: unknown, visibleDecimalPlaces?: unknown, compactExponent?: unknown }} */ (
      value
    );
    if (typeof record.value !== "string")
      throw invalidArgument("Plural operands must carry a decimal string");
    /** @type {{ visibleDecimalPlaces?: number, compactExponent?: number }} */
    const options = {};
    if (typeof record.visibleDecimalPlaces === "number")
      options.visibleDecimalPlaces = record.visibleDecimalPlaces;
    if (typeof record.compactExponent === "number")
      options.compactExponent = record.compactExponent;
    return operandsFromDecimalText(record.value, options);
  }

  throw invalidArgument(
    "must be a number, bigint, decimal, plural-operands, or an exact tagged language form " +
      `but was ${describeValue(value)}`,
  );
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function describeValue(value) {
  const tag = taggedKindOf(value);
  if (tag !== null) return `a tagged '${tag}' value`;
  if (value === null) return "null";
  return typeof value;
}

/**
 * The exact tagged language-form name on `value` for `axis`, or null when it is not one.
 *
 * @param {unknown} value
 * @param {string} axis
 * @returns {string | null}
 */
function taggedLanguageFormName(value, axis) {
  if (taggedKindOf(value) !== "language-form") return null;
  const record = /** @type {{ axis?: unknown, name?: unknown }} */ (value);
  if (record.axis !== axis) return null;
  return typeof record.name === "string" ? record.name : null;
}

/**
 * The Java class whose `getSimpleName()` appears in a selection description and in a
 * "Missing X translation for Y" diagnostic, by parsed axis.
 *
 * Not cosmetic: `contextualizePlaceholderFailure` puts this text into the message a failure handler
 * observes, and Java spells the AXIS TYPE rather than the catalog's member prefix.
 */
const AXIS_TYPE_NAMES = /** @type {Readonly<Record<import("./catalog.js").LanguageFormAxis, string>>} */ ({
  cardinality: "Cardinality",
  ordinality: "Ordinality",
  gender: "Gender",
  "grammatical-case": "GrammaticalCase",
  definiteness: "Definiteness",
  classifier: "Classifier",
  formality: "Formality",
  clusivity: "Clusivity",
  animacy: "Animacy",
  phonetic: "Phonetic",
});

/**
 * @param {import("./catalog.js").LanguageFormAxis} axis
 * @returns {string}
 */
function axisTypeName(axis) {
  return AXIS_TYPE_NAMES[axis];
}

/**
 * The Java class name `getClass().getSimpleName()` would print for a caller-supplied value, on the
 * values where the port can name it without guessing.
 *
 * Java's "but was X" diagnostics print the runtime class. THE TEST IS ONE QUESTION, NOT TWO: does
 * the JS value determine that class TOTALLY AND UNAMBIGUOUSLY? If it does, the port prints it.
 *
 * THE SECOND CRITERION THIS DOC USED TO CARRY — "and is the name one a JS caller can find in their
 * own program" — WAS REFUTED BY THE PORT'S OWN OUTPUT, in the same sentence it governs. That
 * sentence reads `must be a Phonetic or CharSequence but was X`, and `Phonetic`, `CharSequence`,
 * `Gender`, `Cardinality`, `Ordinality`, `Definiteness`, `Clusivity` and `Formality` are all Java
 * class names with no JS type behind them. Applying the extra criterion to `BigDecimal` and
 * `PluralOperands` while the left half of the very same sentence ignored it was the inconsistency
 * the `String`/`Boolean` fix was made to remove, one row over — so those two are reproduced now and
 * their declaration entries are deleted. The maintainer's standing rule decides it: match Java as
 * closely as we can.
 *
 *   - A TAGGED LANGUAGE FORM passes: it carries its own axis, and `AXIS_TYPE_NAMES` maps that axis
 *     onto the very class whose simple name Java prints. `Gender` here IS Java's `Gender`, named
 *     from the port's own data rather than guessed from the JVM. Measured, not argued —
 *     `phonetic-resolver.input.tagged-gender` and `.tagged-cardinality` reproduce `... but was
 *     Gender` / `... but was Cardinality` byte for byte against the corpus.
 *   - A `string` and a `boolean` pass too, and the claim that they did not was never tested. Each
 *     maps onto exactly one Java class in every direction, so nothing is invented and nothing is
 *     lost.
 *   - A tagged `decimal(...)` is always a `BigDecimal` and a `pluralOperands(...)` is always a
 *     `PluralOperands`. Total in both directions, so both are printed. Verified against the corpus:
 *     `phonetic-resolver.input.decimal` and `.plural-operands` reproduce Java byte for byte.
 *   - A `number` FAILS the test and is the only shape that does: `Integer`, `Double` and `Float`
 *     all arrive as one JS `number` and the corpus records rows for each, so no total mapping
 *     exists. A `bigint` fails it the same way, carrying both `Long` and `BigInteger` — and that
 *     collision is no longer an argument in a comment: `m3b-form-diagnostics.clusivity.
 *     wrong-value-type-long` and `.wrong-value-type-bigint` record the two Java classes arriving
 *     from the one JS carrier, so the gate sees the collision rather than taking this doc's word.
 *
 * The four that fail — `Integer`, `Double`, `Long`, `BigInteger`, the four numeric carriers — keep
 * the JS-idiomatic description and are DECLARED, with that argument, in `tools/conformance.mjs`.
 *
 * Returns null when the port cannot name the class, so callers fall back to `describeValue`.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function javaSimpleNameOf(value) {
  if (typeof value === "string") return "String";
  if (typeof value === "boolean") return "Boolean";
  const tag = taggedKindOf(value);
  if (tag === "decimal") return "BigDecimal";
  if (tag === "plural-operands") return "PluralOperands";
  if (tag !== "language-form") return null;
  const axis = /** @type {{ axis?: unknown }} */ (value).axis;
  return typeof axis === "string" && Object.hasOwn(AXIS_TYPE_NAMES, axis)
    ? AXIS_TYPE_NAMES[/** @type {import("./catalog.js").LanguageFormAxis} */ (axis)]
    : null;
}

/**
 * Java's composed plural accept-set refusal, DESCRIPTION SLOT AND ALL.
 *
 * `cardinalityForValue` / `ordinalityForValue` take a `description` parameter and interpolate it
 * FIRST (`DefaultStrings.java:1459-1462` / `:1487-1490`, `"%s '%s' in key '%s' must be a %s, %s, or
 * %s but was %s"`). Its three call sites pass three different strings: `"Placeholder"` from the
 * non-range arm (`:970`), and `"Range start placeholder"` / `"Range end placeholder"` from the
 * range arm (`:948-951`). The port composed the sentence inline in the non-range arm only, so the
 * range arm had no accept-set test at all and fell through to the numeric classifier's own wording
 * — which loses the description, the accept set and the Java class name in one go. Hoisting the
 * composition here is what makes the description a PARAMETER rather than a constant, which is the
 * whole shape of Java's own function.
 *
 * @param {string} description Java's `description` argument, verbatim
 * @param {string} valueName the placeholder name the value was read from
 * @param {string} key
 * @param {string} typeName the axis enum's simple name — `Cardinality` or `Ordinality`
 * @param {unknown} value
 * @returns {never}
 */
function refusePluralValue(description, valueName, key, typeName, value) {
  throw invalidArgument(
    `${description} '${valueName}' in key '${key}' must be a Number, PluralOperands, or ` +
      `${typeName} but was ${javaSimpleNameOf(value) ?? describeValue(value)}`,
  );
}

/**
 * Java's accept-set for a plural selector, tested BEFORE classification.
 *
 * `cardinalityForValue` accepts exactly three shapes — an instance of the axis enum, a
 * `PluralOperands`, or a `Number` — and refuses everything else in one composed sentence. The JS
 * counterparts are the tagged language form of that axis, a `pluralOperands(...)` record, and the
 * three carriers of a Java `Number`: `number`, `bigint` and a `decimal(...)` record (Java's
 * `BigDecimal`). Nothing here classifies; a value that passes may still be refused by the numeric
 * validator, with the validator's own wording, exactly as in Java.
 *
 * @param {unknown} value
 * @param {"cardinality" | "ordinality"} axis
 * @returns {boolean}
 */
function classifiableAsPlural(value, axis) {
  if (typeof value === "number" || typeof value === "bigint") return true;
  const tag = taggedKindOf(value);
  if (tag === "decimal" || tag === "plural-operands") return true;
  return taggedLanguageFormName(value, axis) !== null;
}

/**
 * The cardinal category name for a selector value — `DefaultStrings.cardinalityForValue`.
 *
 * An explicit `CARDINALITY_*` short-circuits classification entirely; anything else must be numeric
 * and is classified EXACTLY, under the supplying locale. A raw string is text and never numeric.
 *
 * @param {unknown} value
 * @param {string} evaluationLocale
 * @returns {string}
 */
function cardinalityNameForValue(value, evaluationLocale) {
  const explicit = taggedLanguageFormName(value, "cardinality");
  if (explicit !== null) return explicit;
  return `CARDINALITY_${cardinalCategoryFor(operandsForValue(value), evaluationLocale).toUpperCase()}`;
}

/**
 * The ordinal category name for a selector value — `DefaultStrings.ordinalityForValue`.
 *
 * Ordinal rules live in the OPTIONAL `lokalized/data/ordinal` module, which the root graph must not
 * import, so the classifier arrives through the render context. `createStrings` detects catalog use
 * of ordinality eagerly and refuses construction when the data was not supplied, so reaching the
 * absent-classifier branch here means the renderer was driven directly rather than through core.
 *
 * @param {unknown} value
 * @param {RenderContext} context
 * @returns {string}
 */
function ordinalityNameForValue(value, context) {
  const explicit = taggedLanguageFormName(value, "ordinality");
  if (explicit !== null) return explicit;

  const classify = context.ordinalityNameFor;

  if (classify === undefined)
    throw invalidState(
      "ordinal classification requires the optional 'lokalized/data/ordinal' module; pass it as " +
        "createStrings({ pluralData: { ordinal: ordinalData } })",
    );

  return classify(value, context.evaluationLocale);
}

/**
 * The phonetic category name for a selector value — the `translationsByPhonetic` block of
 * `DefaultStrings.resolveGeneratedPlaceholders` (DefaultStrings.java:1148).
 *
 * The phonetic axis is the ONE nominal axis that also accepts a raw string, and the asymmetry is
 * deliberate rather than an inconsistency: elsewhere a raw string is text and never a language form,
 * but here it is a TERM the application's own resolver classifies. That is why `"PHONETIC_VOWEL"`
 * supplied as a caller value is still just a term — it is handed to the resolver like any other
 * word, and `phonetic-resolver.input.string-spelling-a-constant` records the resolver being called
 * with those fifteen characters and returning `CONSONANT`.
 *
 * The resolver receives the EVALUATION locale, not the requested one. `resolver-locale` proves this
 * across CLDR-parent, alias and divergent-selection cases — `zh-TW` selects `zh-Hant` for delivery
 * and still hands the resolver `en`, because `en` is the catalog that supplied the entry.
 *
 * Java's own default resolver throws when first reached, so an unconfigured resolver is a resolution
 * failure of the current candidate rather than a construction error; `createStrings` installs that
 * same throwing default, and the branch here only fires when the renderer is driven directly.
 *
 * @param {unknown} value
 * @param {string} valueName the placeholder name the term was read from, for diagnostics
 * @param {RenderContext} context
 * @returns {string} a `PHONETIC_*` name
 */
function phoneticNameForValue(value, valueName, context) {
  const explicit = taggedLanguageFormName(value, "phonetic");
  if (explicit !== null) return explicit;

  const { key } = context;

  if (typeof value !== "string")
    throw invalidArgument(
      // Java verbatim, INCLUDING the trailing class name wherever the port can name it. A verbatim
      // copy that then drops a vaguer noun into the one slot it could have filled is half a port —
      // and this site read `must be a Phonetic or CharSequence but was string`, Java class names on
      // the left and `typeof` on the right, for a whole milestone. `javaSimpleNameOf` carries the
      // test; `Integer`, `Double`, `BigDecimal` and `PluralOperands` are the four that fail it and
      // are declared in `tools/conformance.mjs`.
      `Placeholder '${valueName}' in key '${key}' must be a Phonetic or CharSequence but was ` +
        `${javaSimpleNameOf(value) ?? describeValue(value)}`,
    );

  const resolver = context.phoneticResolver;

  // ONE ABSENT-RESOLVER SENTENCE IN THE PORT, NOT TWO. `createStrings` always installs
  // `THROWING_PHONETIC_RESOLVER` (src/core/index.js), so this guard fires only when the renderer is
  // driven directly — but it used to carry the LONGER form (`... to classify placeholder 'x' in key
  // 'k'`) that FIX 6 removed from core precisely because Java composes its message from a static
  // string with no key in it. A second, ungated spelling of a declared message is a divergence
  // waiting for the day the guard becomes reachable, so it is the declared string verbatim.
  if (resolver === undefined)
    throw invalidState(
      "No phoneticResolver was configured. Provide one via createStrings({ phoneticResolver })",
    );

  // `CharSequenceUtils.toString`, whose bound is checked BEFORE the resolver runs — which is what
  // `phonetic-resolver.limit.term-over-the-limit` observes as an empty `resolverCalls`.
  const maximum =
    context.maximumInterpolatedOutputCharacters ?? DEFAULT_MAXIMUM_INTERPOLATED_OUTPUT_CHARACTERS;

  if (value.length > maximum)
    throw invalidArgument(
      `Phonetic input for placeholder '${valueName}' in key '${key}' exceeds the maximum of ` +
        `${maximum} characters`,
    );

  const resolved = resolver(value, context.evaluationLocale);
  const resolvedName = taggedLanguageFormName(resolved, "phonetic");

  if (resolvedName === null)
    throw invalidArgument(
      resolved === null || resolved === undefined
        ? `PhoneticResolver returned null for placeholder '${valueName}' in key '${key}'`
        : `phoneticResolver returned a non-phonetic value for placeholder '${valueName}' in ` +
          `key '${key}'`,
    );

  return resolvedName;
}

/**
 * Selects the language form for one language-form placeholder definition.
 *
 * Returns the selected translation TEXT together with the selection description Java records for
 * diagnostics (`Cardinality.ONE`, `Gender.FEMININE`, `Cardinality.FEW range (start ONE, end OTHER)`).
 *
 * @param {import("./catalog.js").LanguageFormPlaceholder} definition
 * @param {(name: string) => unknown} lookup
 * @param {RenderContext} context
 * @returns {{ translation: string, selectionDescription: string }}
 */
function selectLanguageForm(definition, lookup, context) {
  const { key, evaluationLocale } = context;
  const typeName = axisTypeName(definition.axis);

  /** @type {string} */
  let formName;
  /** @type {string} */
  let selectionDescription;
  /** @type {string | null} the range arm's own absent-translation wording, when it applies */
  let missingFormMessage = null;

  if (definition.range !== null) {
    // Range-driven cardinality. The parser has already rejected a range on any other axis.
    const { start, end } = definition.range;
    const startValue = lookup(start);
    const endValue = lookup(end);

    if (startValue === null || startValue === undefined)
      throw invalidArgument(`Missing range start placeholder '${start}' for key '${key}'`);

    if (endValue === null || endValue === undefined)
      throw invalidArgument(`Missing range end placeholder '${end}' for key '${key}'`);

    // JAVA'S ACCEPT-SET TEST, ON BOTH ENDPOINTS, WITH JAVA'S OWN DESCRIPTION STRINGS.
    // `DefaultStrings.java:948-951` calls `cardinalityForValue` twice with `"Range start
    // placeholder"` and `"Range end placeholder"`, so a bad endpoint is refused by the SAME
    // composed sentence the non-range arm produces, differing only in that first word. The port ran
    // neither test here and let a raw string fall through to the numeric classifier, which answered
    // with the classifier's unprefixed wording and never named the endpoint at all.
    if (!classifiableAsPlural(startValue, "cardinality"))
      refusePluralValue("Range start placeholder", start, key, typeName, startValue);

    if (!classifiableAsPlural(endValue, "cardinality"))
      refusePluralValue("Range end placeholder", end, key, typeName, endValue);

    const startName = cardinalityNameForValue(startValue, evaluationLocale);
    const endName = cardinalityNameForValue(endValue, evaluationLocale);
    const combine = context.rangeCardinalityNameFor;

    if (combine === undefined)
      throw invalidState(
        "cardinal-range classification requires the optional 'lokalized/data/ranges' module; pass " +
          "it as createStrings({ pluralData: { ranges: cardinalRangeData } })",
      );

    formName = combine(startName, endName, evaluationLocale);
    selectionDescription =
      `${typeName}.${renderNameFor(formName)} range ` +
      `(start ${renderNameFor(startName)}, end ${renderNameFor(endName)})`;
    // The RANGE arm has its own absent-translation wording (DefaultStrings.java:955-957), naming the
    // two endpoint categories the combined one was derived from. The port fell through to the plain
    // `Missing %s translation for %s` below and lost both, which is the half of the diagnostic a
    // caller staring at a sparse range table actually needs.
    missingFormMessage =
      `Missing ${typeName} translation for range cardinality ${renderNameFor(formName)} ` +
      `(start was ${renderNameFor(startName)}, end was ${renderNameFor(endName)})`;
  } else {
    const valueName = definition.value;

    if (valueName === null)
      throw invalidState(
        `Generated placeholder must define a value or range for key '${key}'`,
      );

    const value = lookup(valueName);

    if (value === null || value === undefined)
      throw invalidArgument(`Missing value for placeholder '${valueName}' in key '${key}'`);

    if (definition.axis === "cardinality" || definition.axis === "ordinality") {
      // JAVA'S ORDER, NOT A WRAPPER. `cardinalityForValue` / `ordinalityForValue`
      // (DefaultStrings.java:1438-1462 / :1466-1490) test the accepted shapes FIRST and compose the
      // whole refusal themselves — `Placeholder 'x' in key 'k' must be a Number, PluralOperands, or
      // Cardinality but was String` — and everything that gets PAST that test then fails with the
      // numeric validator's own unprefixed wording (`Number scale -1025 exceeds ...`,
      // PluralOperands.java:163). The port used to invert both halves: it classified first and
      // pasted `Placeholder 'x' in key 'k': ` in front of whatever came back, which turned Java's
      // one composed sentence into a paraphrase and gave Java's bare limit refusals a prefix Java
      // never writes. Two separate divergences, one cause.
      if (!classifiableAsPlural(value, definition.axis))
        refusePluralValue("Placeholder", valueName, key, typeName, value);

      formName =
        definition.axis === "cardinality"
          ? cardinalityNameForValue(value, evaluationLocale)
          : ordinalityNameForValue(value, context);
    } else if (definition.axis === "phonetic") {
      formName = phoneticNameForValue(value, valueName, context);
    } else {
      // A nominal axis takes ONLY an exact tagged value of that axis. A raw string is text, even
      // when it spells the constant, and a value from a different axis is cross-axis, not a match.
      const explicit = taggedLanguageFormName(value, definition.axis);

      if (explicit === null)
        throw invalidArgument(
          // Java's wording verbatim (`DefaultStrings.java:1008/1029/1050/1071/1092/1113/1134`, one
          // arm per nominal axis, all seven spelling `must be a %s but was %s`). The LEFT slot is
          // `Gender.class.getSimpleName()` and the port has had that exact spelling in
          // `AXIS_TYPE_NAMES` all along — `typeName` is bound thirteen lines above and already
          // prints in `Missing ${typeName} translation for ...` below, so the axis paraphrase this
          // used to write was a divergence the port chose rather than one it was forced into.
          `Placeholder '${valueName}' in key '${key}' must be a ${typeName} but was ` +
            `${javaSimpleNameOf(value) ?? describeValue(value)}`,
        );

      formName = explicit;
    }

    selectionDescription = `${typeName}.${renderNameFor(formName)}`;
  }

  const translation = definition.translations.get(formName);

  if (translation === undefined)
    throw invalidState(
      missingFormMessage ?? `Missing ${typeName} translation for ${renderNameFor(formName)}`,
    );

  return { translation, selectionDescription };
}

/**
 * Port of `DefaultStrings.resolveExpressionTranslation`.
 *
 * A generated fragment is a default template plus ordered `alternatives`. The FIRST alternative
 * whose compiled expression evaluates true supplies the template; otherwise the default does. The
 * expression reads RAW CALLER INPUT — never a generated value — which is what
 * `generated-placeholders.scope.fragment-alternative-cannot-read-generated-value` pins.
 *
 * @param {import("./catalog.js").ExpressionPlaceholder} definition
 * @param {Placeholders} values
 * @param {RenderContext} context
 * @returns {{ translation: string, selectionDescription: string }}
 */
function resolveExpressionTranslation(definition, values, context) {
  for (const alternative of definition.alternatives) {
    let matched;

    try {
      matched = evaluateAlternative(alternative, values, context);
    } catch (cause) {
      // Java re-throws THE SAME CATEGORY with the expression named (`DefaultStrings.java:1226-1238`
      // catches `ExpressionEvaluationException`, `IllegalArgumentException` and
      // `IllegalStateException` separately and rebuilds each as its own class), so a fragment failure
      // carries exactly two wrappers: this one, then the generated-placeholder boundary — and BOTH
      // keep the type. This comment said so while the code threw a bare `Error` at both sites, which
      // is how `callback-interaction.expression-fragment.evaluation-failure-preserves-library-
      // exception-type` and four neighbours came to record `ExpressionEvaluationException` against a
      // port that reported an anonymous one. Only the first arm has a JS counterpart today — see
      // `contextualizePlaceholderFailure` for why the other two do not.
      const message =
        `Unable to evaluate generated-fragment expression '${alternative.expression}': ` +
        `${cause instanceof Error ? cause.message : String(cause)}`;

      // THREE ARMS AND DELIBERATELY NO FOURTH — `DefaultStrings.java:1226 / :1230 / :1234`, where an
      // unrecognized value simply propagates. It reaches the enclosing placeholder boundary, whose
      // arm 4 returns it; that is what produces plan 3.5:1147's "exactly two same-category wrappers",
      // confirmed by execution on the pinned JDK.
      if (cause instanceof ExpressionEvaluationError) throw expressionEvaluationError(message, { cause });
      if (cause instanceof ResolutionError)
        throw cause.code === "RESOLUTION_INVALID_STATE"
          ? invalidState(message, { cause })
          : invalidArgument(message, { cause });
      if (cause instanceof TypeError || cause instanceof RangeError)
        throw invalidArgument(message, { cause });
      throw cause;
    }

    if (matched)
      return {
        translation: alternative.translation,
        selectionDescription: `expression '${alternative.expression}'`,
      };
  }

  return { translation: definition.translation, selectionDescription: "default translation" };
}

/**
 * Evaluates one compiled alternative expression against the raw caller input.
 *
 * The compiled form is produced ONCE, when the catalog is parsed; the renderer never sees expression
 * TEXT as anything but a diagnostic label. The evaluator itself arrives through the context so this
 * module — and therefore the root graph — has no static edge to it.
 *
 * @param {object} alternative the parsed alternative node, which identifies its compiled expression
 * @param {Placeholders} values RAW caller input; a selector never reads a generated value
 * @param {RenderContext} context
 * @returns {boolean}
 */
function evaluateAlternative(alternative, values, context) {
  const evaluate = context.evaluateExpression;

  if (evaluate === undefined)
    throw invalidState(
      "No compiled expression evaluator is available; alternatives cannot be selected",
    );

  return evaluate(alternative, values);
}

/**
 * `DefaultStrings.contextualizePlaceholderFailure`.
 *
 * Adds the placeholder name, its definition kind, the key, the JSON path the definition was declared
 * at, and (once one exists) what was selected. Message text is diagnostic rather than normative; the
 * CAUSE CHAIN is the part that is contracted, so the original error is always preserved as `cause`.
 *
 * THE CONTEXTUALIZED ERROR KEEPS THE FAILING EXCEPTION'S TYPE. Java's ladder
 * (`DefaultStrings.java:1270-1281`) rebuilds the contextualized exception as the same class for
 * `ExpressionEvaluationException`, `IllegalArgumentException` and `IllegalStateException`, and this
 * used to flatten all of them into a bare `Error`. That was invisible until B1 joined the `failures`
 * channel to the comparison, and it turned five rows red the moment it was read — among them
 * `callback-interaction.expression-fragment.evaluation-failure-preserves-library-exception-type`,
 * whose name is the clause. A handler asking "was this my expression, or the library?" got the same
 * answer for both.
 *
 * ONLY THE FIRST OF JAVA'S FOUR ARMS IS PORTED, and the other three are recorded rather than
 * pretended. `IllegalArgumentException` (a placeholder whose value was never supplied) and
 * `IllegalStateException` (a language-form translation missing the selected member) both map onto
 * plan 3.5's `ResolutionError` with its `RESOLUTION_INVALID_ARGUMENT`/`RESOLUTION_INVALID_STATE`
 * codes, which has not landed (plan open question 4); until it does they are the same bare `Error`
 * here, which also makes them indistinguishable from Java's FOURTH arm — an unrecognized
 * application error, which Java returns VERBATIM rather than contextualizing. Implementing that arm
 * on top of an undifferentiated `Error` would strip the context off the library's own failures.
 *
 * @param {string} key
 * @param {string} placeholderName
 * @param {PlaceholderBinding} binding
 * @param {string | null} selectionDescription
 * @param {unknown} cause
 * @returns {unknown} an `Error` on arms 1-3; on ARM 4, whatever the application threw, UNCHANGED —
 *   which is why this cannot be typed `Error`. Java stores an unrecognized application exception
 *   unchanged (plan 2.5:249) and JavaScript lets an application throw a non-`Error` besides.
 */
function contextualizePlaceholderFailure(key, placeholderName, binding, selectionDescription, cause) {
  const kind =
    binding.definition.kind === "expression" ? "ExpressionTranslation" : "LanguageFormTranslation";
  const causeMessage = cause instanceof Error ? cause.message : String(cause);
  const selectionContext = selectionDescription === null ? "" : `; selected ${selectionDescription}`;
  const message =
    `Unable to resolve generated placeholder '${placeholderName}' (${kind}) for key '${key}'; ` +
    `definition declared at ${binding.declaringPath}${selectionContext}: ${causeMessage}`;

  // JAVA'S FOUR ARMS, IN JAVA'S ORDER — `DefaultStrings.java:1270 / :1273 / :1276 / :1281`. The port
  // had the first and a catch-all; the two middle arms were a bare `Error`, which made them
  // indistinguishable from the fourth. The fourth is the one that matters: an unrecognized
  // APPLICATION exception is returned UNCHANGED, which plan 2.5:249 requires and which the port did
  // not do — measured against the pinned JDK, Java returns the app object verbatim with a chain of
  // length 1 while the port wrapped it.
  //
  // A FRESH ERROR OF THE MAPPED CODE, NEVER THE CAUSE'S OWN CLASS. Java constructs a plain
  // `new IllegalArgumentException(message, cause)` at :1274, so a `NumberFormatException` comes out
  // as a plain IAE with the subclass surviving only as `cause`. The comment above this function used
  // to say the ladder "KEEPS THE FAILING EXCEPTION'S TYPE"; it keeps the CATEGORY.
  if (cause instanceof ExpressionEvaluationError) return expressionEvaluationError(message, { cause });
  // Arm 2/3 collapse into one line because the code travels WITH the cause: a library failure already
  // carries the category Java would have re-derived, so re-deriving it here could only disagree.
  if (cause instanceof ResolutionError)
    return cause.code === "RESOLUTION_INVALID_STATE"
      ? invalidState(message, { cause })
      : invalidArgument(message, { cause });
  // Plan 2.5:253-254 and 3.5:1134-1135 make these two RECOGNIZED, and they are the JS spellings of
  // Java's invalid-value category — a `TypeError` or `RangeError` from a caller's own value.
  if (cause instanceof TypeError || cause instanceof RangeError) return invalidArgument(message, { cause });
  // ARM 4. Unchanged, unwrapped, exactly as Java hands it back.
  return cause;
}

/**
 * Resolves one generated placeholder to its template text plus its selection description.
 *
 * @param {PlaceholderBinding} binding
 * @param {(name: string) => unknown} lookup
 * @param {Placeholders} values
 * @param {RenderContext} context
 * @param {string} placeholderName
 * @returns {{ translation: string, selectionDescription: string }}
 */
function resolvePlaceholder(binding, lookup, values, context, placeholderName) {
  try {
    if (binding.definition.kind === "expression")
      return resolveExpressionTranslation(binding.definition, values, context);

    return selectLanguageForm(binding.definition, lookup, context);
  } catch (cause) {
    throw contextualizePlaceholderFailure(context.key, placeholderName, binding, null, cause);
  }
}

/**
 * Port of `DefaultStrings.interpolateTemplate`.
 *
 * @param {string} template
 * @param {Map<string, string>} generated resolved generated-placeholder templates
 * @param {Map<string, string>} selectionDescriptions what each generated placeholder selected
 * @param {Map<string, PlaceholderBinding>} bindings
 * @param {(name: string) => unknown} lookup
 * @param {RenderContext} context
 * @param {Map<string, string>} expanded memoized expansions
 * @param {string[]} path active generated-placeholder path, for cycle detection
 * @param {number} depth
 * @param {number} maximumDepth
 * @param {number} maximumOutputCharacters
 * @param {GeneratedExpansionBudget} budget
 * @returns {string}
 */
function interpolateTemplate(
  template,
  generated,
  selectionDescriptions,
  bindings,
  lookup,
  context,
  expanded,
  path,
  depth,
  maximumDepth,
  maximumOutputCharacters,
  budget,
) {
  if (depth > maximumDepth)
    throw invalidState(
      // `[q1, q2, q3]`, NOT `q1 -> q2 -> q3`. Java interpolates the path LIST here
      // (DefaultStrings.java:1322-1324, `%s` against a `List<String>`), so the separator is
      // `AbstractCollection.toString`'s. The arrow form belongs to the CYCLE diagnostic forty lines
      // below, which joins explicitly (:1341-1342) — the port had copied the cycle's spelling onto
      // both, which is a plain list rendering and reproducible, not a JS-idiomatic choice.
      `Generated placeholder nesting for key '${context.key}' exceeds the maximum depth of ` +
        `${maximumDepth}: [${path.join(", ")}]`,
    );

  /** @type {Map<string, unknown>} */
  const interpolationContext = new Map();

  for (const name of placeholderNamesIn(template)) {
    const binding = bindings.get(name);

    if (binding !== undefined) {
      const memoized = expanded.get(name);

      if (memoized !== undefined) {
        interpolationContext.set(name, memoized);
        continue;
      }

      // Cycle detection is a STACK, not a visited set: a name may legitimately be generated more
      // than once on different paths, and only a name active on the CURRENT path is a cycle.
      const cycleStart = path.indexOf(name);

      if (cycleStart >= 0)
        throw invalidState(
          `Generated placeholder cycle for key '${context.key}': ` +
            `${[...path.slice(cycleStart), name].join(" -> ")}`,
        );

      const generatedValue = generated.get(name);

      if (generatedValue !== undefined) {
        path.push(name);

        try {
          const expandedValue = interpolateTemplate(
            generatedValue,
            generated,
            selectionDescriptions,
            bindings,
            lookup,
            context,
            expanded,
            path,
            depth + 1,
            maximumDepth,
            maximumOutputCharacters,
            budget,
          );
          expanded.set(name, expandedValue);
          interpolationContext.set(name, expandedValue);
        } catch (cause) {
          throw contextualizePlaceholderFailure(
            context.key,
            name,
            binding,
            selectionDescriptions.get(name) ?? null,
            cause,
          );
        } finally {
          path.pop();
        }
      }
    } else {
      // The only branch that isolates. Java's `interpolateTemplate` consults
      // `shouldApplyBidiIsolation` here and NOT in the generated-placeholder branch above
      // (DefaultStrings.java:1365-1371), so one rendered message can legitimately carry an isolated
      // caller value beside a bare generated one — which is the whole shape of
      // `bidi-isolation.generated.file-defined-value-not-isolated`.
      interpolationContext.set(
        name,
        markForIsolation(lookup(name), context.isolateValues === true, maximumOutputCharacters),
      );
    }
  }

  const result = interpolate(
    template,
    (name) => interpolationContext.get(name),
    true,
    maximumOutputCharacters,
  );

  if (result.unresolved.length > 0)
    throw invalidArgument(
      `Missing value for placeholder(s) [${result.unresolved.join(", ")}] in key '${context.key}'`,
    );

  // `depth > 0` — the TOP-LEVEL message is not a generated expansion and is never charged, which is
  // what `expansion.limit-zero.no-generated` pins: a budget of zero still renders a message that
  // generates nothing. Charged AFTER the interpolation, so a level that overruns the per-output cap
  // reports that cap rather than the cumulative one.
  if (depth > 0) budget.consume(result.value.length, context.key);

  return result.value;
}

/**
 * Selects the definition actually in force for a node, walking whole-message alternatives.
 *
 * Two rules, and they are not the same rule:
 *
 * - **Bindings accumulate by NAME.** A branch's own `placeholders` entry REPLACES the inherited
 *   binding for that name outright — the definition is swapped whole, never merged form-by-form, so
 *   a branch table declaring only `CARDINALITY_OTHER` fails for a value selecting `ONE` instead of
 *   borrowing the parent's. Names the branch does not mention keep the ancestor's definition, which
 *   is `generated-placeholders.inheritance.grandchild-inherits-nearest-ancestor-definition`.
 * - **Alternatives are first-match and terminal.** Once a condition matches, only that branch may
 *   resolve; an unmatched nested subtree does NOT fall through to a later sibling.
 *
 * Returns null for Java's `Optional.empty()`: no alternative matched and this node has no
 * translation of its own, which the caller reports as `no-matching-alternative`.
 *
 * @param {Definition} node
 * @param {Placeholders} values
 * @param {RenderContext} context
 * @param {ReadonlyMap<string, PlaceholderBinding>} inherited
 * @param {string} selectedPath
 * @returns {{ translation: string, bindings: Map<string, PlaceholderBinding> } | null}
 */
function selectDefinition(node, values, context, inherited, selectedPath) {
  /** @type {Map<string, PlaceholderBinding>} */
  const bindings = new Map(inherited);

  for (const [name, definition] of node.placeholders)
    bindings.set(name, { definition, declaringPath: selectedPath });

  for (const alternative of node.alternatives) {
    if (!evaluateAlternative(alternative, values, context)) continue;

    return selectDefinition(
      alternative.definition,
      values,
      context,
      bindings,
      `${selectedPath} -> alternative[${alternative.expression}]`,
    );
  }

  if (node.translation === null) return null;

  return { translation: node.translation, bindings };
}

/**
 * Renders one parsed definition.
 *
 * Returns null when no alternative matched and the selected node has no translation of its own —
 * Java's `Optional.empty()`, which the caller reports as `no-matching-alternative` and which the
 * default fallback policy WALKS PAST rather than halting on. Throws on a missing language-form
 * branch, an unresolvable placeholder, or a failed expression; the caller turns that into a
 * resolution failure, which the default policy does halt on.
 *
 * `context.evaluationLocale` is the SUPPLYING locale (the catalog the entry came from), never the
 * requested one; every cardinal, ordinal and range category is computed under it.
 *
 * Resolution is LAZY by contract, not as an optimization: only placeholders the rendered text
 * actually names are generated, which is why a cycle inside an unreached branch is not a cycle.
 *
 * @param {Definition} definition
 * @param {Placeholders} placeholders
 * @param {RenderContext} context
 * @returns {string | null}
 */
export function render(definition, placeholders, context) {
  const lookup = lookupFor(placeholders);
  const maximumDepth =
    context.maximumGeneratedPlaceholderDepth ?? DEFAULT_MAXIMUM_GENERATED_PLACEHOLDER_DEPTH;
  const maximumOutputCharacters =
    context.maximumInterpolatedOutputCharacters ?? DEFAULT_MAXIMUM_INTERPOLATED_OUTPUT_CHARACTERS;
  // HERE, not on the instance and not in `getResult`: one budget per render call is one budget per
  // CANDIDATE, so the next locale in a fallback walk starts fresh.
  const budget = new GeneratedExpansionBudget(
    context.maximumGeneratedExpansionCharacters ?? DEFAULT_MAXIMUM_GENERATED_EXPANSION_CHARACTERS,
  );

  const selected = selectDefinition(definition, placeholders, context, NO_BINDINGS, context.key);

  if (selected === null) return null;

  const { translation, bindings } = selected;

  /** @type {Map<string, string>} */
  const generated = new Map();
  /** @type {Map<string, string>} */
  const selectionDescriptions = new Map();
  /** @type {string[]} */
  const pending = [];
  /** @type {Set<string>} */
  const discovered = new Set();

  /** @param {string} text */
  const enqueue = (text) => {
    for (const name of placeholderNamesIn(text))
      if (bindings.has(name) && !discovered.has(name)) {
        discovered.add(name);
        pending.push(name);
      }
  };

  enqueue(translation);

  for (let index = 0; index < pending.length; index += 1) {
    const name = /** @type {string} */ (pending[index]);

    const binding = bindings.get(name);

    if (binding === undefined)
      throw invalidState(
        `No effective definition was found for generated placeholder '${name}' in key '${context.key}'`,
      );

    const { translation: resolvedTemplate, selectionDescription } = resolvePlaceholder(
      binding,
      lookup,
      placeholders,
      context,
      name,
    );
    generated.set(name, resolvedTemplate);
    selectionDescriptions.set(name, selectionDescription);
    enqueue(resolvedTemplate);
  }

  return interpolateTemplate(
    translation,
    generated,
    selectionDescriptions,
    bindings,
    lookup,
    context,
    new Map(),
    [],
    0,
    maximumDepth,
    maximumOutputCharacters,
    budget,
  );
}
