import { defineConfig } from "vitest/config";

// The Worker's tests run in Node: D1 is node:sqlite behind test/d1.ts.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
