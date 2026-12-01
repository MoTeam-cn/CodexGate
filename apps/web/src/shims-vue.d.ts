/* 让 tsc 认 .vue 单文件组件（仅为类型检查，构建由 vite 负责） */
declare module "*.vue" {
  import type { DefineComponent } from "vue";
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>;
  export default component;
}
