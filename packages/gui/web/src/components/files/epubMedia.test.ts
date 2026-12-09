// Adapted from pingdotgg/t3code apps/web/src/components/files/epubMedia.test.ts@962ed9cb (MIT). See NOTICE.
import { expect, it } from "vite-plus/test";
import { mediaFragment } from "./epubMedia";

it.each([
  ["a later valid time", "clip.wav#t=1&t=2", "#t=2"],
  ["a valid time before an invalid one", "clip.wav#t=2&t=bad", "#t=2"],
])("media fragments use the last valid temporal value: %s", (_, href, fragment) => {
  expect(mediaFragment(href)).toBe(fragment);
});
