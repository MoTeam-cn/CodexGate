import path from "node:path";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

/** 面板挂在站点根路径，前端自己用哈希路由（/#/accounts），刷新不会丢页 */
export default defineConfig({
  /* 相对 base：面板挂在 /panel 还是 /xxx/panel 都能正确加载资源 */
  base: "./",
  plugins: [vue()],
  resolve: {
    /* 统一用 @/xxx 指向 src，别在文件里写 ../../ 这种相对路径 */
    alias: { "@": path.resolve(import.meta.dirname, "src") }
  },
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
