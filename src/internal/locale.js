// @ts-check
/**
 * The locale kernel.
 *
 * Two channels live here and they are deliberately separate:
 *
 * - `matchFor` is the DIAGNOSTIC channel — Java's strict single-locale negotiation, reporting what a
 *   delivery would have to fetch.
 * - `candidateChain` is the RESOLUTION channel — the order per-key lookup actually attempts.
 *
 * They legitimately disagree. A `zh-TW` request can select `zh-Hant` while resolution walks
 * `[zh-TW, zh-Hant, en]` and never visits a loaded `zh` that holds the key.
 */

import {
	canonicalLanguageTag,
	equivalentTags,
	fallbackLocaleTagsFor,
	hasUndeterminedLanguage,
	isKnownLanguageTag,
	isPrivateUseLanguageTag,
	languageScriptForLikelySubtag,
	likelySubtagFor,
} from "./locale-cldr.js";
import { isReadonlyMap } from "./readonly-map.js";
import { LOCALE_INGRESS_DESCRIPTION, requireJdkWellFormedLocale, jdkLocaleWellFormed, javaSplit, jdkLanguageSubtag, jdkLanguageTag, parseJdkTag, renderJdkTag } from "./locale-jdk-tag.js";
import { decodeIdentityEquivalents, decodeRegionVariantEquivalents } from "../data/iana-identity-equivalents.js";

/**
 * IANA language-range equivalences — what lokalized-java's parse materializes as extra ranges, which
 * Java's kernel then treats as interchangeable "identities" of the request.
 *
 * This is NOT CLDR alias data and the two genuinely disagree: it is the reason a `sgn-NO` request
 * selects a loaded `nsl` even though CLDR maps `sgn-NO` to `nsi`. Java consults both tables, so a
 * port that has only the CLDR aliases gets that case wrong.
 *
 * **GENERATED FROM THE PINNED IANA REGISTRY, AMENDMENT A30.** lokalized-spec generates
 * `generated/iana-language-equivalences.json` from the registry snapshot with no JDK, and
 * `tools/gen-iana-data.js` encodes it into two modules: the FULL table behind `lokalized/negotiate`,
 * and this DIRECT-MATCH PROJECTION in `src/data/iana-identity-equivalents.js`. lokalized-java 3.1.0
 * generates its default `LanguageRangeEquivalents.IANA_REGISTRY` table from the same snapshot, and
 * lokalized-spec's `npm run check:iana` checks the two equal key by key. There is one table now, not
 * the JDK's plus a registry delta.
 *
 * THE PROJECTION keeps only members `normalizeTag` leaves unchanged, and only classes left with two
 * or more of them, because every range this kernel builds is an already-normalized locale tag and
 * every identity is compared against a normalized catalog tag: grandfathered forms (`art-lojban`) and
 * extlang forms (`zh-cmn`) have been collapsed before they get here. Exact AS MEASURED, not by
 * construction — `test/locale.test.js` compares this door with the whole-list door, which walks the
 * full table, over every registry subtag crossed with every region/variant subtag, and pins the Java
 * rows the shared expansion cannot see.
 *
 * Each key maps to the OTHER members of its class, key excluded, class order kept — the shape of
 * lokalized-java's `IanaLanguageEquivalents.LANGUAGE_EQUIVALENTS`. The inline table this replaced
 * (`IANA_RANGE_EQUIVALENTS`, 277 rows) mapped each key to the whole list `parse` returned, key and
 * region/variant substitutions included, and the rename is there so the change of shape cannot be
 * read past.
 *
 * @type {Map<string, string[]>}
 */
export const IANA_IDENTITY_EQUIVALENTS = /* @__PURE__ */ decodeIdentityEquivalents();

/**
 * `sun.util.locale.LocaleEquivalentMaps.regionVariantEquivMap`, in the ORDER
 * `getEquivalentForRegionAndVariant` walks it — generated, from the spec artifact's
 * `regionVariantEquivalents`.
 *
 * FOURTEEN ENTRIES, and the ORDER IS OBSERVABLE: the walk returns on the FIRST subtag that occurs in
 * the range, so a range carrying two of them (`sgn-de-fr` holds `-de` and `-fr`) answers differently
 * under a different order. The registry states the seven pairs one way and in no order; the ORDER is
 * the JDK's `HashMap` iteration order, authored once in lokalized-spec
 * `tools/iana-oracle/jdk-compatibility.json`, hashed into the lock, and compared against the running
 * JDK's own map by `npm run check:iana`.
 *
 * **THIS REVERSES A DECISION TAKEN AT M7 CLOSE**, which kept the table a source literal in
 * `src/negotiate/index.js` on two grounds: there was no upstream artifact to pin (its source was a
 * JDK-internal class reachable only by reflection), and a generated copy would be a third
 * transcription of something only an executing JDK could state. Amendment A30 removed both: the spec
 * now publishes the pairs as data under a lock, and the JDK is one of the checks rather than the
 * source. The pairs also moved from `negotiate` to the kernel, because the single-locale door needs
 * them too (see `REDUCED_RANGE_EQUIVALENTS`).
 *
 * @type {readonly (readonly [string, string])[]}
 */
const REGION_VARIANT_EQUIVALENTS = /* @__PURE__ */ decodeRegionVariantEquivalents();

/** `Integer.MIN_VALUE`, the sentinel `getExtentionKeyIndex` returns for "no singleton extension". */
const NO_EXTENSION_KEY = -2147483648;

/**
 * `sun.util.locale.LocaleMatcher#getExtentionKeyIndex`, verbatim, misspelling included.
 *
 * It reports the index of the hyphen that introduces a SINGLETON subtag (`-x-`, `-u-`, …), found by
 * looking for two hyphens two characters apart. Java's `i - index` overflows on the first hyphen
 * because `index` starts at `Integer.MIN_VALUE`; the overflowed value cannot be 2 for any reachable
 * `i`, so the JS arithmetic — which does not overflow — takes the same branch on every input.
 *
 * @param {string} text
 * @returns {number}
 */
function extensionKeyIndex(text) {
	let index = NO_EXTENSION_KEY;

	for (let position = 1; position < text.length; ++position)
		if (text[position] === "-") {
			if (position - index === 2) return index;
			index = position;
		}

	return NO_EXTENSION_KEY;
}

/**
 * `sun.util.locale.LocaleMatcher#getEquivalentForRegionAndVariant`, verbatim.
 *
 * A SUBSTRING SEARCH, not a suffix test: the subtag may sit anywhere in the range as long as it ends
 * at the range's end or at a hyphen, and as long as it is not inside a singleton extension. So
 * `de-DE` yields `de-dd`, `sgn-be-fr` yields `sgn-be-fx`, and `de-x-fr` yields nothing.
 *
 * @param {string} range lowercased
 * @returns {string | null}
 */
function equivalentForRegionAndVariant(range) {
	const keyIndex = extensionKeyIndex(range);

	for (const [subtag, equivalent] of REGION_VARIANT_EQUIVALENTS) {
		const index = range.indexOf(subtag);
		if (index === -1) continue;
		if (keyIndex !== NO_EXTENSION_KEY && index > keyIndex) continue;

		const end = index + subtag.length;
		if (range.length === end || range[end] === "-")
			return range.slice(0, index) + equivalent + range.slice(end);
	}

	return null;
}

/**
 * lokalized-java's `IanaLanguageEquivalents#expansionsFor` — the ranges one range adds, in the order
 * they are COMPUTED. A parse inserts each unseen one at the range's index plus one, so as a list they
 * appear in reverse.
 *
 * Two arms, and both are the JDK's `LanguageRange.parse` semantics with the language table swapped
 * for the registry's:
 *
 *  1. the range's own region/variant substitution, if any;
 *  2. for the LONGEST hyphen-bounded prefix of the range that is a key of `languageEquivalents`, each
 *     OTHER member of its class, in class order, with the rest of the range carried across — each
 *     followed immediately by ITS OWN region/variant substitution, if any. The walk drops one trailing
 *     subtag at a time and stops at the first key it finds, so `sgn-be-fr-x-a` finds `sgn-be-fr` and
 *     yields `sfb-x-a`, and `no-bok-no` finds `no-bok` and yields `nb-no`; an exact lookup finds
 *     neither.
 *
 * ONE ALGORITHM, TWO TABLES. `lokalized/negotiate`'s `parseLanguageRanges` runs it over the full
 * registry table; the single-locale door below runs it over the direct-match projection. The nested
 * step in arm 2 is what makes `mgp-BU` reach a loaded `mrd-MM` (the language equivalent AND the
 * region substitution in one range), and it is invisible to any comparison of the two doors because
 * both share it: `test/locale.test.js` pins the Java rows for that, and `test/iana-model-parity.test.js`
 * holds the whole parse to lokalized-spec's `tools/iana-oracle/model.mjs`.
 *
 * @param {string} range lowercased
 * @param {ReadonlyMap<string, readonly string[]>} languageEquivalents each member to the OTHER
 *   members of its class, in class order
 * @returns {string[]}
 */
export function languageRangeExpansions(range, languageEquivalents) {
	/** @type {string[]} */
	const expansions = [];
	const own = equivalentForRegionAndVariant(range);
	if (own !== null) expansions.push(own);

	let prefix = range;

	while (prefix.length > 0) {
		const others = languageEquivalents.get(prefix);

		if (others !== undefined) {
			const suffix = range.slice(prefix.length);

			for (const other of others) {
				const equivalent = other + suffix;
				expansions.push(equivalent);
				const nested = equivalentForRegionAndVariant(equivalent);
				if (nested !== null) expansions.push(nested);
			}

			break;
		}

		const index = prefix.lastIndexOf("-");
		if (index === -1) break;
		prefix = prefix.slice(0, index);
	}

	return expansions;
}

/**
 * A language range and its weight, between zero and one.
 * Library-produced range records are frozen.
 *
 * @typedef {Readonly<{ range: string, weight: number }>} WeightedLanguageRange
 */

/**
 * Locale negotiation result. `languageRange` identifies the selected request
 * range and accepts either a string (weight 1) or a `{ range, weight }` record.
 * Library-produced results use the weighted record.
 *
 * @typedef {Readonly<{
 *   matchType: "none"|"exact"|"canonical"|"cldr-fallback"|"likely-subtag"|"extended-range"|"primary-language"|"wildcard",
 *   locale: string | null,
 *   isMatch: boolean,
 *   fallbackLocale: string,
 *   consideredLocales: readonly string[],
 *   effectiveWeight: number | null,
 *   languageRange: string | WeightedLanguageRange | null,
 *   requestedLanguageRanges: readonly WeightedLanguageRange[],
 * }>} LocaleMatchResult
 *
 */

/**
 * A `TiebreakerMap`, in either accepted shape and read-only in both. The arrays are
 * `readonly` because `createStrings` hands this a frozen snapshot: see `safeTiebreakers` there.
 *
 * @typedef {ReadonlyMap<string, readonly string[]> | Readonly<Record<string, readonly string[]>> | null | undefined} Tiebreakers
 */

const CATEGORY_WILDCARD = 0;
const CATEGORY_PRIMARY_LANGUAGE = 1;
const CATEGORY_LIKELY_SUBTAG = 2;
const CATEGORY_CLDR_FALLBACK = 3;
const CATEGORY_DIRECT_STRUCTURAL = 4;
const CATEGORY_CANONICAL = 5;
const CATEGORY_EXACT = 6;

/**
 * Locale-range specificity, ordered by category first so an arbitrarily long range can never spill
 * into a stronger category. Java also compares two specificities against each other to pick a
 * governing range; with one member there is nothing to compare, so only the category predicates
 * survive the reduction.
 *
 * @typedef {object} Specificity
 * @property {number} category
 * @property {number} structuralDepth
 * @property {number} fallbackDistance
 */

/**
 * @param {number} category
 * @param {number} structuralDepth
 * @param {number} fallbackDistance
 * @returns {Specificity}
 */
function specificity(category, structuralDepth, fallbackDistance) {
	return { category, structuralDepth, fallbackDistance };
}

/** @param {Specificity} value */
function isAnchor(value) {
	return value.category > CATEGORY_LIKELY_SUBTAG;
}

/** @param {Specificity} value */
function isHeuristic(value) {
	return value.category === CATEGORY_LIKELY_SUBTAG || value.category === CATEGORY_PRIMARY_LANGUAGE;
}

/** @param {Specificity} value */
function isEligibleForExclusion(value) {
	return value.category === CATEGORY_DIRECT_STRUCTURAL || value.category === CATEGORY_CANONICAL ||
		value.category === CATEGORY_EXACT;
}

/**
 * `LanguageRangeSpecificity#isSyntactic` (`DefaultStrings.java:3137`). EXACT and DIRECT_STRUCTURAL
 * are the two relationships a member establishes from the tag's own spelling; every other category
 * is derived from CLDR data and is therefore the semantic member's alone.
 *
 * @param {Specificity} value
 */
function isSyntactic(value) {
	return value.category === CATEGORY_EXACT || value.category === CATEGORY_DIRECT_STRUCTURAL;
}

/**
 * `LanguageRangeSpecificity#compareTo` (`DefaultStrings.java:3145`), whole. Category first, so an
 * arbitrarily long range can never spill into a stronger category; then structural depth ASCENDING,
 * so the deeper (more constrained) range is the more specific; then fallback distance REVERSED, so
 * a NEARER CLDR fallback is the more specific.
 *
 * The single-member reduction never needed this: with one member there is no second cell to compare.
 *
 * @param {Specificity} first
 * @param {Specificity} second
 * @returns {number} positive when `first` is more specific than `second`
 */
function compareSpecificity(first, second) {
	if (first.category !== second.category) return first.category < second.category ? -1 : 1;
	if (first.structuralDepth !== second.structuralDepth) return first.structuralDepth < second.structuralDepth ? -1 : 1;
	if (first.fallbackDistance === second.fallbackDistance) return 0;
	return second.fallbackDistance < first.fallbackDistance ? -1 : 1;
}

/**
 * Java's `String#compareTo`, which JavaScript's relational operators already reproduce for the
 * BMP-only tags CLDR uses. Sorting supported locales by this order is observable through
 * `consideredLocales` and through every "first candidate wins" tie-break.
 *
 * EXPORTED because `createStrings` sorts the same list for the same reason — Java's
 * `Comparator.comparing(Locale::toLanguageTag)` at `DefaultStrings.java:304-314`. It had a private
 * copy; a second spelling of one Java comparator is a divergence waiting to happen in a place the
 * corpus cannot see, because a reordering only changes an answer when two catalogs tie.
 *
 * @param {string} first
 * @param {string} second
 */
export function compareTags(first, second) {
	return first < second ? -1 : first > second ? 1 : 0;
}

/**
 * The loaded locale set in the order Java holds it: a `Map` key set (so duplicate-free) sorted by
 * `Locale#toLanguageTag`. `consideredLocales` reports this list verbatim, so both properties are
 * observable.
 *
 * @param {Iterable<string>} supported
 * @returns {string[]}
 */
function sortedSupportedTags(supported) {
	return [...new Set(supported)].sort(compareTags);
}

/** @param {string} value */
function lower(value) {
	return value.toLowerCase();
}

/**
 * @param {string} first
 * @param {string} second
 */
function equalsIgnoreCase(first, second) {
	return first.toLowerCase() === second.toLowerCase();
}

// ---------------------------------------------------------------------------------------------
// Contract surface
// ---------------------------------------------------------------------------------------------

/**
 * Canonical BCP-47 form, reproducing the loader's selective rewriting: JDK legacy codes
 * (`iw`→`he`, `in`→`id`, `ji`→`yi`), grandfathered tags (`i-klingon`→`tlh`), the extlang collapse
 * (`zh-cmn`→`cmn`), and subtag casing (`nb-no`→`nb-NO`). CLDR aliases are deliberately NOT applied:
 * `mo` stays `mo`.
 *
 * @param {string} tag
 * @returns {string}
 * @throws {RangeError} if the tag is not well-formed BCP-47
 */
export function normalizeTag(tag) {
	if (typeof tag !== "string" || tag.length === 0)
		throw new RangeError("A locale tag must be a non-empty string");

	const parts = parseJdkTag(tag);

	if (!parts.wellFormed)
		throw new RangeError(`Locale tag '${tag}' is not a well-formed IETF BCP 47 locale`);

	return renderJdkTag(parts);
}

/**
 * The normalized primary language of a tag, or `""` when it has none (undetermined and private-use
 * tags). This is Java's `LocaleUtils.normalizedLanguage`: it canonicalizes the whole tag through
 * CLDR first, so compound aliases such as `aa-Saaho` → `ssy` resolve as well as one-subtag ones.
 *
 * @param {string} tag
 * @returns {string}
 */
export function primaryLanguage(tag) {
	const jdkTag = jdkLanguageTag(tag);
	const parts = parseJdkTag(tag);
	let language = parts.extlangs.length > 0 ? (parts.extlangs[0] ?? "") : parts.language;

	if (language === "und") language = "";
	if (language.length === 0 || language === "*") return "";

	return languageForCanonicalTag(canonicalLanguageTag(jdkTag));
}

/**
 * @param {string} canonicalTag
 * @returns {string}
 */
function languageForCanonicalTag(canonicalTag) {
	const lowered = canonicalTag.toLowerCase();

	if (lowered === "x" || lowered.startsWith("x-")) return "";

	const separatorIndex = canonicalTag.indexOf("-");
	const language = separatorIndex < 0 ? canonicalTag : canonicalTag.slice(0, separatorIndex);

	if (language.length === 0 || language.toLowerCase() === "und") return "";

	return language;
}

/**
 * The CLDR parent walk from `tag`, excluding the tag itself and excluding `root`.
 *
 * This is the whole walk lokalized-java calls `fallbackLocalesFor`, not just the explicit
 * parentLocales edges: declared parents, then subtag truncation that stops at a likely-script
 * boundary, then the tag's CLDR-canonical form and its parents, plus the Norwegian macrolanguage
 * bridge (`nb` <-> `no`). `candidateChain` seeds itself from exactly this list.
 *
 * @param {string} tag
 * @returns {string[]}
 */
export function parentChain(tag) {
	const normalized = normalizeTag(tag);
	return fallbackLocaleTagsFor(normalized).filter((candidate) => candidate !== normalized);
}

/**
 * Likely-subtags maximization to a full language-script-region triple.
 *
 * @param {string} tag
 * @returns {string}
 * @throws {RangeError} if the tag cannot be maximized
 */
export function maximize(tag) {
	const normalized = normalizeTag(tag);
	const maximized = likelySubtagFor(normalized);

	if (maximized === null)
		throw new RangeError(`Locale tag '${tag}' has no likely-subtag maximization`);

	return maximized;
}

// ---------------------------------------------------------------------------------------------
// Language-range statics
// ---------------------------------------------------------------------------------------------

/**
 * Removes noninitial wildcard subtags, which RFC 4647 ignores during extended filtering.
 * @param {string} range
 */
function normalizedExtendedLanguageRange(range) {
	const subtags = javaSplit(range);
	let normalized = subtags[0] ?? "";

	for (let index = 1; index < subtags.length; ++index)
		if (subtags[index] !== "*") normalized += "-" + (subtags[index] ?? "");

	return normalized;
}

/** @param {string} range */
function structuralConstraintCountFor(range) {
	let constraintCount = 0;
	let subtagStart = 0;

	for (let index = 0; index <= range.length; ++index) {
		if (index < range.length && range.charAt(index) !== "-") continue;
		if (!(index - subtagStart === 1 && range.charAt(subtagStart) === "*")) ++constraintCount;
		subtagStart = index + 1;
	}

	return constraintCount;
}

/** @param {string} range */
function canonicalLanguageRangeIdentity(range) {
	return lower(range.includes("*") ? range : canonicalLanguageTag(range));
}

/** @param {string} subtag */
function isAlphabeticSubtag(subtag) {
	return /^[A-Za-z]+$/.test(subtag);
}

/**
 * The BCP-47 extlang form `Locale#forLanguageTag` materializes, when the conversion is lossless and
 * the result is a tag CLDR knows.
 * @param {string} range
 * @returns {string | null}
 */
function extlangEquivalentLanguageRangeFor(range) {
	if (range.includes("*")) return null;

	const subtags = javaSplit(range);
	const first = subtags[0] ?? "";
	const second = subtags[1] ?? "";

	if (subtags.length < 2 || (first.length !== 2 && first.length !== 3) || !isAlphabeticSubtag(first) ||
		second.length !== 3 || !isAlphabeticSubtag(second))
		return null;

	let candidate = lower(second);

	for (let index = 2; index < subtags.length; ++index) candidate += "-" + (subtags[index] ?? "");

	if (!isKnownLanguageTag(candidate) || !equalsIgnoreCase(jdkLanguageTag(range), candidate)) return null;

	return candidate;
}

/**
 * `DefaultStrings#addParsedLanguageRangeIdentities`, whose body is lokalized-java's own parse of the
 * one range (`IanaLanguageEquivalents.parse` on the default `IANA_REGISTRY` setting) — so this is the
 * IANA equivalence expansion, not a CLDR alias lookup.
 *
 * The DEFAULT resolver parses over the direct-match projection (`IANA_IDENTITY_EQUIVALENTS`), which
 * is all the locale ingress can ever need: the ranges `matchFor` builds are normalized locale tags,
 * so the members dropped from the projection are unreachable from it. `lokalized/negotiate` supplies
 * the full registry parse instead, because a RAW RFC 4647 range is not a normalized tag and reaches
 * entries the projection does not carry. Two corpus cases prove that is not hypothetical:
 * `no-bok-no` expands through `no-bok -> nb` and `sgn-be-fr-x-a` through `sgn-be-fr -> sfb`, and
 * neither key survives the projection.
 *
 * IT IS A PARSE OF ONE RANGE, and the shape is Java's rather than a table lookup's: the range itself
 * first, then each unseen expansion `languageRangeExpansions` computes, spliced in at index 1 — so in
 * reverse of computation order, exactly where `parse` puts them.
 *
 * **TWO LIVE DIVERGENCES FROM JAVA HAVE LIVED HERE, AND BOTH WERE THE LOOKUP SHAPE, NOT THE KEYS.**
 *  - Until M-R S13 it was an EXACT lookup where Java walks the longest known PREFIX, so
 *    `matchFor("mgp-001")` over a loaded `mrd-001` answered `none` where Java answers `CANONICAL`
 *    (48 divergent rows, six of them predating the registry work: `nsl`/`sgn-no`).
 *  - Until A30 the table it walked was pre-expanded — each key mapped to the whole list `parse`
 *    returned for it, region/variant substitutions included — so a language equivalent COMBINED with
 *    a region or variant substitution existed only for the combinations its probe space happened to
 *    include. MEASURED against lokalized-java 3.1.0 on the pinned JDK, over `test/locale.test.js`'s
 *    door grid (every full-table key with no suffix, `-x-a` and each region/variant subtag; each
 *    normalized member of its parse offered as a catalog beside a fallback: 22,493 pairs): 88
 *    answered `none` here and `CANONICAL` in Java — mgp/mrd 28, mrh/shl 28, enm/yol 28, nsl/sgn-no 4
 *    (`mgp-BU` over a loaded `mrd-MM`, `mrh-BU` over `shl-MM`, `yol-heploc` over `enm-alalc97`,
 *    `nsl-heploc` over `sgn-NO-alalc97`). Computing the substitution per range, as Java does, answers
 *    all 22,493 as Java does. The corpus and `diff:lookup` could see neither; `test/locale.test.js`
 *    pins the Java rows.
 *
 * **WALKING A PROJECTION IS SAFE HERE, AND IT IS CHECKABLE RATHER THAN ARGUABLE.** The hazard would
 * be a walk that stops at a SHORTER prefix than Java's walk over the full table and substitutes at
 * the wrong boundary. `tools/gen-iana-data.js` refuses to emit a projection in which a dropped
 * full-table key has a kept shorter prefix (measured: none), and every projection key is a full-table
 * key — so this walk either finds Java's prefix or finds nothing. What remains is a MISS, never a
 * wrong answer: the dropped keys (`no-bok`, `sgn-be-fr`) and dropped class members (`sgn-nsl`) cannot
 * name a loaded catalog anyway, because a catalog tag has been through `normalizeTag`.
 *
 * @typedef {(range: string) => readonly string[] | null} RangeEquivalentResolver
 */

/** @type {RangeEquivalentResolver} */
const REDUCED_RANGE_EQUIVALENTS = (range) => {
	const lowered = lower(range);
	const parsed = [lowered];
	const seen = new Set(parsed);

	for (const equivalent of languageRangeExpansions(lowered, IANA_IDENTITY_EQUIVALENTS))
		if (!seen.has(equivalent)) {
			seen.add(equivalent);
			parsed.splice(1, 0, equivalent);
		}

	return parsed;
};

/**
 * @param {string} range
 * @param {Set<string>} identities
 * @param {RangeEquivalentResolver} rangeEquivalents
 */
function addParsedLanguageRangeIdentities(range, identities, rangeEquivalents) {
	for (const equivalent of rangeEquivalents(range) ?? [range]) identities.add(lower(equivalent));
}

/**
 * @param {string} range
 * @param {RangeEquivalentResolver} rangeEquivalents
 * @returns {Set<string>}
 */
function languageRangeIdentitiesFor(range, rangeEquivalents) {
	/** @type {Set<string>} */
	const identities = new Set([lower(range)]);
	addParsedLanguageRangeIdentities(range, identities, rangeEquivalents);

	const extlangEquivalentRange = extlangEquivalentLanguageRangeFor(range);

	if (extlangEquivalentRange !== null) {
		identities.add(lower(extlangEquivalentRange));
		addParsedLanguageRangeIdentities(extlangEquivalentRange, identities, rangeEquivalents);
	}

	return identities;
}

/** @param {string} range */
function recognizedLanguageTagConstraintCountFor(range) {
	if (!isKnownLanguageTag(range)) return 1;

	const parts = parseJdkTag(canonicalLanguageTag(range));
	let language = parts.extlangs.length > 0 ? (parts.extlangs[0] ?? "") : parts.language;

	if (language === "und") language = "";

	let constraintCount = language.length === 0 ? 0 : 1;

	if (parts.script.length > 0) ++constraintCount;
	if (parts.region.length > 0) ++constraintCount;

	return Math.max(constraintCount, 1);
}

/**
 * @param {string} range
 * @param {boolean} knownTag
 * @param {boolean} containsWildcard
 * @param {Set<string>} equivalentRanges
 * @returns {string}
 */
function semanticLanguageRangeForDerivedMatching(range, knownTag, containsWildcard, equivalentRanges) {
	if (containsWildcard || knownTag) return range;

	const jdkTag = jdkLanguageTag(range);
	let semanticRange = range;
	let jdkSemanticRange = equalsIgnoreCase(semanticRange, jdkTag);
	let knownLanguageTag = false;
	let constraintCount = 1;
	let canonicalStable = canonicalLanguageRangeIdentity(semanticRange) === lower(semanticRange);

	for (const candidateRange of equivalentRanges) {
		const candidateJdkSemanticRange = equalsIgnoreCase(candidateRange, jdkTag);
		const candidateKnownLanguageTag = isKnownLanguageTag(candidateRange);
		const candidateConstraintCount = recognizedLanguageTagConstraintCountFor(candidateRange);
		const candidateCanonicalStable = canonicalLanguageRangeIdentity(candidateRange) === lower(candidateRange);

		if ((candidateJdkSemanticRange && !jdkSemanticRange) ||
			(candidateJdkSemanticRange === jdkSemanticRange &&
				((candidateKnownLanguageTag && !knownLanguageTag) ||
					(candidateKnownLanguageTag === knownLanguageTag &&
						(candidateConstraintCount > constraintCount ||
							(candidateConstraintCount === constraintCount && candidateCanonicalStable && !canonicalStable)))))) {
			semanticRange = candidateRange;
			jdkSemanticRange = candidateJdkSemanticRange;
			knownLanguageTag = candidateKnownLanguageTag;
			constraintCount = candidateConstraintCount;
			canonicalStable = candidateCanonicalStable;
		}
	}

	return semanticRange;
}

/**
 * @typedef {object} MemberStatics
 * @property {string} range
 * @property {number} weight
 * @property {Set<string>} identities
 * @property {boolean} knownTag
 * @property {string} semanticRange
 * @property {string} canonicalIdentity
 * @property {string} structuralRange
 * @property {string[]} rangeSubtags
 * @property {number} structuralDepth
 * @property {boolean} privateUse
 * @property {boolean} undetermined
 * @property {boolean} containsWildcard
 * @property {boolean} bareWildcard
 * @property {number} recognizedDepth
 * @property {number} semanticDepth
 * @property {string | null} canonicalRange
 * @property {string[] | null} canonicalRangeSubtags
 * @property {string[] | null} fallbackChainTags
 * @property {string[] | null} fallbackChainCanonicalTags
 * @property {Set<string> | null} canonicalFallbackIdentities
 * @property {string | null} requestedLikelyLanguageScript
 * @property {string | null} requestedPrimary
 */

/**
 * @param {string} range
 * @param {number} weight
 * @param {RangeEquivalentResolver} rangeEquivalents
 * @returns {MemberStatics}
 */
function memberStaticsFor(range, weight, rangeEquivalents) {
	const containsWildcard = range.includes("*");
	const structuralRange = normalizedExtendedLanguageRange(range);
	const privateUse = isPrivateUseLanguageTag(range);
	const undetermined = hasUndeterminedLanguage(range);
	const knownTag = isKnownLanguageTag(range);
	const identities = languageRangeIdentitiesFor(range, rangeEquivalents);
	const semanticRange = semanticLanguageRangeForDerivedMatching(range, knownTag, containsWildcard, identities);

	/** @type {MemberStatics} */
	const member = {
		range,
		weight,
		identities,
		knownTag,
		semanticRange,
		canonicalIdentity: canonicalLanguageRangeIdentity(semanticRange),
		structuralRange,
		rangeSubtags: javaSplit(range),
		structuralDepth: structuralConstraintCountFor(structuralRange),
		privateUse,
		undetermined,
		containsWildcard,
		bareWildcard: structuralRange === "*",
		recognizedDepth: recognizedLanguageTagConstraintCountFor(semanticRange),
		semanticDepth: 0,
		canonicalRange: null,
		canonicalRangeSubtags: null,
		fallbackChainTags: null,
		fallbackChainCanonicalTags: null,
		canonicalFallbackIdentities: null,
		requestedLikelyLanguageScript: null,
		requestedPrimary: null,
	};

	if (!containsWildcard && !undetermined && !privateUse) {
		member.semanticDepth = structuralConstraintCountFor(normalizedExtendedLanguageRange(semanticRange));
		const canonicalRange = canonicalLanguageTag(semanticRange);
		member.canonicalRange = canonicalRange;
		member.canonicalRangeSubtags = javaSplit(canonicalRange);
		member.fallbackChainTags = fallbackLocaleTagsFor(jdkLanguageTag(semanticRange));
		member.fallbackChainCanonicalTags = member.fallbackChainTags.map((tag) => canonicalLanguageTag(tag));
		member.canonicalFallbackIdentities = canonicalFallbackIdentities(semanticRange);
		member.requestedLikelyLanguageScript = languageScriptForLikelySubtag(semanticRange);
		member.requestedPrimary = normalizedLanguageCode(javaSplit(semanticRange)[0] ?? "");
	}

	return member;
}

/**
 * @typedef {object} SupportedLocaleStatics
 * @property {string} languageTag
 * @property {string[]} tagSubtags
 * @property {string} canonicalTag
 * @property {string[]} canonicalSubtags
 * @property {boolean} undetermined
 * @property {string | null} likelyLanguageScript
 * @property {string | null} normalizedLanguage
 */

/**
 * @param {string} languageTag
 * @returns {SupportedLocaleStatics}
 */
function supportedLocaleStaticsFor(languageTag) {
	const canonicalTag = canonicalLanguageTag(languageTag);
	const normalizedLanguage = primaryLanguage(languageTag);

	return {
		languageTag,
		tagSubtags: javaSplit(languageTag),
		canonicalTag,
		canonicalSubtags: javaSplit(canonicalTag),
		undetermined: hasUndeterminedLanguage(languageTag),
		likelyLanguageScript: languageScriptForLikelySubtag(languageTag),
		normalizedLanguage: normalizedLanguage.length === 0 ? null : normalizedLanguage,
	};
}

/**
 * Java accepts a primary-language subtag for each key, and rejects two supplied
 * spellings of the same CLDR language before either can overwrite the other.
 * @param {string} code
 * @param {Map<string, string>} spellings
 * @param {(message: string) => Error} [error]
 */
export function claimTiebreakerLanguageCode(code, spellings, error = (message) => new RangeError(message)) {
	if (typeof code !== "string" || (code !== "" && !/^[a-z]{2,8}$/i.test(code)))
		throw error(`Tiebreaker language code '${code}' must be a well-formed primary language subtag`);
	const language = primaryLanguage(code);
	if (!language)
		throw error(`Tiebreaker language code '${code}' must identify a primary language`);
	if (spellings.has(language))
		throw error(`Tiebreaker language codes '${spellings.get(language)}' and '${code}' both normalize to '${language}'`);
	spellings.set(language, code);
	return language;
}

/** Java list spelling used by configuration diagnostics. @param {readonly string[]} tags */
export const javaList = (tags) => `[${tags.join(", ")}]`;

/**
 * Check each supplied order against its supported primary-language group. A
 * Strings instance also requires an explicit order for every ambiguous group.
 * Standalone matchers allow omitted groups to use their default ordering.
 * @param {readonly string[]} supported normalized catalog locale tags
 * @param {Readonly<Record<string, readonly string[]>> | null} orders
 * @param {boolean} [requireExplicitOrders]
 */
export function validateTiebreakers(supported, orders, requireExplicitOrders = false) {
	if (!orders && !requireExplicitOrders) return;
	/** @type {Map<string, Set<string>>} */
	const groups = new Map();
	for (const tag of supported) {
		const language = primaryLanguage(tag);
		if (!language) continue; // Private-use and undetermined tags match exactly.
		const group = groups.get(language);
		if (group) group.add(tag);
		else groups.set(language, new Set([tag]));
	}

	// Java checks all key and member identities before comparing any group
	// with the loaded catalogs. Preserve that order for multi-error inputs.
	const spellings = new Map();
	/** @type {Map<string, Set<string>>} */
	const provided = new Map();
	for (const [code, locales] of Object.entries(orders ?? {})) {
		const language = claimTiebreakerLanguageCode(code, spellings);
		const members = new Set();
		for (const locale of locales) {
			if (locale == null)
				throw new TypeError(`Null tiebreaker locale encountered for language code '${code}'`);
			const tag = requireJdkWellFormedLocale(normalizeTag(locale), LOCALE_INGRESS_DESCRIPTION.tiebreakerLocale);
			if (members.has(tag))
				throw new RangeError(`Duplicate tiebreaker locale '${tag}' encountered for language code '${code}'`);
			members.add(tag);
		}
		provided.set(language, members);
	}
	for (const [language, members] of provided) {
		const loaded = groups.get(language);
		if (!loaded) throw new RangeError(`Tiebreaker language code '${language}' has no localized strings locales`);
		const missing = [...loaded].filter((tag) => !members.has(tag)).sort();
		const unrelated = [...members].filter((tag) => !loaded.has(tag)).sort();
		if (missing.length || unrelated.length)
			throw new RangeError(`Tiebreaker locales for language code '${language}' must be an exact permutation of ` +
				`loaded locales ${javaList([...loaded].sort())}; missing: ${javaList(missing)}; unrelated: ${javaList(unrelated)}`);
	}
	if (requireExplicitOrders) {
		for (const [language, loaded] of groups) {
			if (loaded.size > 1 && !provided.has(language))
				throw new RangeError(`You must specify tiebreaker locales via createStrings({ tiebreakerLocalesByLanguageCode }) to resolve ambiguity ` +
					`for language code '${language}' because localized strings exist for the following locale[s]: ${javaList([...loaded].sort())}`);
		}
	}
}

/**
 * Freeze the caller's orders. Direct Strings construction keeps the raw keys so it
 * can report duplicate codes and duplicate locales in Java's per-entry order.
 * @param {Tiebreakers} supplied
 * @param {boolean} [normalizeKeys]
 * @returns {Readonly<Record<string, readonly string[]>> | null}
 */
export function snapshotTiebreakers(supplied, normalizeKeys = true) {
	if (supplied == null) return null;
	const entries = isReadonlyMap(supplied) ? supplied.entries() : Object.entries(supplied);
	const spellings = new Map();
	/** @type {Record<string, readonly string[]>} */
	const orders = Object.create(null);
	for (const [code, locales] of entries) {
		if (code == null) throw new TypeError("A tiebreaker language code must not be null");
		if (typeof code !== "string") throw new TypeError("A tiebreaker language code must be a string");
		const key = normalizeKeys ? claimTiebreakerLanguageCode(code, spellings) : code;
		if (locales == null) throw new TypeError(`Null tiebreaker locale list encountered for language code '${code}'`);
		if (!Array.isArray(locales))
			throw new TypeError(`createStrings({ tiebreakerLocalesByLanguageCode }) must map a language code to an array of locale tags; '${code}' maps to something else`);
		orders[key] = Object.freeze([...locales]);
	}
	return Object.freeze(orders);
}

/**
 * `DefaultStrings#normalizedLanguageCode` (DefaultStrings.java:2669).
 *
 * The empty string falls through to `lower(languageCode)`, which is Java's: `Locale.forLanguageTag("")`
 * is `Locale.ROOT`, whose normalized language is absent, so `orElse` hands back what it was given.
 *
 * EXPORTED because `createStrings`'s fallback resolution needs the identical function — Java calls
 * this same method at `DefaultStrings.java:446-470` — and had a private copy of it.
 *
 * @param {string} languageCode
 * @returns {string}
 */
export function normalizedLanguageCode(languageCode) {
	const normalized = primaryLanguage(languageCode);
	return lower(normalized.length === 0 ? languageCode : normalized);
}

// ---------------------------------------------------------------------------------------------
// RFC 4647 extended filtering
// ---------------------------------------------------------------------------------------------

/**
 * @param {string[]} rangeSubtags
 * @param {string[]} tagSubtags
 * @returns {boolean}
 */
function structurallyMatchesSubtags(rangeSubtags, tagSubtags) {
	const firstRange = rangeSubtags[0] ?? "";
	const firstTag = tagSubtags[0] ?? "";

	if (firstRange !== "*" && !equalsIgnoreCase(firstRange, firstTag)) return false;

	let rangeIndex = 1;
	let tagIndex = 1;

	while (rangeIndex < rangeSubtags.length) {
		const rangeSubtag = rangeSubtags[rangeIndex] ?? "";

		if (rangeSubtag === "*") {
			++rangeIndex;
			continue;
		}

		if (tagIndex >= tagSubtags.length) return false;

		const tagSubtag = tagSubtags[tagIndex] ?? "";

		if (equalsIgnoreCase(rangeSubtag, tagSubtag)) {
			++rangeIndex;
			++tagIndex;
		} else if (tagSubtag.length === 1) {
			return false;
		} else {
			++tagIndex;
		}
	}

	return true;
}

/**
 * @param {string} range
 * @param {string[]} tags
 * @returns {string[]}
 */
function structurallyFilteredLocales(range, tags) {
	const rangeSubtags = javaSplit(range);
	return tags.filter((tag) => structurallyMatchesSubtags(rangeSubtags, javaSplit(tag)));
}

/**
 * @param {string | null} requestedLanguageScript
 * @param {string | null} availableLanguageScript
 */
function compatibleLikelyScripts(requestedLanguageScript, availableLanguageScript) {
	return requestedLanguageScript === null || availableLanguageScript === null ||
		equalsIgnoreCase(requestedLanguageScript, availableLanguageScript);
}

// ---------------------------------------------------------------------------------------------
// Tiebreakers
// ---------------------------------------------------------------------------------------------

/**
 * Normalizes a caller-supplied tiebreaker map and derives the identity entries Java's constructor
 * adds for every language code with exactly one loaded locale.
 *
 * EXPORTED because `createStrings` walks the SAME map to resolve its configured fallback locale to
 * a loaded catalog (`DefaultStrings.java:446-470` reads the map `:395-444` builds). It had a private
 * copy, and a divergence between the two would resolve the fallback to a catalog that per-lookup
 * resolution never consults — a defect invisible to the corpus, which spells every tiebreaker
 * canonically. `sortedSupported` need not in fact be sorted: the order is read only by the identity
 * synthesis below, which fires only for a language code carried by exactly one loaded locale.
 *
 * @param {Tiebreakers} tiebreakerLocalesByLanguageCode
 * @param {string[] | readonly string[]} sortedSupported
 * @returns {Map<string, string[]>}
 */
export function resolveTiebreakers(tiebreakerLocalesByLanguageCode, sortedSupported) {
	/** @type {Map<string, string[]>} */
	const resolved = new Map();

	/** @type {[string, readonly string[]][]} */
	const entries = isReadonlyMap(tiebreakerLocalesByLanguageCode)
		? [...tiebreakerLocalesByLanguageCode.entries()]
		: tiebreakerLocalesByLanguageCode == null ? [] : Object.entries(tiebreakerLocalesByLanguageCode);

	for (const [languageCode, locales] of entries) {
		const normalized = primaryLanguage(languageCode);
		// The TAGS are normalized too, not just the language-code key. They are compared against
		// `sortedSupported`, which holds already-normalized tags, so a caller who writes `en-gb`
		// rather than `en-GB` previously got a tiebreaker that passed construction validation and
		// then never matched anything — resolution silently fell through to a different order and
		// returned a different catalog's translation. Java has no such gap: it stores
		// `Locale.forLanguageTag(...)` values, so the comparison is normalized on both sides.
		//
		// Lenient on purpose: a tag too malformed to normalize is kept verbatim so it simply fails to
		// match, which is what it did before. Rejecting it belongs to construction-time validation,
		// not to the matcher.
		resolved.set(
			normalized.length === 0 ? lower(languageCode) : normalized,
			locales.map((tag) => {
				try {
					return normalizeTag(tag);
				} catch {
					return tag;
				}
			}),
		);
	}

	/** @type {Map<string, string[]>} */
	const supportedByLanguage = new Map();

	for (const supportedTag of sortedSupported) {
		const languageCode = primaryLanguage(supportedTag);
		if (languageCode.length === 0) continue;
		const existing = supportedByLanguage.get(languageCode);
		if (existing === undefined) supportedByLanguage.set(languageCode, [supportedTag]);
		else existing.push(supportedTag);
	}

	for (const [languageCode, locales] of supportedByLanguage)
		if (locales.length === 1 && !resolved.has(languageCode)) resolved.set(languageCode, [...locales]);

	return resolved;
}

/**
 * Resolve a configured fallback to the exact catalog tag it names. Callers own the diagnostic when
 * no unique election is possible; the selection rule itself is shared by direct and manifest loads.
 *
 * @param {string} configured normalized locale tag
 * @param {readonly string[]} supported normalized catalog tags
 * @param {Tiebreakers} tiebreakerLocalesByLanguageCode
 * @returns {string | null}
 */
export function electFallbackLocale(configured, supported, tiebreakerLocalesByLanguageCode) {
	if (supported.includes(configured)) return configured;
	const equivalents = supported.filter((tag) => equivalentTags(tag, configured)).sort(compareTags);
	if (equivalents.length === 0) return null;
	if (equivalents.length === 1) return /** @type {string} */ (equivalents[0]);
	const languageCode = normalizedLanguageCode(javaSplit(canonicalLanguageTag(configured))[0] ?? "");
	const ordered = resolveTiebreakers(tiebreakerLocalesByLanguageCode, supported).get(languageCode);
	return ordered?.find((tag) => equivalents.includes(tag)) ?? null;
}

/**
 * @param {string} languageCode
 * @param {string[]} candidates
 * @param {Map<string, string[]>} tiebreakerLocalesByLanguageCode
 * @returns {string | null}
 */
function lookupMatchByTiebreakers(languageCode, candidates, tiebreakerLocalesByLanguageCode) {
	const ordered = tiebreakerLocalesByLanguageCode.get(languageCode);

	if (ordered !== undefined)
		for (const tiebreaker of ordered)
			if (candidates.includes(tiebreaker)) return tiebreaker;

	return null;
}

/**
 * @param {string} range
 * @param {string[]} candidates
 * @param {string} fallbackLocale
 * @param {Map<string, string[]>} tiebreakerLocalesByLanguageCode
 * @returns {string | null}
 */
function preferredLocaleForRange(range, candidates, fallbackLocale, tiebreakerLocalesByLanguageCode) {
	if (candidates.length === 0) return null;
	if (candidates.length === 1) return candidates[0] ?? null;

	const canonicalRange = canonicalLanguageTag(range);
	const primary = normalizedLanguageCode(javaSplit(canonicalRange)[0] ?? "");
	const tiebreakerMatch = lookupMatchByTiebreakers(primary, candidates, tiebreakerLocalesByLanguageCode);

	if (tiebreakerMatch !== null) return tiebreakerMatch;
	if (candidates.includes(fallbackLocale)) return fallbackLocale;

	return candidates[0] ?? null;
}

/**
 * `DefaultStrings:1955`. A bare or leading wildcard expresses no language preference of its own, so
 * the CONFIGURED fallback speaks for the caller: the fallback locale itself when it survived, then —
 * when it was excluded — the fallback LANGUAGE's configured tiebreakerLocalesByLanguageCode, before any unrelated
 * language. Deliberately not `preferredLocaleForRange`, which consults the RANGE's own language and
 * would consult `*`.
 *
 * @param {string[]} availableLocales already restricted to the winning quality
 * @param {string} fallbackLocale
 * @param {Map<string, string[]>} tiebreakerLocalesByLanguageCode
 * @returns {string}
 */
function preferredLocaleForWildcard(availableLocales, fallbackLocale, tiebreakerLocalesByLanguageCode) {
	if (availableLocales.length === 0) throw new RangeError("At least one available locale is required");
	if (availableLocales.includes(fallbackLocale)) return fallbackLocale;

	const fallbackLanguage = primaryLanguage(fallbackLocale);
	const tiebreakerMatch = fallbackLanguage.length === 0
		? null
		: lookupMatchByTiebreakers(fallbackLanguage, availableLocales, tiebreakerLocalesByLanguageCode);

	return tiebreakerMatch ?? availableLocales[0] ?? "";
}

/**
 * @param {string} range
 * @param {string[]} availableLocales
 * @param {string} fallbackLocale
 * @param {Map<string, string[]>} tiebreakerLocalesByLanguageCode
 * @returns {string | null}
 */
function lookupMatchByLikelySubtag(range, availableLocales, fallbackLocale, tiebreakerLocalesByLanguageCode) {
	if (range.includes("*")) return null;
	if (hasUndeterminedLanguage(range)) return null;

	const likelySubtag = languageScriptForLikelySubtag(range);

	if (likelySubtag === null) return null;

	/** @type {string[]} */
	let matchingLocales = [];

	for (const locale of availableLocales) {
		if (hasUndeterminedLanguage(locale)) continue;
		const availableLikelySubtag = languageScriptForLikelySubtag(locale);
		if (availableLikelySubtag !== null && equalsIgnoreCase(availableLikelySubtag, likelySubtag))
			matchingLocales.push(locale);
	}

	if (matchingLocales.length === 0) return null;
	if (matchingLocales.length === 1) return matchingLocales[0] ?? null;

	// When the request specifies a region or script, exhaust candidates that preserve its
	// constraints before choosing a sibling solely by likely language and script.
	if (range.includes("-")) {
		const raw = javaSplit(range);
		const canonical = javaSplit(canonicalLanguageTag(range));
		const structural = matchingLocales.filter((tag) =>
			structurallyMatchesSubtags(raw, javaSplit(tag)) ||
			structurallyMatchesSubtags(canonical, javaSplit(canonicalLanguageTag(tag))));
		if (structural.length > 0) matchingLocales = structural;
	}

	const primary = normalizedLanguageCode(javaSplit(range)[0] ?? "");
	const tiebreakerMatch = lookupMatchByTiebreakers(primary, matchingLocales, tiebreakerLocalesByLanguageCode);

	if (tiebreakerMatch !== null) return tiebreakerMatch;
	if (matchingLocales.includes(fallbackLocale)) return fallbackLocale;

	return matchingLocales[0] ?? null;
}

/**
 * @param {string} range
 * @param {string[]} availableLocales
 * @param {string} fallbackLocale
 * @param {Map<string, string[]>} tiebreakerLocalesByLanguageCode
 * @returns {string | null}
 */
function lookupMatchByFallbackCandidates(range, availableLocales, fallbackLocale, tiebreakerLocalesByLanguageCode) {
	if (range.includes("*")) return null;

	const fallbackTags = fallbackLocaleTagsFor(jdkLanguageTag(range));
	const canonicalFallbacks = canonicalFallbackIdentities(range);

	for (const candidateTag of fallbackTags) {
		for (const locale of availableLocales)
			if (equalsIgnoreCase(locale, candidateTag)) return locale;

		// Preserve fallback distance before spelling preference: a canonical equivalent of this
		// parent is closer than an exact match for a later, less specific parent.
		if (!canonicalFallbacks.has(lower(canonicalLanguageTag(candidateTag)))) continue;
		const equivalentMatches = availableLocales.filter((locale) => equivalentTags(locale, candidateTag));
		const equivalentMatch = preferredLocaleForRange(candidateTag, equivalentMatches, fallbackLocale, tiebreakerLocalesByLanguageCode);
		if (equivalentMatch !== null) return equivalentMatch;
	}

	return null;
}

/**
 * Canonicalize before truncation so aliases cannot introduce a different region or script after
 * an explicit subtag has been removed. For example, `prs-GB` means `fa-GB`, but bare `prs` means
 * `fa-AF`; that donated AF region is not a canonical parent of the original request.
 * @param {string} requested
 * @returns {Set<string>}
 */
function canonicalFallbackIdentities(requested) {
	return new Set(fallbackLocaleTagsFor(canonicalLanguageTag(requested))
		.map((tag) => lower(canonicalLanguageTag(tag))));
}

// ---------------------------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------------------------

/**
 * @param {SupportedLocaleStatics} localeStatics
 * @param {MemberStatics} member
 * @returns {Specificity | null}
 */
function languageRangeSpecificityFor(localeStatics, member) {
	if (member.bareWildcard) return specificity(CATEGORY_WILDCARD, 0, 0);
	if (member.undetermined && !member.privateUse) return null;

	const broadPositiveStructuralRange =
		member.weight > 0 && !member.containsWildcard && member.structuralDepth === 1;

	if (equalsIgnoreCase(localeStatics.languageTag, member.structuralRange))
		return specificity(CATEGORY_EXACT, member.structuralDepth, 0);

	if (member.privateUse && !member.containsWildcard) return null;

	if (structurallyMatchesSubtags(member.rangeSubtags, localeStatics.tagSubtags) && !broadPositiveStructuralRange)
		return specificity(CATEGORY_DIRECT_STRUCTURAL, member.structuralDepth, 0);

	if (member.containsWildcard) return null;

	for (const identity of member.identities)
		if (!equalsIgnoreCase(identity, member.range) && equalsIgnoreCase(localeStatics.languageTag, identity))
			return specificity(CATEGORY_CANONICAL, structuralConstraintCountFor(identity), 0);

	const broadPositiveSemanticRange = member.weight > 0 && member.semanticDepth === 1;
	const canonicalRange = member.canonicalRange ?? "";

	if (equalsIgnoreCase(localeStatics.canonicalTag, canonicalRange))
		return specificity(CATEGORY_CANONICAL, member.semanticDepth, 0);

	if (structurallyMatchesSubtags(member.canonicalRangeSubtags ?? [], localeStatics.canonicalSubtags) &&
		!broadPositiveSemanticRange)
		return specificity(CATEGORY_CANONICAL, member.semanticDepth, 0);

	const fallbackChainCanonicalTags = member.fallbackChainCanonicalTags ?? [];

	for (let index = 0; index < fallbackChainCanonicalTags.length; ++index)
		if (equalsIgnoreCase(localeStatics.languageTag, member.fallbackChainTags?.[index] ?? "") ||
			(member.canonicalFallbackIdentities?.has(lower(fallbackChainCanonicalTags[index] ?? "")) &&
				equalsIgnoreCase(localeStatics.canonicalTag, fallbackChainCanonicalTags[index] ?? "")))
			return specificity(CATEGORY_CLDR_FALLBACK, member.semanticDepth, index);

	const availableLanguageScript = localeStatics.undetermined ? null : localeStatics.likelyLanguageScript;

	if (member.requestedLikelyLanguageScript !== null && availableLanguageScript !== null &&
		equalsIgnoreCase(member.requestedLikelyLanguageScript, availableLanguageScript))
		return specificity(CATEGORY_LIKELY_SUBTAG, member.recognizedDepth, 0);

	if (localeStatics.normalizedLanguage !== null && member.requestedPrimary !== null &&
		equalsIgnoreCase(localeStatics.normalizedLanguage, member.requestedPrimary) &&
		compatibleLikelyScripts(member.requestedLikelyLanguageScript, localeStatics.likelyLanguageScript))
		return specificity(CATEGORY_PRIMARY_LANGUAGE, member.semanticDepth, 0);

	return null;
}

/**
 * Re-derives the public match type for the selected locale only. It is deliberately not the
 * internal category: a structural relationship on a wildcard-free range reports its CLDR or
 * likely-subtag nature, never `extended-range`.
 *
 * @param {string} locale
 * @param {MemberStatics} member
 * @param {string} fallbackLocale
 * @param {Map<string, string[]>} tiebreakerLocalesByLanguageCode
 * @returns {LocaleMatchResult["matchType"]}
 */
function languageRangeMatchTypeFor(locale, member, fallbackLocale, tiebreakerLocalesByLanguageCode) {
	const range = member.range;

	if (range === "*") return "wildcard";
	if (equalsIgnoreCase(locale, range)) return "exact";
	if (range.includes("*")) return "extended-range";

	for (const identity of member.identities)
		if (!equalsIgnoreCase(identity, range) && equalsIgnoreCase(locale, identity)) return "canonical";

	const canonicalRange = canonicalLanguageTag(member.semanticRange);

	if (equalsIgnoreCase(canonicalLanguageTag(locale), canonicalRange)) return "canonical";

	const selectedLocaleOnly = [locale];

	if (lookupMatchByFallbackCandidates(member.semanticRange, selectedLocaleOnly, fallbackLocale, tiebreakerLocalesByLanguageCode) !== null)
		return "cldr-fallback";
	if (lookupMatchByLikelySubtag(member.semanticRange, selectedLocaleOnly, fallbackLocale, tiebreakerLocalesByLanguageCode) !== null)
		return "likely-subtag";
	if (structurallyFilteredLocales(range, selectedLocaleOnly).length > 0) return "extended-range";

	return "primary-language";
}

// ---------------------------------------------------------------------------------------------
// matchFor
// ---------------------------------------------------------------------------------------------

/**
 * Java's strict single-locale match kernel. Reports the same state as an unmatched result rather
 * than manufacturing a configured-fallback match.
 *
 * THE LOCALE INGRESS, and the only one that normalizes. `LocaleMatcher.java:63-65` builds its single
 * range from `locale.toLanguageTag()`, so the range Java matches on is the NORMALIZED tag lowercased
 * — `sgn-nsl` arrives here as `nsl`, and `languageRange` reports `nsl` because that is genuinely what
 * Java asked for. A caller-supplied RFC 4647 range is a different thing entirely and must keep its
 * raw spelling; that ingress is `matchForRange`, and routing it through this function silently
 * rewrites the caller's range, which changes the reported diagnostic AND (through `memberStaticsFor`)
 * the selected locale.
 *
 * @param {string} requested requested locale tag
 * @param {Iterable<string>} supported loaded locale tags
 * @param {string} fallbackLocale resolved fallback locale tag
 * @param {Tiebreakers} [tiebreakerLocalesByLanguageCode] language code -> ordered loaded tags
 * @returns {LocaleMatchResult}
 */
export function matchFor(requested, supported, fallbackLocale, tiebreakerLocalesByLanguageCode) {
	return matchForRange(lower(normalizeTag(requested)), 1, supported, fallbackLocale, tiebreakerLocalesByLanguageCode);
}

/**
 * The single-member door into the solver below: one raw RFC 4647 language range, taken exactly as
 * the caller spelled it (lowercased, as `Locale.LanguageRange`'s own constructor does) and never
 * normalized into a locale tag. `memberStaticsFor` is already raw-correct, so the ingress is the
 * whole difference between this and `matchFor`.
 *
 * It is a WRAPPER now, not a reduction. Until M7 A3 this function carried its own collapsed copy of
 * the solver (no group election, no cell matrix, no governor comparison, and every Java `continue`
 * in the serving cascade spelled as `return noMatch()` because there was never a next member). Two
 * code paths through one Java algorithm is the divergence this repo has already been bitten by, so
 * the copy is gone and one member is simply a list of length one.
 *
 * @param {string} range a validated, lowercased RFC 4647 extended language range
 * @param {number} weight the member's quality weight
 * @param {Iterable<string>} supported loaded locale tags
 * @param {string} fallbackLocale resolved fallback locale tag
 * @param {Tiebreakers} [tiebreakerLocalesByLanguageCode] language code -> ordered loaded tags
 * @param {RangeEquivalentResolver} [rangeEquivalents] the IANA equivalence expansion to use; the
 *   reduced inline table when omitted, which a raw range can outgrow — see the resolver's own note
 * @returns {LocaleMatchResult}
 */
export function matchForRange(range, weight, supported, fallbackLocale, tiebreakerLocalesByLanguageCode, rangeEquivalents) {
	return matchForRanges([{ range, weight }], supported, fallbackLocale, tiebreakerLocalesByLanguageCode, rangeEquivalents);
}

/**
 * `DefaultStrings#matchFor(List<LanguageRange>)` (`DefaultStrings.java:1544-1930`), whole — the
 * N-member solver, sections C through H.
 *
 * The phases, in Java's order, each a pure pass over the one cell matrix:
 *
 * 1. **Weight-descending stable sort** (`:1560`). Request order survives inside a weight tier and is
 *    observable: `m3b-negotiation.equal-anchors-equal-weight-request-order` and its `-reversed`
 *    twin differ in nothing else and answer with a different `languageRange`.
 * 2. **Group election** (`:1577`). Ranges that are IANA-equivalent (a shared identity) or
 *    CLDR-equivalent (an equal canonical identity) join the FIRST representative directly equivalent
 *    to them, never through a nonrepresentative alias — the JDK maps `nsl` to `sgn-NO` while CLDR
 *    maps `sgn-NO` to `nsi`, so a transitive union would collapse two distinct preferences. A
 *    lower-weight member of a group is INACTIVE and classifies nothing.
 * 3. **Semantic-member election** (`:1606`). One member per group supplies every derived
 *    (non-syntactic) relationship, and it is elected ONCE: `:1621`'s
 *    `semanticMemberIndicesByRepresentative[representativeIndex] == representativeIndex` conjunct is
 *    what stops a repeated `nsl` from re-electing, which the `owed.m3b.electionguard.*` trio pins.
 * 4. **The cell matrix** (`:1631`), with the non-syntactic discard: a derived relationship is kept
 *    only for the semantic member, while EXACT and DIRECT_STRUCTURAL stay interchangeable across the
 *    whole group because they are read off the spelling rather than out of CLDR.
 * 5. **Anchor reservation and the heuristic passes** (`:1655`, `:2251`). Each locale is reserved for
 *    its strongest anchor; then every remaining SPECIFIC heuristic range claims at most one
 *    unreserved locale, LIKELY_SUBTAG passes first and PRIMARY_LANGUAGE second — CATEGORY-MAJOR, not
 *    range-major. `owed-ds.heuristic-depth-outranks-weight` versus `.heuristic-depth-agrees-with-weight`
 *    is the pair that catches a range-major loop: same ranges, swapped weights, different answer.
 * 6. **The governor sweep** (`:1723`). A locale's effective quality comes from its MOST SPECIFIC
 *    matching range, so `en;q=1,en-US;q=0` excludes en-US without excluding en-GB.
 * 7. **Survivor bucketing and the serving cascade** (`:1784`). Maximum-weight survivors are served in
 *    member order, each only at the position `selectionIndexByLocale` recorded for it.
 *
 * @param {Iterable<{ range: string, weight: number }>} languageRanges the caller's list, in the
 *   caller's own order; every range already lowercased and grammar-checked by its ingress
 * @param {Iterable<string>} supported loaded locale tags
 * @param {string} fallbackLocale resolved fallback locale tag
 * @param {Tiebreakers} [tiebreakerLocalesByLanguageCode] language code -> ordered loaded tags
 * @param {RangeEquivalentResolver} [rangeEquivalents] the IANA equivalence expansion to use; the
 *   reduced inline table when omitted, which a raw range can outgrow — see the resolver's own note
 * @param {readonly number[]} [sourceIndices] originating header positions for parser-added spellings
 * @returns {LocaleMatchResult}
 */
export function matchForRanges(languageRanges, supported, fallbackLocale, tiebreakerLocalesByLanguageCode, rangeEquivalents, sourceIndices) {
	// FROZEN HERE, AT THE ONE PLACE A `LocaleMatchResult` IS BUILT, because this is the only function in
	// the port that constructs one: `matchFor` and `matchForRange` are wrappers over it, and every
	// public door that hands a match to a caller — `negotiator.matchFor*`, `forLanguageRanges`,
	// `forAcceptLanguage`, `getResult().localeMatchResult`, `getDirectLocaleContext().localeMatchResult` —
	// reaches the caller through one of those. Plan :345 and :762 make the freeze a contract and
	// plan 3.4:788-796 declares every member `readonly`; before this, the top-level record was
	// frozen by its consumers while `consideredLocales`, `languageRange` and
	// `requestedLanguageRanges` (and its members) were not, so the guarantee stopped one level down.
	//
	// The cost is ONE match per call, not one per candidate: every site below is `return
	// localeMatchResult(...)` or `return noMatch()`, and the two shared arrays are frozen once here rather
	// than inside either builder. Neither is mutated after construction — `sortedSupported` is read
	// through `.indexOf`/`supportedTagAt` and `requestedLanguageRanges` only through `.length`.
	const sortedSupported = Object.freeze(sortedSupportedTags(supported));
	const resolvedTiebreakers = resolveTiebreakers(tiebreakerLocalesByLanguageCode, sortedSupported);

	/** @type {readonly WeightedLanguageRange[]} */
	const requestedLanguageRanges = Object.freeze(
		[...languageRanges].map(({ range, weight }) => Object.freeze({ range, weight })));

	/** @returns {LocaleMatchResult} */
	const noMatch = () => Object.freeze({
		matchType: "none",
		locale: null,
		isMatch: false,
		fallbackLocale,
		consideredLocales: sortedSupported,
		effectiveWeight: null,
		languageRange: null,
		requestedLanguageRanges,
	});

	// `DefaultStrings:1557`. The empty list short-circuits BEFORE any locale is looked at, which is
	// why it still reports every supported locale in `consideredLocales`.
	if (requestedLanguageRanges.length === 0) return noMatch();

	const resolver = rangeEquivalents ?? REDUCED_RANGE_EQUIVALENTS;

	// `Comparator.comparingDouble(LanguageRange::getWeight).reversed()` over `List#sort`, which is a
	// STABLE sort in Java exactly as it is in JavaScript. The stability is load-bearing: within one
	// weight tier the caller's order decides, and two corpus cases differ in nothing else.
	//
	// KNOWN, DELIBERATE, and left alone: this comparator uses `<`/`>` where every other Double.compare
	// site in the solver uses `Object.is` (the active-member scan below, the heuristic ordering, the
	// survivor bucketing). It differs from Java on ONE input, `-0` beside `0`: `comparingDouble` is
	// `Double.compare`, which orders `-0.0` before `0.0` and therefore AFTER it once reversed, while
	// `-0 < 0` and `-0 > 0` are both false here, so the pair keeps request order. Both weights are
	// nonpositive, so neither member can govern; the residual question is only whether their relative
	// order can steer the zero-weight EXCLUSION machinery, which no corpus row and no probe answers.
	// A future reader should settle that against the pinned JDK before "fixing" the inconsistency in
	// either direction — changing it silently would be an unmeasured behavior change.
	const sortedRanges = [...requestedLanguageRanges]
		.sort((first, second) => (first.weight < second.weight ? 1 : first.weight > second.weight ? -1 : 0));

	const memberCount = sortedRanges.length;
	const members = sortedRanges.map((member) => memberStaticsFor(member.range, member.weight, resolver));
	const localeStatics = sortedSupported.map((tag) => supportedLocaleStaticsFor(tag));
	const localeCount = sortedSupported.length;

	/** @param {number} index */
	const supportedTagAt = (index) => sortedSupported[index] ?? "";
	/** @param {number} index */
	const memberAt = (index) => /** @type {MemberStatics} */ (members[index]);

	// -------------------------------------------------------------------------------------------
	// Group / representative election (`DefaultStrings:1577`)
	// -------------------------------------------------------------------------------------------

	/** @type {number[]} */
	const representativeIndices = new Array(memberCount).fill(0);
	/** @type {boolean[]} */
	const activeMembers = new Array(memberCount).fill(false);

	for (let memberIndex = 0; memberIndex < memberCount; ++memberIndex) {
		representativeIndices[memberIndex] = memberIndex;
		const member = memberAt(memberIndex);

		for (let representativeIndex = 0; representativeIndex < memberIndex; ++representativeIndex) {
			if (representativeIndices[representativeIndex] !== representativeIndex) continue;

			const representative = memberAt(representativeIndex);
			let jdkEquivalent = false;

			for (const identity of member.identities)
				if (representative.identities.has(identity)) {
					jdkEquivalent = true;
					break;
				}

			if (jdkEquivalent || representative.canonicalIdentity === member.canonicalIdentity) {
				representativeIndices[memberIndex] = representativeIndex;
				break;
			}
		}

		// `Double.compare(a, b) == 0`, which `Object.is` reproduces exactly — including the -0.0 and
		// NaN edges `===` gets wrong — where `==` would not.
		activeMembers[memberIndex] =
			Object.is(member.weight, memberAt(representativeIndices[memberIndex] ?? memberIndex).weight);
	}

	// -------------------------------------------------------------------------------------------
	// Semantic-member election (`DefaultStrings:1606`)
	// -------------------------------------------------------------------------------------------

	/** @type {number[]} */
	const semanticMemberIndicesByRepresentative = members.map((_member, index) => index);

	for (let memberIndex = 0; memberIndex < memberCount; ++memberIndex) {
		if (!activeMembers[memberIndex]) continue;

		const representativeIndex = representativeIndices[memberIndex] ?? memberIndex;
		const representative = memberAt(representativeIndex);

		// A recognized representative already expresses the caller's semantic preference.
		if (representative.knownTag) continue;

		if (!equalsIgnoreCase(representative.range, representative.semanticRange) &&
			semanticMemberIndicesByRepresentative[representativeIndex] === representativeIndex &&
			equalsIgnoreCase(memberAt(memberIndex).range, representative.semanticRange))
			semanticMemberIndicesByRepresentative[representativeIndex] = memberIndex;
	}

	/** @param {number} memberIndex the semantic member of this member's group */
	const semanticMemberFor = (memberIndex) =>
		semanticMemberIndicesByRepresentative[representativeIndices[memberIndex] ?? memberIndex] ?? memberIndex;

	// -------------------------------------------------------------------------------------------
	// The cell matrix, with the non-syntactic discard (`DefaultStrings:1631`)
	// -------------------------------------------------------------------------------------------

	/** @type {(Specificity | null)[][]} */
	const cells = [];

	for (let localeIndex = 0; localeIndex < localeCount; ++localeIndex) {
		/** @type {(Specificity | null)[]} */
		const row = new Array(memberCount).fill(null);
		const statics = /** @type {SupportedLocaleStatics} */ (localeStatics[localeIndex]);

		for (let memberIndex = 0; memberIndex < memberCount; ++memberIndex) {
			if (!activeMembers[memberIndex]) continue;

			const cell = languageRangeSpecificityFor(statics, memberAt(memberIndex));

			// Derived CLDR/canonical relationships come from ONE member of the group; the JDK's IANA
			// alias table can conflict with CLDR, and an extlang form such as `ar-ary` could otherwise
			// infer `ar-EG`. Syntactic relationships stay interchangeable across the group.
			if (cell !== null && !isSyntactic(cell) && memberIndex !== semanticMemberFor(memberIndex)) continue;

			row[memberIndex] = cell;
		}

		cells.push(row);
	}

	/**
	 * @param {number} localeIndex
	 * @param {number} memberIndex
	 * @returns {Specificity | null}
	 */
	const cellAt = (localeIndex, memberIndex) => (cells[localeIndex] ?? [])[memberIndex] ?? null;

	// -------------------------------------------------------------------------------------------
	// Anchor reservation (`DefaultStrings:1655`)
	// -------------------------------------------------------------------------------------------

	/** @type {Set<number>} */
	const restrictedHeuristicRangeIndices = new Set();
	/** @type {Map<number, string>} */
	const preferredLocalesBySpecificHeuristicRangeIndex = new Map();
	/** @type {boolean[]} */
	const localeReservedByAnchorOrSpecificHeuristic = new Array(localeCount).fill(false);
	/** @type {boolean[]} */
	const rangeOwnsAnchor = new Array(memberCount).fill(false);

	for (let localeIndex = 0; localeIndex < localeCount; ++localeIndex) {
		/** @type {Specificity | null} */
		let bestAnchorSpecificity = null;
		let bestAnchorRangeIndex = -1;
		let bestAnchorWeight = -1;

		for (let memberIndex = 0; memberIndex < memberCount; ++memberIndex) {
			const cell = cellAt(localeIndex, memberIndex);

			if (cell === null || !isAnchor(cell)) continue;
			if (memberAt(memberIndex).weight <= 0 && !isEligibleForExclusion(cell)) continue;

			const comparison = bestAnchorSpecificity === null ? 1 : compareSpecificity(cell, bestAnchorSpecificity);

			if (comparison > 0 || (comparison === 0 && memberAt(memberIndex).weight > bestAnchorWeight)) {
				bestAnchorSpecificity = cell;
				bestAnchorRangeIndex = memberIndex;
				bestAnchorWeight = memberAt(memberIndex).weight;
			}
		}

		if (bestAnchorRangeIndex >= 0) {
			localeReservedByAnchorOrSpecificHeuristic[localeIndex] = true;
			const representativeIndex = representativeIndices[bestAnchorRangeIndex] ?? bestAnchorRangeIndex;
			rangeOwnsAnchor[representativeIndex] = true;

			// THE HALF THE CORPUS CANNOT SEE. `restrictedHeuristicRangeIndices` holds anchor-OWNING
			// representatives as well as specific-heuristic ones, and this is the entry that makes a
			// range which owns an anchor stop spilling into a sibling locale it is related to only by
			// likely-subtag or primary-language inference. Implementing `restricted` as nothing but
			// `recognizedDepth > 1` (the shape the single-member reduction could get away with, since
			// one member has no sibling to lose) drops this rule and FAILS SILENTLY — it changes the
			// answer only when nothing stronger claims the sibling. `test/negotiate.test.js`
			// pins it on an input measured to differ between the two.
			restrictedHeuristicRangeIndices.add(representativeIndex);
		}
	}

	/** @type {number[]} */
	const assignableSpecificHeuristicRangeIndices = [];

	for (let memberIndex = 0; memberIndex < memberCount; ++memberIndex) {
		if (representativeIndices[memberIndex] !== memberIndex) continue;
		if (memberAt(memberIndex).weight <= 0 ||
			memberAt(semanticMemberIndicesByRepresentative[memberIndex] ?? memberIndex).recognizedDepth <= 1)
			continue;

		restrictedHeuristicRangeIndices.add(memberIndex);
		if (!rangeOwnsAnchor[memberIndex]) assignableSpecificHeuristicRangeIndices.push(memberIndex);
	}

	// -------------------------------------------------------------------------------------------
	// The heuristic passes (`DefaultStrings:2251`), CATEGORY-MAJOR
	// -------------------------------------------------------------------------------------------

	/**
	 * `assignPreferredSpecificHeuristicLocales`. Claims at most one unreserved locale for each
	 * specific heuristic range of THIS category, so that likely-subtag relationships outrank
	 * primary-language ones across the whole request rather than range by range. Lower-priority
	 * ranges therefore see the locales stronger ones released.
	 *
	 * @param {number} category
	 */
	const assignPreferredSpecificHeuristicLocales = (category) => {
		const orderedRangeIndices = [...assignableSpecificHeuristicRangeIndices].sort((first, second) => {
			const firstMember = memberAt(semanticMemberIndicesByRepresentative[first] ?? first);
			const secondMember = memberAt(semanticMemberIndicesByRepresentative[second] ?? second);
			const firstDepth = category === CATEGORY_LIKELY_SUBTAG ? firstMember.recognizedDepth : firstMember.semanticDepth;
			const secondDepth = category === CATEGORY_LIKELY_SUBTAG ? secondMember.recognizedDepth : secondMember.semanticDepth;

			if (firstDepth !== secondDepth) return secondDepth - firstDepth;
			if (!Object.is(firstMember.weight, secondMember.weight))
				return secondMember.weight < firstMember.weight ? -1 : 1;

			return first - second;
		});

		for (const languageRangeIndex of orderedRangeIndices) {
			if (preferredLocalesBySpecificHeuristicRangeIndex.has(languageRangeIndex)) continue;

			const heuristicMemberIndex = semanticMemberIndicesByRepresentative[languageRangeIndex] ?? languageRangeIndex;
			/** @type {string[]} */
			const candidates = [];

			for (let localeIndex = 0; localeIndex < localeCount; ++localeIndex) {
				const cell = cellAt(localeIndex, heuristicMemberIndex);

				if (!localeReservedByAnchorOrSpecificHeuristic[localeIndex] && cell !== null && cell.category === category)
					candidates.push(supportedTagAt(localeIndex));
			}

			const semanticRange = memberAt(heuristicMemberIndex).semanticRange;
			const preferredLocale = category === CATEGORY_LIKELY_SUBTAG
				? lookupMatchByLikelySubtag(semanticRange, candidates, fallbackLocale, resolvedTiebreakers)
				: preferredLocaleForRange(semanticRange, candidates, fallbackLocale, resolvedTiebreakers);

			if (preferredLocale === null) continue;

			preferredLocalesBySpecificHeuristicRangeIndex.set(languageRangeIndex, preferredLocale);
			localeReservedByAnchorOrSpecificHeuristic[sortedSupported.indexOf(preferredLocale)] = true;
		}
	};

	assignPreferredSpecificHeuristicLocales(CATEGORY_LIKELY_SUBTAG);
	assignPreferredSpecificHeuristicLocales(CATEGORY_PRIMARY_LANGUAGE);

	// -------------------------------------------------------------------------------------------
	// The governor sweep (`DefaultStrings:1723`)
	// -------------------------------------------------------------------------------------------

	/** @type {number[]} */
	const governorMemberIndexByLocale = new Array(localeCount).fill(-1);
	/** @type {number[]} */
	const selectionIndexByLocale = new Array(localeCount).fill(0);
	/** @type {number[]} */
	const governorWeightByLocale = new Array(localeCount).fill(0);
	let highestEffectiveWeight = 0;

	for (let localeIndex = 0; localeIndex < localeCount; ++localeIndex) {
		const availableLocale = supportedTagAt(localeIndex);
		/** @type {Specificity | null} */
		let bestSpecificity = null;
		let bestMemberIndex = -1;
		let effectiveWeight = -1;

		for (let memberIndex = 0; memberIndex < memberCount; ++memberIndex) {
			const cell = cellAt(localeIndex, memberIndex);

			if (cell === null) continue;

			const representativeIndex = representativeIndices[memberIndex] ?? memberIndex;

			// A restricted heuristic range governs its CLAIMED locale and nothing else, which keeps a
			// broad, high-quality range from selecting a locale a more specific, lower-quality range
			// deliberately downgraded. An anchor-owning representative has no claimed locale at all —
			// it is never `assignable` — so this skips every heuristic cell it has.
			if (isHeuristic(cell) && restrictedHeuristicRangeIndices.has(representativeIndex) &&
				preferredLocalesBySpecificHeuristicRangeIndex.get(representativeIndex) !== availableLocale)
				continue;

			// A negative range excludes syntactic and canonical matches, not locales merely related
			// through the CLDR parent/likely-subtag heuristics.
			if (memberAt(memberIndex).weight <= 0 && !isEligibleForExclusion(cell)) continue;

			const comparison = bestSpecificity === null ? 1 : compareSpecificity(cell, bestSpecificity);

			if (comparison > 0 || (comparison === 0 && memberAt(memberIndex).weight > effectiveWeight)) {
				bestSpecificity = cell;
				bestMemberIndex = memberIndex;
				effectiveWeight = memberAt(memberIndex).weight;
			}
		}

		// A locale whose governing range is nonpositive is excluded outright; no later phase restores it.
		if (bestMemberIndex < 0 || effectiveWeight <= 0) continue;

		const representativeIndex = representativeIndices[bestMemberIndex] ?? bestMemberIndex;
		const semanticMember = bestMemberIndex === semanticMemberIndicesByRepresentative[representativeIndex];

		governorMemberIndexByLocale[localeIndex] = bestMemberIndex;
		governorWeightByLocale[localeIndex] = effectiveWeight;

		// A generated spelling serves at its source header position. Explicit ranges keep their positions.
		const index = semanticMember ? representativeIndex : bestMemberIndex;
		selectionIndexByLocale[localeIndex] = sourceIndices?.[index] ?? index;

		highestEffectiveWeight = Math.max(highestEffectiveWeight, effectiveWeight);
	}

	if (highestEffectiveWeight <= 0) return noMatch();

	// -------------------------------------------------------------------------------------------
	// Survivor bucketing and the serving cascade (`DefaultStrings:1784`)
	// -------------------------------------------------------------------------------------------

	/** @type {(string[] | null)[]} */
	const survivorsBySelectionIndex = new Array(memberCount).fill(null);

	for (let localeIndex = 0; localeIndex < localeCount; ++localeIndex) {
		if ((governorMemberIndexByLocale[localeIndex] ?? -1) < 0 ||
			!Object.is(governorWeightByLocale[localeIndex], highestEffectiveWeight))
			continue;

		const selectionIndex = selectionIndexByLocale[localeIndex] ?? 0;
		const survivors = survivorsBySelectionIndex[selectionIndex] ?? [];

		survivors.push(supportedTagAt(localeIndex));
		survivorsBySelectionIndex[selectionIndex] = survivors;
	}

	/**
	 * `DefaultStrings#localeMatchResult` (`:1930`). The public match type is re-derived once, FOR THE
	 * SELECTED LOCALE ONLY, from that locale's GOVERNOR — never mapped out of the governor's internal
	 * category, which is why a structural relationship on a wildcard-free range reports its CLDR or
	 * likely-subtag nature and never `extended-range`.
	 *
	 * @param {string} locale
	 * @returns {LocaleMatchResult}
	 */
	const localeMatchResult = (locale) => {
		const localeIndex = sortedSupported.indexOf(locale);
		const governor = memberAt(governorMemberIndexByLocale[localeIndex] ?? 0);

		return Object.freeze({
			matchType: languageRangeMatchTypeFor(locale, governor, fallbackLocale, resolvedTiebreakers),
			locale,
			isMatch: true,
			fallbackLocale,
			consideredLocales: sortedSupported,
			effectiveWeight: governorWeightByLocale[localeIndex] ?? 0,
			// THE PAIR, not the bare range text, and the weight is the GOVERNING MEMBER'S OWN — never
			// `effectiveWeight`, which is a different number: `supplied-match.range.identity-includes-
			// weight` is a row whose effective weight is 0.5 against a range weight of 1.0, and Java
			// refuses it. Java's `LocaleMatchResult#getLanguageRange` is a `LanguageRange`, which
			// carries its weight, and `LocaleMatchResult:108` checks `requestedLanguageRanges.contains`
			// it — an equality that INCLUDES the weight (re-probed: `new LanguageRange("he")` does not
			// equal `new LanguageRange("he", 0.5)`).
			//
			// Emitting the bare string here made the port produce a match its OWN validator refuses:
			// `matchForLanguageRanges([{range:"fr",weight:0.5}])` answered `languageRange: "fr"`, which
			// layer one reads as weight 1.0, and handing that straight back through `{ localeMatchResult }`
			// raised "The matched language range must be present in requested language ranges". Two
			// corpus rows A4 unlocks turn on it (`supplied-match.contradiction.per-call-ranges-bypass-
			// invalid-supplier` at q=0.8 and `browser-chooser.shape.advance-past-unmatched-serves-
			// translation` at q=0.7); every per-call row that lands TODAY has a weight-1 winner, which
			// is the only reason it was invisible.
			//
			// `governor` is one of `sortedRanges`, a permutation of `requestedLanguageRanges` with the
			// range text and weight carried verbatim, so the pair is present there BY CONSTRUCTION.
			languageRange: Object.freeze({ range: governor.range, weight: governor.weight }),
			requestedLanguageRanges,
		});
	};

	for (let memberIndex = 0; memberIndex < memberCount; ++memberIndex) {
		const languageRangeLocales = survivorsBySelectionIndex[memberIndex];

		if (languageRangeLocales == null) continue;

		const member = memberAt(memberIndex);
		const range = member.range;

		if (member.weight <= 0) continue;

		if (range === "*")
			return localeMatchResult(preferredLocaleForWildcard(languageRangeLocales, fallbackLocale, resolvedTiebreakers));

		if (member.undetermined && !member.privateUse) continue;

		// An actual exact localized strings source must win over a canonically equivalent tag.
		let served = null;

		for (const locale of languageRangeLocales)
			if (equalsIgnoreCase(locale, range)) {
				served = locale;
				break;
			}

		if (served !== null) return localeMatchResult(served);

		// An IANA identity can name the tag the JDK materializes (zh-cmn and
		// zh-guoyu both become cmn) or reach outside the CLDR equivalence class.
		// Other canonical aliases use the same configured order as direct lookup.
		const materializedTag = member.identities.size > 1 ? jdkLanguageTag(range) : range;
		for (const locale of languageRangeLocales) {
			for (const identity of member.identities)
				if (!equalsIgnoreCase(identity, range) && equalsIgnoreCase(locale, identity) &&
					(equalsIgnoreCase(identity, materializedTag) || member.canonicalRange === null ||
						!equalsIgnoreCase(canonicalLanguageTag(locale), member.canonicalRange))) {
					served = locale;
					break;
				}

			if (served !== null) break;
		}

		if (served !== null) return localeMatchResult(served);

		// Noninitial wildcards have RFC 4647 STRUCTURAL semantics only (`DefaultStrings:1836-1852`). An
		// extended range with no structural candidate must not be broadened through canonical, CLDR,
		// likely-subtag or primary-language matching — including a private-use range such as `x-*`,
		// which is why this sits ABOVE the private-use exit rather than below it. Probed independently
		// of quality, exactly as Java probes it.
		if (member.containsWildcard) {
			const filteredCandidates = structurallyFilteredLocales(range, languageRangeLocales);

			if (filteredCandidates.length === 0) continue;

			const wildcardPrimary = normalizedLanguageCode(javaSplit(range)[0] ?? "");
			const preferred = wildcardPrimary === "*"
				? preferredLocaleForWildcard(filteredCandidates, fallbackLocale, resolvedTiebreakers)
				: preferredLocaleForRange(range, filteredCandidates, fallbackLocale, resolvedTiebreakers)
					?? filteredCandidates[0] ?? "";

			return localeMatchResult(preferred);
		}

		// Private-use tags have no language semantics to broaden: they select an exact source or yield
		// to a later member.
		if (member.privateUse) continue;

		const canonicalRange = member.canonicalRange ?? "";
		const canonicalMatches = languageRangeLocales.filter((locale) =>
			equalsIgnoreCase(canonicalLanguageTag(locale), canonicalRange));
		const canonicalMatch =
			preferredLocaleForRange(canonicalRange, canonicalMatches, fallbackLocale, resolvedTiebreakers);

		if (canonicalMatch !== null) return localeMatchResult(canonicalMatch);

		const lookupMatch = lookupMatchByFallbackCandidates(
			member.semanticRange, languageRangeLocales, fallbackLocale, resolvedTiebreakers);

		if (lookupMatch !== null) return localeMatchResult(lookupMatch);

		const likelySubtagMatch = lookupMatchByLikelySubtag(
			member.semanticRange, languageRangeLocales, fallbackLocale, resolvedTiebreakers);

		if (likelySubtagMatch !== null) return localeMatchResult(likelySubtagMatch);

		// Primary-tag candidates (for example `pt` or `pt-XX`).
		const primary = member.requestedPrimary ?? "";
		let candidates = languageRangeLocales.filter((locale) => {
			const normalizedLanguage = primaryLanguage(locale);
			if (normalizedLanguage.length === 0 || !equalsIgnoreCase(normalizedLanguage, primary)) return false;
			return compatibleLikelyScripts(
				languageScriptForLikelySubtag(member.semanticRange), languageScriptForLikelySubtag(locale));
		});

		if (candidates.length === 0) continue; // try the next language range

		const filteredCandidates = structurallyFilteredLocales(range, candidates);

		if (filteredCandidates.length > 0) {
			// Java compares the tag against `Locale#getLanguage()`, not against its normalized language.
			//
			// **THE SENTENCE THAT USED TO FOLLOW HERE WAS THE INVERSE OF THE FACT, and it was the
			// justification for a live defect.** It read: "so a bare `he` counts as 'specific' (its
			// stored language is the superseded `iw`)". Measured on the pinned Corretto 21, a bare
			// `he` has `toLanguageTag()` and `getLanguage()` BOTH `he` and counts as NOT specific;
			// `java.locale.useOldISOCodes` stopped defaulting to true in JDK 17. `jdkLanguageSubtag`
			// answered `iw` here until 2026-09-15, so this predicate scored the superseded family
			// specific where Java does not — and it decides whether `candidates` narrows to the
			// structurally filtered set before the tiebreaker walk, so it can change which catalog
			// answers. Found by `diff:direct-tag`'s `getLanguage` column: 5,220 of 46,483 probes.
			const hasSpecificMatch =
				filteredCandidates.some((locale) => !equalsIgnoreCase(locale, jdkLanguageSubtag(locale)));
			if (hasSpecificMatch) candidates = filteredCandidates;
		}

		if (candidates.length === 1) return localeMatchResult(candidates[0] ?? "");

		const tiebreakerMatch = lookupMatchByTiebreakers(primary, candidates, resolvedTiebreakers);

		if (tiebreakerMatch !== null) return localeMatchResult(tiebreakerMatch);

		return localeMatchResult(candidates[0] ?? "");
	}

	return noMatch();
}

// ---------------------------------------------------------------------------------------------
// candidateChain
// ---------------------------------------------------------------------------------------------

/**
 * The per-key candidate walk, first-wins deduplicated, in the order resolution must attempt them.
 *
 * This is NOT the matcher. A candidate that is not itself loaded is rewritten to the loaded locale
 * that is canonically equivalent to it, and it is that rewritten tag which is deduplicated and
 * reported — which is why a chain can skip a loaded locale the matcher would have selected.
 *
 * @param {string} lookupTag the locale resolution starts from
 * @param {Iterable<string>} supported loaded locale tags
 * @param {string} fallbackLocale resolved fallback locale tag
 * @param {Tiebreakers} [tiebreakerLocalesByLanguageCode] language code -> ordered loaded tags
 * @returns {string[]}
 */
export function candidateChain(lookupTag, supported, fallbackLocale, tiebreakerLocalesByLanguageCode) {
	const locale = normalizeTag(lookupTag);
	const sortedSupported = sortedSupportedTags(supported);
	const supportedByTag = new Map(sortedSupported.map((tag) => [lower(tag), tag]));
	const resolvedTiebreakers = resolveTiebreakers(tiebreakerLocalesByLanguageCode, sortedSupported);

	/** @type {Set<string>} */
	const candidates = new Set(fallbackLocaleTagsFor(locale));
	const canonicalFallbacks = canonicalFallbackIdentities(locale);

	const likelySubtagMatch =
		lookupMatchByLikelySubtag(locale, sortedSupported, fallbackLocale, resolvedTiebreakers);

	if (likelySubtagMatch !== null) candidates.add(likelySubtagMatch);

	const languageCode = primaryLanguage(locale);

	if (languageCode.length > 0) {
		const tiebreakerLocales = resolvedTiebreakers.get(languageCode);

		if (tiebreakerLocales !== undefined)
			for (const tiebreakerLocale of tiebreakerLocales)
				if (compatibleLikelyScripts(
					languageScriptForLikelySubtag(locale), languageScriptForLikelySubtag(tiebreakerLocale)))
					candidates.add(tiebreakerLocale);
	}

	candidates.add(fallbackLocale);

	/** @type {string[]} */
	const chain = [];
	/** @type {Set<string>} */
	const seen = new Set();

	for (const candidate of candidates) {
		let attempted = supportedByTag.get(lower(candidate));

		if (attempted === undefined && canonicalFallbacks.has(lower(canonicalLanguageTag(candidate)))) {
			const equivalentLocales = sortedSupported.filter((locale2) => equivalentTags(locale2, candidate));
			const preferred =
				preferredLocaleForRange(candidate, equivalentLocales, fallbackLocale, resolvedTiebreakers);
			if (preferred !== null) attempted = preferred;
		}
		attempted ??= candidate;

		// CLDR/JDK ancestry may synthesize an invalid legacy variant or a second spelling
		// of the same public language tag. Neither is a separate lookup attempt.
		const languageTag = lower(attempted);
		if (seen.has(languageTag) || !jdkLocaleWellFormed(attempted)) continue;
		seen.add(languageTag);
		chain.push(attempted);
	}

	return chain;
}

/**
 * THE TWO TEST-ONLY SYMBOLS THE CANDIDATE-CHAIN CACHE NEEDS, and they live here because this is the
 * module that owns `candidateChain` — the thing they describe.
 *
 * Disabling the cache is also conforming, and a test-only probe reports the retained entry count
 * without exposing mutable cache state. Both halves are needed by the TESTS and by nothing else:
 * the enabled branch has to be provably bounded and the disabled branch has to be provably empty, and
 * neither can be asserted from outside without a way in.
 *
 * **THEY ARE SYMBOLS, NOT STRINGS, AND THAT IS WHAT KEEPS THEM OUT OF THE PUBLIC SURFACE.** A string
 * option key would be reachable by anyone who read the source and would sit in
 * `CreateStringsOptions` or be silently ignored; a symbol exported only from `src/internal/` cannot
 * be named by a consumer at all, and `plan-surface`/`declared-surface` see nothing to demand. The
 * probe answers a NUMBER — the retained entry count — so no mutable state escapes with it.
 */
export const CANDIDATE_CHAIN_MEMO_DISABLED = Symbol("lokalized.test.candidateChainMemoDisabled");

/** @see {@link CANDIDATE_CHAIN_MEMO_DISABLED} — reads the retained entry count, and nothing else. */
export const CANDIDATE_CHAIN_MEMO_SIZE = Symbol("lokalized.test.candidateChainMemoSize");

/**
 * A FROZEN SNAPSHOT of the retained keys, in eviction order — oldest first.
 *
 * **A SECOND PROBE RATHER THAN A WIDER FIRST ONE, because two things are asked.** One is a probe
 * that reports the retained entry count without exposing mutable cache state, and
 * `CANDIDATE_CHAIN_MEMO_SIZE` is exactly that. The other is that the enabled tests assert the
 * 256-entry ceiling AND DETERMINISTIC EVICTION — and a count cannot witness an order: after any
 * sweep the size is 256 whichever entry was discarded. So the order is a separate
 * observation, and it is a frozen copy rather than the live `Map`, so nothing mutable escapes here
 * either.
 */
export const CANDIDATE_CHAIN_MEMO_KEYS = Symbol("lokalized.test.candidateChainMemoKeys");


/** At most 256 retained entries. */
export const CANDIDATE_CHAIN_MEMO_LIMIT = 256;

/**
 * A deterministic LRU over `candidateChain`, per `Strings` instance.
 *
 * **WHY IT IS SAFE TO KEY ON THE TAG ALONE, which is the only question that matters here.**
 * `candidateChain(tag, supported, fallbackLocale, tiebreakerLocalesByLanguageCode)` takes four arguments and this caches
 * on one. The other three are INSTANCE CONSTANTS: `supported` is `[...catalogs.keys()]` and
 * `tiebreakerLocalesByLanguageCode` is `safeTiebreakers(direct.tiebreakerLocalesByLanguageCode)`, both computed once inside `createStrings`,
 * and `fallbackLocale` with them. They are also the RESOLUTION channel rather than the selection one
 * — S9's separation — so a partial manifest load cannot widen them mid-instance either.
 *
 * **AND WHY IT MAY NOT EXTEND ONE STEP FURTHER.** The rule that resolver and per-call locale values
 * are normalized and recomputed on every use is about the MATCH, not the chain, and this caches
 * the chain only. The distinction is the whole reason `localeLookupFor` is untouched: a memo that
 * also skipped `matchFor` for a per-call locale would serve a stale DIAGNOSTIC, and
 * `test/cache-bounds.test.js`'s last test is aimed at exactly that.
 *
 * LRU BY INSERTION ORDER: a hit deletes and re-sets, so `Map` iteration order is recency order and
 * the oldest key is always `keys().next()`. Deterministic, as the tests require — there is no
 * clock, no random victim and no approximate counter here.
 *
 * The cached array is FROZEN. Nothing in `src/` mutates a chain today, and a future line that did
 * would otherwise corrupt every later lookup silently; frozen, it throws at the mutation instead.
 * Both branches freeze, so enabled and disabled differ in retained entries and in nothing else.
 *
 * @param {readonly string[]} supported
 * @param {string} fallbackLocale
 * @param {Parameters<typeof candidateChain>[3]} tiebreakerLocalesByLanguageCode
 * @param {boolean} enabled
 * @returns {{ chainFor: (normalizedTag: string) => readonly string[], size: () => number,
 *   keys: () => readonly string[] }}
 */
export function candidateChainMemo(supported, fallbackLocale, tiebreakerLocalesByLanguageCode, enabled) {
	if (!enabled)
		return {
			chainFor: (normalizedTag) =>
				Object.freeze(candidateChain(normalizedTag, supported, fallbackLocale, tiebreakerLocalesByLanguageCode)),
			size: () => 0,
			keys: () => Object.freeze([]),
		};

	/** @type {Map<string, readonly string[]>} */
	const entries = new Map();

	return {
		keys: () => Object.freeze([...entries.keys()]),
		chainFor: (normalizedTag) => {
			const hit = entries.get(normalizedTag);
			if (hit !== undefined) {
				entries.delete(normalizedTag);
				entries.set(normalizedTag, hit);
				return hit;
			}

			const computed = Object.freeze(
				candidateChain(normalizedTag, supported, fallbackLocale, tiebreakerLocalesByLanguageCode));
			entries.set(normalizedTag, computed);
			if (entries.size > CANDIDATE_CHAIN_MEMO_LIMIT)
				entries.delete(/** @type {string} */ (entries.keys().next().value));
			return computed;
		},
		size: () => entries.size,
	};
}
