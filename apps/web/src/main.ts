import { createApp } from "vue";
import App from "@/App.vue";
import { i18n, tSrc } from "@/i18n/index.ts";
import { notify } from "@/ui.ts";
import "./styles.css";

/* vue-i18n 以插件方式装上：组件里也能直接用 $t（globalInjection），
   但项目里统一走 @/i18n 的 t()，非组件模块也能用同一份实例 */
const app = createApp(App);

/**
 * 渲染期错误不要静默成"整块空白"。
 *
 * 真实教训：某个设置区块里用了没 import 的 tSrc，模板渲染直接抛错，
 * naive 的折叠面板就渲染成空的 —— 用户看到的是"这功能没了"，控制台也没人看。
 * 这里统一抓出来：控制台留栈 + 页面右上角提示是哪块坏了。
 */
app.config.errorHandler = (err: any, _instance, info) => {
  const msg = String(err?.message ?? err);
  console.error("[cgw/panel] render error (" + info + ")", err);
  try {
    notify.bad(tSrc("界面渲染出错"), (info ? info + " · " : "") + msg.slice(0, 160));
  } catch {
    /* 连提示都发不出来就算了，别二次崩 */
  }
};

app.use(i18n).mount("#app");
