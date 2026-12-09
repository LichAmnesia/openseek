import { expect, test } from "bun:test";
import { PACKAGE_NAME } from "../src/index.ts";

test("gui-server package identifies itself", () => {
  expect(PACKAGE_NAME).toBe("@openseek/gui-server");
});
