// OpenSeek GUI performance baseline (spec §5 budgets, M0: cold start < 1.5 s, idle < 250 MB).
//
//   bun scripts/gui-perf.ts [--app PATH] [--runs N] [--no-scroll] [--json-out FILE] [--dry-run]
//
// 1. Cold start: run <OpenSeek.app>/Contents/MacOS/openseek-gui and read its stderr marks
//    (`OPENSEEK_GUI_MARK name=<n> ms=<t>`, see packages/gui-app/src-tauri/src/lib.rs). The end
//    point is `ui-ready` (first snapshot applied, sidebar interactive) — the app opens on the
//    home view; `composer-ready` is reported too when a thread page is open.
// 2. Idle RSS, 5 s after ui-ready: shell + its descendants (the gui-server sidecar) + the WebKit
//    helper processes (WebContent / Networking / GPU) that appeared after launch.
// 3. Scroll: seed a thread with 1,000 messages into a temp db, run the `openseek gui serve`
//    chain (gui-server + the built web app) as a child process, open it in Chrome
//    (playwright-core, channel "chrome") and count frames while scrolling the message timeline
//    for 2 s.
// Output: one JSON object on stdout.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const DEFAULT_APP = join(
  REPO,
  "packages/gui-app/src-tauri/target/release/bundle/macos/OpenSeek.app",
);
export const BUDGET = { coldStartMs: 1500, idleRssMb: 250, scrollFps: 55 } as const;

interface Args {
  app: string;
  runs: number;
  scroll: boolean;
  dryRun: boolean;
  jsonOut?: string;
}

export function parseArgs(argv: readonly string[]): Args {
  const a: Args = { app: DEFAULT_APP, runs: 3, scroll: true, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    if (f === "--dry-run") a.dryRun = true;
    else if (f === "--no-scroll") a.scroll = false;
    else if (f === "--app") a.app = argv[++i] ?? a.app;
    else if (f === "--runs") a.runs = Math.max(1, Number(argv[++i]) || 1);
    else if (f === "--json-out") a.jsonOut = argv[++i];
    else throw new Error(`unknown argument: ${f}`);
  }
  return a;
}

/** `OPENSEEK_GUI_MARK name=ui-ready ms=812` → ["ui-ready", 812]. */
export function parseMark(line: string): [string, number] | null {
  const m = /OPENSEEK_GUI_MARK name=([A-Za-z0-9-]+) ms=(\d+)/.exec(line);
  return m?.[1] && m[2] ? [m[1], Number(m[2])] : null;
}

interface Proc {
  pid: number;
  ppid: number;
  rssKb: number;
  command: string;
}

function processTable(): Proc[] {
  const out = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,rss=,command="]).stdout.toString();
  return out
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      rssKb: Number(m[3]),
      command: m[4] ?? "",
    }));
}

/** RSS (MB) of `root` + descendants + WebKit helpers not in `before` (pids alive before launch). */
export function attributedRssMb(
  table: readonly Proc[],
  root: number,
  before: ReadonlySet<number>,
): {
  totalMb: number;
  parts: Record<string, number>;
  /** Each process counted, by part: footprint() measures the same set. */
  pids: Record<string, number[]>;
} {
  const kids = new Map<number, number[]>();
  for (const p of table) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p.pid]);
  const mine = new Set<number>([root]);
  const queue = [root];
  while (queue.length > 0) {
    for (const k of kids.get(queue.pop() as number) ?? []) {
      if (!mine.has(k)) {
        mine.add(k);
        queue.push(k);
      }
    }
  }
  const parts: Record<string, number> = { shell: 0, sidecar: 0, webkit: 0 };
  const pids: Record<string, number[]> = { shell: [], sidecar: [], webkit: [] };
  const add = (part: string, p: Proc) => {
    parts[part] = (parts[part] ?? 0) + p.rssKb / 1024;
    pids[part]!.push(p.pid);
  };
  for (const p of table) {
    if (p.pid === root) add("shell", p);
    else if (mine.has(p.pid)) add("sidecar", p);
    else if (
      !before.has(p.pid) &&
      /com\.apple\.WebKit\.(WebContent|Networking|GPU)/.test(p.command)
    ) {
      add("webkit", p);
    }
  }
  const totalMb = Object.values(parts).reduce((x, y) => x + y, 0);
  return {
    totalMb: Math.round(totalMb),
    parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Math.round(v)])),
    pids,
  };
}

/** One process's line from `footprint`: "<name> [<pid>]: 64-bit    Footprint: 123 MB ...". */
export function parseFootprintMb(text: string): number | null {
  const match = /Footprint:\s+([\d.]+)\s*(KB|MB|GB)/i.exec(text) ?? /phys_footprint:\s+([\d.]+)\s*(KB|MB|GB)/i.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2]!.toUpperCase();
  return unit === "KB" ? value / 1024 : unit === "GB" ? value * 1024 : value;
}

/**
 * macOS physical footprint (what Activity Monitor shows as Memory), per part. Unlike RSS it does
 * not count the shared system frameworks every process maps.
 */
function footprintMb(pids: Record<string, number[]>): { totalMb: number; parts: Record<string, number> } {
  const parts: Record<string, number> = {};
  for (const [part, list] of Object.entries(pids)) {
    parts[part] = 0;
    for (const pid of list) {
      const out = Bun.spawnSync(["footprint", String(pid)], { stdout: "pipe", stderr: "pipe" });
      parts[part] += parseFootprintMb(out.stdout.toString()) ?? 0;
    }
    parts[part] = Math.round(parts[part]!);
  }
  return { totalMb: Object.values(parts).reduce((x, y) => x + y, 0), parts };
}

async function coldStartOnce(
  app: string,
): Promise<{
  marks: Record<string, number>;
  rss: ReturnType<typeof attributedRssMb>;
  footprint: ReturnType<typeof footprintMb>;
}> {
  const exe = join(app, "Contents/MacOS/openseek-gui");
  const before = new Set(processTable().map((p) => p.pid));
  const proc = Bun.spawn([exe], { stderr: "pipe", stdout: "ignore", cwd: tmpdir() });
  const marks: Record<string, number> = {};
  const reader = proc.stderr.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 20_000;
  try {
    // One read in flight at a time: a read that loses the race still owns the next chunk.
    let pending: ReturnType<typeof reader.read> | null = null;
    while (marks["ui-ready"] === undefined && Date.now() < deadline) {
      pending ??= reader.read();
      const chunk = await Promise.race([pending, Bun.sleep(500).then(() => null)]);
      if (chunk === null) continue;
      pending = null;
      if (chunk.done) break;
      buf += decoder.decode(chunk.value);
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const mark = parseMark(line);
        if (mark) marks[mark[0]] = mark[1];
      }
    }
    if (marks["ui-ready"] === undefined)
      throw new Error(`no ui-ready mark within 20 s (marks: ${JSON.stringify(marks)})`);
    // Early: 5 s after ui-ready. Idle: 20 s after, once the shell has released start-up memory.
    await Bun.sleep(5000);
    const early = footprintMb(attributedRssMb(processTable(), proc.pid, before).pids);
    await Bun.sleep(15_000);
    const rss = attributedRssMb(processTable(), proc.pid, before);
    return { marks, rss, footprint: footprintMb(rss.pids), earlyFootprint: early };
  } finally {
    reader.releaseLock();
    proc.kill("SIGTERM");
    await Promise.race([proc.exited, Bun.sleep(4000)]);
    if (proc.exitCode === null) proc.kill("SIGKILL");
  }
}

/**
 * Seed a db (the gui-server OrchStore format) with one project, one thread and `n` alternating
 * user/assistant messages: `n / 2` completed runs, each a `user_message` + `assistant_message`
 * projection item, exactly the shape the dispatcher writes.
 */
async function seedDb(path: string, n: number): Promise<string> {
  const { OrchStore } = await import("../packages/gui-server/src/orch2/store.ts");
  const store = new OrchStore(path);
  const t0 = Date.parse("2026-12-07T16:00:00.000Z");
  const iso = (i: number) => new Date(t0 + i * 1000).toISOString();
  const project = {
    id: "proj_perf",
    title: "perf",
    workspaceRoot: "/tmp",
    defaultModelSelection: null,
    scripts: [],
    createdAt: iso(0),
    updatedAt: iso(0),
    deletedAt: null,
  };
  const thread = {
    id: "thr_perf",
    projectId: project.id,
    title: "1,000 messages",
    providerInstanceId: "openseek",
    modelSelection: { provider: "openseek", model: "default" },
    // The wire schema's runtime-mode literals (see contracts' orchestrationV2).
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: iso(0),
    updatedAt: iso(0),
    archivedAt: null,
    deletedAt: null,
    pinnedAt: null,
    lastVisitedAt: iso(0),
    runs: [],
    items: [],
  };
  const para =
    "Lorem ipsum dolor sit amet, **consectetur** adipiscing elit. `code` and a [link](https://example.com).";
  const baseItem = (runId: string, id: string, ordinal: number, at: string) => ({
    id,
    threadId: thread.id,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    title: null,
    startedAt: at,
    updatedAt: at,
  });
  let ordinal = 0;
  for (let i = 0; i < Math.floor(n / 2); i++) {
    const runId = `run_perf${i.toString(36)}`;
    const userMessageId = `msg_perf${i.toString(36)}`;
    const at = iso(i * 2 + 1);
    thread.runs.push({
      id: runId,
      threadId: thread.id,
      ordinal: i + 1,
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      userMessageId,
      status: "completed",
      requestedAt: at,
      startedAt: at,
      completedAt: at,
    });
    thread.items.push({
      ...baseItem(runId, userMessageId, ordinal++, at),
      type: "user_message",
      messageId: userMessageId,
      text: `Question ${i}`,
      attachments: [],
      inputIntent: "turn_start",
      createdBy: "user",
      creationSource: "web",
      status: "completed",
      completedAt: at,
    });
    const assistantMessageId = `${runId}-assistant`;
    thread.items.push({
      ...baseItem(runId, assistantMessageId, ordinal++, at),
      type: "assistant_message",
      messageId: assistantMessageId,
      text: `${para}\n\n${para}`,
      streaming: false,
      status: "completed",
      completedAt: at,
    });
  }
  thread.updatedAt = iso(n + 1);
  store.persistProject(project);
  store.persistThread(thread);
  store.close();
  return thread.id;
}

async function scrollFps(): Promise<{ fps: number; frames: number; messages: number }> {
  const dir = mkdtempSync(join(tmpdir(), "gui-perf-"));
  try {
    const threadId = await seedDb(join(dir, "gui.sqlite"), 1000);
    const { startGuiServe } = await import("../packages/cli/src/gui.ts");
    const running = await startGuiServe({ port: 0, open: false, dbPath: join(dir, "gui.sqlite") });
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({ channel: "chrome", headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
      // The thread route is /:environmentId/:threadId; the environment id is the one the
      // server reports in its discovery document.
      const descriptor = (await (
        await fetch(`${running.url}.well-known/t3/environment`)
      ).json()) as {
        environmentId: string;
      };
      const url = new URL(running.url);
      url.pathname = `/${descriptor.environmentId}/${threadId}`;
      await page.goto(url.toString());
      // The timeline virtualizes: wait until message rows and a tall scroller exist, not a
      // fixed child count.
      await page
        .waitForFunction(
          () => {
            const rows = document.querySelectorAll("[data-message-role]").length;
            const tall = [...document.querySelectorAll("div")].some(
              (el) => el.scrollHeight > el.clientHeight + 5_000,
            );
            return rows >= 10 && tall;
          },
          null,
          { timeout: 30_000 },
        )
        .catch(async (error: unknown) => {
          const body = await page.evaluate(() => document.body.innerText.slice(0, 400));
          throw new Error(
            `message timeline never rendered at ${page.url()}: ${String(error)}\npage: ${body}`,
          );
        });
      const result = await page.evaluate(async () => {
        const scrollers = [...document.querySelectorAll("div")].filter((el) => {
          const style = getComputedStyle(el);
          return /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 500;
        });
        const el = scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
        if (el === undefined) throw new Error("no scrollable timeline found");
        el.scrollTop = 0;
        let frames = 0;
        const start = performance.now();
        await new Promise<void>((done) => {
          const step = () => {
            frames += 1;
            el.scrollTop += 40;
            if (performance.now() - start < 2000) requestAnimationFrame(step);
            else done();
          };
          requestAnimationFrame(step);
        });
        return {
          frames,
          ms: performance.now() - start,
          messages: document.querySelectorAll("[data-message-role]").length,
        };
      });
      return {
        fps: Math.round((result.frames / result.ms) * 1000),
        frames: result.frames,
        messages: result.messages,
      };
    } finally {
      await browser.close();
      await running.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? Number.NaN;
};

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  if (args.dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          app: args.app,
          steps: [
            `cold start x${args.runs}: ${args.app}/Contents/MacOS/openseek-gui, stderr mark ui-ready`,
            "idle RSS + footprint 20 s after ui-ready (footprint also at 5 s): shell + sidecar + new WebKit helpers",
            args.scroll
              ? "scroll: 1,000 seeded messages in Chrome via gui serve, 2 s rAF scroll"
              : "scroll: skipped",
          ],
          budget: BUDGET,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }
  const runs: Array<Awaited<ReturnType<typeof coldStartOnce>>> = [];
  for (let i = 0; i < args.runs; i++) runs.push(await coldStartOnce(args.app));
  const cold = runs.map((r) => r.marks["ui-ready"] ?? Number.NaN);
  const rss = runs.map((r) => r.rss.totalMb);
  const footprints = runs.map((r) => r.footprint.totalMb);
  const scroll = args.scroll ? await scrollFps() : null;
  const report = {
    coldStartMs: { median: median(cold), runs: cold, marks: runs.map((r) => r.marks) },
    idleRssMb: { median: median(rss), runs: runs.map(({ rss: { pids: _pids, ...run } }) => run) },
    idleFootprintMb: { median: median(footprints), runs: runs.map((r) => r.footprint) },
    earlyFootprintMb: { median: median(runs.map((r) => r.earlyFootprint.totalMb)), runs: runs.map((r) => r.earlyFootprint) },
    scroll,
    budget: BUDGET,
    pass: {
      coldStart: median(cold) < BUDGET.coldStartMs,
      idleRss: median(rss) < BUDGET.idleRssMb,
      idleFootprint: median(footprints) < BUDGET.idleRssMb,
      scroll: scroll === null ? null : scroll.fps >= BUDGET.scrollFps,
    },
  };
  const text = JSON.stringify(report, null, 2);
  if (args.jsonOut) writeFileSync(args.jsonOut, `${text}\n`);
  console.log(text);
}
