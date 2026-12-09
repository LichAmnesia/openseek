// device_*: simulators and emulators for a thread's agents (upstream apps/server/src/mcp/toolkits/
// device @962ed9cb). The agent opens a device here, which shows it in the user's Device panel, and
// drives it with the pinned agent-device CLI, so the user watches every tap.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  DeviceToolCloseInput,
  DeviceToolOpenInput,
  DeviceToolTargetInput,
  type DevicePlatform,
  type DeviceSummary,
} from "@openseek-gui/contracts";
import * as Schema from "effect/Schema";

import { findNode } from "../devices/hub.ts";
import type { DeviceService } from "../devices/service.ts";
import { AGENT_DEVICE, ensureTool } from "../devices/toolchain.ts";
import { type McpToolDefinition, McpToolError } from "./server.ts";

const LOCAL = "local";

interface State {
  hostStatus: string;
  hostStatuses: Record<string, { status: string; detail?: string }>;
  hosts: Array<{ id: string; label: string }>;
  devices: DeviceSummary[];
  sessions: Array<{ threadId: string; hostId: string; deviceId: string }>;
}

const shellWord = (value: string) =>
  /^[a-zA-Z0-9_./:-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;

export const agentDeviceSession = (threadId: string, deviceId: string) =>
  `openseek-${createHash("sha256")
    .update(JSON.stringify([threadId, LOCAL, deviceId]))
    .digest("hex")
    .slice(0, 24)}`;

function targetArgs(device: DeviceSummary, session: string, stateDir: string): string[] {
  return [
    ...(device.platform === "ios"
      ? ["--platform", "ios", "--udid", device.id]
      : ["--platform", "android", "--serial", device.id]),
    "--session",
    session,
    "--state-dir",
    stateDir,
  ];
}

/** The quick start upstream's device_open returns, for a command that takes explicit target flags. */
export function agentDeviceQuickStart(
  device: DeviceSummary,
  command: string,
  args: readonly string[],
): string {
  const executable = shellWord(command);
  const target = args.map(shellWord).join(" ");
  const run = (rest: string) => [executable, rest, target].filter(Boolean).join(" ");
  return [
    `The user is watching ${device.name} (${device.version}) in the Device panel.`,
    `Drive it with ${executable}. Use this exact path; login shells may reset PATH. Always pass ${target}.`,
    "Every app launch, deep link, tap, text entry, alert, setting, screenshot and recording on this device goes through it. Run open <bundle-or-package-id> (apps lists them) before snapshots, CLI screenshots or input; it starts the session they need. Use device_screenshot just to look.",
    `  ${run("open <bundle-or-package-id> --relaunch")}  # restarts the app; Expo dev clients connect to their Metro, --metro-port <port> picks it`,
    `  ${run("open <bundle-or-package-id> <deep-link-url>")}`,
    `  ${run("snapshot -i")}  # accessibility tree with @eN refs`,
    `  ${run('press "@e3" --settle')}`,
    `  ${run('fill "@e5" "text" --settle')}`,
    `  ${run("alert accept")}`,
    `  ${run("settings appearance dark")}  # also text-size, permission grant <name>`,
    `  ${run("screenshot /tmp/shot.png")}  # ${device.platform === "ios" ? "iOS saves 1x points; add --pixel-density <n> (3 on most iPhones) for device resolution, " : ""}or call device_screenshot to look`,
    `  ${run("record start --scope device /tmp/run.mp4")}  # then record stop`,
    `  ${run("install <app> <path-to-.app-or-.apk>")}`,
    `Prefer snapshot refs over coordinates. Run ${executable} help <command> for flags and ${executable} help workflow for guides.`,
    "Do not use simctl, idb, adb or ssh for those actions. They stay fine for builds, installs, code sync, Metro, port forwards, logs, test runners and what this command cannot do; come back to it for every UI action and screenshot so the user can watch.",
    "Each device_open returns its own command; opening another device does not retarget this one.",
    device.platform === "ios"
      ? "First use builds an XCTest runner and can take a couple of minutes; later commands are fast."
      : "The Android snapshot helper installs itself on first use.",
  ].join("\n");
}

/** Width and height from a PNG's IHDR. */
export function pngSize(png: Uint8Array): { width: number; height: number } {
  if (png.length < 24) return { width: 0, height: 0 };
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

export interface DeviceToolsOptions {
  readonly devices: DeviceService;
  readonly toolsDir: string;
  /** agent-device's own state, sessions and daemon. */
  readonly stateDir: string;
}

export function deviceTools(options: DeviceToolsOptions): McpToolDefinition[] {
  const state = () => options.devices.snapshot() as State;
  const requireOn = (current: State) => {
    if (current.hostStatus === "disabled") {
      throw new McpToolError(
        "Device support is off. Ask the user to enable it in the Device panel before installing or starting device tools.",
      );
    }
  };
  const host = (hostId: string | undefined) => {
    if (hostId === undefined) return;
    const known = state().hosts;
    if (
      !known.some(
        (entry) => entry.id === hostId || entry.label.toLowerCase() === hostId.toLowerCase(),
      )
    ) {
      throw new McpToolError(
        `No device host ${hostId.slice(0, 128)}. Known hosts: ${known.map((entry) => `${entry.label} (${entry.id})`).join(", ") || "none"}.`,
      );
    }
  };

  // A launcher on a fixed path, so the quick start names one executable.
  const launcher = async (): Promise<string> => {
    const paths = await ensureTool(options.toolsDir, AGENT_DEVICE);
    const node = findNode();
    if (!node)
      throw new McpToolError(
        "Node.js was not found on the OpenSeek server's PATH; agent-device runs on Node.",
      );
    const bin = join(options.toolsDir, "bin");
    const file = join(bin, "agent-device");
    const script = `#!/bin/sh\nexec ${shellWord(node)} ${shellWord(paths.entryPath)} "$@"\n`;
    if (!existsSync(file) || readFileSync(file, "utf8") !== script) {
      mkdirSync(bin, { recursive: true });
      writeFileSync(file, script);
      chmodSync(file, 0o755);
    }
    return file;
  };

  const pick = (
    current: State,
    input: { deviceId?: string; platform?: DevicePlatform },
  ): DeviceSummary => {
    if (input.deviceId !== undefined) {
      const found =
        current.devices.find((device) => device.id === input.deviceId) ??
        current.devices
          .filter(
            (device) =>
              device.platform === "android" && device.booted && device.name === input.deviceId,
          )
          .at(0);
      if (found) return found;
      const failed = current.hostStatuses[LOCAL];
      throw new McpToolError(
        [
          `No device ${input.deviceId} on any host.`,
          failed?.status === "failed" && failed.detail
            ? `This machine failed to start: ${failed.detail}`
            : "",
          "Call device_list for current ids.",
        ]
          .filter(Boolean)
          .join(" "),
      );
    }
    const candidates = current.devices.filter(
      (device) => input.platform === undefined || device.platform === input.platform,
    );
    if (candidates.length === 0) {
      const failed = current.hostStatuses[LOCAL];
      throw new McpToolError(
        failed?.status === "failed" && failed.detail
          ? failed.detail
          : input.platform === undefined
            ? "No simulators or emulators were found. Call device_list to see why."
            : `No ${input.platform} devices were found on host ${LOCAL}. Call device_list to see why.`,
      );
    }
    if (
      input.platform === undefined &&
      new Set(candidates.map((device) => device.platform)).size > 1
    ) {
      throw new McpToolError(
        "Both iOS and Android devices are available; pass platform or deviceId.",
      );
    }
    return candidates.find((device) => device.booted) ?? candidates[0]!;
  };

  const hints = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  };
  return [
    {
      name: "device_list",
      title: "List devices",
      description:
        "List iOS Simulators and Android Emulators on every device host, what each host can run, and what is open in this thread's Device panel. Call before `device_open` when you do not know a device id.",
      parameters: Schema.Struct({
        hostId: Schema.optional(
          Schema.String.annotate({
            description: "Limit to one device host. Defaults to all hosts.",
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      capability: "device",
      handler: async (input: { hostId?: string }, caller) => {
        host(input.hostId);
        const current = (await options.devices.list()) as State;
        requireOn(current);
        return {
          structured: {
            hostStatuses: current.hostStatuses,
            hosts: current.hosts,
            devices: current.devices,
            open: current.sessions
              .filter((session) => session.threadId === caller.threadId)
              .map((session) => ({ hostId: session.hostId, deviceId: session.deviceId })),
          },
        };
      },
    },
    {
      name: "device_open",
      title: "Open device",
      description:
        "Open a simulator or emulator for this thread. Pass `deviceId` and `hostId` from `device_list`. Boots it if needed and shows it in the user's Device panel. Returns the `agent-device` CLI call pinned to that device. Drive the device with that CLI.",
      parameters: DeviceToolOpenInput,
      annotations: hints,
      capability: "device",
      handler: async (
        input: { deviceId?: string; platform?: DevicePlatform; hostId?: string },
        caller,
      ) => {
        host(input.hostId);
        const listed = (await options.devices.list()) as State;
        requireOn(listed);
        const target = pick(listed, input);
        const session = await options.devices.open({
          threadId: caller.threadId,
          deviceId: target.id,
          platform: target.platform,
        });
        const device =
          state().devices.find((candidate) => candidate.id === session.deviceId) ?? target;
        const command = await launcher();
        const name = agentDeviceSession(caller.threadId, device.id);
        const args = targetArgs(device, name, options.stateDir);
        return {
          structured: {
            device,
            agentDevice: { command, targetArgs: args, session: name },
            quickStart: agentDeviceQuickStart(device, command, args),
          },
        };
      },
    },
    {
      name: "device_screenshot",
      title: "Screenshot device",
      description:
        "Get a PNG of an open device's screen. For taps and text, use the `agent-device` CLI.",
      parameters: DeviceToolTargetInput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      capability: "device",
      handler: async (input: { deviceId?: string; hostId?: string }, caller) => {
        host(input.hostId);
        const current = state();
        requireOn(current);
        const deviceId =
          input.deviceId ??
          current.sessions.filter((session) => session.threadId === caller.threadId).at(-1)
            ?.deviceId;
        if (!deviceId)
          throw new McpToolError(
            "No device is open in this thread. Call device_open first, or pass deviceId.",
          );
        const png = await options.devices.screenshot(deviceId);
        const device = state().devices.find((candidate) => candidate.id === deviceId);
        if (!device)
          throw new McpToolError(`No device ${deviceId}. Call device_list for current ids.`);
        const data = Buffer.from(png).toString("base64");
        const size = pngSize(png);
        return {
          // The image travels once, as image content; the structured part names its size.
          structured: { device, screenshot: { mimeType: "image/png", ...size } },
          content: [{ type: "image", data, mimeType: "image/png" }],
        };
      },
    },
    {
      name: "device_close",
      title: "Close device",
      description:
        "Remove a device from this thread's Device panel. `shutdown=true` also turns it off.",
      parameters: DeviceToolCloseInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      capability: "device",
      handler: async (
        input: { deviceId?: string; hostId?: string; shutdown?: boolean },
        caller,
      ) => {
        host(input.hostId);
        await options.devices.close({
          threadId: caller.threadId,
          ...(input.deviceId ? { deviceId: input.deviceId } : {}),
          ...(input.shutdown ? { shutdown: true } : {}),
        });
        return { structured: {} };
      },
    },
  ] as McpToolDefinition[];
}
