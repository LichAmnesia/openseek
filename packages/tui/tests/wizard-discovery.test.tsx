/** @jsxImportSource @opentui/solid */

import { expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { Wizard } from "../src/components/Wizard.tsx";
import type { WizardProviderInfo } from "../src/components/wizard-logic.ts";

const PROVIDERS: WizardProviderInfo[] = [
  { id: "vllm", label: "vLLM", defaultModel: "local", local: true, defaultBaseURL: "http://localhost:8000/v1" },
];

test("local provider model step lists models discovered from the server", async () => {
  const asked: string[] = [];
  const setup = await testRender(
    () => (
      <Wizard
        providers={PROVIDERS}
        initial={{ provider: "vllm", baseURL: "http://gpu:8002/c/t/v1" }}
        initialStep="model"
        onComplete={() => {}}
        fetchModels={async (url) => {
          asked.push(url);
          return [{ id: "qwen38-exl3-ple8", description: "ctx 256K" }];
        }}
      />
    ),
    { width: 80, height: 20 },
  );
  await setup.renderOnce();
  await Bun.sleep(10);
  await setup.renderOnce();
  const frame = setup.captureCharFrame();
  expect(asked).toEqual(["http://gpu:8002/c/t/v1"]);
  expect(frame).toContain("qwen38-exl3-ple8");
  expect(frame).toContain("1 model(s) served by");
});
