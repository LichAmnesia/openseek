// Small POSIX-ish shell parser for policy checks (AGENT-RUNTIME.md C15).
//
// It is NOT an interpreter: it splits a command string into pipelines of
// simple commands (argv after quote removal + redirections), recursing into
// `$(…)`, backticks, `(…)` subshells, `sh -c "…"` / `eval "…"` and stripping
// wrappers (`env`, `nohup`, `timeout 5`, `xargs`, …). Words that still contain
// an unexpanded `$` stay as written — callers decide how to treat them.
// The OS sandbox (C16) is the backstop for anything this cannot see.

export interface Redirect {
  op: string;
  target: string;
}

export interface SimpleCommand {
  /** argv after quote removal, env-assignment prefix and wrappers stripped. */
  argv: string[];
  redirects: Redirect[];
}

export interface ParsedShell {
  /** Each pipeline is a list of commands joined by `|`. */
  pipelines: SimpleCommand[][];
  /** Set when the input could not be tokenized (unterminated quote / subst). */
  error?: string;
}

type Tok =
  | { t: "word"; v: string; subs: string[] }
  | { t: "op"; v: string }
  | { t: "redir"; v: string };

const OPS = ["&&", "||", ";;", "|&", ";", "&", "|", "\n", "(", ")"];
const REDIR = /^(\d*|&)(>>|>&|>\||<<<|<<-|<<|<>|<&|>|<)/;

/** Read a `$( … )` body starting right after `$(`; returns [body, endIndex]. */
function readParen(src: string, i: number): [string, number] {
  let depth = 1;
  let j = i;
  let q: string | null = null;
  while (j < src.length) {
    const c = src[j];
    if (q) {
      if (c === "\\" && q === '"') j++;
      else if (c === q) q = null;
    } else if (c === "'" || c === '"') q = c;
    else if (c === "\\") j++;
    else if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return [src.slice(i, j), j];
    }
    j++;
  }
  throw new Error("unterminated $(");
}

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const heredocs: string[] = [];
  while (i < src.length) {
    const c = src[i] as string;
    if (c === " " || c === "\t" || c === "\r") {
      i++;
      continue;
    }
    if (c === "\\" && src[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (c === "#") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "\n" && heredocs.length > 0) {
      // Skip heredoc bodies: lines until each delimiter, in order.
      i++;
      for (const delim of heredocs.splice(0)) {
        for (;;) {
          const nl = src.indexOf("\n", i);
          const line = (nl < 0 ? src.slice(i) : src.slice(i, nl)).replace(/^\t+/, "");
          i = nl < 0 ? src.length : nl + 1;
          if (line === delim || nl < 0) break;
        }
      }
      out.push({ t: "op", v: "\n" });
      continue;
    }
    const rm = REDIR.exec(src.slice(i));
    if (rm) {
      out.push({ t: "redir", v: rm[0] });
      i += rm[0].length;
      if (rm[2]?.startsWith("<<") && rm[2] !== "<<<") {
        // Heredoc delimiter word follows; record it (quotes stripped).
        while (src[i] === " " || src[i] === "\t") i++;
        const m = /^(['"]?)([^\s'";&|<>()]+)\1/.exec(src.slice(i));
        if (m) {
          heredocs.push(m[2] as string);
          out.push({ t: "word", v: m[2] as string, subs: [] });
          i += m[0].length;
        }
      }
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) {
      out.push({ t: "op", v: op });
      i += op.length;
      continue;
    }
    // Word.
    let v = "";
    const subs: string[] = [];
    while (i < src.length) {
      const ch = src[i] as string;
      if (" \t\r\n;&|()<>".includes(ch)) {
        // `<`/`>` inside a word like `a>b` still splits; that matches sh.
        break;
      }
      if (ch === "\\") {
        v += src[i + 1] ?? "";
        i += 2;
      } else if (ch === "'") {
        const end = src.indexOf("'", i + 1);
        if (end < 0) throw new Error("unterminated '");
        v += src.slice(i + 1, end);
        i = end + 1;
      } else if (ch === '"') {
        i++;
        let closed = false;
        while (i < src.length) {
          const d = src[i] as string;
          if (d === '"') {
            closed = true;
            i++;
            break;
          }
          if (d === "\\" && '"\\$`\n'.includes(src[i + 1] ?? "")) {
            v += src[i + 1];
            i += 2;
          } else if (d === "$" && src[i + 1] === "(" && src[i + 2] !== "(") {
            const [body, end] = readParen(src, i + 2);
            subs.push(body);
            v += `$(${body})`;
            i = end + 1;
          } else if (d === "`") {
            const end = src.indexOf("`", i + 1);
            if (end < 0) throw new Error("unterminated `");
            subs.push(src.slice(i + 1, end));
            v += src.slice(i, end + 1);
            i = end + 1;
          } else {
            v += d;
            i++;
          }
        }
        if (!closed) throw new Error('unterminated "');
      } else if (ch === "$" && src[i + 1] === "(" && src[i + 2] !== "(") {
        const [body, end] = readParen(src, i + 2);
        subs.push(body);
        v += `$(${body})`;
        i = end + 1;
      } else if (ch === "$" && src[i + 1] === "(") {
        // $(( arithmetic )) — keep verbatim.
        const end = src.indexOf("))", i);
        if (end < 0) throw new Error("unterminated $((");
        v += src.slice(i, end + 2);
        i = end + 2;
      } else if (ch === "`") {
        const end = src.indexOf("`", i + 1);
        if (end < 0) throw new Error("unterminated `");
        subs.push(src.slice(i + 1, end));
        v += src.slice(i, end + 1);
        i = end + 1;
      } else {
        v += ch;
        i++;
      }
    }
    out.push({ t: "word", v, subs });
  }
  return out;
}

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const KEYWORDS = new Set(["{", "}", "!", "then", "do", "else", "elif", "if", "while", "until", "fi", "done", "esac", "time"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

/** Strip wrappers so policy sees the real program: env/nohup/nice/timeout/xargs/command/exec/time. */
export function unwrap(argv: string[]): string[] {
  let a = argv;
  for (let guard = 0; guard < 8 && a.length > 0; guard++) {
    const head = basename(a[0] as string);
    if (head === "env") {
      let k = 1;
      while (k < a.length && (ASSIGN.test(a[k] as string) || (a[k] as string).startsWith("-"))) {
        if (a[k] === "-u" || a[k] === "-C" || a[k] === "-S") k++;
        k++;
      }
      a = a.slice(k);
    } else if (head === "nohup" || head === "command" || head === "exec" || head === "builtin" || head === "time") {
      let k = 1;
      while (k < a.length && (a[k] as string).startsWith("-")) k++;
      a = a.slice(k);
    } else if (head === "nice" || head === "ionice" || head === "stdbuf") {
      let k = 1;
      while (k < a.length && (a[k] as string).startsWith("-")) {
        if (a[k] === "-n" || a[k] === "-c") k++;
        k++;
      }
      a = a.slice(k);
    } else if (head === "timeout" || head === "gtimeout") {
      let k = 1;
      while (k < a.length && (a[k] as string).startsWith("-")) {
        if (a[k] === "-s" || a[k] === "-k") k++;
        k++;
      }
      a = a.slice(k + 1); // duration
    } else if (head === "xargs") {
      let k = 1;
      while (k < a.length && (a[k] as string).startsWith("-")) {
        if (/^-[IdEnLPs]$/.test(a[k] as string)) k++;
        k++;
      }
      a = a.slice(k);
    } else {
      break;
    }
  }
  return a;
}

export function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(i + 1) : p;
}

/** Script string passed to `sh -c` / `bash -lc` / `eval`, if any. */
function innerScript(argv: string[]): string | null {
  const head = basename(argv[0] ?? "");
  if (head === "eval") return argv.slice(1).join(" ");
  if (SHELLS.has(head)) {
    for (let k = 1; k < argv.length; k++) {
      const a = argv[k] as string;
      if (/^-[a-z]*c[a-z]*$/.test(a)) return argv[k + 1] ?? null;
      if (!a.startsWith("-")) return null;
    }
  }
  return null;
}

function parseInto(src: string, out: SimpleCommand[][], depth: number): void {
  if (depth > 6) throw new Error("nesting too deep");
  const toks = tokenize(src);
  let pipeline: SimpleCommand[] = [];
  let cur: SimpleCommand = { argv: [], redirects: [] };
  const flushCmd = () => {
    let argv = cur.argv;
    while (argv.length > 0 && ASSIGN.test(argv[0] as string)) argv = argv.slice(1);
    while (argv.length > 0 && KEYWORDS.has(argv[0] as string)) argv = argv.slice(1);
    argv = unwrap(argv);
    if (argv.length > 0 || cur.redirects.length > 0) {
      pipeline.push({ argv, redirects: cur.redirects });
      const inner = innerScript(argv);
      if (inner) parseInto(inner, out, depth + 1);
    }
    cur = { argv: [], redirects: [] };
  };
  const flushPipe = () => {
    flushCmd();
    if (pipeline.length > 0) out.push(pipeline);
    pipeline = [];
  };
  for (let k = 0; k < toks.length; k++) {
    const tk = toks[k] as Tok;
    if (tk.t === "word") {
      for (const s of tk.subs) parseInto(s, out, depth + 1);
      cur.argv.push(tk.v);
    } else if (tk.t === "redir") {
      const next = toks[k + 1];
      if (next?.t === "word") {
        for (const s of next.subs) parseInto(s, out, depth + 1);
        cur.redirects.push({ op: tk.v, target: next.v });
        k++;
      }
    } else if (tk.v === "|" || tk.v === "|&") {
      flushCmd();
    } else {
      flushPipe();
    }
  }
  flushPipe();
}

export function parseShell(src: string): ParsedShell {
  const pipelines: SimpleCommand[][] = [];
  try {
    parseInto(src, pipelines, 0);
    return { pipelines };
  } catch (e) {
    return { pipelines, error: e instanceof Error ? e.message : String(e) };
  }
}

/** All simple commands, flattened. */
export function commandsOf(p: ParsedShell): SimpleCommand[] {
  return p.pipelines.flat();
}
