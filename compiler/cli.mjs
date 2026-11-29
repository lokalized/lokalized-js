#!/usr/bin/env node
import { parseArgs } from "node:util";

const usage = [
  "Usage: lokalized compile --catalogs DIR --out DIR [--fallback TAG] [--tiebreaker TAG,TAG...] [--bundles FILE] [--limit NAME=INTEGER] [--check]",
  "       lokalized compile --example books --out DIR [--check]",
  "       lokalized lint --catalogs DIR [--reference TAG] [--require-complete TAG ...] [--format text|json] [--limit NAME=INTEGER]",
].join("\n");
const help = [
  usage, "",
  "Read ordinary locale-named JSON files with --catalogs DIR.",
  "  compile                 Build static browser modules and TypeScript declarations.",
  "    --out DIR             Output directory for the generated files.",
  "    --bundles FILE        JSON object mapping bundle names to keys and/or prefixes.",
  "    --fallback TAG        Fallback locale (required for multiple catalogs).",
  "    --tiebreaker TAG,...  Ordered locales for one language (repeatable).",
  "    --example books       Build the Portuguese book-count page.",
  "    --check               Verify the generated files on disk without writing.",
  "  lint                    Check source catalogs and report language-form and caller-input diagnostics.",
  "    --reference TAG       Reference catalog (required for multiple catalogs).",
  "    --require-complete TAG  Treat missing reference keys in this locale as errors (repeatable).",
  "    --format text|json    Diagnostic output format (default: text).",
  "  --limit NAME=INTEGER    Set a loading or discovery limit (repeatable).",
].join("\n");

const string = { type: "string" };
const repeatedString = { type: "string", multiple: true };
const common = {
  catalogs: string, limit: repeatedString, help: { type: "boolean", short: "h" },
};
const commands = {
  compile: {
    ...common, out: string, example: string, fallback: string, tiebreaker: repeatedString,
    bundles: string, check: { type: "boolean", default: false },
  },
  lint: { ...common, reference: string, "require-complete": repeatedString, format: string },
};

function loadingLimits(flags) {
  const limits = new Map();
  for (const flag of flags ?? []) {
    const match = /^([A-Za-z][A-Za-z0-9]*)=(\d+)$/.exec(flag);
    if (!match || !Number.isSafeInteger(Number(match[2])))
      throw new Error("--limit requires NAME=INTEGER, for example --limit maximumTranslationNodes=120000");
    const [, name, number] = match;
    if (limits.has(name)) throw new Error(`Repeated --limit for '${name}'`);
    limits.set(name, Number(number));
  }
  return Object.fromEntries(limits);
}

function parseCommand(args) {
  const [command, ...rest] = args;
  if (args.length === 1 && (command === "--help" || command === "-h")) return;
  if (!Object.hasOwn(commands, command))
    throw new Error(command ? `Unknown command ${JSON.stringify(command)}` : "A command is required");
  const options = commands[command];
  const { values, tokens } = parseArgs({ args: rest, options, tokens: true });
  if (values.help) return;
  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== "option" || options[token.name].multiple) continue;
    if (seen.has(token.name)) throw new Error(`Repeated option --${token.name}`);
    seen.add(token.name);
  }
  if (command === "compile" && !values.out) throw new Error("--out is required");
  if (values.example !== undefined) {
    if (values.example !== "books") throw new Error(`Unknown example ${JSON.stringify(values.example)}. Choose books.`);
    if (["catalogs", "fallback", "tiebreaker", "bundles", "limit"].some((name) => values[name] !== undefined))
      throw new Error("--example books accepts only --out and --check");
    return { command, example: values.example, out: values.out, check: values.check };
  }
  if (!values.catalogs) throw new Error(command === "lint" ? "--catalogs DIR is required" : "Choose --catalogs DIR or --example books");
  const { maximumDiscoveryEntries, ...limits } = loadingLimits(values.limit);
  const source = { catalogs: values.catalogs, limits, maximumDiscoveryEntries };
  if (command === "lint") {
    const format = values.format ?? "text";
    if (format !== "text" && format !== "json") throw new Error("--format must be text or json");
    const { maximumLintDiagnostics, ...sourceLimits } = limits;
    return { ...source, command, format, limits: sourceLimits, maximumLintDiagnostics,
      referenceLocale: values.reference, requireComplete: values["require-complete"] ?? [] };
  }
  if (values.fallback === "") throw new Error("--fallback requires a locale tag");
  if (values.bundles === "") throw new Error("--bundles requires a file");
  const tiebreakers = (values.tiebreaker ?? []).map((group) => group.split(",").map((tag) => tag.trim()));
  return { ...source, command, out: values.out, fallbackLocale: values.fallback,
    tiebreakers, bundles: values.bundles, check: values.check };
}

async function lint(options) {
  const { lintDirectory } = await import("./lint.mjs");
  const report = await lintDirectory(options);
  if (options.format === "json") {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const diagnostic of report.diagnostics)
      console.log(`${diagnostic.severity} [${diagnostic.code}] ${diagnostic.message}`);
    const { error, warning, info } = report.counts;
    console.log(`${error} error(s), ${warning} warning(s), ${info} informational finding(s).`);
    if (!report.scanComplete) console.log("Catalog scan incomplete. Counts reflect findings observed before it stopped.");
    if (report.omittedDiagnostics)
      console.log(`${report.omittedDiagnostics} further finding(s) omitted; use --limit maximumLintDiagnostics=N for a longer report.`);
  }
  return report.ok ? 0 : 1;
}

async function compile(options) {
  const { buildBookExample, compileDirectory } = await import("./build.mjs");
  const result = options.example ? await buildBookExample(options) : await compileDirectory(options);
  for (const warning of result.warnings) console.error(`Warning: ${warning.message}`);
  const action = options.check ? "Verified" : "Wrote";
  if (result.bundles) {
    for (const bundle of result.bundles) {
      console.log(`${action} ${bundle.entry} (bundle ${bundle.name})`);
      for (const size of bundle.sizes)
        console.log(`  ${size.locale}: ${size.brotliBytes} Brotli bytes of JavaScript, ${size.requests} request(s)`);
    }
  } else {
    console.log(`${action} ${result.entry} for ${result.locales.length} locale${result.locales.length === 1 ? "" : "s"} (${result.locales.join(", ")})`);
  }
  return 0;
}

async function main() {
  let options;
  try {
    options = parseCommand(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n${usage}`);
    return 2;
  }
  if (!options) {
    console.log(help);
    return 0;
  }
  try {
    return options.command === "lint" ? await lint(options) : await compile(options);
  } catch (error) {
    if (options.command === "compile" && error.code === "ERR_MODULE_NOT_FOUND" && error.message.includes("Cannot find package 'esbuild'")) {
      console.error("lokalized compile requires esbuild. Run npm install --include=optional to install the compiler dependency.");
    } else {
      console.error(`lokalized ${options.command}: ${error.message}`);
    }
    return 1;
  }
}

process.exitCode = await main();
