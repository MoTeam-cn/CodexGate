/** 注册 @/ 解析钩子：node --import ./test/register-alias.mjs test/run-all.ts */
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./alias-hooks.mjs", pathToFileURL(import.meta.filename));
