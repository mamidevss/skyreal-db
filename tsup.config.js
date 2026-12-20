import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.js"],
  format: ["esm", "cjs"],
  target: "node20",
  platform: "node",
  sourcemap: false,
  splitting: false,
  clean: true,
  outExtension: ({ format }) => ({ js: format === "cjs" ? ".cjs" : ".js" }),
  external: ["re2js"]
});
