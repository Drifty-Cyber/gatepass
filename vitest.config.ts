import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: { "@": at("./src"), "server-only": at("./tests/support/server-only.ts") },
  },
  test: {
    pool: "forks",
    // Modest on purpose: each worker holds its own database connections.
    poolOptions: { forks: { maxForks: 3 } },
    projects: [
      {
        extends: true,
        test: { name: "unit", environment: "node", include: ["src/**/*.test.ts"] },
      },
      {
        // Real Postgres. Each worker has its own schema, so files run side by side.
        extends: true,
        test: {
          name: "server",
          environment: "node",
          include: ["tests/**/*.test.ts"],
          setupFiles: ["tests/support/setup.ts"],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
