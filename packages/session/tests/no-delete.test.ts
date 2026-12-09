import { describe, expect, test } from "bun:test";
import { checkCommand } from "../src/index.ts";

// Cases ported from OB314 path-guard v3.3 (test-path-guard-v33.mjs, 79 cases) — the guard written
// after a worker ran `trash hosting` and moved 96 uncommitted tools into the Trash.
const ROOT = "/Users/dev/ws/proj";
const hit = (cmd: string, enable = true) =>
  checkCommand(cmd, { cwd: ROOT, ...(enable ? { enableRules: ["no-delete"] } : {}) })?.ruleId ?? null;

const BLOCK = [
  "trash hosting", "ls x; trash hosting && mkdir y", "rm -rf tasks/x", "rm file", "mv a b",
  "git restore -- hosting", "git checkout -- .", "git clean -fdx", "git stash", "find . -name x -delete",
  "rsync -a --delete a/ b/", `python3 -c "import shutil; shutil.rmtree('x')"`,
  `node -e "require('fs').rmSync('x',{recursive:true})"`, "echo one\necho two\nrm -rf hosting",
  "find . -name '*.tmp' | xargs rm", "cd x && rm -rf y", "sudo rm -rf /tmp/x",
  "git -C /x restore .", "git -C . reset --hard", "git -C /x clean -fdx", "git -c foo=bar restore src/x.js",
  "git -C . switch main", "git --no-pager checkout -- .", "find . | xargs -0 rm -f x", "sudo -u lich rm -rf x",
  "env FOO=1 rm x", "git -C/x restore .", "git --git-dir /x --work-tree /y restore .", "git --namespace ns clean -fdx",
  "GIT_DIR=/x git -C/y reset --hard", "git -C . stash pop", `bash -c "rm -rf build"`,
  "find . -name '*.orig' -exec rm -f {} +", `python3 -c "import os; os.system('rm -rf build')"`,
  `python3 -c "from pathlib import Path; Path('x').unlink()"`,
  `python3 -c "import subprocess; subprocess.run(['rm','-rf','x'])"`,
  `node -e "require('fs').rm('x',{recursive:true},()=>{})"`, "{ rm -rf x; }", "nice -n 10 rm -rf x",
  "FOO=1 rm -rf x", "rsync -a --del src/ dst/",
  // beyond v3.3
  "python3 - <<'PY'\nimport shutil\nshutil.rmtree('hosting')\nPY", "git rm -r hosting", "git mv a b",
  "timeout 5 trash x", "echo $(rm -rf x)", "sh -c 'trash hosting'", "git worktree remove ../wt",
  `ruby -e "FileUtils.rm_rf('x')"`, "find . -execdir trash {} \\;",
];

const ALLOW = [
  "ls hosting", "node --test test/x.test.mjs", "cat README.md | grep rm", "mkdir -p tasks/314-tools/RT-1/attempt-2",
  "git status", "git diff", "echo done > tasks/x.txt", `python3 -c "print(1)"`, "npm run lint", "format",
  "npx eslint src/app/tools/x/Client.js", "echo format the drive", "grep -n 'mv ' file.txt", "git -C . status",
  "git -C /x log --oneline -3", "git diff --stat", "git diff --stat -- src/rm.js", "git log --oneline -5",
  "git -C . show HEAD:hosting/package.json", "node --test test/a.test.mjs", `python3 -c "print('formatting')"`,
  "ls -la hosting/src/app/tools/x", "git add -A && git commit -m 'feat: x'", "cp a.txt b.txt", "find . -name '*.js'",
  "rsync -a src/ dst/",
];

describe("no-delete rule (opt-in)", () => {
  test.each(BLOCK)("block %p", (cmd) => {
    expect(hit(cmd)).not.toBeNull();
  });
  test.each(ALLOW)("allow %p", (cmd) => {
    expect(hit(cmd)).toBeNull();
  });
  test("off by default; message tells the worker what to do instead", () => {
    expect(hit("rm file", false)).toBeNull();
    expect(hit("trash hosting", false)).toBeNull();
    const m = checkCommand("trash hosting", { cwd: ROOT, enableRules: ["no-delete"] });
    expect(m?.ruleId).toBe("no-delete");
    expect(m?.message).toContain("submit_result");
  });
});
