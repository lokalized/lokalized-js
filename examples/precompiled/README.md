# Precompiled book counts in a browser

This page renders zero, one and three books in Brazilian Portuguese from the [book-count catalog](../readme/books/pt-BR.json). The zero case uses a whole-message alternative. The other two use a cardinality placeholder to select *livro* or *livros*.

Install the build tools in your app, then generate the page and translations together.

```sh
npm install --save-dev lokalized-compiler@1.1.0
npx lokalized compile --example books --out public/books
python3 -m http.server 8000 --bind 127.0.0.1 --directory public/books
```

To change the catalog in a source checkout, run the regular build command from the `lokalized-js` project root.

```sh
npm ci
node compiler/cli.mjs compile --catalogs examples/readme/books --out examples/precompiled/i18n
```

Serve the example directory with any static HTTP server. For example, with Python installed, run this command from the same project root.

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory examples/precompiled
```

Open [the book-count page](http://127.0.0.1:8000/) to see the translations. Its browser module imports the generated entry and translates each count.

```js
import { loadStrings } from "./i18n/strings.js";

const strings = await loadStrings("pt-BR");
strings.get("I read {{bookCount}} books.", { bookCount: 3 }); // "Li 3 livros."
```

For a language picker, import `supportedLocales` from the same module. Load the user's selected tag, then use that instance for subsequent lookups. To start in the browser’s preferred language, import `chooseLocale` from `./i18n/choose-locale.js` and pass `chooseLocale(navigator.languages)` to `loadStrings`. To publish this example, deploy `index.html` and the whole generated `i18n/` directory together. After editing the JSON, rerun the compile command. Appending `--check` verifies the output without writing files.

By default, a lookup returns the interpolated message key when translation fails. To make strict lookups the app default, reuse a shared loader whenever the language changes. A readable message key can still provide its own fallback for one call.

```js
const loadAppStrings = locale => loadStrings(locale, { strict: true });
const strings = await loadAppStrings("pt-BR");
strings.get("I read {{bookCount}} books.", { bookCount: 3 }); // "Li 3 livros."
strings.get("Welcome, {{name}}!", { name: "Ana" }, { strict: false }); // "Welcome, Ana!"
```

On an instance loaded with the library default, pass `{ strict: true }` as the third argument to make one lookup strict. In either mode, an absent key or an unmatched alternative can still use a fallback catalog. If every catalog misses, a strict lookup throws an error with code `MISSING_TRANSLATION`. A rendering error, such as a missing plural form, throws as soon as the selected translation fails.

To catch an incomplete set of plural forms at build time, append `--limit maximumWarnings=0` to the catalog compile command. This also works with `--check` and identifies the key, placeholder and missing form.

If a count comes in as decimal text, import the optional constructor to preserve its digits and visible decimal places.

```js
import { decimal } from "./i18n/values.js";

strings.get("I read {{bookCount}} books.", { bookCount: decimal("1.00") });
```

The same module exports `pluralOperands` and named language forms such as `GENDER_FEMININE` and `PHONETIC_VOWEL`. TypeScript picks up the generated declarations beside both browser entries.

### First-visit download

| File | Brotli bytes |
| --- | ---: |
| HTML page, including its styles and app code | 706 |
| Browser entry | 968 |
| Rendering runtime and Brazilian Portuguese rules | 9,146 |
| Book-count catalog | 278 |
| **Total** | **11,098** |

The three JavaScript responses total **10,392 bytes**. Each file was compressed independently at Brotli quality 11. An app that imports `values.js` directly adds one 2,152-byte compressed response. To reproduce the page measurement from a checkout, run `node --test test/compiled-browser.test.js`.
