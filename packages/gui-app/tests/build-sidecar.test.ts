import { expect, test } from "bun:test";
import { bunTarget, sidecarPath } from "../scripts/build-sidecar.ts";

test("maps rust triples to bun compile targets", () => {
  expect(bunTarget("aarch64-apple-darwin")).toBe("bun-darwin-arm64");
  expect(bunTarget("x86_64-apple-darwin")).toBe("bun-darwin-x64");
  expect(bunTarget("x86_64-unknown-linux-gnu")).toBe("bun-linux-x64");
  expect(bunTarget("x86_64-pc-windows-msvc")).toBe("bun-windows-x64");
});

test("sidecar binary name carries the triple tauri externalBin expects", () => {
  expect(sidecarPath("aarch64-apple-darwin")).toEndWith(
    "src-tauri/binaries/openseek-gui-server-aarch64-apple-darwin",
  );
  expect(sidecarPath("x86_64-pc-windows-msvc")).toEndWith(
    "openseek-gui-server-x86_64-pc-windows-msvc.exe",
  );
});
