import type { Command, CommandResult } from "../types.ts";

// Prompt authored for OpenSeek; only the idea of /review comes from OpenCode.
function reviewPrompt(target: string | undefined): string {
  const scope = target
    ? `Review target: ${target} (a commit, a branch, or a pull request number/URL; use \`git show\`, \`git diff <default-branch>...${target}\`, or \`gh pr diff\` as appropriate).`
    : "Review target: all uncommitted changes (`git status`, `git diff HEAD`, and any untracked files).";
  return [
    "Do a code review. Do not edit files, commit, or push.",
    scope,
    "Read enough surrounding code to judge the change in context.",
    "Report only real problems: bugs, regressions, missing error handling, security issues, and missing tests.",
    "For each one give file:line, why it is wrong, and a concrete fix, most severe first.",
    "If you find nothing, say so plainly.",
  ].join("\n");
}

const review: Command = {
  name: "review",
  description: "Have the agent review changes: [commit|branch|pr], defaults to uncommitted.",
  category: "git",
  isStub: false,
  async handle(ctx): Promise<CommandResult> {
    const target = ctx.args?.join(" ") || undefined;
    return {
      kind: "action",
      payload: {
        action: "submit-prompt",
        data: { prompt: reviewPrompt(target), display: target ? `/review ${target}` : "/review" },
      },
    };
  },
};

export default review;
