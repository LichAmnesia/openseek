// device.*: the device panel's calls, answered by devices/service.ts. SSH, EAS and Simlock hosts
// are upstream's remote device hosts; OpenSeek runs devices on this machine only.
import { DeviceEasAccountError, DeviceHostUnavailableError, DeviceSimlockIdentityError } from "@openseek-gui/contracts";

import type { DeviceService } from "../../devices/service.ts";
import { pushStream } from "../../orch2/handlers.ts";
import type { PlainHandlers } from "../server.ts";

const REMOTE_HOSTS = "OpenSeek runs simulators and emulators on this machine only; remote device hosts are not supported.";

export function deviceHandlers(service: DeviceService): PlainHandlers {
  return {
    "device.list": async (input: never) => service.list(input ?? {}),
    "device.configure": async (input: never) => service.configure(input),
    "device.open": async (input: never) => service.open(input),
    "device.close": async (input: never) => service.close(input),
    "device.shutdown": async (input: never) => service.shutdown(input),
    "device.detail": async (input: never) => service.detail(input),
    "device.action": async (input: never) => service.action(input),
    "device.testHost": async (input: { id: string; label?: string }) => {
      throw new DeviceHostUnavailableError({ hostId: input.id as never, ...(input.label ? { hostLabel: input.label } : {}), reason: REMOTE_HOSTS });
    },
    "device.easAccount": async () => {
      throw new DeviceEasAccountError({ reason: REMOTE_HOSTS });
    },
    "device.simlockIdentity": async () => {
      throw new DeviceSimlockIdentityError({ reason: REMOTE_HOSTS });
    },
    subscribeDeviceState: (_input: unknown, { signal }: { signal: AbortSignal }) =>
      pushStream(signal, (push) => service.subscribe(push)),
  } as PlainHandlers;
}
