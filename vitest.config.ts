import { defineConfig } from "vitest/config";

// Pass 3 I: jsdom has no IndexedDB, so the real Firebase Auth browser persistence throws
// "@firebase/auth: INTERNAL ASSERTION FAILED: Expected a class definition" during UI tests.
// The UI tests mock the Firebase Auth boundary (src/test/firebaseAuthMock.ts); real sign-in is
// exercised in the Chromium smoke checks.
export default defineConfig({
  test: {
    alias: {
      "firebase/auth": new URL("./src/test/firebaseAuthMock.ts", import.meta.url).pathname,
    },
  },
});
