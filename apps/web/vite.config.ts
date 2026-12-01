import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

/** 面板挂在站点根路径，前端自己用哈希路由（/#/accounts），刷新不会丢页 */
export default defineConfig({
  base: "/",
  plugins: [vue()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 1600
  },
  server: {
    port: 5173,
    proxy: { "/api": "http://127.0.0.1:8787", "/panel/api": "http://127.0.0.1:8787" }
  }
});
