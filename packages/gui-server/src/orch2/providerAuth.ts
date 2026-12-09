// Sign-in from Settings → Providers, run by each CLI's own login command. OpenSeek starts the
// command, shows the link or code it prints, passes back what the person types (claude.ai's
// one-time code, an API key, terminal keys) and checks the CLI's own status afterwards. It never
// reads, stores or sends the CLI's credentials. Same states and interactions as T3 Code's.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ProviderSetupError } from "@openseek-gui/contracts";

type Phase = "idle" | "starting" | "waiting" | "verifying" | "succeeded" | "failed" | "cancelled";

export interface AuthMethod {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly type: "agent" | "terminal" | "credentials";
}

export type AuthInteraction =
  | { type: "browser"; id: string; url: string; requiresConsent: boolean; acceptsCallback?: boolean }
  | { type: "deviceCode"; id: string; url: string; userCode: string }
  | { type: "terminal"; id: string; output: string; outputOffset?: number }
  | { type: "credentials"; id: string; fields: Array<{ name: string; label: string; secret: boolean }> };

export interface AuthState {
  instanceId: string;
  phase: Phase;
  flowId: string | null;
  authorizationUrl: string | null;
  expiresAt: string | null;
  message: string | null;
  methods: AuthMethod[];
  interaction: AuthInteraction | null;
  credentialOwner: "provider";
}

/** A running login command. */
interface Child {
  readonly exited: Promise<number>;
  write(text: string): void;
  kill(): void;
}

/** What a driver's flow can do while it runs. */
interface FlowContext {
  readonly flowId: string;
  readonly callbackMode: "server" | "client";
  readonly signal: AbortSignal;
  spawn(argv: string[], options?: { env?: Record<string, string>; cwd?: string; pty?: boolean; onOutput?: (text: string) => void }): Child;
  wait(state: Partial<AuthState>): void;
  verifying(): void;
  /** Registers what a pasted callback URL or code does. */
  onCallback(handle: (pasted: string) => void): void;
  /** Registers what a response to the current interaction does. */
  onRespond(handle: (response: Record<string, unknown>) => void): void;
}

interface Driver {
  readonly methods: AuthMethod[];
  readonly defaultMethod: string;
  run(binary: string, methodId: string, context: FlowContext): Promise<void>;
  readonly logout: ReadonlyArray<string>;
  /** The CLI's own answer to "is anyone signed in?"; null when it has no such command. */
  signedIn(binary: string, env?: Record<string, string>): Promise<boolean | null>;
}

const MAX_OUTPUT = 16_384;
const CLAUDE_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/u;
const OPENAI_HOSTS = /(?:^|\.)(?:openai\.com|chatgpt\.com)$/u;

const stopped = (detail: string) => new Error(detail);

/** An https link on one of `hosts` in `text`, if any. */
export function signInUrl(text: string, hosts: RegExp): string | undefined {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a link ends at an escape sequence.
  for (const match of text.matchAll(/https:\/\/[^\s"'<>\u001b]+/gu)) {
    const url = URL.parse(match[0]);
    if (url && url.username === "" && url.password === "" && hosts.test(url.hostname)) return match[0];
  }
  return undefined;
}

const stripAnsi = (text: string) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences.
  text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/gu, "");

async function run(argv: string[], env?: Record<string, string>, timeoutMs = 30_000): Promise<{ code: number; out: string }> {
  try {
    const child = Bun.spawn(argv, { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    clearTimeout(timer);
    return { code: await child.exited, out: `${out}\n${err}` };
  } catch {
    return { code: -1, out: "" };
  }
}

/** Resolves with the first value `find` returns, or rejects when the command exits first. */
function firstValue<T>(child: Child, signal: AbortSignal, find: (resolve: (value: T) => void) => void, ended: string | (() => string)): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    find(resolve);
    void child.exited.then(() => reject(stopped(typeof ended === "string" ? ended : ended())));
    signal.addEventListener("abort", () => reject(stopped("cancelled")), { once: true });
  });
}

const claude: Driver = {
  methods: [
    { id: "claudeai", name: "Claude subscription", description: "Use a Claude Pro, Max, Team, or Enterprise plan.", type: "agent" },
    { id: "console", name: "Anthropic Console", description: "Use API usage billing from an Anthropic Console account.", type: "agent" },
    { id: "sso", name: "Single sign-on", description: "Use your organization's SSO.", type: "agent" },
  ],
  defaultMethod: "claudeai",
  logout: ["auth", "logout"],
  async signedIn(binary, env) {
    const { out } = await run([binary, "auth", "status", "--json"], env);
    try {
      return (JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)) as { loggedIn?: unknown }).loggedIn === true;
    } catch {
      return false;
    }
  },
  async run(binary, methodId, context) {
    // Same machine: a stand-in browser records the link the CLI opens, so its localhost callback
    // finishes sign-in. Otherwise claude.ai shows a code, which the person pastes back.
    const sameMachine = context.callbackMode === "server" && process.platform !== "win32";
    const directory = mkdtempSync(join(tmpdir(), "openseek-claude-login-"));
    const captured = join(directory, "url");
    const env: Record<string, string> = { BROWSER: "true" };
    if (sameMachine) {
      const helper = join(directory, "browser");
      writeFileSync(helper, `#!/bin/sh\nprintf '%s\\n' "$1" > '${captured}.partial' && mv '${captured}.partial' '${captured}'\n`, { mode: 0o700 });
      env.BROWSER = helper;
    }
    let printed = "";
    const child = context.spawn([binary, "auth", "login", `--${methodId}`], {
      env,
      cwd: directory,
      onOutput: (text) => {
        printed += text;
      },
    });
    const url = await firstValue<string>(
      child,
      context.signal,
      (resolve) => {
        const timer = setInterval(() => {
          let found: string | undefined;
          if (sameMachine) {
            try {
              found = signInUrl(readFileSync(captured, "utf8"), CLAUDE_HOSTS);
            } catch {
              found = undefined;
            }
          } else found = signInUrl(printed, CLAUDE_HOSTS);
          if (found) {
            clearInterval(timer);
            resolve(found);
          }
        }, 100);
        void child.exited.then(() => clearInterval(timer));
        context.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
      },
      "Claude Code stopped before it showed a sign-in link.",
    );
    let submitted = false;
    context.onCallback((pasted) => {
      const code = pasted.trim();
      if (submitted) throw stopped("A code was already sent. Start sign-in again to retry.");
      if (code.length === 0 || code.length > 4096 || /\s/u.test(code)) {
        throw stopped("Paste the code that claude.ai shows, then try again.");
      }
      submitted = true;
      child.write(`${code}\n`);
      context.verifying();
    });
    context.wait({
      authorizationUrl: url,
      interaction: { type: "browser", id: context.flowId, url, requiresConsent: false, acceptsCallback: !sameMachine },
    });
    if ((await child.exited) !== 0) throw stopped("Claude Code could not finish sign-in. Start sign-in again.");
  },
};

const codex: Driver = {
  methods: [
    { id: "chatgpt", name: "ChatGPT account", description: null, type: "agent" },
    { id: "apiKey", name: "API key", description: null, type: "credentials" },
  ],
  defaultMethod: "chatgpt",
  logout: ["logout"],
  async signedIn(binary, env) {
    const { out } = await run([binary, "login", "status"], env);
    return /logged in/i.test(out) && !/not logged in/i.test(out);
  },
  async run(binary, methodId, context) {
    if (methodId === "apiKey") {
      context.wait({
        interaction: {
          type: "credentials",
          id: "apiKey",
          fields: [{ name: "apiKey", label: "OpenAI API key", secret: true }],
        },
      });
      // Held only until Codex reads it from stdin.
      const apiKey = await new Promise<string>((resolve, reject) => {
        context.onRespond((response) => {
          const values = response.values as Record<string, string> | undefined;
          const key = values?.apiKey?.trim();
          if (!key) throw stopped("Enter an API key.");
          resolve(key);
        });
        context.signal.addEventListener("abort", () => reject(stopped("cancelled")), { once: true });
      });
      context.verifying();
      const child = context.spawn([binary, "login", "--with-api-key"]);
      child.write(`${apiKey}\n`);
      child.write("");
      if ((await child.exited) !== 0) throw stopped("Codex did not accept that API key.");
      return;
    }
    // Same machine: Codex's localhost callback finishes sign-in. Elsewhere: a device code.
    const device = context.callbackMode !== "server";
    let printed = "";
    const child = context.spawn([binary, "login", ...(device ? ["--device-auth"] : [])], {
      // Codex opens the link itself unless told not to; the settings page opens it instead.
      env: { BROWSER: "true" },
      onOutput: (text) => {
        printed += stripAnsi(text);
      },
    });
    const found = await firstValue<{ url: string; code?: string }>(
      child,
      context.signal,
      (resolve) => {
        const timer = setInterval(() => {
          const url = signInUrl(printed, OPENAI_HOSTS);
          if (!url) return;
          if (!device) {
            clearInterval(timer);
            resolve({ url });
            return;
          }
          const code = printed.slice(printed.indexOf(url) + url.length).match(/\b([A-Z0-9]{4,}-[A-Z0-9]{4,})\b/u)?.[1];
          if (code) {
            clearInterval(timer);
            resolve({ url, code });
          }
        }, 100);
        void child.exited.then(() => clearInterval(timer));
      },
      () =>
        /device code login is not enabled|status 40[34]/i.test(printed)
          ? "ChatGPT refused device code sign-in. Turn on device code sign-in for Codex in ChatGPT security settings, or use an API key."
          : "Codex stopped before it showed a sign-in link.",
    );
    context.wait({
      authorizationUrl: found.url,
      interaction: found.code
        ? { type: "deviceCode", id: "deviceCode", url: found.url, userCode: found.code }
        : { type: "browser", id: context.flowId, url: found.url, requiresConsent: false, acceptsCallback: false },
    });
    if ((await child.exited) !== 0) throw stopped("Codex could not finish sign-in. Start sign-in again.");
  },
};

const grok: Driver = {
  methods: [{ id: "terminal", name: "Grok account", description: "Runs grok login; finish it in the terminal below.", type: "terminal" }],
  defaultMethod: "terminal",
  logout: ["logout"],
  signedIn: async () => null,
  async run(binary, _methodId, context) {
    let output = "";
    const child = context.spawn([binary, "login"], {
      pty: true,
      onOutput: (text) => {
        output = (output + text).slice(-MAX_OUTPUT);
        const url = signInUrl(stripAnsi(output), /./u);
        context.wait({
          ...(url ? { authorizationUrl: url } : {}),
          interaction: { type: "terminal", id: context.flowId, output },
        });
      },
    });
    context.onRespond((response) => {
      if (typeof response.data === "string") child.write(response.data);
    });
    context.wait({ interaction: { type: "terminal", id: context.flowId, output } });
    if ((await child.exited) !== 0) throw stopped("grok login did not finish. Start sign-in again.");
  },
};

const DRIVERS: Record<string, Driver> = { claudeAgent: claude, codex, grok };

export function canAuthenticate(driver: string): boolean {
  return Object.hasOwn(DRIVERS, driver);
}

interface Flow {
  readonly id: string;
  readonly controller: AbortController;
  readonly children: Child[];
  callback?: (pasted: string) => void;
  respond?: (response: Record<string, unknown>) => void;
}

export interface ProviderAuthOptions {
  /** The instance's driver and its CLI, or null when it has none. */
  resolve(instanceId: string): { driver: string; binary: string | null; env?: Record<string, string> } | null;
  /** Re-probes providers after a sign-in changed. */
  onChanged(): Promise<void> | void;
}

const failure = (instanceId: string, operation: string, detail: string) =>
  new ProviderSetupError({ instanceId: instanceId as never, operation, detail });

export class ProviderAuth {
  private readonly states = new Map<string, AuthState>();
  private readonly flows = new Map<string, Flow>();
  private readonly listeners = new Map<string, Set<(state: AuthState) => void>>();

  constructor(private readonly options: ProviderAuthOptions) {}

  state(instanceId: string): AuthState {
    const driver = this.driver(instanceId, "state", false);
    return (
      this.states.get(instanceId) ?? {
        instanceId,
        phase: "idle",
        flowId: null,
        authorizationUrl: null,
        expiresAt: null,
        message: null,
        methods: driver?.methods ?? [],
        interaction: null,
        credentialOwner: "provider",
      }
    );
  }

  subscribe(instanceId: string, listener: (state: AuthState) => void): () => void {
    const set = this.listeners.get(instanceId) ?? new Set();
    set.add(listener);
    this.listeners.set(instanceId, set);
    listener(this.state(instanceId));
    return () => set.delete(listener);
  }

  start(input: { instanceId: string; methodId?: string; callbackMode?: "server" | "client" }): AuthState {
    const { instanceId } = input;
    const driver = this.driver(instanceId, "start", true)!;
    const resolved = this.options.resolve(instanceId);
    const binary = resolved?.binary;
    const instanceEnv = resolved?.env ?? {};
    if (!binary) throw failure(instanceId, "start", "Install the CLI first, then sign in.");
    const methodId = input.methodId ?? driver.defaultMethod;
    if (!driver.methods.some((method) => method.id === methodId)) {
      throw failure(instanceId, "start", "That sign-in method is not available.");
    }
    this.stop(instanceId);
    const flow: Flow = { id: crypto.randomUUID(), controller: new AbortController(), children: [] };
    this.flows.set(instanceId, flow);
    const set = (patch: Partial<AuthState>) => {
      if (this.flows.get(instanceId) !== flow) return;
      this.publish(instanceId, { ...this.state(instanceId), ...patch, flowId: flow.id });
    };
    set({ phase: "starting", message: null, interaction: null, authorizationUrl: null });
    const context: FlowContext = {
      flowId: flow.id,
      callbackMode: input.callbackMode ?? "client",
      signal: flow.controller.signal,
      spawn: (argv, spawnOptions) => {
        // A second account's instance signs in under its own home (CLAUDE_CONFIG_DIR / CODEX_HOME).
        const child = spawnChild(argv, { ...spawnOptions, env: { ...instanceEnv, ...spawnOptions?.env } });
        flow.children.push(child);
        return child;
      },
      wait: (patch) => set({ ...patch, phase: "waiting" }),
      verifying: () => set({ phase: "verifying", interaction: null }),
      onCallback: (handle) => {
        flow.callback = handle;
      },
      onRespond: (handle) => {
        flow.respond = handle;
      },
    };
    void driver
      .run(binary, methodId, context)
      .then(async () => {
        set({ phase: "verifying", interaction: null });
        const signedIn = await driver.signedIn(binary, instanceEnv);
        if (signedIn === false) throw stopped("The CLI did not report a signed-in account. Start sign-in again.");
        set({ phase: "succeeded", message: "Signed in.", interaction: null, authorizationUrl: null });
      })
      .catch((error: unknown) => {
        if (flow.controller.signal.aborted) return;
        set({
          phase: "failed",
          message: error instanceof Error ? error.message : "Sign-in failed.",
          interaction: null,
          authorizationUrl: null,
        });
      })
      .finally(async () => {
        for (const child of flow.children) child.kill();
        if (this.flows.get(instanceId) === flow) this.flows.delete(instanceId);
        await this.options.onChanged();
      });
    return this.state(instanceId);
  }

  complete(input: { instanceId: string; flowId: string; callbackUrl: string }): AuthState {
    const flow = this.flow(input.instanceId, input.flowId, "complete");
    if (!flow.callback) throw failure(input.instanceId, "complete", "This sign-in does not take a pasted code.");
    try {
      flow.callback(input.callbackUrl);
    } catch (error) {
      throw failure(input.instanceId, "complete", error instanceof Error ? error.message : "Could not send the code.");
    }
    return this.state(input.instanceId);
  }

  respond(input: { instanceId: string; flowId: string; response: Record<string, unknown> }): AuthState {
    const flow = this.flow(input.instanceId, input.flowId, "respond");
    if (!flow.respond) throw failure(input.instanceId, "respond", "This sign-in step takes no answer.");
    try {
      flow.respond(input.response);
    } catch (error) {
      throw failure(input.instanceId, "respond", error instanceof Error ? error.message : "Could not send that.");
    }
    return this.state(input.instanceId);
  }

  cancel(input: { instanceId: string; flowId: string }): AuthState {
    const flow = this.flows.get(input.instanceId);
    if (flow && flow.id === input.flowId) {
      this.stop(input.instanceId);
      this.publish(input.instanceId, {
        ...this.state(input.instanceId),
        phase: "cancelled",
        interaction: null,
        authorizationUrl: null,
        message: null,
      });
    }
    return this.state(input.instanceId);
  }

  async logout(instanceId: string): Promise<AuthState> {
    const driver = this.driver(instanceId, "logout", true)!;
    const binary = this.options.resolve(instanceId)?.binary;
    if (!binary) throw failure(instanceId, "logout", "The CLI is not installed.");
    this.stop(instanceId);
    const { code } = await run([binary, ...driver.logout], this.options.resolve(instanceId)?.env);
    await this.options.onChanged();
    if (code !== 0) throw failure(instanceId, "logout", "Could not sign out.");
    this.publish(instanceId, { ...this.state(instanceId), phase: "idle", flowId: null, interaction: null, message: "Signed out." });
    return this.state(instanceId);
  }

  removeMethod(instanceId: string): never {
    throw failure(instanceId, "removeMethod", "This provider does not support removing saved sign-in methods.");
  }

  private stop(instanceId: string) {
    const flow = this.flows.get(instanceId);
    if (!flow) return;
    this.flows.delete(instanceId);
    flow.controller.abort();
    for (const child of flow.children) child.kill();
  }

  private flow(instanceId: string, flowId: string, operation: string): Flow {
    const flow = this.flows.get(instanceId);
    if (!flow || flow.id !== flowId) throw failure(instanceId, operation, "This sign-in has ended. Start it again.");
    return flow;
  }

  private driver(instanceId: string, operation: string, required: boolean): Driver | null {
    const resolved = this.options.resolve(instanceId);
    const driver = resolved ? DRIVERS[resolved.driver] : undefined;
    if (!driver && required) {
      throw failure(
        instanceId,
        operation,
        resolved ? "This provider does not support sign-in in OpenSeek." : "This provider instance is no longer available.",
      );
    }
    return driver ?? null;
  }

  private publish(instanceId: string, state: AuthState) {
    this.states.set(instanceId, state);
    for (const listener of this.listeners.get(instanceId) ?? []) listener(state);
  }
}

function spawnChild(
  argv: string[],
  options: { env?: Record<string, string>; cwd?: string; pty?: boolean; onOutput?: (text: string) => void },
): Child {
  const env = { ...process.env, ...options.env };
  const decoder = new TextDecoder();
  if (options.pty) {
    const proc = Bun.spawn(argv, {
      env: { ...env, TERM: "xterm-256color" },
      ...(options.cwd ? { cwd: options.cwd } : {}),
      terminal: {
        cols: 100,
        rows: 30,
        data: (_terminal: unknown, bytes: Uint8Array) => options.onOutput?.(decoder.decode(bytes, { stream: true })),
      },
    } as never) as ReturnType<typeof Bun.spawn> & { terminal: { write(data: string): void } };
    return { exited: proc.exited, write: (text) => proc.terminal.write(text), kill: () => proc.kill() };
  }
  const proc = Bun.spawn(argv, {
    env,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const own = new TextDecoder();
    for await (const chunk of stream) options.onOutput?.(own.decode(chunk, { stream: true }));
  };
  void read(proc.stdout).catch(() => {});
  void read(proc.stderr).catch(() => {});
  return {
    exited: proc.exited,
    write: (text) => {
      if (text === "") {
        void proc.stdin.end();
        return;
      }
      proc.stdin.write(text);
      void proc.stdin.flush();
    },
    kill: () => proc.kill(),
  };
}
