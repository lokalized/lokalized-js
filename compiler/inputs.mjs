import { TokenType } from "../src/internal/expression-tokenizer.js";
import { placeholderNamesIn } from "../src/internal/interpolate.js";

function node() {
  return { parents: [], anyOf: [] };
}

function namedNode(nodes, name) {
  if (!nodes.has(name)) nodes.set(name, node());
  return nodes.get(name);
}

function connect(source, parent) {
  source.parents.push(parent);
  if (parent.anyOf) parent.anyOf.push(source);
}

/** Determine which raw inputs each evaluation path reads, following generated references in scope. */
export function inputsForDefinition(root, predicates) {
  if (!root.placeholders.size && !root.alternatives.length) {
    const names = root.translation?.includes("{{") ? placeholderNamesIn(root.translation) : [];
    return { all: new Set(names), required: new Set(names) };
  }

  const callers = new Map();
  const empty = node();
  const caller = (name) => namedNode(callers, name);

  // On one path, reading an input in any step suffices. Across paths, every
  // path must read it. Keep reverse edges to share work across nested choices and cycles.
  function onPath(steps) {
    if (!steps.length) return empty;
    if (steps.length === 1) return steps[0];
    const path = node();
    for (const step of steps) connect(step, path);
    return path;
  }

  function onEveryPath(paths) {
    if (!paths.length || paths.includes(empty)) return empty;
    if (paths.length === 1) return paths[0];
    const choice = { parents: [], needed: paths.length };
    for (const path of paths) connect(path, choice);
    return choice;
  }

  function predicatePaths({ token, left, right }) {
    if (token.type !== TokenType.AND && token.type !== TokenType.OR) {
      // The expression validator guarantees a comparison between two leaf operands.
      const reads = onPath([left.token, right.token]
        .filter((operand) => operand.type === TokenType.VARIABLE)
        .map((operand) => caller(operand.symbol)));
      return { yes: reads, no: reads };
    }
    const lhs = predicatePaths(left);
    const rhs = predicatePaths(right);
    if (token.type === TokenType.AND) return {
      yes: onPath([lhs.yes, rhs.yes]),
      no: onEveryPath([lhs.no, onPath([lhs.yes, rhs.no])]),
    };
    return {
      yes: onEveryPath([lhs.yes, onPath([lhs.no, rhs.yes])]),
      no: onPath([lhs.no, rhs.no]),
    };
  }

  const outcomes = new Map();
  function orderedChoice(alternatives, fallback, selected) {
    let remaining = fallback;
    // Only a false predicate reaches the remaining alternatives or default.
    for (let i = alternatives.length - 1; i >= 0; --i) {
      const alternative = alternatives[i];
      const expression = alternative.expression;
      if (!outcomes.has(expression)) outcomes.set(expression, predicatePaths(predicates.get(expression).root));
      const { yes, no } = outcomes.get(expression);
      const match = selected(alternative);
      remaining = yes === no
        ? onPath([yes, onEveryPath([match, remaining])])
        : onEveryPath([onPath([yes, match]), onPath([no, remaining])]);
    }
    return remaining;
  }

  const scope = new Map();
  const namesByText = new Map();
  function templateInputs(text) {
    const generated = new Map();
    function references(text) {
      if (!text?.includes("{{")) return empty;
      if (!namesByText.has(text)) namesByText.set(text, placeholderNamesIn(text));
      return onPath(namesByText.get(text).map((name) => scope.has(name) ? namedNode(generated, name) : caller(name)));
    }

    const output = references(text);
    // Each reachable binding is expanded once per scope, including back references.
    for (const [name, target] of generated) {
      const binding = scope.get(name);
      if (binding.kind === "expression") {
        connect(orderedChoice(binding.alternatives, references(binding.translation),
          (alternative) => references(alternative.translation)), target);
      } else {
        const sources = binding.range ? [binding.range.start, binding.range.end] : [binding.value];
        for (const source of sources) connect(caller(source), target);
        connect(onEveryPath(Array.from(binding.translations.values(), references)), target);
      }
    }
    return output;
  }

  function visit(definition) {
    const inherited = new Map();
    for (const [name, binding] of definition.placeholders) {
      if (scope.has(name)) inherited.set(name, scope.get(name));
      scope.set(name, binding);
    }
    const output = orderedChoice(definition.alternatives, templateInputs(definition.translation),
      (alternative) => visit(alternative.definition));
    for (const name of definition.placeholders.keys()) {
      if (inherited.has(name)) scope.set(name, inherited.get(name));
      else scope.delete(name);
    }
    return output;
  }

  const output = visit(root);
  // Mark unconditional steps once. A caller read is also required if its paths
  // meet in every arm of a choice that leads to an unconditional step.
  const unconditional = new Set([output]);
  for (const current of unconditional)
    for (const step of current.anyOf ?? []) unconditional.add(step);
  const required = new Set();
  for (const [input, source] of callers) {
    const pending = [source];
    for (let index = 0; index < pending.length; ++index) {
      const current = pending[index];
      if (unconditional.has(current)) {
        required.add(input);
        break;
      }
      for (const parent of current.parents) {
        if (parent.input !== input) {
          parent.input = input;
          parent.count = 0;
        }
        if (++parent.count === (parent.needed ?? 1)) pending.push(parent);
      }
    }
  }
  return { all: new Set(callers.keys()), required };
}
