import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// Differences measured on Java 3.1.0 and confirmed on the published 3.1.2 JAR.
// For the other profile cases, both Java paths already use the profile's expected catalog.
const historical = {
  "fallback-order.english-canonical-parent": { negotiated: "en", direct: "eng-001" },
  "fallback-order.romanian-canonical-parent": { negotiated: "ro", direct: "mo-MD" },
  "fallback-order.romanian-alias-tiebreaker": { negotiated: "ro", direct: "ron-MD" },
  "fallback-order.overridden-alias-region": { negotiated: "fa", direct: "fa-AF" },
  "alias-selection.regional": { negotiated: "mo-MD", direct: "ron-MD", header: "ron-MD" },
  "alias-selection.deprecated": { negotiated: "ro-MD", direct: "ron-MD", header: "ron-MD" },
  "alias-selection.bare": { negotiated: "mo", direct: "ron", header: "ron" },
  "selection.english-structural": { negotiated: "en-Latn-AU", direct: "en-US", header: "en-Latn-AU" },
  "selection.chinese-structural": { negotiated: "zh-Hant-HK", direct: "zh-TW", header: "zh-Hant-HK" },
  "selection.spanish-structural": { negotiated: "es-Latn-MX", direct: "es-ES", header: "es-Latn-MX" },
  "selection.hebrew-header": { negotiated: "he-GB", direct: "he-GB", header: "he" },
  "selection.indonesian-header": { negotiated: "id-GB", direct: "id-GB", header: "id" },
  "selection.yiddish-header": { negotiated: "yi-GB", direct: "yi-GB", header: "yi" },
};

const contents = readFileSync(new URL("../../test/fixtures/locale-fallback-order-v1.json", import.meta.url));
const selectionContents = readFileSync(new URL("../../test/fixtures/locale-selection-v1.json", import.meta.url));
const aliasContents = readFileSync(new URL("../../test/fixtures/locale-alias-selection-v1.json", import.meta.url));
export const aliasProfileSha256 = createHash("sha256").update(aliasContents).digest("hex");
export const selectionProfileSha256 = createHash("sha256").update(selectionContents).digest("hex");
export const fallbackProfile = JSON.parse(contents.toString("utf8"));
fallbackProfile.cases.push(...JSON.parse(selectionContents.toString("utf8")).cases, ...JSON.parse(aliasContents.toString("utf8")).cases);
export const fallbackProfileSha256 = createHash("sha256").update(contents).digest("hex");

export function historicalSelection(row) {
  return historical[row.id] ?? { negotiated: row.expected.matchedLocale, direct: row.expected.matchedLocale };
}

export const changedFallbackCases = fallbackProfile.cases.filter((row) => Object.hasOwn(historical, row.id));
