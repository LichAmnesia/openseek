// `openseek gui` — open the OpenSeek GUI desktop app; `openseek gui serve` — run the GUI
// server (the upstream-shaped environment of packages/gui-server) and open the built web app
// (packages/gui/web) in a browser (no Tauri needed).
//
//   openseek gui [--no-open] [--port N] [--db PATH]
//                                      launch OpenSeek.app (built bundle, then /Applications);
//                                      falls back to `gui serve` when no app is installed
//                                      (`--no-open`: serve without opening a browser)
//   openseek gui serve [--port N] [--no-open] [--db PATH]
//                                      start gui-server on 127.0.0.1 serving packages/gui/web/dist,
//                                      open http://127.0.0.1:<port>/
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const HELP = `openseek gui — OpenSeek desktop GUI

  openseek gui [--no-open] [--port N] [--db PATH]
                                   open the OpenSeek app (falls back to \`gui serve\`)
  openseek gui serve [--port N] [--no-open] [--db PATH]
                                   run the GUI server here and open it in your browser
`;

/** Repo root of this checkout (packages/cli/src → ../../..). */
const REPO_ROOT = resolve(import.meta.dir, "../../..");

export interface GuiServeArgs {
  port: number;
  open: boolean;
  dbPath?: string;
}

export function parseGuiServeArgs(argv: readonly string[]): GuiServeArgs {
  const out: GuiServeArgs = { port: 0, open: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--no-open") out.open = false;
    else if (a === "--port") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`invalid --port: ${argv[i]}`);
      out.port = n;
    } else if (a === "--db") {
      const v = argv[++i];
      if (v === undefined || v === "") throw new Error("--db needs a path");
      out.dbPath = v;
    } else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

/** Where to look for the desktop app, most specific first. */
export function appCandidates(repoRoot = REPO_ROOT, home = homedir()): string[] {
  return [
    join(repoRoot, "packages/gui-app/src-tauri/target/release/bundle/macos/OpenSeek.app"),
    "/Applications/OpenSeek.app",
    join(home, "Applications/OpenSeek.app"),
  ];
}

export function findApp(
  exists: (p: string) => boolean = existsSync,
  candidates = appCandidates(),
): string | undefined {
  return candidates.find((p) => exists(p));
}

/**
 * Browser URL for serve mode. Legacy shape from the M0 server, which carried the ws url and
 * the one-time token in the hash; the current environment is same-origin and needs neither.
 * Kept for callers of the M0 serve contract.
 */
export function serveUrl(httpUrl: string, wsUrl: string, token: string): string {
  const hash = new URLSearchParams({ ws: wsUrl, token }).toString();
  return `${httpUrl.replace(/\/+$/, "")}/#${hash}`;
}

/** Built web app (packages/gui/web/dist). Source checkout: the repo tree; dist bundle: dist/web. */
export function webDistDir(basedir = import.meta.dir): string {
  const sourceDist = resolve(basedir, "../../../packages/gui/web/dist");
  if (existsSync(sourceDist)) return sourceDist;
  return join(basedir, "web");
}

/** Entry script of the GUI server environment (see the resolution rules below). */
export function guiServerScript(basedir = import.meta.dir): string {
  // Source checkout (packages/cli/src): run the server entry from the repo tree. Built bundle
  // (dist/): `bun run build` bundles the same entry as dist/gui-server.js next to index.js,
  // since the installed package ships neither packages/ nor the repo tree.
  const sourceEntry = resolve(basedir, "../../../packages/gui-server/src/rpc/dev.ts");
  if (existsSync(sourceEntry)) return sourceEntry;
  const bundledEntry = join(basedir, "gui-server.js");
  if (existsSync(bundledEntry)) return bundledEntry;
  throw new Error(
    `gui-server entry not found (looked for ${sourceEntry} and ${bundledEntry}); ` +
      "run from a repo checkout or rebuild with `bun run build`",
  );
}

/** The line the server prints once it is listening: `openseek environment on http://127.0.0.1:13780`. */
const READY_PATTERN =
  /openseek environment on (http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+))/u;

export interface RunningGui {
  url: string;
  stop(): Promise<void>;
}

/** Start the GUI server as a child process with the built web app mounted. Exported for tests. */
export async function startGuiServe(args: GuiServeArgs): Promise<RunningGui> {
  const argv = [process.execPath, guiServerScript(), "--port", String(args.port)];
  if (args.dbPath !== undefined) argv.push("--db", args.dbPath);
  const dist = webDistDir();
  if (existsSync(join(dist, "index.html"))) argv.push("--static-dir", dist);
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });

  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + 30_000;
  let seen = "";
  let url: string | undefined;
  let exited: number | null = null;
  // One pending read() at a time: racing a fresh read() every tick stalls the stream.
  let pending: ReturnType<typeof reader.read> | null = null;
  try {
    while (url === undefined && exited === null && Date.now() < deadline) {
      pending ??= reader.read();
      const step = await Promise.race([
        pending,
        child.exited.then((code) => `exit:${String(code)}`),
        Bun.sleep(200).then(() => null),
      ]);
      if (step === null) continue; // poll tick: keep the same pending read, re-check the deadline
      pending = null;
      if (typeof step === "string") {
        exited = Number(step.slice("exit:".length));
        break;
      }
      if (step.done) {
        exited = await child.exited; // stdout closed without the server ever announcing a URL
        break;
      }
      seen += decoder.decode(step.value, { stream: true });
      const match = READY_PATTERN.exec(seen);
      if (match?.[1] !== undefined) url = match[1];
    }
  } finally {
    reader.releaseLock();
  }
  if (url === undefined) {
    child.kill("SIGKILL");
    const stderr = await new Response(child.stderr).text();
    const why =
      stderr.trim() === ""
        ? exited === null
          ? "gui-server did not start in time"
          : `gui-server exited before it was ready (code ${String(exited)})`
        : stderr.trim();
    throw new Error(why);
  }
  return {
    url: `${url}/`,
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await Promise.race([child.exited, Bun.sleep(4000)]);
      if (child.exitCode !== null) return;
      child.kill("SIGKILL");
      await child.exited;
    },
  };
}

async function runServe(argv: readonly string[]): Promise<number> {
  const args = parseGuiServeArgs(argv);
  if (!existsSync(join(webDistDir(), "index.html"))) {
    process.stderr.write(
      "openseek gui serve: the web app is not built — run `bun run --cwd packages/gui/web build`\n",
    );
  }
  const running = await startGuiServe(args);
  process.stderr.write(`OpenSeek GUI: ${running.url}\n`);
  if (args.open) Bun.spawn(["open", running.url], { stdout: "ignore", stderr: "ignore" });
  await new Promise<void>((done) => {
    const stop = () => {
      void running.stop().finally(done);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}

export async function runGuiCli(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stderr.write(HELP);
    return 0;
  }
  try {
    if (argv[0] === "serve") return await runServe(argv.slice(1));
    const args = parseGuiServeArgs(argv);
    if (args.open) {
      const app = findApp();
      if (app !== undefined) {
        const r = Bun.spawnSync(["open", "-a", app]);
        if (r.exitCode === 0) return 0;
        process.stderr.write(`openseek gui: could not open ${app}; falling back to gui serve\n`);
      } else {
        process.stderr.write(
          "openseek gui: OpenSeek.app not found (build it: bun run --cwd packages/gui-app build); using gui serve\n",
        );
      }
    }
    return await runServe(argv);
  } catch (error) {
    process.stderr.write(
      `openseek gui: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }
}
