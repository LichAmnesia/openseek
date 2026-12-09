// Adapted from pingdotgg/t3code apps/web/src/components/InstallT3Commands.tsx@962ed9cb (MIT). See NOTICE.
import { T } from "gt-react";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/**
 * Setup steps for another computer: install `openseek`, then run `command`. The browser showing
 * this is often not the computer being set up.
 */
export function InstallOpenSeekCommands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">macOS, Linux, Windows (WSL2)</p>
      <CommandBlock command="curl -fsSL https://openseek.dev/install.sh | bash" />
      <p className="text-xs text-muted-foreground">
        <T>Then</T>
      </p>
      <CommandBlock command={command} />
      <p className="text-xs text-muted-foreground">
        <T>
          Skip the install if you already have <code className="font-mono">openseek</code>. If{" "}
          <code className="font-mono">openseek</code> is not found after installing, add{" "}
          <code className="font-mono">~/.local/bin</code> to your PATH.
        </T>
      </p>
    </div>
  );
}
