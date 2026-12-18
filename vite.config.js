import { defineConfig } from "vite";

// The web app lives in web/ and imports the SDK from ../sdk.
export default defineConfig({
  root: "web",
  base: "./",
  build: { outDir: "../dist-web", emptyOutDir: true, target: "es2022", chunkSizeWarningLimit: 4000 },
  esbuild: { target: "es2022" },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
  server: { fs: { allow: [".."] } },
});
