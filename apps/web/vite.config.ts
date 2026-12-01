import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

/** 面板挂在 /panel/ 下，产物被 Fastify 直接读盘托管（无需静态插件） */
export default defineConfig({
  base: "/panel/",
  plugins: [vue()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 1600
  },
  server: {
    port: 5173,
    proxy: { "/panel/api": "http://127.0.0.1:8787" }
  }
});
