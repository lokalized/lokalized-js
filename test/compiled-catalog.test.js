import assert from "node:assert/strict";
import test from "node:test";
import { catalogModuleSource, compileCatalog, createCatalogCompilationSession } from "../compiler/catalog.mjs";
import { evaluate } from "../src/internal/expression.js";

const options = { source: "messages/en.json", locale: "en" };

test("literal messages need no rich helpers and keep special keys and Unicode spelling", () => {
  const catalog = '{"__proto__":"hello","é":"NFC","e\\u0301":"NFD","note":{"translation":"yes","commentary":"private author note"}}';
  const { entries, features } = compileCatalog(catalog, options);
  assert.deepEqual(entries, [["__proto__", "hello"], ["é", "NFC"], ["e\u0301", "NFD"], ["note", "yes"]]);
  assert.ok(Object.values(features).every((used) => !used));
});

test("a nested predicate, placeholder bindings and form table survive JSON serialization", () => {
  const expression = "count > 9007199254740992";
  const source = JSON.stringify({
    message: {
      alternatives: [{
        [expression]: {
          translation: "{{fragment}} {{span}}",
          placeholders: {
            fragment: { translation: "default", alternatives: [{ "rank == ORDINALITY_TWO": "{{n}}" }] },
            span: { range: { start: "from", end: "to" }, translations: { CARDINALITY_OTHER: "books" } },
          },
        },
      }],
    },
  });
  const { entries, features } = JSON.parse(JSON.stringify(compileCatalog(Buffer.from(source), options)));
  const [whole, nested] = entries[0][1][2][0];
  assert.equal(evaluate(whole, { count: 9007199254740993n }, "en"), true);
  assert.equal(evaluate(whole, { count: 9007199254740992n }, "en"), false);
  const bindings = new Map(nested[1]);
  assert.equal(bindings.get("fragment")[2][0][0].usesOrdinality, true);
  assert.deepEqual(bindings.get("span"), ["cardinality", ["from", "to"], [["CARDINALITY_OTHER", "books"]]]);
  assert.deepEqual(features, {
    templates: true, rich: true, languageForms: true, expressions: true,
    cardinality: true, ordinality: true, ranges: true, complexBindings: true, nestedExpansions: true,
  });
});

test("compilation diagnoses raw bytes, duplicate keys and expressions where declared", () => {
  assert.throws(() => compileCatalog(new Uint8Array([0xff]), options), /messages\/en\.json: .*valid UTF-8/);
  assert.throws(() => compileCatalog('{"a":"one","a":"two"}', options),
    /messages\/en\.json: .*duplicate localized string key 'a'/);
  const broken = '{"Books":{"translation":"{{label}}","placeholders":{"label":{"translation":"book","alternatives":[{"count ==":"books"}]}}}}';
  assert.throws(() => compileCatalog(broken, options),
    /messages\/en\.json: .*fragment alternative 0 expression 'count ==' for placeholder 'label' in root key 'Books'/);
});

test("shared sessions enforce the file count across locales", () => {
  const session = createCatalogCompilationSession();
  for (let file = 0; file < session.limits.maximumLocalizedStringsFiles; file++)
    compileCatalog("{}", { ...options, session });
  assert.throws(() => compileCatalog("{}", { ...options, session }), /aggregate localized strings file limit/);
});

test("caller inputs follow effective bindings, raw selectors, and conditional selections", () => {
  const { inputs } = compileCatalog(JSON.stringify({
    message: {
      translation: "{{word}} {{span}} {{always}}",
      placeholders: {
        word: { value: "word", translations: { CARDINALITY_ONE: "{{first}}", CARDINALITY_OTHER: "{{many}}" } },
        span: { range: { start: "from", end: "to" }, translations: { CARDINALITY_OTHER: "{{always}}" } },
        unused: { translation: "{{invisible}}" },
      },
      alternatives: [
        { "choice == 0 || guard == 1": {
          translation: "{{word}} {{span}}",
          placeholders: { word: { translation: "{{override}}", alternatives: [{ "x == y": "{{other}}" }] } },
        } },
        { "next == 1": "{{word}} {{span}}" },
      ],
    },
    escape: "\\{{literal\\}} {{É}} {{e\u0301}}",
    cycle: { translation: "{{a}}", placeholders: {
      a: { translation: "{{b}}" }, b: { translation: "{{a}} {{outside}}" },
    } },
    conditional: { alternatives: [{ "enabled == 1": "{{onlyOnMatch}}" }] },
  }), options);
  assert.deepEqual(inputs.get("message").all,
    new Set(["word", "first", "many", "from", "to", "always", "choice", "guard", "override", "x", "y", "other", "next"]));
  assert.deepEqual(inputs.get("message").required, new Set(["from", "to", "always", "choice"]));
  assert.deepEqual(inputs.get("escape"), { all: new Set(["É", "e\u0301"]), required: new Set(["É", "e\u0301"]) });
  assert.deepEqual(inputs.get("cycle"), { all: new Set(["outside"]), required: new Set(["outside"]) });
  assert.deepEqual(inputs.get("conditional"), { all: new Set(["enabled", "onlyOnMatch"]), required: new Set(["enabled"]) });
});

test("nested plural and expression choices compare the caller inputs of the effective fragments", () => {
  const bindings = {
    style: { value: "n", translations: { CARDINALITY_ONE: "{{one}}", CARDINALITY_OTHER: "{{other}}" } },
    one: { translation: "Hi {{name}} {{shortNote}}" },
    other: { translation: "{{formal}}", alternatives: [{ "long == 1": "{{full}}" }] },
    formal: { translation: "Welcome {{name}}" }, full: { translation: "{{name}} {{longNote}}" },
  };
  const { inputs } = compileCatalog(JSON.stringify({
    message: { translation: "{{style}}", placeholders: bindings },
    shadow: { translation: "{{style}}", placeholders: bindings, alternatives: [
      { "disabled == 1": { translation: "{{style}}", placeholders: { one: { translation: "One" } } } },
    ] },
    // Key interpolation accepts extra delimiters and skips malformed and escaped names.
    "}} {{bad name}} \\{{escaped}} {{name}} {{late": { alternatives: [{ "ok == 1": "Ready" }] },
  }), options);
  assert.deepEqual(inputs.get("message"), {
    all: new Set(["n", "long", "name", "shortNote", "longNote"]), required: new Set(["n", "name"]),
  });
  assert.deepEqual(inputs.get("shadow").required, new Set(["disabled", "n"]));
  assert.deepEqual(inputs.get("}} {{bad name}} \\{{escaped}} {{name}} {{late"), {
    all: new Set(["name", "ok"]), required: new Set(["ok"]),
  });
});

test("input contracts respect first-match order and short-circuit reads on the selected path", () => {
  const ordered = {
    translation: "Next",
    alternatives: [{ "showCount == 1": "{{count}} items" }, { "count == 0": "Empty" }],
  };
  const definitions = {
    ordered,
    // Reaching the default can skip the right operand of AND; the default then reads it.
    and: { translation: "{{count}}", alternatives: [{ "showCount == 1 && count == 0": "Empty" }] },
    // Matching the alternative can skip the right operand of OR; its text then reads it.
    or: { translation: "Next", alternatives: [{ "showCount == 1 || count == 0": "{{count}}" }] },
    optionalAnd: { translation: "Next", alternatives: [{ "showCount == 1 && count == 0": "{{count}}" }] },
    optionalOr: { translation: "{{count}}", alternatives: [{ "showCount == 1 || count == 0": "Next" }] },
  };
  const messages = {};
  for (const [key, definition] of Object.entries(definitions)) {
    messages[key] = definition;
    messages[key + "Fragment"] = { translation: "{{display}}", placeholders: { display: definition } };
  }
  // The first match renders the generated count; the second predicate reads the caller's count.
  messages.scoped = { translation: "{{display}}", placeholders: {
    display: ordered, count: { translation: "{{formatted}}" },
  } };
  const { inputs } = compileCatalog(JSON.stringify(messages), options);
  for (const key of Object.keys(definitions)) {
    const required = key.startsWith("optional") ? ["showCount"] : ["showCount", "count"];
    const contract = { all: new Set(["showCount", "count"]), required: new Set(required) };
    assert.deepEqual(inputs.get(key), contract, key);
    assert.deepEqual(inputs.get(key + "Fragment"), contract, key + "Fragment");
  }
  assert.deepEqual(inputs.get("scoped"), {
    all: new Set(["showCount", "count", "formatted"]), required: new Set(["showCount"]),
  });
});

test("fallback coverage includes only entries with a translation on every selectable branch", () => {
  const catalog = compileCatalog(JSON.stringify({
    emptyText: "", template: "{{name}}",
    conditional: { alternatives: [{ "n == 0": "zero" }] },
    covered: { translation: "default", alternatives: [{ "n == 0": "zero" }] },
    nested: { translation: "default", alternatives: [
      { "n > 0": { alternatives: [{ "n == 1": "one" }] } },
    ] },
  }), options);
  assert.deepEqual([...catalog.unconditionalKeys], ["emptyText", "template", "covered"]);
  assert.deepEqual(new Map(catalog.entries).get("template"), ["{{name}}"]);
});

test("the emitted catalog reuses repeated expression trees across messages and fragment alternatives", async () => {
  const expression = "count == 0";
  const expected = "p0: \"literal\"";
  const catalog = compileCatalog(JSON.stringify({
    first: { alternatives: [{ [expression]: expected }] },
    second: { translation: "{{word}}", placeholders: { word: {
      translation: "default", alternatives: [{ [expression]: "zero" }],
    } } },
  }), options);
  const source = catalogModuleSource(catalog);
  assert.equal(source.split(JSON.stringify(expression)).length - 1, 1);
  const { default: makeEntries } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
  const entries = new Map(makeEntries());
  const [firstExpression, translation] = entries.get("first")[2][0];
  const secondExpression = entries.get("second")[1][0][1][2][0][0];
  assert.strictEqual(firstExpression, secondExpression);
  assert.equal(evaluate(firstExpression, { count: 0 }, "en"), true);
  assert.equal(translation, expected);
});
