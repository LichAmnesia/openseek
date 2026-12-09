// Adapted from pingdotgg/t3code packages/source-control-azure-devops/src/server/azureCliLauncher.test.ts@962ed9cb (MIT). See NOTICE.
import { describe, expect, it } from "vite-plus/test";

import { azureCliInstall } from "./azureCliLauncher.ts";

describe("azureCliInstall", () => {
  const msiRoot = "C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2";
  const cliPackage = (root: string) => `${root}\\Lib\\site-packages\\azure\\cli`;

  const paths =
    (...entries: Array<string>) =>
    (filePath: string) =>
      entries.includes(filePath);

  it("runs the MSI launcher's interpreter", () => {
    expect(
      azureCliInstall(
        `${msiRoot}\\wbin\\az.cmd`,
        paths(`${msiRoot}\\python.exe`, cliPackage(msiRoot)),
      ),
    ).toEqual({ interpreter: `${msiRoot}\\python.exe`, installer: "MSI" });
  });
});
