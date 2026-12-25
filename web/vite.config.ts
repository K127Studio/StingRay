import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

const root = fileURLToPath(new URL(".", import.meta.url));
// Dem UI is linked from its monorepo: let Vite read files there.
const demUi = resolve(realpathSync(resolve(root, "../node_modules/@dem-ui/core")), "../..");
const api = "http://127.0.0.1:4000";

export default defineConfig({
  root,
  base: "/admin/",
  plugins: [react(), tailwindcss()],
  resolve: { dedupe: ["react", "react-dom", "lucide-react"] },
  server: {
    port: 5173,
    fs: { allow: [resolve(root, ".."), demUi] },
    proxy: Object.fromEntries(["/api", "/graphql", "/auth", "/system", "/realtime", "/custom", "/media", "/app-assets", "/app-connect", "/openapi.json"].map((p) => [p, { target: api, changeOrigin: true }])),
  },
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 2000 },
});
