import { createApp } from "vue";
import App from "@/App.vue";
import { i18n } from "@/i18n/index.ts";
import "./styles.css";

/* vue-i18n 以插件方式装上：组件里也能直接用 $t（globalInjection），
   但项目里统一走 @/i18n 的 t()，非组件模块也能用同一份实例 */
createApp(App).use(i18n).mount("#app");
