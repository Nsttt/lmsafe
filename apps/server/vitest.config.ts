import reylo from "reylo/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [reylo()],
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    pool: "forks",
  },
});
