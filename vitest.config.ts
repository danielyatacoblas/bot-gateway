import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    environment: "node",
    // Ninguna prueba llama a LLM ni a canales reales: si falta un doble, que falle.
    env: { ANTHROPIC_API_KEY: "" },
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**"],
      reporter: ["text-summary", "html"],
    },
  },
});
