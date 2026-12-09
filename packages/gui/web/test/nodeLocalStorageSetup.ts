// Node 25 defines a global `localStorage` whose Storage methods are missing unless
// `--localstorage-file` names a valid path, so unit tests that persist through it fail with
// "getItem is not a function". Hide the unusable stub before any test module loads; the
// storage helpers (src/lib/storage.ts, src/promptStashStore.ts, src/composerDraftStore.ts)
// then fall back to their in-memory implementations on Node 25 and 26 alike. Tests that need
// a real catalog stub `localStorage` themselves (vi.stubGlobal).
function readGlobalLocalStorage(): unknown {
  try {
    return (globalThis as { localStorage?: unknown }).localStorage;
  } catch {
    return undefined;
  }
}

const candidate = readGlobalLocalStorage();
const usable =
  candidate != null &&
  typeof (candidate as { getItem?: unknown }).getItem === "function" &&
  typeof (candidate as { setItem?: unknown }).setItem === "function" &&
  typeof (candidate as { removeItem?: unknown }).removeItem === "function";

if (!usable) {
  Object.defineProperty(globalThis, "localStorage", {
    value: undefined,
    configurable: true,
    writable: true,
  });
}