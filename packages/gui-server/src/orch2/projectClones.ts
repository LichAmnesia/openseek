// projectClone.*: "Add project → Git URL". The project appears at once and the clone runs in
// the background, its progress parsed from `git clone --progress` and pushed to every
// subscribeProjectClones listener as the full list of clones this server knows.
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { SourceControlRepositoryError } from "@openseek-gui/contracts";

type Phase = "running" | "done" | "failed" | "cancelled";
type Stage = "connecting" | "counting" | "receiving" | "resolving" | "checkout";

export interface CloneSnapshot {
  projectId: string;
  remoteUrl: string;
  destinationPath: string;
  repository: null;
  phase: Phase;
  stage: Stage;
  percent: number | null;
  detail: string | null;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
  sequence: number;
}

export interface CloneStartInput {
  readonly projectId: string;
  readonly title: string;
  readonly remoteUrl?: string;
  readonly repository?: string;
  readonly provider?: string;
  readonly destinationPath: string;
}

/** Maps one progress line of `git clone --progress` to a stage and percent. */
export function parseCloneProgress(line: string): { stage: Stage; percent: number | null } | null {
  const percent = (() => {
    const match = /(\d{1,3})%/.exec(line);
    return match ? Math.min(100, Number(match[1])) : null;
  })();
  if (/Receiving objects/i.test(line)) return { stage: "receiving", percent };
  if (/Resolving deltas/i.test(line)) return { stage: "resolving", percent };
  if (/Updating files|Checking out files/i.test(line)) return { stage: "checkout", percent };
  if (/(Enumerating|Counting|Compressing) objects/i.test(line)) return { stage: "counting", percent };
  return null;
}

/** A remote URL from what the user typed: a URL as is, or `owner/repo` for the named host. */
export function cloneUrl(input: CloneStartInput): string {
  if (input.remoteUrl) return input.remoteUrl;
  const repository = input.repository?.trim() ?? "";
  const host = input.provider === "gitlab" ? "gitlab.com" : input.provider === "bitbucket" ? "bitbucket.org" : "github.com";
  return `https://${host}/${repository}.git`;
}

export class ProjectCloneTracker {
  private readonly clones = new Map<string, CloneSnapshot>();
  private readonly processes = new Map<string, ReturnType<typeof Bun.spawn>>();
  private readonly listeners = new Set<(list: CloneSnapshot[]) => void>();
  private sequence = 0;

  constructor(
    private readonly createProject: (id: string, title: string, workspaceRoot: string) => void,
    private readonly homeDir = homedir(),
  ) {}

  list(): CloneSnapshot[] {
    return [...this.clones.values()];
  }

  subscribe(listener: (list: CloneSnapshot[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The absolute destination; `~` is this server's home. */
  resolveDestination(path: string): string {
    const expanded = path === "~" ? this.homeDir : path.startsWith("~/") ? join(this.homeDir, path.slice(2)) : path;
    return isAbsolute(expanded) ? expanded : resolve(this.homeDir, expanded);
  }

  start(input: CloneStartInput) {
    const remoteUrl = cloneUrl(input);
    const destinationPath = this.resolveDestination(input.destinationPath);
    const fail = (detail: string): never => {
      throw new SourceControlRepositoryError({
        provider: (input.provider ?? "github") as never,
        operation: "clone",
        detail,
      });
    };
    if (existsSync(destinationPath) && readdirSync(destinationPath).length > 0) {
      fail(`${destinationPath} already exists and is not empty.`);
    }
    this.createProject(input.projectId, input.title, destinationPath);
    this.run(input.projectId, remoteUrl, destinationPath);
    return { projectId: input.projectId, cwd: destinationPath, remoteUrl, repository: null };
  }

  cancel(projectId: string): boolean {
    const snapshot = this.clones.get(projectId);
    if (!snapshot || snapshot.phase !== "running") return false;
    this.processes.get(projectId)?.kill();
    this.update(projectId, { phase: "cancelled", endedAt: new Date().toISOString() });
    return true;
  }

  retry(projectId: string): boolean {
    const snapshot = this.clones.get(projectId);
    if (!snapshot || snapshot.phase === "running" || snapshot.phase === "done") return false;
    this.run(projectId, snapshot.remoteUrl, snapshot.destinationPath);
    return true;
  }

  private run(projectId: string, remoteUrl: string, destinationPath: string) {
    // A failed or cancelled attempt leaves a partial folder the next clone cannot use.
    if (existsSync(destinationPath) && readdirSync(destinationPath).length > 0) {
      rmSync(destinationPath, { recursive: true, force: true });
    }
    mkdirSync(dirname(destinationPath), { recursive: true });
    const startedAt = new Date().toISOString();
    this.clones.set(projectId, {
      projectId,
      remoteUrl,
      destinationPath,
      repository: null,
      phase: "running",
      stage: "connecting",
      percent: null,
      detail: null,
      error: null,
      startedAt,
      endedAt: null,
      sequence: ++this.sequence,
    });
    this.emit();
    const proc = Bun.spawn(["git", "clone", "--progress", "--", remoteUrl, destinationPath], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });
    this.processes.set(projectId, proc);
    let tail = "";
    let lastLine = "";
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
        const text = tail + decoder.decode(chunk, { stream: true });
        const lines = text.split(/[\r\n]/);
        tail = lines.pop() ?? "";
        const last = lines.filter((line) => line.trim()).at(-1);
        if (!last) continue;
        lastLine = last;
        const progress = parseCloneProgress(last);
        const current = this.clones.get(projectId);
        if (current?.phase !== "running") continue;
        this.update(projectId, {
          ...(progress ?? {}),
          detail: last.replace(/^remote:\s*/, "").trim().slice(0, 200),
        });
      }
      const code = await proc.exited;
      this.processes.delete(projectId);
      if (this.clones.get(projectId)?.phase !== "running") return;
      const at = new Date().toISOString();
      if (code === 0) {
        this.update(projectId, { phase: "done", stage: "checkout", percent: 100, endedAt: at });
      } else {
        const error = ((tail.trim() || lastLine.trim()) || `git clone exited with code ${code}`).replace(
          /^fatal:\s*/,
          "",
        );
        this.update(projectId, { phase: "failed", error: error.slice(0, 1000), endedAt: at });
      }
    })();
  }

  private update(projectId: string, patch: Partial<CloneSnapshot>) {
    const current = this.clones.get(projectId);
    if (!current) return;
    this.clones.set(projectId, { ...current, ...patch, sequence: ++this.sequence });
    this.emit();
  }

  private emit() {
    const list = this.list();
    for (const listener of this.listeners) listener(list);
  }
}
