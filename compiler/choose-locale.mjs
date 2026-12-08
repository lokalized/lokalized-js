import { parseJdkTag, renderJdkTag } from "../src/internal/locale-jdk-tag.js";

// Browser preference lists are ordered language tags, not weighted HTTP language ranges.
// Keep this module out of strings.js so exact-locale consumers never download it.
export function createLocaleChooser(spellings, fallback, maxSubtags) {
  const available = new Map(spellings);
  return function chooseLocale(preferredLocales) {
    if (!Array.isArray(preferredLocales)) throw new TypeError("preferredLocales must be an array");
    for (const preference of preferredLocales) {
      if (typeof preference !== "string") continue;
      const tag = preference.toLowerCase();
      if (available.has(tag)) return available.get(tag);
      const parsed = parseJdkTag(tag);
      if (!parsed.wellFormed) continue;
      // A long private-use suffix can never match beyond the longest compiled
      // spelling. Bound the parent walk before building candidate strings.
      const subtags = renderJdkTag(parsed).toLowerCase().split("-", maxSubtags);
      while (subtags.length > 0) {
        const match = available.get(subtags.join("-"));
        if (match !== undefined) return match;
        // RFC 4647 lookup removes a trailing extension or private-use singleton
        // with its final subtag, so it never matches a dangling "u" or "x".
        subtags.pop();
        if (subtags.at(-1)?.length === 1) subtags.pop();
      }
    }
    return fallback;
  };
}
