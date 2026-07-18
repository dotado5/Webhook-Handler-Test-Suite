/** @type {import('jest').Config} */
// Kept as .js (not .ts) so no ts-node dependency is needed to load the config.
module.exports = {
  testEnvironment: "node",
  testMatch: ["**/__tests__/**/*.test.ts", "**/__tests__/**/*.test.js"],
  // Helper modules under __tests__/helpers are not test files.
  testPathIgnorePatterns: ["/node_modules/", "/__tests__/helpers/"],
  // isolatedModules: transpile-only (no full type-check) so tests run fast.
  transform: {
    "^.+\\.tsx?$": ["ts-jest", { isolatedModules: true }],
  },
  clearMocks: true,

  // ─── Coverage ───
  collectCoverageFrom: [
    "src/Handlers/WebhookHandler.ts",
    "src/Handlers/paystackRouter.ts",
  ],
  coverageThreshold: {
    // The multi-project router is the primary surface — gated to ≥90% branch.
    "src/Handlers/paystackRouter.ts": {
      branches: 90,
      lines: 95,
      functions: 90,
    },
    // WebhookHandler: lines/functions ~96-99%; branch ~71% (the remainder is
    // pervasive defensive ??/||/?. fallbacks). Gated just below actuals to catch
    // regressions rather than padded with nullish-permutation tests.
    "src/Handlers/WebhookHandler.ts": {
      branches: 70,
      lines: 95,
      functions: 90,
    },
  },
};
