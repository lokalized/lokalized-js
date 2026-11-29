import { readFile } from "node:fs/promises";

/** Emit types for exactly the selected entries, combining each key's contracts across locales. */
export async function stringsDeclaration(locales, catalogs) {
  const messages = new Map();
  for (const tag of locales) {
    const catalog = catalogs[tag];
    for (const [key] of catalog.entries) {
      const { all, required } = catalog.inputs.get(key);
      const previous = messages.get(key);
      if (previous) {
        for (const name of all) previous.all.add(name);
        for (const name of required) previous.required.add(name);
      } else messages.set(key, { all: new Set(all), required: new Set(required) });
    }
  }

  const template = await readFile(new URL("./strings.d.ts.in", import.meta.url), "utf8");
  const lines = [
    template.trimEnd().replaceAll("\r\n", "\n"), "",
    "/** Canonical catalog locale tags in the order emitted by the compiler. */",
    `export declare const supportedLocales: readonly ${JSON.stringify(locales)};`, "",
    "/** Caller inputs by key. A field is required if any locale always reads it. */",
    "export type MessageInputs = {",
  ];
  const requiredKeys = [];
  for (const key of [...messages.keys()].sort()) {
    const { all, required } = messages.get(key);
    const properties = [...all].sort().map((name) =>
      `readonly ${JSON.stringify(name)}${required.has(name) ? "" : "?"}: unknown`);
    const record = properties.length ? `{ ${properties.join("; ")} }` : "Readonly<Record<string, never>>";
    const quoted = JSON.stringify(key);
    lines.push(`  readonly ${quoted}: ${record};`);
    if (required.size) requiredKeys.push(quoted);
  }
  lines.push("};", `type RequiredMessageKey = ${requiredKeys.join(" | ") || "never"};`, "");
  return lines.join("\n");
}
