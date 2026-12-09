// Connects the configured MCP servers for an interactive or one-shot session and
// hands the router to the MCP tools. Connecting never blocks the host: servers
// that fail are logged and simply stay absent from the router.

import { createMcpRouter, loadMcpConfig, type McpClientHandle, type McpServerConfig } from "@openseek/mcp";
import { setMcpRouter } from "@openseek/tool";

const CLOSE_WAIT_MS = 1500;

export interface McpHost {
  /** Settles when every configured server connected or failed. */
  ready: Promise<void>;
  close(): Promise<void>;
}

export interface McpHostOpts {
  /** Override $HOME (tests). */
  home?: string;
  connectImpl?: (config: McpServerConfig) => Promise<McpClientHandle>;
}

export function startMcp(cwd: string, opts: McpHostOpts = {}): McpHost {
  const configs = loadMcpConfig({ workspace: cwd, ...(opts.home ? { home: opts.home } : {}) });
  if (configs.length === 0) return { ready: Promise.resolve(), close: async () => {} };
  const router = createMcpRouter(configs, opts.connectImpl ? { connectImpl: opts.connectImpl } : {});
  setMcpRouter(router);
  const ready = router.connect().then(
    () => undefined,
    () => undefined,
  );
  return {
    ready,
    close: async () => {
      // A server stuck connecting must not hold up exit.
      await Promise.race([ready, Bun.sleep(CLOSE_WAIT_MS)]);
      setMcpRouter(undefined);
      await router.close();
    },
  };
}
