import { isReadonlyMap } from "../src/internal/readonly-map.js";

function readStrictOption(options, method, allowed, defaultStrict) {
  if (options === null || typeof options !== "object" || Array.isArray(options))
    throw new TypeError(`${method} options must be an object`);
  for (const name of Object.keys(options))
    if (!allowed.includes(name)) throw new TypeError(`Unknown ${method} option '${name}'`);
  const { strict = defaultStrict } = options;
  if (typeof strict !== "boolean") throw new TypeError("strict must be a boolean");
  return strict;
}

// Bundled into the generated entry. The loaders use literal import paths so a
// plain browser and an application's bundler can both follow them.
export function createCatalogLoader(fallbackLocale, supportedLocales, plans, loaders, runtimes) {
  // Every runtime that can load a catalog understands the same prepared entries.
  // Share the donor's map across locale switches as well as its HTTP response.
  const prepared = new WeakMap();
  return async function loadStrings(locale = fallbackLocale, options = {}) {
    const selected = typeof locale === "string" && plans[locale.toLowerCase()];
    if (!Array.isArray(selected)) {
      throw new RangeError(`Unknown compiled locale '${locale}'. Choose from ${supportedLocales.join(", ")}.`);
    }
    const defaultStrict = readStrictOption(options, "loadStrings", ["bidiIsolation", "phoneticResolver", "strict"], false);
    const { bidiIsolation = "rtl-locales", phoneticResolver } = options;
    if (!["none", "rtl-locales", "always"].includes(bidiIsolation))
      throw new RangeError("bidiIsolation must be 'none', 'rtl-locales', or 'always'");
    if (phoneticResolver != null && typeof phoneticResolver !== "function")
      throw new TypeError("phoneticResolver must be a function");

    const renderOptions = { bidiIsolation, phoneticResolver };
    const [profile, selectedLocale, ...donors] = selected;
    const [runtime, modules] = await Promise.all([
      runtimes[profile](), Promise.all(donors.map(([, index]) => loaders[index]())),
    ]);
    const catalogs = modules.map((module) => {
      if (!prepared.has(module)) prepared.set(module, runtime.prepare(module.default()));
      return prepared.get(module);
    });
    return Object.freeze({
      get(key, values, options) {
        if (typeof key !== "string") throw new TypeError("A string message key is required");
        if (arguments.length > 3) throw new TypeError("get accepts at most three arguments");
        const strict = options === undefined ? defaultStrict : readStrictOption(options, "get", ["strict"], defaultStrict);
        if (isReadonlyMap(values) && values.has(null)) throw new TypeError("Placeholder names must not be null");
        for (const [index, catalog] of catalogs.entries()) {
          // A missing key or an unmatched alternative can be supplied by a later donor.
          try {
            const translation = runtime.translate(catalog, key, values, donors[index][0], renderOptions);
            if (translation !== null) return translation;
          } catch (error) {
            if (strict) {
              if (error !== null && error !== undefined) throw error;
              throw runtime.nullishThrow(String(error), `A translation callback threw ${error}`);
            }
            break;
          }
        }
        if (strict) {
          const error = new Error(`No match for '${key}' was found for locale '${selectedLocale}'.`);
          error.code = "MISSING_TRANSLATION";
          throw error;
        }
        return runtime.failureKey(key, values, selectedLocale, renderOptions);
      },
    });
  };
}
