// In-process doubles for native agent CLIs: a scripted AgentProc (stdin lines in, stdout lines out) and a fake
// adapter for runner tests. No real CLI, network or credentials involved.

import type { AgentProc, SpawnAgent } from "../src/agent/native/proc.ts";
import type {
  NativeAdapter,
  NativeSpec,
  NativeTurn,
  TurnInput,
  TurnResult,
  TurnSink,
} from "../src/agent/native/types.ts";

export class FakeProc implements AgentProc {
  pid = 424242;
  input = "";
  /** Every complete stdin line, in order. */
  lines: string[] = [];
  killed = false;
  ended = false;
  private listeners: ((l: string) => void)[] = [];
  private resolveExit: (c: number) => void = () => undefined;
  exited = new Promise<number>((r) => {
    this.resolveExit = r;
  });
  /** Called with each complete stdin line (JSON-RPC fakes) or, for claude, once with the whole prompt on endInput. */
  constructor(
    private readonly onInput: (self: FakeProc, line: string) => void,
    private readonly lineMode = true,
  ) {}
  onLine(cb: (l: string) => void): void {
    this.listeners.push(cb);
  }
  emit(obj: unknown): void {
    const line = typeof obj === "string" ? obj : JSON.stringify(obj);
    queueMicrotask(() => {
      for (const l of this.listeners) l(line);
    });
  }
  write(t: string): void {
    this.input += t;
    if (!this.lineMode) return;
    for (let i = this.input.indexOf("\n"); i >= 0; i = this.input.indexOf("\n")) {
      const line = this.input.slice(0, i);
      this.input = this.input.slice(i + 1);
      this.lines.push(line);
      this.onInput(this, line);
    }
  }
  endInput(): void {
    this.ended = true;
    if (!this.lineMode) this.onInput(this, this.input);
  }
  exit(code = 0): void {
    setTimeout(() => this.resolveExit(code), 5);
  }
  stderrTail(): string {
    return "fake stderr";
  }
  /** What kill() reports (false = something of the tree survived). */
  killOk = true;
  async kill(): Promise<boolean> {
    this.killed = true;
    this.resolveExit(143);
    return this.killOk;
  }
}

export function fakeSpawn(
  make: (cmd: string[]) => FakeProc,
): SpawnAgent & { cmds: string[][]; procs: FakeProc[] } {
  const cmds: string[][] = [];
  const procs: FakeProc[] = [];
  const fn = ((cmd: string[]) => {
    cmds.push(cmd);
    const p = make(cmd);
    procs.push(p);
    return p;
  }) as unknown as SpawnAgent & { cmds: string[][]; procs: FakeProc[] };
  fn.cmds = cmds;
  fn.procs = procs;
  return fn;
}

export interface ScriptTurn {
  /** What the turn does with the sink before resolving. */
  run?: (sink: TurnSink, input: TurnInput) => void;
  result?: TurnResult;
  throws?: Error;
  /** Never resolves (cancel / timeout tests). */
  hang?: boolean;
  /** What stop() reports. */
  stoppable?: boolean;
}

export class FakeAdapter implements NativeAdapter {
  inputs: TurnInput[] = [];
  stops = 0;
  constructor(
    readonly spec: NativeSpec,
    private readonly turns: ScriptTurn[],
  ) {}
  start(input: TurnInput, sink: TurnSink): NativeTurn {
    this.inputs.push(input);
    const t = this.turns.shift() ?? {
      result: { status: "failed", reply: "", error: "no scripted turn" },
    };
    let release: (r: TurnResult) => void = () => undefined;
    const done = new Promise<TurnResult>((res, rej) => {
      release = res;
      queueMicrotask(() => {
        try {
          t.run?.(sink, input);
        } catch (e) {
          rej(e);
          return;
        }
        if (t.throws) rej(t.throws);
        else if (!t.hang) res(t.result ?? { status: "completed", reply: "" });
      });
    });
    return {
      done,
      stop: async () => {
        this.stops++;
        if (t.stoppable !== false) release({ status: "failed", reply: "", error: "stopped" });
        return t.stoppable !== false;
      },
    };
  }
}

export const block = (o: unknown) => `Done.\n\n\`\`\`fleet-result\n${JSON.stringify(o)}\n\`\`\``;
