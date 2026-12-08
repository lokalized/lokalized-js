import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const destination = join(root, "packages/compiler");

const scratch = mkdtempSync(join(destination, ".tmp-compiler-"));

// Keep checkout and installed imports identical. Replace each file atomically
// so a second pack from this checkout sees complete sources during prepack.
function copy(file) {
  const staged = join(scratch, "file");
  copyFileSync(join(root, file), staged);
  mkdirSync(dirname(join(destination, file)), { recursive: true });
  renameSync(staged, join(destination, file));
}

function copySources(directory, allowed) {
  const target = join(destination, directory);
  mkdirSync(target, { recursive: true });
  const names = new Set();
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) copySources(path, allowed);
    else if (entry.isFile() && allowed.test(entry.name)) copy(path);
    else continue;
    names.add(entry.name);
  }
  for (const name of readdirSync(target)) {
    if (!names.has(name)) rmSync(join(target, name), { recursive: true, force: true });
  }
}

try {
  copySources("src", /\.js$/);
  copySources("compiler", /(?:\.mjs|\.d\.ts\.in)$/);
  for (const file of ["LICENSE", "NOTICE", "THIRD-PARTY-NOTICES.md",
    "examples/precompiled/index.html", "examples/readme/books/pt-BR.json"]) copy(file);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
