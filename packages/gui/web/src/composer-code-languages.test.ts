// Adapted from pingdotgg/t3code apps/web/src/composer-code-languages.test.ts@962ed9cb (MIT). See NOTICE.
import { expect, it } from "vite-plus/test";

import { CODE_BLOCK_LANGUAGES, filterCodeLanguages } from "./composer-code-languages";

it("ranks the language an alias names first when filtering the picker", () => {
  const firstIds = ["ts", "yml", "TXT"].map(
    (query) => filterCodeLanguages(CODE_BLOCK_LANGUAGES, query)[0]?.id,
  );

  expect(firstIds).toEqual(["typescript", "yaml", ""]);
});
