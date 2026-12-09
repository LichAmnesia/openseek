// Rebrands user-visible "T3 Code" copy to "OpenSeek" across the vendored GUI frontend
// (packages/gui/{web,client-runtime,shared}/src) and re-keys the gt translation catalogs so
// the non-English locales keep resolving.
//
// gt-react keys every translation by a hash of its source string (the `generaltranslation`
// package's `hashSource`: SHA-256 over a stable JSON of {source, context, dataFormat}, first
// 16 hex chars). Editing a source string — or a gt `context` disambiguator — therefore
// orphans every locale's entry for it, so this script also renames the affected keys in
// packages/gui/web/src/i18n/translations/*.json and swaps the brand out of the translated
// values. Only string literals, JSX text, and template text are rewritten; comments and the
// `Adapted from pingdotgg/t3code` attribution headers are left alone, as are import paths and
// URL/protocol names (`/.well-known/t3/`, `t3code:` plugin ids), which never contain the
// brand. Test files (`*.test.ts(x)`) are skipped wholesale: their literals are fixtures and
// protocol-like identifiers, not user-visible copy, and rewriting them breaks their semantics.
//
// The script is idempotent: a second run finds nothing to change.
//
//   bun scripts/gui-rebrand.ts
import { readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const FROM = "T3 Code";
const TO = "OpenSeek";
/** Hyphenated brand compound that survives in some German translations ("T3-Code-Server"). */
const FROM_HYPHENATED = "T3-Code";

/** Source trees whose user-visible strings get rebranded. */
const SRC_DIRS = [
  "packages/gui/web/src",
  "packages/gui/client-runtime/src",
  "packages/gui/shared/src",
];
/** Parsed as TypeScript/JSX; the catalog dir is skipped and handled separately. */
const SOURCE_EXT = new Set([".ts", ".tsx"]);
/** Test files are never rewritten — fixtures and protocol identifiers there are not product copy. */
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const TRANSLATIONS_DIR = join(REPO, "packages/gui/web/src/i18n/translations");

type HashSource = (options: {
  source: unknown;
  context?: string;
  dataFormat: string;
}) => string;

interface StringNode {
  type: string;
  start: number;
  end: number;
  value?: unknown;
  key?: { name?: string };
  name?: { name?: string };
}

interface StringLiteralValue {
  type?: string;
  value?: unknown;
}

interface Path {
  node: StringNode;
}

/** Loads the toolchain gt itself runs on: its hash function and its babel parser. */
function loadGtToolchain(): {
  hashSource: HashSource;
  parse: (code: string, options: unknown) => StringNode;
  traverse: (node: unknown, visitors: Record<string, (path: Path) => void>) => void;
} {
  const compilerDir = realpathSync(
    join(REPO, "packages/gui/web/node_modules/@generaltranslation/compiler"),
  );
  const require = createRequire(join(compilerDir, "rebrand.cjs"));
  const hashSource = require("generaltranslation/id").hashSource as HashSource;
  const parse = (require("@babel/parser") as { parse: (code: string, options: unknown) => StringNode }).parse;
  const traverseModule = require("@babel/traverse");
  const traverse = (traverseModule.default ?? traverseModule) as (
    node: unknown,
    visitors: Record<string, (path: Path) => void>,
  ) => void;
  return { hashSource, parse, traverse };
}

type GtToolchain = ReturnType<typeof loadGtToolchain>;

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (full === TRANSLATIONS_DIR) continue;
      out.push(...walkFiles(full));
    } else if (SOURCE_EXT.has(extname(full)) && !TEST_FILE.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

const rebrandText = (text: string): string =>
  text.split(FROM).join(TO).split(FROM_HYPHENATED).join(TO);

const containsBrand = (value: unknown): boolean => {
  const json = JSON.stringify(value);
  return json.includes(FROM) || json.includes(FROM_HYPHENATED);
};

/** Replaces the brand in every string leaf inside a parsed JSON value. */
function replaceInValue<T>(value: T): T {
  if (typeof value === "string") return rebrandText(value) as T;
  if (Array.isArray(value)) return value.map((child) => replaceInValue(child)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = replaceInValue(child);
    }
    return out as T;
  }
  return value;
}

/**
 * Rewrites brand occurrences in string literals, JSX text, and template text only. Walking
 * the AST leaves comments (and the attribution header) untouched. Returns the `context`
 * strings that mentioned the brand, as written before the rewrite, so the catalog phase can
 * re-key entries that gt hashed together with their context.
 */
function rewriteSourceFile(path: string, toolchain: GtToolchain): { contexts: string[]; replacements: number } {
  const raw = readFileSync(path, "utf8");
  if (!raw.includes(FROM)) return { contexts: [], replacements: 0 };
  const ast = toolchain.parse(raw, { sourceType: "module", plugins: ["typescript", "jsx"] });

  const contexts: string[] = [];
  const edits: Array<{ start: number; end: number }> = [];
  const collect = (node: StringNode, text: unknown) => {
    // Match on the cooked value but rewrite the raw slice: escapes elsewhere in the literal
    // must survive, and the brand itself contains nothing that JSON/JSX escapes.
    if (typeof text !== "string" || !text.includes(FROM)) return;
    if (!raw.slice(node.start, node.end).includes(FROM)) return;
    edits.push({ start: node.start, end: node.end });
  };
  const brandedContext = (value: StringLiteralValue | null | undefined): string | undefined => {
    if (value?.type !== "StringLiteral" || typeof value.value !== "string") return undefined;
    if (!value.value.includes(FROM)) return undefined;
    contexts.push(value.value);
    return value.value;
  };

  toolchain.traverse(ast, {
    StringLiteral: (p) => collect(p.node, p.node.value),
    JSXText: (p) => collect(p.node, p.node.value),
    TemplateElement: (p) => collect(p.node, (p.node.value as { cooked?: unknown } | undefined)?.cooked),
    ObjectProperty: (p) => {
      if (p.node.key?.name === "context") {
        brandedContext(p.node.value as StringLiteralValue | undefined);
      }
    },
    JSXAttribute: (p) => {
      if (p.node.name?.name === "context") {
        brandedContext(p.node.value as StringLiteralValue | null | undefined);
      }
    },
  });

  if (edits.length === 0) return { contexts, replacements: 0 };
  edits.sort((a, b) => b.start - a.start);
  let out = raw;
  for (const edit of edits) {
    const segment = rebrandText(out.slice(edit.start, edit.end));
    out = out.slice(0, edit.start) + segment + out.slice(edit.end);
  }
  if (out !== raw) writeFileSync(path, out);
  return { contexts, replacements: edits.length };
}

function rebrandSources(toolchain: GtToolchain): string[] {
  const contexts: string[] = [];
  let files = 0;
  let replacements = 0;
  for (const dir of SRC_DIRS) {
    for (const file of walkFiles(join(REPO, dir))) {
      const result = rewriteSourceFile(file, toolchain);
      if (result.replacements === 0 && result.contexts.length === 0) continue;
      files += 1;
      replacements += result.replacements;
      contexts.push(...result.contexts);
    }
  }
  console.log(
    `sources: ${files} files, ${replacements} string replacements, ${new Set(contexts).size} branded contexts`,
  );
  return contexts;
}

/** Finds the (dataFormat, context) pair gt used to hash one English catalog entry, or null. */
function findHashRecipe(
  hashSource: HashSource,
  key: string,
  value: unknown,
  contexts: readonly string[],
): { dataFormat: string; context?: string } | null {
  for (const dataFormat of ["MESSAGE_TREE", "JSX"]) {
    if (hashSource({ source: value, dataFormat }) === key) return { dataFormat };
    for (const context of contexts) {
      if (hashSource({ source: value, context, dataFormat }) === key) {
        return { dataFormat, context };
      }
    }
  }
  return null;
}

function rebrandCatalogs(toolchain: GtToolchain, brandedContexts: readonly string[]): void {
  const { hashSource } = toolchain;
  const read = (name: string) => JSON.parse(readFileSync(join(TRANSLATIONS_DIR, name), "utf8"));
  const source = read("en.json") as Record<string, unknown>;

  // old key → new key for every entry whose source text or context mentioned the brand.
  const renames = new Map<string, string>();
  const claimed = new Map<string, string>();
  for (const [key, value] of Object.entries(source)) {
    const recipe = findHashRecipe(hashSource, key, value, brandedContexts);
    if (!recipe) continue; // Stale catalog entries nobody can reproduce: leave them be.
    const context = recipe.context === undefined ? undefined : rebrandText(recipe.context);
    const nextValue = containsBrand(value) ? replaceInValue(value) : value;
    if (context === recipe.context && nextValue === value) continue;
    const nextKey = hashSource({
      source: nextValue,
      ...(context !== undefined && { context }),
      dataFormat: recipe.dataFormat,
    });
    const owner = claimed.get(nextKey);
    if (owner !== undefined) {
      throw new Error(`rebrand collision: ${owner} and ${key} both hash to ${nextKey}`);
    }
    claimed.set(nextKey, key);
    renames.set(key, nextKey);
  }

  let changed = 0;
  for (const name of readdirSync(TRANSLATIONS_DIR).sort()) {
    if (!name.endsWith(".json")) continue;
    const path = join(TRANSLATIONS_DIR, name);
    const original = readFileSync(path, "utf8");
    let out = original;
    for (const [oldKey, newKey] of renames) {
      const token = `"${oldKey}"`;
      const occurrences = out.split(token).length - 1;
      if (occurrences !== 1) {
        throw new Error(`${name}: key token ${token} appears ${occurrences} times, expected 1`);
      }
      out = out.replace(token, `"${newKey}"`);
    }
    out = rebrandText(out);
    const parsed = JSON.parse(out) as Record<string, unknown>;
    const before = Object.keys(JSON.parse(original)).length;
    const after = Object.keys(parsed).length;
    if (after !== before) throw new Error(`${name}: key count changed (${before} → ${after})`);
    for (const newKey of renames.values()) {
      if (!(newKey in parsed)) throw new Error(`${name}: rekeyed entry ${newKey} is missing`);
    }
    if (out !== original) {
      changed += 1;
      writeFileSync(path, out);
    }
  }
  console.log(`catalogs: ${renames.size} entries re-keyed across ${changed} locale files`);
}

function main(): void {
  const toolchain = loadGtToolchain();
  const brandedContexts = rebrandSources(toolchain);
  rebrandCatalogs(toolchain, brandedContexts);
}

main();