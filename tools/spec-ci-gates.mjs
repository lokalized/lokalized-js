import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SPEC_GATE_EXCLUSIONS = [
  { gate: "check:allowlist", why: "resolves the plan through scripts/planning-path.mjs; exits 2 when it is absent" },
  { gate: "check:surface", why: "resolves the plan through scripts/planning-path.mjs; exits 2 when it is absent" },
  { gate: "check:registry", why: "resolves the plan through scripts/planning-path.mjs; exits 2 when it is absent" },
  { gate: "check:documentation-topics", why: "derives the obligation from the plan's milestone rows; exits 2 without it" },
  { gate: "check:parity-obligations", why: "derives plan 8.5's bullets from the plan text; exits 2 without it" },
  // Since A30 `check:iana` is the JDK CHECK on data a JDK-free generator produced (that generator's
  // own `--check` is `check:iana-registry`, which CI runs). Re-measured 2026-09-23: exit 2, status
  // `cannot-run`, naming the JDK path — it used to exit 1.
  { gate: "check:iana", why: "drives the pinned JDK against lokalized-java's classes and the registry-generated artifact; exits 2 (status cannot-run) naming the JDK path" },
  { gate: "check:vectors", why: "drives the pinned JDK to re-emit the corpus; exits 1 naming the JDK path" },
  { gate: "check:datalock", why: "hashes real source files out of the sibling lokalized-java, which CI does not check out; exits 1 with ENOENT naming GeneratedCldrLocaleData.java" },
];

/** Return the upstream checks in their declared order, validating the complete inventory first. */
export function ciSpecGates(scripts) {
  const gates = scripts.check.split("&&").map((command) => {
    const name = /^npm run (check:[\w:-]+)$/.exec(command.trim())?.[1];
    if (!name || !Object.hasOwn(scripts, name)) throw new Error(`cannot account for spec check: ${command.trim()}`);
    return name;
  });
  const excluded = new Set(SPEC_GATE_EXCLUSIONS.map(({ gate }) => gate));
  for (const name of excluded) {
    if (!gates.includes(name)) throw new Error(`obsolete spec gate exclusion: ${name}`);
  }
  return gates.filter((name) => !excluded.has(name));
}

// CI runs this in the pinned lokalized-spec checkout.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  const gates = ciSpecGates(scripts);
  for (const { gate, why } of SPEC_GATE_EXCLUSIONS) console.log(`Excluded ${gate}: ${why}`);
  for (const name of gates) execFileSync("npm", ["run", name], { stdio: "inherit" });
}
