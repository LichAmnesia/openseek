// Per-batch snapshot builds (FLEET.md §15, F-1). Each batch gets its own detached
// `git worktree` of a snapshot commit of the main work tree (tracked + untracked,
// .gitignore respected, made like backup.ts: HEAD, index and work tree untouched).
// The gate builds there, so the freeze can lift as soon as it passes: QA checks a
// build that later writers and later batches cannot reach. Gitignored dependencies
// are symlinked in from the main tree (`snapshotLinks`).

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { realPath } from "../agent/sandbox.ts";
import type { NewRun } from "../agent/store.ts";
import { git, must, withTempIndex } from "./backup.ts";
import { batchEnv, fleetEnv } from "./env.ts";
import type { GateRunner } from "./gate.ts";
import type { BatchRow, FleetLedger, JobRow } from "./ledger.ts";
import type { PipelineDef, StageDef } from "./pipeline.ts";

export interface SnapshotInfo {
  /** Worktree root (what `git worktree remove` takes). */
  root: string;
  /** The pipeline cwd inside the worktree (differs from root when cwd is a repo subdirectory). */
  cwd: string;
  commit: string;
}

export interface SnapshotScope {
  /** Paths relative to cwd that may be half written: taken from `baseRef`, not from the work tree. */
  exclude: string[];
  /** The last good build; HEAD until there is one. */
  baseRef: string;
}

export interface SnapshotCreate {
  cwd: string;
  dir: string;
  links: string[];
  message: string;
  scope?: SnapshotScope;
}

export interface SnapshotOps {
  /** Snapshot `cwd` into a fresh worktree at `dir`, replacing a snapshot already there. */
  create(input: SnapshotCreate): Promise<SnapshotInfo>;
  remove(cwd: string, root: string): Promise<void>;
  /** Is this snapshot still on disk? Not provided = assume it is. */
  exists?(root: string): boolean;
  /** Remember a commit as the last good build; the ref also keeps it from being pruned after its worktree is gone. */
  markBuilt?(cwd: string, ref: string, commit: string): Promise<void>;
}

/** The git work tree holding `cwd`, or null outside one. Synchronous: it runs at load time and once per build. */
export function gitToplevel(cwd: string): string | null {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 15_000 });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

/** Default: next to the work tree, whichever subdirectory of it the pipeline runs in. */
function defaultSnapshotBase(cwd: string, pipeline: string): string {
  return resolve(gitToplevel(cwd) ?? cwd, "..", ".fleet-snapshots", pipeline);
}

export function snapshotPath(def: PipelineDef, stage: StageDef, batchId: number): string {
  return join(stage.batch?.snapshotDir ?? defaultSnapshotBase(def.cwd, def.name), `batch-${batchId}`);
}

/** Both sides resolved: on macOS /tmp and /var/folders are symlinks, while git reports the real path. */
function inside(child: string, parent: string): boolean {
  const r = relative(realPath(parent), realPath(child));
  return r === "" || (r !== ".." && !r.startsWith("../") && !isAbsolute(r));
}

/**
 * Why this batch stage cannot put its snapshots there, or null. Inside the work tree `git add -A` of the next
 * snapshot would swallow them as an embedded repo; checked when the pipeline loads, so no integrator is spent on it.
 */
export function snapshotDirProblem(snapshotDir: string | undefined, cwd: string, pipeline: string): string | null {
  const top = gitToplevel(cwd) ?? cwd;
  const dir = snapshotDir ?? defaultSnapshotBase(cwd, pipeline);
  return inside(dir, top) ? `${dir} must be outside pipeline.cwd and its work tree ${top}` : null;
}

/** Remove a worktree via git only: git refuses a directory that is not one, so a wrong path never loses data. */
async function clear(top: string, dir: string): Promise<void> {
  if (existsSync(dir)) {
    // Twice: a daemon killed during `worktree add` leaves the entry locked. Force: build output is untracked.
    const r = await git(["worktree", "remove", "--force", "--force", dir], top);
    if (r.code !== 0) throw new Error(`cannot replace ${dir}: ${r.err || r.out}`);
  }
  await git(["worktree", "prune"], top);
}

/**
 * Point the temp index at the base, so the excluded paths keep the base's content (or stay absent), and return the
 * pathspecs that keep `git add -A` off them. A file a writer already staged is dropped here too: the temp index
 * starts as a copy of the real one.
 */
async function scopeIndex(scope: SnapshotScope, prefix: string, top: string, env: Record<string, string>, head: string): Promise<string[]> {
  const built = await git(["rev-parse", "--verify", "-q", `${scope.baseRef}^{commit}`], top);
  const base = built.code === 0 ? built.out : head;
  // Not -m: a merge refuses entries that differ from the work tree, and an edited shared file always does.
  await must(base ? ["read-tree", base] : ["read-tree", "--empty"], top, env);
  return scope.exclude.map((p) => `:(top,exclude,literal)${join(prefix, p)}`);
}

async function create(input: SnapshotCreate): Promise<SnapshotInfo> {
  const top = await must(["rev-parse", "--show-toplevel"], input.cwd);
  const prefix = await must(["rev-parse", "--show-prefix"], input.cwd);
  const root = resolve(input.dir);
  if (inside(root, top)) throw new Error(`snapshot dir ${root} is inside the work tree ${top}`);
  const commit = await withTempIndex(top, async (env) => {
    const head = await git(["rev-parse", "--verify", "-q", "HEAD^{commit}"], top);
    await must(["add", "-A", "--", ".", ...(input.scope ? await scopeIndex(input.scope, prefix, top, env, head.out) : [])], top, env);
    const tree = await must(["write-tree"], top, env);
    return must(["commit-tree", tree, ...(head.code === 0 ? ["-p", head.out] : []), "-m", input.message], top, env);
  });
  await clear(top, root);
  mkdirSync(dirname(root), { recursive: true });
  // The worktree HEAD keeps the commit alive; no ref to clean up. Hooks off: a post-checkout hook must not run per batch.
  await must(["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", root, commit], top);
  const cwd = join(root, prefix);
  try {
    for (const link of input.links) {
      const from = join(input.cwd, link);
      const to = join(cwd, link);
      // Fail here, not as a confusing gate error that burns integrator attempts.
      if (!existsSync(from)) throw new Error(`snapshotLinks: ${from} does not exist`);
      if (existsSync(to)) throw new Error(`snapshotLinks: ${link} is already in the snapshot (is it tracked?)`);
      mkdirSync(dirname(to), { recursive: true });
      symlinkSync(from, to);
    }
  } catch (e) {
    // The ledger only learns about a worktree create() returns: this one would be nobody's to remove.
    await clear(top, root);
    throw e;
  }
  return { root, cwd, commit };
}

export const gitSnapshots: SnapshotOps = {
  create,
  async remove(cwd, root) {
    await clear(await must(["rev-parse", "--show-toplevel"], cwd), resolve(root));
  },
  exists: (root) => existsSync(root),
  async markBuilt(cwd, ref, commit) {
    await must(["update-ref", "-m", "fleet: last good build", ref, commit], await must(["rev-parse", "--show-toplevel"], cwd));
  },
};

export function lastBuildRef(pipeline: string): string {
  return `refs/fleet/${pipeline}/last-build`;
}

export interface BatchSnapshotDeps {
  ledger: FleetLedger;
  ops?: SnapshotOps | undefined;
  def: () => PipelineDef;
  runGate: GateRunner;
  /** Last stage index of the reports/QA segment after batch stage `bi`. */
  segmentEnd: (bi: number) => number;
  now: () => number;
  event: (kind: string, data: unknown) => void;
  track: (key: string, work: Promise<void>) => void;
}

/** A removal that failed is tried again after this long. */
const REMOVE_RETRY_MS = 60_000;

/**
 * The scheduler's side of snapshot builds: a batch's worktree from before its gate until it is retired.
 * The ledger says what is left to do, so a daemon that died halfway (`--now`, a crash) leaves nothing behind:
 * closed/failed with snapshot_teardown_at unset = the preview may still run; with snapshot_retired_at unset = the
 * worktree is still there. Both steps are safe to repeat. reconcile() runs on every tick, so also on a new daemon's first.
 */
export class BatchSnapshots {
  private readonly busy = new Set<number>();
  private readonly retryAt = new Map<number, number>();
  private readonly announced = new Set<number>();

  constructor(private readonly d: BatchSnapshotDeps) {}

  /** Put the work tree into the batch's worktree (replacing an earlier attempt's); null when the batch builds in place. */
  async take(b: BatchRow, stage: StageDef, exclude: string[] | null): Promise<SnapshotInfo | null> {
    if (!stage.batch?.snapshot) return null;
    if (!this.d.ops) throw new Error("snapshot builds need a snapshot implementation");
    const def = this.d.def();
    const info = await this.d.ops.create({
      cwd: def.cwd,
      dir: snapshotPath(def, stage, b.id),
      links: stage.batch.snapshotLinks ?? [],
      message: `fleet ${def.name}: batch ${b.id} snapshot`,
      ...(exclude ? { scope: { exclude, baseRef: lastBuildRef(def.name) } } : {}),
    });
    this.d.ledger.updateBatch(b.id, { snapshot_dir: info.cwd, snapshot_root: info.root, snapshot_commit: info.commit });
    this.d.event("batch-snapshot", { batch: b.id, dir: info.root, commit: info.commit, ...(exclude ? { excluded: exclude.length } : {}) });
    return info;
  }

  /** The gate passed: later scoped batches start from this tree. Failing only leaves them an older base, so it is just logged. */
  async markBuilt(b: BatchRow): Promise<void> {
    if (!b.scoped || !b.snapshot_commit) return;
    const def = this.d.def();
    await this.d.ops?.markBuilt?.(def.cwd, lastBuildRef(def.name), b.snapshot_commit).catch((e) => {
      this.d.event("snapshot-mark-failed", { batch: b.id, error: e instanceof Error ? e.message : String(e) });
    });
  }

  /** Is this batch's snapshot still on disk? */
  alive(b: BatchRow): boolean {
    if (!b.snapshot_root || b.snapshot_retired_at !== null) return false;
    return this.d.ops?.exists?.(b.snapshot_root) ?? true;
  }

  /** Jobs that may still want this batch's worktree looked at: held or failed in its segment, not gone on to a later batch. */
  private stuck(b: BatchRow): string[] {
    const end = this.d.segmentEnd(b.stage_index);
    const later = this.d.ledger.batches(b.pipeline).filter((x) => x.id > b.id);
    return (JSON.parse(b.job_ids_json) as string[]).filter((id) => {
      const j = this.d.ledger.job(b.pipeline, id);
      if (!j || (j.status !== "held" && j.status !== "failed")) return false;
      if (j.stage_index < b.stage_index || j.stage_index > end) return false;
      return !later.some((x) => (JSON.parse(x.job_ids_json) as string[]).includes(id));
    });
  }

  /** Move every ended batch's snapshot along: stop its preview, then drop its worktree unless a job is stuck on it. */
  reconcile(): void {
    const ops = this.d.ops;
    if (!ops) return;
    for (const b of this.d.ledger.endedSnapshots(this.d.def().name)) this.settle(b, ops);
  }

  private settle(b: BatchRow, ops: SnapshotOps): void {
    if (this.busy.has(b.id) || this.d.now() < (this.retryAt.get(b.id) ?? 0)) return;
    const root = b.snapshot_root as string;
    if (!this.alive(b)) {
      // Removed by hand, or by a daemon that died before it could say so.
      this.d.ledger.updateBatch(b.id, { snapshot_retired_at: this.d.now(), snapshot_teardown_at: b.snapshot_teardown_at ?? this.d.now() });
      this.d.event("snapshot-gone", { batch: b.id, dir: root });
      return;
    }
    if (b.snapshot_teardown_at !== null && this.stuck(b).length > 0) {
      this.announceKept(b, root);
      return;
    }
    this.busy.add(b.id);
    this.d.track(
      `~snapshot:${b.id}`,
      (async () => {
        if (b.snapshot_teardown_at === null) await this.teardown(b);
        if (this.stuck(b).length > 0) {
          this.announceKept(b, root);
          return;
        }
        await ops.remove(this.d.def().cwd, root);
        this.d.ledger.updateBatch(b.id, { snapshot_retired_at: this.d.now() });
        this.d.event("snapshot-removed", { batch: b.id, dir: root });
      })()
        .catch((e) => {
          this.retryAt.set(b.id, this.d.now() + REMOVE_RETRY_MS);
          this.d.event("snapshot-remove-failed", { batch: b.id, dir: root, error: e instanceof Error ? e.message : String(e) });
        })
        .finally(() => this.busy.delete(b.id)),
    );
  }

  /** Stop the batch's preview. A held or failed batch needs this as much as a passed one; a failure is only logged. */
  private async teardown(b: BatchRow): Promise<void> {
    const def = this.d.def();
    const cmd = def.stages[b.stage_index]?.batch?.snapshotTeardown;
    if (cmd && b.snapshot_dir) {
      const t = await this.d.runGate(cmd, b.snapshot_dir, fleetEnv(def.name, { batch: b }), 60_000).catch((e) => ({ ok: false, code: null, output: e instanceof Error ? e.message : String(e) }));
      if (!t.ok) this.d.event("snapshot-teardown-failed", { batch: b.id, code: t.code, output: t.output.slice(-500) });
    }
    this.d.ledger.updateBatch(b.id, { snapshot_teardown_at: this.d.now() });
  }

  private announceKept(b: BatchRow, root: string): void {
    if (this.announced.has(b.id)) return;
    this.announced.add(b.id);
    this.d.event("snapshot-kept", { batch: b.id, dir: root, reason: b.status === "failed" ? "batch failed" : "held or failed jobs", jobs: this.stuck(b) });
  }

  /** What a job in a snapshot batch's segment needs: the snapshot's path, and access to it through the path policy and sandbox. */
  runOpts(job: JobRow): Pick<NewRun, "env" | "readRoots" | "writeRoots"> | null {
    const b = job.batch_id !== null ? this.d.ledger.batch(job.batch_id) : null;
    if (!b?.snapshot_dir || !b.snapshot_root) return null;
    const def = this.d.def();
    return {
      env: batchEnv(b),
      readRoots: [...(def.readRoots ?? []), b.snapshot_root],
      writeRoots: [...(def.writeRoots ?? []), b.snapshot_root], // throwaway; a preview server writes its cache here
    };
  }
}
