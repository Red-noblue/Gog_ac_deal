// Vite config for the Universe demo (V1).
import { defineConfig } from "vite";
import path from "node:path";

export default defineConfig({
  server: {
    port: 5176,
    strictPort: true,
    fs: {
      // Allow importing local packages from the repo root (no root package.json in this repo).
      allow: [path.resolve(__dirname, "../..")],
    },
  },
});
