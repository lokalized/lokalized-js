# Lokalized compiler

Build browser translations from ordinary locale-named JSON files with Node.js 20 or later. Install the compiler as a development dependency in your app.

```sh
npm install --save-dev lokalized-compiler@1.1.0
```

Put `{"welcome":"Welcome!"}` in `locales/en.json` and `{"welcome":"Bienvenue !"}` in `locales/fr.json`. Compile the files before building your app.

```sh
npx lokalized lint --catalogs locales --reference en
npx lokalized compile --catalogs locales --fallback en --out public/i18n
```

Serve the entire generated directory from your web root. Import its entry from a browser module.

```js
import { loadStrings } from "/i18n/strings.js";

const strings = await loadStrings("fr");
document.querySelector("h1").textContent = strings.get("welcome");
```

Use `supportedLocales` from the same entry to build a language picker. For automatic selection, import `chooseLocale` from `/i18n/choose-locale.js` and use `await loadStrings(chooseLocale(navigator.languages))`. A browser preference of `fr-CH` finds the compiled French catalog. Calling `loadStrings()` selects the configured fallback. To try a complete example, run `npx lokalized compile --example books --out public/books` and serve `public/` over HTTP.

The compiler includes the version of esbuild used to produce its output. For named bundles, TypeScript declarations and CI checks, see the [browser guide](https://lokalized.com/#browser-precompile).
