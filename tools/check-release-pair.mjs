// Run the shared behavioral vectors and the JS lookup differential on one candidate JAR.
// The checked-in 3.1.0 oracle and the historical differential record stay reproducible.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { releaseExpected } from "./lookup-diff/release-expectations.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const spec = resolve(process.env.LOKALIZED_SPEC_DIR ?? join(root, "../lokalized-spec"));
const java = resolve(process.env.LOKALIZED_CANDIDATE_JAVA_DIR ?? join(root, "../lokalized-java"));
const jdk = process.env.LOKALIZED_ORACLE_JDK ?? "/Users/agents/Java/amazon-corretto-21.jdk/Contents/Home";
const candidateVersion = "3.1.3";
const jarFor = (dir, version) => join(dir, `target/lokalized-${version}.jar`);
const work = mkdtempSync(join(tmpdir(), "lokalized-release-pair-"));
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

try {
  for (const name of ["locale-fallback-order", "locale-selection", "locale-alias-selection"])
    assert.deepEqual(readJson(join(root, `test/fixtures/${name}-v1.json`)),
      readJson(join(spec, `generated/${name}/v1.json`)), name);
  assert.deepEqual(readJson(join(root, "tools/lookup-diff/selection-vector-updates.json")),
    readJson(join(spec, "generated/locale-selection/java-3.1.0-to-3.1.3.json")), "selection corrections");
  const scratchSpec = join(work, "spec");
  for (const name of ["tools/vector-oracle", "cases", "fixtures", "symbol-allowlist.json"])
    cpSync(join(spec, name), join(scratchSpec, name), { recursive: true });

  function observe(dir, version) {
    const checkout = join(work, version);
    const classes = join(checkout, "target/classes");
    mkdirSync(classes, { recursive: true });
    execFileSync(join(jdk, "bin/jar"), ["xf", jarFor(dir, version)], { cwd: classes, stdio: "inherit" });
    const properties = readFileSync(join(classes, "META-INF/maven/com.lokalized/lokalized/pom.properties"), "utf8");
    assert.ok(properties.split(/\r?\n/).includes(`version=${version}`), `wrong JAR for Java ${version}`);
    symlinkSync(join(dir, "src"), join(checkout, "src"), "dir");
    execFileSync(process.execPath, [join(scratchSpec, "tools/vector-oracle/build.mjs"), "--write"], {
      env: { ...process.env, LOKALIZED_JAVA_DIR: checkout }, stdio: "inherit",
    });
    return readJson(join(scratchSpec, "generated/behavioral-vectors.json"));
  }
  const historical = readJson(join(spec, "generated/behavioral-vectors.json"));
  // Java's filesystem loader preserves DirectoryStream iteration order. A different
  // filesystem can legitimately report a different first failing filename or warning order.
  // Compare these observations to the same JDK, filesystem and historical implementation.
  const reference = process.env.LOKALIZED_JAVA_DIR
    ? observe(resolve(process.env.LOKALIZED_JAVA_DIR), "3.1.0") : historical;
  assert.equal(reference.oracle.librarySourcesSha256, historical.oracle.librarySourcesSha256, "wrong reference Java sources");
  assert.equal(reference.cases.length, historical.cases.length, "reference case inventory differs");
  const current = observe(java, candidateVersion);
  assert.deepEqual(current.fixtures, historical.fixtures, "fixture inventory differs");
  assert.equal(current.cases.length, historical.cases.length, "case inventory differs");
  let changes = 0;
  for (const [i, recorded] of historical.cases.entries()) {
    let expected = releaseExpected(recorded);
    const sameHost = reference.cases[i];
    if (["load", "loadClasspath", "loadClasspathResources"].includes(recorded.operation)) {
      assert.deepEqual({ ...sameHost, expected: recorded.expected }, recorded, recorded.id);
      expected = sameHost.expected;
    } else {
      assert.deepEqual(sameHost, recorded, `Java 3.1.0 reference ${recorded.id}`);
    }
    assert.deepEqual(current.cases[i], { ...recorded, expected }, recorded.id);
    if (!isDeepStrictEqual(sameHost.expected, expected)) changes++;
  }
  console.log(`Java 3.1.3 matched all ${current.cases.length} vectors, including ${changes} corrections from 3.1.0.`);
  execFileSync(process.execPath, [join(root, "tools/conformance.mjs")], {
    env: { ...process.env, LOKALIZED_SPEC_DIR: spec }, cwd: root, stdio: "inherit",
  });
  execFileSync(process.execPath, [join(root, "tools/lookup-diff/run.mjs"), "--release-candidate"], {
    env: { ...process.env, LOKALIZED_JAR: jarFor(java, candidateVersion), LOKALIZED_JAVA_DIR: java, LOKALIZED_SPEC_DIR: spec }, cwd: root, stdio: "inherit",
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}
