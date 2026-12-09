// Vendors the upstream t3code frontend (apps/web) and every workspace package it reaches into
// packages/gui/<name>/, near-verbatim:
//   - package scope `@t3tools/*` → `@openseek-gui/*` (imports, package.json names, deps)
//   - `catalog:` dependency versions resolved from upstream's pnpm-workspace.yaml
//   - every .ts/.tsx/.css file gets an attribution header naming its upstream path
//   - root package.json `overrides` / `patchedDependencies` / llm-math aliases are regenerated
//     from the upstream lockfile, upstream pnpm-workspace.yaml, and this repo's bun.lock (see
//     generateGuiDependencyFields below). bun.lock is itself derived from the generated fields,
//     so after a newer upstream: vendor, `bun install`, then vendor again for a stable result.
// Everything else (branding, Electron → Tauri, build tooling) is changed later by reviewed cards,
// never here, so a re-run on a newer upstream commit shows exactly what upstream changed.
//
//   bun scripts/gui-vendor.ts --upstream ~/ws/oss/t3code --commit 962ed9cb [--dry-run] [--force]
//                           [--platform darwin] [--arch arm64]   (pin-derivation host, see below)
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const SCOPE_FROM = "@t3tools/";
export const SCOPE_TO = "@openseek-gui/";
const REPO = resolve(import.meta.dir, "..");
const TARGET = join(REPO, "packages/gui");

/** Upstream directories to vendor → their name under packages/gui/. */
export const SOURCES: ReadonlyArray<readonly [string, string]> = [
  ["apps/web", "web"],
  ...[
    "client-runtime",
    "contracts",
    "shared",
    "provider-core",
    "provider-acp",
    "provider-acp-registry",
    "provider-cursor",
    "provider-fx",
    "provider-kiro",
    "provider-muse",
    "provider-opencode",
    "provider-pi",
    "issue-tracker-linear",
    "secret-provider-core",
    "secret-provider-definitions",
    "secret-provider-onepassword",
    "source-control-core",
    "source-control-definitions",
    "source-control-azure-devops",
    "source-control-bitbucket",
    "source-control-cursor-origin",
    "source-control-forgejo",
    "source-control-gitcafe",
    "source-control-github",
    "source-control-gitlab",
    "source-control-tanstack-source",
    "source-control-testing",
    "provider-testing",
    "effect-acp",
  ].map((name) => [`packages/${name}`, name] as const),
];

/** Upstream-root files and directories vendored whole into packages/gui/_root (read by path at build time). */
export const ROOT_DATA_DIRS = ["third-party-licenses", "native/libghostty-vt/LICENSE"];

const SKIP_DIRS = new Set(["node_modules", "dist", ".turbo", ".vite-plus", ".vite", "coverage"]);
const TEXT_HEADER_EXT = /\.(ts|tsx|mts|cts)$/;
const CSS_EXT = /\.css$/;
const REWRITE_EXT = /\.(ts|tsx|mts|cts|js|mjs|json|jsonc|css|html|md)$/;

export function headerFor(upstreamPath: string, commit: string, css: boolean): string {
  const text = `Adapted from pingdotgg/t3code ${upstreamPath}@${commit} (MIT). See NOTICE.`;
  return css ? `/* ${text} */\n` : `// ${text}\n`;
}

/** Keeps a leading shebang or "use client"-style directive above the header. */
export function withHeader(source: string, header: string): string {
  if (source.startsWith("#!")) {
    const nl = source.indexOf("\n");
    return `${source.slice(0, nl + 1)}${header}${source.slice(nl + 1)}`;
  }
  return header + source;
}

/** Root-relative paths inside upstream-root data files (e.g. the license config's notice files). */
export function remapRootRelativePaths(text: string): string {
  let out = text;
  for (const [from, name] of SOURCES) {
    out = out.split(`"${from}/`).join(`"../${name}/`);
  }
  return out;
}

export function rewriteScope(source: string): string {
  return source.split(SCOPE_FROM).join(SCOPE_TO);
}

/** Minimal reader for the `catalog:` block of pnpm-workspace.yaml (flat `name: version` lines). */
export function parseCatalog(yaml: string): Record<string, string> {
  const out: Record<string, string> = {};
  let inCatalog = false;
  for (const line of yaml.split("\n")) {
    if (/^catalog:\s*$/.test(line)) {
      inCatalog = true;
      continue;
    }
    if (inCatalog && /^\S/.test(line)) break;
    if (!inCatalog) continue;
    const m = /^\s+("?)([^"]+?)\1:\s*(.+?)\s*$/.exec(line);
    if (m?.[2] && m[3]) out[m[2]] = m[3].replace(/^["']|["']$/g, "");
  }
  return out;
}

/**
 * Package scripts reach the upstream root as `../../x` (from apps/<a> or packages/<p>); here that
 * root is packages/gui/_root, and a sibling package is `../<name>`.
 */
export function remapScriptPaths(script: string, extras: Set<string>): string {
  return script.replace(/\.\.\/\.\.\/([^\s"']+)/g, (_whole, rest: string) => {
    for (const [from, name] of SOURCES) {
      if (rest === from || rest.startsWith(`${from}/`)) return `../${name}${rest.slice(from.length)}`;
    }
    extras.add(rest);
    return `../_root/${rest}`;
  });
}

export function rewritePackageJson(
  json: string,
  catalog: Record<string, string>,
  extras: Set<string> = new Set(),
): string {
  const pkg = JSON.parse(rewriteScope(json)) as Record<string, unknown>;
  const scripts = pkg.scripts as Record<string, string> | undefined;
  if (scripts) {
    for (const [name, script] of Object.entries(scripts)) scripts[name] = remapScriptPaths(script, extras);
  }
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const deps = pkg[field] as Record<string, string> | undefined;
    if (!deps) continue;
    for (const [name, version] of Object.entries(deps)) {
      if (version === "catalog:") {
        const resolved = catalog[name.replace(SCOPE_TO, SCOPE_FROM)];
        if (resolved === undefined) throw new Error(`no catalog version for ${name}`);
        deps[name] = resolved.startsWith("npm:") ? resolved : resolved;
      } else if (version.startsWith("workspace:")) {
        deps[name] = "workspace:*";
      }
    }
  }
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else yield full;
  }
}

/**
 * Relative specifiers that leave their package (e.g. `../../tsconfig.base.json`,
 * `../../scripts/lib/x`, `../../../../assets/prod/icon.png`) are re-resolved: a target inside
 * another vendored package maps to its new home; anything else in the upstream repo is copied
 * to packages/gui/_root/<same path> (collected in `extras`) and the specifier points there.
 */
const RELATIVE_SPEC = /(["'`])(\.\.?\/[^"'`\n]*)\1/g;
/** Only module references are remapped in code; string data in tests stays untouched. */
const CODE_MODULE_REF =
  /(\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+|\bnew URL\(\s*|\brequire\(\s*|\bvi\.(?:mock|doMock|unmock|doUnmock|importActual|importMock)\(\s*)(["'])(\.\.?\/[^"'\n]*)\2/gm;
const CSS_MODULE_REF = /(@import\s+|@source\s+|url\(\s*)(["']?)(\.\.?\/[^"')\n]*)\2/g;

export function remapRelative(
  text: string,
  upstreamFile: string,
  packageRoot: string,
  upstreamRoot: string,
  outFile: string,
  extras: Set<string>,
): string {
  const remap = (spec: string): string | null => {
    const target = resolve(dirname(upstreamFile), spec.replace(/\?.*$/, ""));
    const query = spec.includes("?") ? spec.slice(spec.indexOf("?")) : "";
    if (target === packageRoot || target.startsWith(`${packageRoot}/`)) return null;
    const rootRel = relative(upstreamRoot, target);
    if (rootRel.startsWith("..")) return null;
    let mapped: string | undefined;
    for (const [from, name] of SOURCES) {
      if (rootRel === from || rootRel.startsWith(`${from}/`)) {
        mapped = join(TARGET, name, rootRel.slice(from.length));
        break;
      }
    }
    if (mapped === undefined) {
      extras.add(rootRel);
      mapped = join(TARGET, "_root", rootRel);
    }
    let next = relative(dirname(outFile), mapped);
    if (!next.startsWith(".")) next = `./${next}`;
    if (spec.endsWith("/") && !next.endsWith("/")) next += "/";
    return next + query;
  };
  if (/\.css$/.test(upstreamFile)) {
    return text.replace(CSS_MODULE_REF, (whole, lead: string, quote: string, spec: string) => {
      const next = remap(spec);
      return next === null ? whole : `${lead}${quote}${next}${quote}`;
    });
  }
  // Build/test configs carry paths as plain data (setupFiles, include, aliases): remap them all.
  if (/(^|\/)(vite|vitest)\.config\.[cm]?ts$|\.config\.[cm]?ts$|\/vite\/[^/]+\.ts$/.test(upstreamFile)) {
    return text.replace(RELATIVE_SPEC, (whole, quote: string, spec: string) => {
      const next = remap(spec);
      return next === null ? whole : `${quote}${next}${quote}`;
    });
  }
  if (/\.(m|c)?tsx?$|\.m?js$/.test(upstreamFile)) {
    return text.replace(CODE_MODULE_REF, (whole, lead: string, quote: string, spec: string) => {
      const next = remap(spec);
      return next === null ? whole : `${lead}${quote}${next}${quote}`;
    });
  }
  if (/(^|\/)tsconfig[^/]*\.json$/.test(upstreamFile)) {
    return text.replace(RELATIVE_SPEC, (whole, quote: string, spec: string) => {
      const next = remap(spec);
      return next === null ? whole : `${quote}${next}${quote}`;
    });
  }
  return text;
}

// ---------------------------------------------------------------------------
// Root package.json pins: overrides / patchedDependencies / llm-math aliases
// ---------------------------------------------------------------------------

const YAML = (Bun as unknown as { YAML: { parse(text: string): any } }).YAML;

/**
 * Upstream patches deliberately not carried over:
 * - effect: its MCP-events patch cannot be applied by bun;
 * - @cursor/sdk: server-only, the vendored frontend never resolves it at runtime.
 */
export const SKIPPED_PATCHES: ReadonlySet<string> = new Set(["effect", "@cursor/sdk"]);

/**
 * Manual curation from the original (pre-script) derivation that no graph rule reproduces.
 * Kept explicit so re-running the vendor regenerates the committed root package.json verbatim.
 */
export const MANUAL_PIN_EXCLUSIONS: ReadonlySet<string> = new Set([
  // Direct deps of the vendored web package, so the own-dependency guard cannot exclude them;
  // pinning upstream's copies would fight packages/gui/web's own declarations.
  "@types/react",
  "@types/react-dom",
  // Transitive deps the original derivation judged unnecessary for the vendored frontend.
  "@workflow/serde",
  "cluster-key-slot",
  "style-to-js",
  // Dropped by the S00 cleanup: these pins fight what openseek's own packages resolve
  // (@types/node via @types/bun, node-fetch/style-to-object in the openseek-side tree).
  "@types/node",
  "node-fetch",
  "style-to-object",
]);
/**
 * Names pinned even though openseek's own packages declare them (the own-dependency guard
 * would drop them): vitest must stay on the single upstream-locked 5.1.2 because the patched
 * @vitest/* siblings and @effect/vitest's peer range (>=5 <6) expect one consistent version;
 * packages/gui/web's ^5.1.2 range is satisfied by the pin.
 */
export const MANUAL_PIN_INCLUSIONS: ReadonlySet<string> = new Set(["vitest"]);

/** Splits a pnpm lockfile into its YAML documents (separated by top-level `---` lines). */
export function splitLockDocuments(text: string): any[] {
  const docs: any[] = [];
  for (const chunk of text.split(/\n---\n/)) {
    const doc = YAML.parse(chunk);
    if (doc && typeof doc === "object") docs.push(doc);
  }
  return docs;
}

/** Strips // and block comments plus trailing commas so bun.lock (JSONC) parses as JSON. */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\" && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i++;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i + 1 < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/**
 * bun.lock resolved packages: top-level entry name → version.
 * Keys prefixed by another package key + "/" are nested peer variants (skipped), and
 * aliased specs (`vite` → `@voidzero-dev/vite-plus-core@8.4.0`) report the real package.
 */
export function parseBunLockResolved(text: string): Map<string, string> {
  const lock = JSON.parse(stripJsonc(text)) as { packages?: Record<string, unknown> };
  const packages = lock.packages ?? {};
  const keys = new Set(Object.keys(packages));
  const resolved = new Map<string, string>();
  for (const key of keys) {
    let nested = false;
    for (let cut = key.lastIndexOf("/"); cut > 0; cut = key.lastIndexOf("/", cut - 1)) {
      if (keys.has(key.slice(0, cut))) {
        nested = true;
        break;
      }
    }
    if (nested) continue;
    const entry = packages[key];
    if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
    let spec = entry[0];
    const paren = spec.indexOf("(");
    if (paren !== -1) spec = spec.slice(0, paren);
    const at = spec.lastIndexOf("@");
    if (at <= 0) continue;
    resolved.set(spec.slice(0, at), spec.slice(at + 1));
  }
  return resolved;
}

/** Parses the `overrides:` block of pnpm-workspace.yaml into plain strings. */
export function parseWorkspaceOverrides(yaml: string): Record<string, string> {
  const parsed = YAML.parse(yaml) as { overrides?: Record<string, unknown> } | undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed?.overrides ?? {})) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/**
 * name → version for every package upstream resolved exactly one version of.
 * Non-registry versions (file:/tarball pseudo-versions) are not pinnable and skipped.
 */
function singleVersionPackages(doc: any): Map<string, string> {
  const versions = new Map<string, Set<string>>();
  for (const key of Object.keys(doc.packages ?? {})) {
    const at = key.lastIndexOf("@");
    if (at <= 0) continue;
    const version = key.slice(at + 1);
    if (!/^\d/.test(version)) continue;
    const name = key.slice(0, at);
    const set = versions.get(name);
    if (set) set.add(version);
    else versions.set(name, new Set([version]));
  }
  const single = new Map<string, string>();
  for (const [name, set] of versions) if (set.size === 1) single.set(name, [...set][0]);
  return single;
}

/**
 * Dependency closure of the vendored workspaces over the upstream lockfile's snapshots,
 * following plain `dependencies` edges (optional/platform edges come from bun.lock instead).
 * npm: alias specs (vite → @voidzero-dev/vite-plus-core) resolve to the aliased package.
 */
function snapshotClosure(doc: any, rootPaths: string[]): Set<string> {
  const snapshots: Record<string, any> = doc.snapshots ?? {};
  const bareOf = (key: string) => {
    const paren = key.search(/[(]/);
    const at = key.lastIndexOf("@", paren === -1 ? key.length : paren);
    const name = key.slice(0, at);
    const rest = key.slice(at + 1).replace(/\(patch_hash=[0-9a-f]+\)/, "");
    const vp = rest.indexOf("(");
    return `${name}@${vp === -1 ? rest : rest.slice(0, vp)}`;
  };
  const index = new Map<string, string[]>();
  for (const key of Object.keys(snapshots)) {
    const bare = bareOf(key);
    const list = index.get(bare);
    if (list) list.push(key);
    else index.set(bare, [key]);
  }
  const queue: Array<{ name: string; version: string }> = [];
  for (const path of rootPaths) {
    const importer = doc.importers?.[path];
    if (!importer) continue;
    for (const field of ["dependencies", "devDependencies"]) {
      for (const [name, info] of Object.entries<any>(importer[field] ?? {})) {
        queue.push({ name, version: String(info.version) });
      }
    }
  }
  const seen = new Set<string>();
  while (queue.length) {
    const item = queue.pop();
    if (item === undefined) break;
    const { name, version } = item;
    if (version.startsWith("link:")) continue;
    let realName = name;
    let realVersion = version;
    if (realVersion.startsWith("npm:")) {
      const aliased = realVersion.slice(4);
      const paren = aliased.indexOf("(");
      const at = aliased.lastIndexOf("@", paren === -1 ? aliased.length : paren);
      realName = aliased.slice(0, at);
      realVersion = aliased.slice(at + 1);
    }
    realVersion = realVersion.replace(/\(patch_hash=[0-9a-f]+\)/, "");
    const vp = realVersion.indexOf("(");
    const bare = `${realName}@${vp === -1 ? realVersion : realVersion.slice(0, vp)}`;
    for (const key of index.get(bare) ?? []) {
      if (seen.has(key)) continue;
      seen.add(key);
      for (const [dep, ver] of Object.entries<any>(snapshots[key].dependencies ?? {})) {
        queue.push({ name: dep, version: String(ver) });
      }
    }
  }
  const names = new Set<string>();
  for (const key of seen) {
    const bare = bareOf(key);
    names.add(bare.slice(0, bare.lastIndexOf("@")));
  }
  return names;
}

/** os/cpu metadata vs. the installing host; a wasm32 artifact without an os runs anywhere. */
function platformCompatible(entry: any, platform: string, arch: string): boolean {
  if (!entry || (!entry.os && !entry.cpu)) return true;
  const osOk = !entry.os || entry.os.includes(platform);
  const cpuOk = !entry.cpu || entry.cpu.includes(arch) || (!entry.os && entry.cpu.includes("wasm32"));
  return osOk && cpuOk;
}

/**
 * Platform the committed overrides pin binaries for: darwin/arm64 was the original derivation
 * host, and the root package.json is only byte-stable when re-running the vendor reproduces it.
 * Defaulting to process.platform/arch would make the output differ per machine (a Linux/CI run
 * would swap in linux-x64 pins), so vendor() takes the fixed default; pass --platform/--arch to
 * deliberately re-derive for another host.
 */
export const DERIVATION_PLATFORM = "darwin";
export const DERIVATION_ARCH = "arm64";

export interface GuiDependencyFields {
  overrides: Record<string, string>;
  patchedDependencies: Record<string, string>;
}

/**
 * Regenerates the root package.json's gui dependency fields from upstream inputs:
 *
 * - overrides pin every package bun actually resolved (bun.lock) or the vendored workspaces
 *   reach in the upstream lockfile graph, to the single version upstream locked. bun-only
 *   entries must match the upstream version; graph-reachable entries pin unconditionally.
 *   Names owned by openseek's own packages (root + packages outside the gui namespace) are
 *   left to their declared ranges — unless a vendored package depends on them directly.
 *   Platform binaries are pinned for DERIVATION_PLATFORM/DERIVATION_ARCH (not the host running
 *   this script, so the output is machine-independent); multi-version and tarball names are skipped.
 * - bun.lock is a third input and cannot be dropped from the rules: some names exist in
 *   bun.lock but are declared by no package.json in this repo — transitive deps of the
 *   openseek-owned shells (e.g. jsdom 31.0.1's data-urls/w3c-xmlserializer/…) and @ai-sdk/*
 *   entries resolved for the openseek-side tree — so no declared-dependency exclusion can
 *   express them. A bun-only name (not reachable in the upstream lockfile graph) is therefore
 *   pinned only when bun's resolved version matches the upstream version; otherwise bun's
 *   resolution wins and the pin is dropped (a warning names each drop). bun.lock is generated
 *   from these same fields, so after a newer upstream: vendor → `bun install` → vendor again,
 *   otherwise stale bun.lock entries make drops that disappear once the lock catches up.
 * - The llm-math tokenizer aliases come from upstream's workspace overrides
 *   (remark-math>micromark-extension-math → micromark-extension-llm-math) and are appended
 *   after the sorted pins, matching how they were introduced.
 * - patchedDependencies carries upstream's patches for packages that end up pinned, minus
 *   SKIPPED_PATCHES; patches for the appended alias names go last.
 */
export function generateGuiDependencyFields(input: {
  lockText: string;
  workspaceText: string;
  bunLockText: string;
  ownDependencyNames: ReadonlySet<string>;
  vendoredDependencyNames: ReadonlySet<string>;
  platform?: string;
  arch?: string;
}): GuiDependencyFields {
  const platform = input.platform ?? DERIVATION_PLATFORM;
  const arch = input.arch ?? DERIVATION_ARCH;
  const doc = splitLockDocuments(input.lockText).find(
    (d) => d.packages && d.snapshots && d.importers?.["apps/web"],
  );
  if (!doc) throw new Error("upstream pnpm-lock.yaml has no document with apps/web importers");
  const single = singleVersionPackages(doc);
  const bunResolved = parseBunLockResolved(input.bunLockText);
  const vendoredPaths = ["apps/web", ...SOURCES.filter(([from]) => from !== "apps/web").map(([from]) => from)];
  const closure = snapshotClosure(doc, vendoredPaths);

  // llm-math tokenizer aliases, derived from upstream's workspace overrides.
  const workspaceOverrides = parseWorkspaceOverrides(input.workspaceText);
  const aliasSection = new Map<string, string>();
  for (const [key, value] of Object.entries(workspaceOverrides)) {
    const tail = key.includes(">") ? key.slice(key.indexOf(">") + 1) : key;
    if (tail === "micromark-extension-math" && value.startsWith("npm:micromark-extension-llm-math@")) {
      aliasSection.set(tail, value);
    }
  }
  const llmMath = workspaceOverrides["micromark-extension-llm-math"];
  if (typeof llmMath === "string") aliasSection.set("micromark-extension-llm-math", llmMath);

  const pins = new Map<string, string>();
  const bunMismatchDropped: string[] = [];
  for (const name of new Set([...bunResolved.keys(), ...closure])) {
    const version = single.get(name);
    if (version === undefined) continue;
    if (aliasSection.has(name)) continue;
    if (MANUAL_PIN_EXCLUSIONS.has(name)) continue;
    if (input.ownDependencyNames.has(name) && !input.vendoredDependencyNames.has(name)) continue;
    if (!platformCompatible(doc.packages[`${name}@${version}`], platform, arch)) continue;
    const bunVersion = bunResolved.get(name);
    if (bunVersion !== undefined && bunVersion !== version && !closure.has(name)) {
      bunMismatchDropped.push(`${name} (bun.lock ${bunVersion} ≠ upstream ${version})`);
      continue;
    }
    pins.set(name, version);
  }
  if (bunMismatchDropped.length) {
    console.warn(
      `gui-vendor: kept bun.lock's resolution for ${bunMismatchDropped.length} name(s) outside the vendored` +
        ` packages' closure (openseek resolves a different major); if this list changed unexpectedly,` +
        ` a stale install may be the cause:\n  ${bunMismatchDropped.sort().join("\n  ")}`,
    );
  }
  for (const name of MANUAL_PIN_INCLUSIONS) {
    const version = single.get(name);
    if (version !== undefined) pins.set(name, version);
  }
  const overrides: Record<string, string> = {};
  for (const name of [...pins.keys()].sort()) {
    const version = pins.get(name);
    if (version !== undefined) overrides[name] = version;
  }
  for (const [name, value] of aliasSection) overrides[name] = value;

  const pinnedNames = new Set(Object.keys(overrides));
  const patchValue = (key: string) => {
    const at = key.lastIndexOf("@");
    const name = key.slice(0, at).split("/").join("__");
    return `packages/gui/_root/patches/${name}@${key.slice(at + 1)}.patch`;
  };
  const kept: string[] = [];
  const deferred: string[] = [];
  for (const key of Object.keys(doc.patchedDependencies ?? {})) {
    const name = key.slice(0, key.lastIndexOf("@"));
    if (SKIPPED_PATCHES.has(name) || !pinnedNames.has(name)) continue;
    (aliasSection.has(name) ? deferred : kept).push(key);
  }
  const patchedDependencies: Record<string, string> = {};
  for (const key of kept.sort()) patchedDependencies[key] = patchValue(key);
  for (const key of deferred.sort()) patchedDependencies[key] = patchValue(key);
  return { overrides, patchedDependencies };
}

function dependencyNamesOf(pkg: unknown): string[] {
  const fields = pkg as Record<string, Record<string, string> | undefined> | null;
  const names: string[] = [];
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const name of Object.keys(fields?.[field] ?? {})) names.push(name);
  }
  return names;
}

/**
 * The two dependency-name sets generateGuiDependencyFields filters with:
 * `own` = the root package.json plus every packages/* workspace except the vendored
 * packages/gui tree (openseek's own packages like gui-app/gui-server included),
 * whose declared ranges must not be overridden; `vendored` = the packages/gui/* tree,
 * whose direct deps keep their pins even when the name collides with `own`.
 */
export function collectDependencyGuardNames(repoRoot: string): { own: Set<string>; vendored: Set<string> } {
  const own = new Set<string>(dependencyNamesOf(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))));
  for (const dir of readdirSync(join(repoRoot, "packages"))) {
    if (dir === "gui") continue;
    const pkgPath = join(repoRoot, "packages", dir, "package.json");
    if (!existsSync(pkgPath)) continue;
    for (const name of dependencyNamesOf(JSON.parse(readFileSync(pkgPath, "utf8")))) own.add(name);
  }
  const vendored = new Set<string>();
  for (const dir of readdirSync(join(repoRoot, "packages", "gui"))) {
    const pkgPath = join(repoRoot, "packages", "gui", dir, "package.json");
    if (!existsSync(pkgPath)) continue;
    for (const name of dependencyNamesOf(JSON.parse(readFileSync(pkgPath, "utf8")))) vendored.add(name);
  }
  return { own, vendored };
}

/** JSON.stringify with non-ASCII escaped, matching the committed package.json byte style. */
function serializePackageJson(pkg: unknown): string {
  const json = JSON.stringify(pkg, null, 2).replace(
    /[\u0080-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `${json}\n`;
}

/**
 * Writes the generated fields into the root package.json, but only when they differ from
 * what is committed — a no-op re-run leaves the file byte-identical.
 */
export function applyGuiDependencyFields(repoRoot: string, fields: GuiDependencyFields): boolean {
  const pkgPath = join(repoRoot, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const unchanged =
    JSON.stringify(pkg.overrides ?? null) === JSON.stringify(fields.overrides) &&
    JSON.stringify(pkg.patchedDependencies ?? null) === JSON.stringify(fields.patchedDependencies);
  if (unchanged) return false;
  pkg.overrides = fields.overrides;
  pkg.patchedDependencies = fields.patchedDependencies;
  writeFileSync(pkgPath, serializePackageJson(pkg));
  return true;
}

export interface VendorStats {
  packages: number;
  files: number;
  headered: number;
  /** Upstream-root files outside the vendored packages, copied to packages/gui/_root. */
  extras: string[];
  /** Root package.json pins: written / unchanged / skipped (dry run). */
  rootPins: "written" | "unchanged" | "skipped";
}

export function vendor(options: {
  upstream: string;
  commit: string;
  dryRun?: boolean;
  force?: boolean;
  /** Pin binaries for this platform/arch; defaults to the fixed derivation host. */
  platform?: string;
  arch?: string;
}): VendorStats {
  const catalog = parseCatalog(readFileSync(join(options.upstream, "pnpm-workspace.yaml"), "utf8"));
  const stats: VendorStats = { packages: 0, files: 0, headered: 0, extras: [], rootPins: "skipped" };
  // Upstream-root data the build reads by directory rather than by import.
  const extras = new Set<string>(ROOT_DATA_DIRS);
  for (const [from, name] of SOURCES) {
    const src = join(options.upstream, from);
    const dest = join(TARGET, name);
    if (existsSync(dest) && !options.force) {
      throw new Error(`${relative(REPO, dest)} exists; pass --force to overwrite`);
    }
    stats.packages += 1;
    for (const file of walk(src)) {
      const rel = relative(src, file);
      const out = join(dest, rel);
      stats.files += 1;
      if (options.dryRun) continue;
      mkdirSync(dirname(out), { recursive: true });
      const upstreamPath = `${from}/${rel}`;
      if (rel === "package.json") {
        writeFileSync(out, rewritePackageJson(readFileSync(file, "utf8"), catalog, extras));
      } else if (REWRITE_EXT.test(rel)) {
        let text = remapRelative(
          rewriteScope(readFileSync(file, "utf8")),
          file,
          src,
          options.upstream,
          out,
          extras,
        );
        if (TEXT_HEADER_EXT.test(rel) || CSS_EXT.test(rel)) {
          text = withHeader(text, headerFor(upstreamPath, options.commit, CSS_EXT.test(rel)));
          stats.headered += 1;
        }
        writeFileSync(out, text);
      } else {
        cpSync(file, out);
      }
    }
  }
  // Copy what the packages reach outside themselves, following those files' own escapes until
  // nothing new turns up (tsconfig.base.json extends tsconfig.effect.json, scripts import libs).
  const done = new Set<string>();
  while (!options.dryRun && [...extras].some((e) => !done.has(e))) {
    for (const rel of [...extras]) {
      if (done.has(rel)) continue;
      done.add(rel);
      const from = join(options.upstream, rel);
      const candidates = [from, `${from}.ts`, `${from}.tsx`, join(from, "index.ts")];
      if (existsSync(from) && statSync(from).isDirectory()) {
        cpSync(from, join(TARGET, "_root", rel), { recursive: true });
        continue;
      }
      const file = candidates.find((c) => existsSync(c) && statSync(c).isFile());
      if (file === undefined) continue;
      const out = join(TARGET, "_root", relative(options.upstream, file));
      mkdirSync(dirname(out), { recursive: true });
      if (REWRITE_EXT.test(file)) {
        let text = remapRelative(
          rewriteScope(readFileSync(file, "utf8")),
          file,
          // Root files have no package of their own: every reference is followed and copied.
          "/nonexistent-package-root",
          options.upstream,
          out,
          extras,
        );
        if (TEXT_HEADER_EXT.test(file)) {
          text = withHeader(text, headerFor(relative(options.upstream, file), options.commit, false));
        }
        if (file.endsWith(".config.json")) text = remapRootRelativePaths(text);
        writeFileSync(out, text);
      } else {
        cpSync(file, out);
      }
    }
  }
  stats.extras = [...extras].sort();
  // Root package.json pins (overrides / patchedDependencies / llm-math aliases).
  if (!options.dryRun) {
    const { own, vendored } = collectDependencyGuardNames(REPO);
    const fields = generateGuiDependencyFields({
      lockText: readFileSync(join(options.upstream, "pnpm-lock.yaml"), "utf8"),
      workspaceText: readFileSync(join(options.upstream, "pnpm-workspace.yaml"), "utf8"),
      bunLockText: readFileSync(join(REPO, "bun.lock"), "utf8"),
      ownDependencyNames: own,
      vendoredDependencyNames: vendored,
      platform: options.platform,
      arch: options.arch,
    });
    stats.rootPins = applyGuiDependencyFields(REPO, fields) ? "written" : "unchanged";
  }
  return stats;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const arg = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const upstream = resolve((arg("--upstream") ?? "~/ws/oss/t3code").replace(/^~/, process.env.HOME ?? ""));
  const commit = arg("--commit") ?? "962ed9cb";
  const stats = vendor({
    upstream,
    commit,
    dryRun: argv.includes("--dry-run"),
    force: argv.includes("--force"),
    platform: arg("--platform"),
    arch: arg("--arch"),
  });
  console.log(JSON.stringify({ upstream, commit, target: relative(REPO, TARGET), ...stats }));
}
