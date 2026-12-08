import { readFileSync } from "node:fs";

// Observations from the shared VectorOracle, rerun on the release candidate by check-release-pair.
const walkUpdates = JSON.parse(readFileSync(new URL("./walk-vector-updates.json", import.meta.url), "utf8"));
const selectionUpdates = JSON.parse(readFileSync(new URL("./selection-vector-updates.json", import.meta.url), "utf8"));

export function releaseExpected(testCase) {
  if (Object.hasOwn(walkUpdates, testCase.id)) return walkUpdates[testCase.id];
  const updates = selectionUpdates[testCase.id];
  if (!updates) return testCase.expected;
  const expected = structuredClone(testCase.expected);
  for (const [path, previous, current] of updates) {
    const fields = path.split(".");
    const field = fields.pop();
    const parent = fields.reduce((value, name) => value[name], expected);
    if (parent[field] !== previous)
      throw new Error(`Stale Java 3.1.0 selection observation for ${testCase.id} at ${path}`);
    parent[field] = current;
  }
  return expected;
}
