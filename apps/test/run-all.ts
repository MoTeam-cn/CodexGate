import crypto from "node:crypto";
import fs from "node:fs";
import { spawnSync as spawnSync2 } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMock, startMock as startMock2 } from "#test/mock-upstream.ts";
import { createApp } from "#server/app.ts";
import { modelVerdict, normalizeModelName, usageFromResponseBody, ModelAudit } from "#server/audit/model-audit.ts";
import { evaluateEngine } from "#server/audit/engine-signal.ts";
import { classifyFailure, sealUntil, cooldownSeconds, shouldFailover } from "#server/pool/exhaustion.ts";
import { chatToResponses } from "#server/translate/chat-to-responses.ts";
import { stripReasoningItems, hasReasoningItems, estimateInputTokens } from "#server/translate/reasoning.ts";
import { checkIdentity, injectProtocol, type HeaderPair } from "#server/guard.ts";
import { parseProxyUrl } from "#server/net/proxy.ts";
import { loadConfig } from "#server/config.ts";
import { buildAuthorizeUrl, friendlyOAuthError, parseIdToken } from "#server/oauth.ts";
import { HOT_KEYS, RESTART_KEYS, isHotKey, ensureConfigFile, loadConfigFile, writeHotValueToFile } from "#server/config-file.ts";
import { requestBuffer } from "#server/net/request.ts";
import { parseUsageSnapshot } from "#server/pool/usage.ts";
import { saveAccountModels } from "#server/store/models.ts";
import { openDb as openDb2 } from "#server/store/db.ts";
import { createAccount as createAccount2 } from "#server/store/accounts.ts";
import { ModelsService } from "#server/models.ts";
import { RUSTLS_CIPHERS, RUSTLS_ECDH_GROUPS, RUSTLS_SIGALGS, RUSTLS_ALPN, CODEX_CLI_VERSION, CODEX_ACCEPT_ENCODING } from "#server/constants.ts";
import { renderStaticChecks } from "#test/static-checks.ts";
import { normalizeBody, normalizeHeaders, promptFingerprint } from "#server/upstream/normalize.ts";
import { parseTrace } from "#server/net/ipcheck.ts";
import type { HeaderPair } from "#server/guard.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMPBASE = path.join(ROOT, ".tmp");
function mkTmp(prefix: string): string {
  fs.mkdirSync(TMPBASE, { recursive: true });
  return fs.mkdtempSync(path.join(TMPBASE, prefix));
}

let pass = 0;
let fail = 0;
const failures: string[] = [];

function ok(cond: boolean, label: string): void {
  if (cond) { pass++; } else { fail++; failures.push(label); console.log("  ✗ " + label); }
}
function eq(a: unknown, b: unknown, label: string): void {
  const same = JSON.stringify(a) === JSON.stringify(b);
  if (!same) { fail++; failures.push(label + " (got " + JSON.stringify(a) + " want " + JSON.stringify(b) + ")"); console.log("  ✗ " + label + " got=" + JSON.stringify(a) + " want=" + JSON.stringify(b)); }
  else pass++;
}

async function unitTests(): Promise<void> {
  console.log("\n[static] 前端未导入标识符检查");
  {
    const { checkWebImports } = await import("#test/web-imports.ts");
    const r3 = checkWebImports(path.join(ROOT, "web", "src"));
    ok(r3.problems.length === 0, "前端没有『用了但没 import』的标识符（" + r3.checked + " 个文件）" + (r3.problems.length ? "：" + r3.problems.slice(0, 3).join("；") : ""));
  }

  console.log("\n[static] 前端类型检查（tsc，抓未定义标识符）");
  {
    const tscBin = path.join(ROOT, "web", "node_modules", "typescript", "bin", "tsc");
    if (!fs.existsSync(tscBin)) {
      console.log("  (跳过：没找到 typescript)");
    } else {
      const r2 = spawnSync2(process.execPath, [tscBin, "-p", "tsconfig.check.json"], {
        cwd: path.join(ROOT, "web"), encoding: "utf8", timeout: 240000,
        env: { ...process.env, NODE_OPTIONS: "" }
      });
      const msg = ((r2.stdout ?? "") + (r2.stderr ?? "")).trim();
      const denied = !!r2.error && /EPERM|EACCES|ENOENT/.test(r2.error.message);
      if (denied) {
        console.log("  (跳过 tsc：当前环境禁止子进程；上面的静态检查已覆盖同一类问题)");
      } else {
        if (r2.status !== 0) console.log("  tsc 失败 out=" + msg.slice(0, 400));
        ok(r2.status === 0, "tsc 类型检查通过" + (msg ? "：" + msg.split("\n")[0] : ""));
      }
    }
  }

  console.log("\n[unit] 更新检查（通用逻辑 + 服务端 + 前端）");
  {
    const { VERSION } = await import("#server/version.ts");
    ok(/^\d+\.\d+\.\d+/.test(VERSION), "后端版本号来自 package.json：" + VERSION);

    const up = await import("@/composables/useUpdateCheck.ts");
    eq(up.parseVersion("v0.4.1"), [0, 4, 1], "版本字符串解析（去 v 前缀）");
    eq(up.parseVersion("0.4.0-beta.2"), [0, 4, 0], "预发布后缀不参与比较");
    ok(up.isNewer("0.4.0", "0.3.9"), "0.4.0 比 0.3.9 新");
    ok(!up.isNewer("0.3.9", "0.3.10"), "0.3.9 不比 0.3.10 新（按数字比，不是字符串）");
    ok(!up.isNewer("0.3.0", "0.3.0"), "同版本不算更新");
    ok(up.isNewer("0.10.0", "0.9.9"), "位数进位正确");
    eq(up.parseVersion("rust-v0.172.0"), [0, 172, 0], "带前缀的 tag 也能抠出版本（rust-v0.172.0）");
    eq(up.parseVersion("codexgate-v0.5.1"), [0, 5, 1], "自定义前缀同样处理");

    /* ---- 服务端检查：走配置的镜像源，缓存/force/404/限流/连不上 ---- */
    const { checkUpdate, resetUpdateCache } = await import("#server/update/check.ts");

    const ghOk = await startMock2({ github: "ok" });
    const cfgUp = loadConfig({ UPSTREAM_BASE: ghOk.url, UPSTREAM_PROXY: "", UPDATE_API_BASE: ghOk.url, UPDATE_REPO: "mock/repo", IP_CHECK: "off" });
    resetUpdateCache();
    const s1 = await checkUpdate(cfgUp);
    ok(s1.ok && s1.latest === "9.9.9", "服务端查到最新版本（9.9.9）");
    ok(ghOk.hits.some((h: any) => h.path === "/repos/mock/repo/releases/latest"), "请求真的打到配置的 API 基址（镜像源生效）");
    eq(s1.source.apiBase, ghOk.url, "结果里带上是哪个源查的（方便排查）");
    ok(!s1.cached, "首次不是缓存");

    const before = ghOk.hits.length;
    const s2 = await checkUpdate(cfgUp);
    ok(s2.cached && ghOk.hits.length === before, "6 小时内第二次直接吃服务端缓存（不打 GitHub）");
    const s3 = await checkUpdate(cfgUp, true);
    ok(!s3.cached && ghOk.hits.length > before, "force 绕过服务端缓存");

    const ghMissing = await startMock2({ github: "missing" });
    resetUpdateCache();
    const s4 = await checkUpdate(loadConfig({ UPSTREAM_BASE: ghMissing.url, UPSTREAM_PROXY: "", UPDATE_API_BASE: ghMissing.url, UPDATE_REPO: "mock/repo", IP_CHECK: "off" }));
    ok(!s4.ok && /私有|Release/.test(String(s4.error)), "404 → 明确说是私有仓库或没有 Release");

    const ghLimit = await startMock2({ github: "limit" });
    resetUpdateCache();
    const s5 = await checkUpdate(loadConfig({ UPSTREAM_BASE: ghLimit.url, UPSTREAM_PROXY: "", UPDATE_API_BASE: ghLimit.url, UPDATE_REPO: "mock/repo", IP_CHECK: "off" }));
    ok(!s5.ok && /限流/.test(String(s5.error)), "403 → 提示限流，建议换镜像源");

    resetUpdateCache();
    const s6 = await checkUpdate(loadConfig({ UPSTREAM_BASE: "http://127.0.0.1:1", UPSTREAM_PROXY: "", UPDATE_API_BASE: "http://127.0.0.1:1", IP_CHECK: "off" }), true);
    ok(!s6.ok && /连不上更新源/.test(String(s6.error)), "连不上 → 提示换镜像源（国内常见）");

    await ghOk.close();
    await ghMissing.close();
    await ghLimit.close();

    /* ---- 前端：先服务端、失败再浏览器直连；缓存桶 6 小时 ---- */
    const g: any = globalThis;
    const store = new Map<string, string>();
    const oldStorage = g.localStorage;
    const oldFetch = g.fetch;
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k)
    };

    const apiMod = await import("@/api.ts");
    let serverCalls = 0;
    apiMod.setTransport(async (payload: any) => {
      serverCalls++;
      if (payload.action !== "update.check") return { ok: true };
      return { ok: true, current: "0.3.0", latest: "9.9.9", tag: "v9.9.9", url: "https://x", publishedAt: null, notes: "n", error: null };
    });
    let browserHits = 0;
    g.fetch = async () => {
      browserHits++;
      return new Response(JSON.stringify({ tag_name: "v7.7.7", html_url: "https://y" }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const f1 = await up.checkForUpdate("0.3.0", true);
    eq(f1?.via, "server", "前端优先问服务端（可走代理/镜像）");
    eq(f1?.latest, "9.9.9", "用服务端的查询结果");
    eq(browserHits, 0, "服务端成功就不打浏览器直连");
    ok(up.isNewer(f1?.latest, f1?.current), "识别为可更新");

    const callsBefore = serverCalls;
    await up.checkForUpdate("0.3.0");
    eq(serverCalls, callsBefore, "6 小时内命中本地缓存桶，不再问服务端");
    const cached = JSON.parse(store.get("cgw_update_check_v1")!);
    ok(typeof cached.checkedAt === "number" && up.cacheFresh(), "缓存桶记录了时间且判定新鲜");

    /* 服务端炸了（比如 GitHub 不可达）→ 浏览器直连兜底 */
    apiMod.setTransport(async () => {
      throw new Error("服务端不可用");
    });
    const f2 = await up.checkForUpdate("0.3.0", true);
    eq(f2?.via, "browser", "服务端失败时浏览器直连兜底");
    eq(f2?.latest, "7.7.7", "拿到浏览器直连的结果");

    /* 两边都失败 → 报错，不伪造版本、不亮标记 */
    apiMod.setTransport(async () => {
      throw new Error("服务端不可用");
    });
    g.fetch = async () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404, headers: { "content-type": "application/json" } });
    const f3 = await up.checkForUpdate("0.3.0", true);
    ok(!!f3?.error && /私有|Release/.test(String(f3.error)), "两边都失败时给出人话");
    ok(!up.useUpdateCheck().hasUpdate.value, "失败时不亮「可更新」标记");

    /* release 说明渲染：标题/列表/粗体/代码/链接，并且必须转义 */
    const { renderMarkdown } = await import("@/util/md.ts");
    const html = renderMarkdown("## 标题\n\n- 一条 **重点** 说明\n- 带 `code` 的\n\n[链接](https://example.com)\n");
    ok(html.includes("<h3>标题</h3>"), "release 说明渲染：标题");
    ok(html.includes("<ul>") && html.includes("<li>一条 <strong>重点</strong> 说明</li>"), "release 说明渲染：列表 + 粗体");
    ok(html.includes("<code>code</code>"), "release 说明渲染：行内代码");
    ok(html.includes('href="https://example.com"'), "release 说明渲染：链接");
    const evil = renderMarkdown('<img src=x onerror="alert(1)"> **x**');
    ok(!evil.includes("<img") && evil.includes("&lt;img"), "release 说明渲染：HTML 全部转义，不会 XSS");
    eq(renderMarkdown(""), "", "空说明返回空串");

    /* 弹窗只弹一次：记住提醒过的版本 */
    ok(!up.isAcked("9.9.9"), "新版本还没提醒过");
    up.ackVersion("9.9.9");
    ok(up.isAcked("9.9.9"), "提醒后记住该版本");
    ok(!up.isAcked("9.9.10"), "换新版本会再次提醒");

    apiMod.setTransport(null);
    g.fetch = oldFetch;
    g.localStorage = oldStorage;
  }

  console.log("\n[unit] i18n（词条完整性与回落）");
  {
    const g: any = globalThis;
    const oldStorage = g.localStorage;
    const store = new Map<string, string>();
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k)
    };
    const i18n = await import("@/i18n/index.ts");
    const zh = (await import("@/i18n/zh.ts")).zh;
    const en = (await import("@/i18n/en.ts")).en;

    const zhKeys = Object.keys(zh);
    const enKeys = Object.keys(en);
    eq(zhKeys.filter((k) => !enKeys.includes(k)), [], "英文词典没有漏键");
    eq(enKeys.filter((k) => !zhKeys.includes(k)), [], "英文词典没有多余键（改了中文记得同步）");
    ok(zhKeys.length > 200, "词条数量 " + zhKeys.length + " 条");
    /* ---- 源码里的中文必须全部经过 tSrc（否则切英文时还是中文） ---- */
    {
      const fs3 = await import("node:fs");
      const path3 = await import("node:path");
      const root = path3.resolve(path3.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "web", "src");
      const files: string[] = [];
      const walk3 = (d: string) => {
        for (const e of fs3.readdirSync(d, { withFileTypes: true })) {
          const p = path3.join(d, e.name);
          if (e.isDirectory()) { if (!/^(i18n|assets)$/.test(e.name)) walk3(p); }
          else if (/\.(vue|ts)$/.test(e.name)) files.push(p);
        }
      };
      walk3(root);

      const cjkRe = /[\u4e00-\u9fa5]/;
      const used = new Set<string>();
      const bare: string[] = [];
      for (const f of files) {
        const lines = fs3.readFileSync(f, "utf8").split("\n");
        lines.forEach((line, idx) => {
          /* 注释行不算 */
          if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
          /* 手工扫描 tSrc(...)：字符串里可能有转义引号（"没有\"默认模型\"…"），正则容易漏 */
          const scanTsrc = (src: string): { used: string[]; rest: string } => {
            const found: string[] = [];
            let rest = "";
            let i = 0;
            while (i < src.length) {
              const at = src.indexOf("tSrc(", i);
              if (at < 0) { rest += src.slice(i); break; }
              rest += src.slice(i, at);
              let j = at + 5;
              const quote = src[j];
              if (quote !== '"' && quote !== "'") { rest += src.slice(at, j); i = j; continue; }
              let body = "";
              j++;
              while (j < src.length && src[j] !== quote) {
                if (src[j] === "\\") { body += src[j + 1] === '"' ? '"' : src[j] + (src[j + 1] ?? ""); j += 2; continue; }
                body += src[j];
                j++;
              }
              j++; /* 跳过收尾引号 */
              while (j < src.length && src[j] !== ")") j++;
              j++;
              found.push(body);
              i = j;
            }
            return { used: found, rest };
          };
          const scanned = scanTsrc(line);
          scanned.used.forEach((u) => used.add(u));
          /* 剩下的裸中文字符串字面量就是漏网之鱼 */
          const stripped = scanned.rest;
          for (const m of stripped.matchAll(/(["'])((?:(?!\1)[^\\\n])*)\1/g)) {
            if (cjkRe.test(m[2])) bare.push(path3.basename(f) + ":" + (idx + 1) + " " + m[2].slice(0, 24));
          }
        });
      }

      /* 用了 tSrc 却没 import 的文件：模板会渲染失败（之前"需重启的项"整块空白就是这个） */
      const noImport: string[] = [];
      for (const f of files) {
        const text = fs3.readFileSync(f, "utf8");
        if (!/\btSrc\(/.test(text)) continue;
        if (/import \{[^}]*\btSrc\b[^}]*\} from/.test(text)) continue;
        noImport.push(path3.basename(f));
      }
      eq(noImport, [], "用了 tSrc 的文件都导入了 tSrc" + (noImport.length ? "：" + noImport.join(" / ") : ""));

      const { SRC_EN } = await import("@/i18n/src-en.ts");
      const missing = [...used].filter((s) => SRC_EN[s] === undefined);
      eq(bare, [], "源码里没有绕过 tSrc 的中文字面量" + (bare.length ? "：" + bare.slice(0, 3).join(" / ") : ""));
      eq(missing, [], "tSrc 的文案都有英文译文" + (missing.length ? "：" + missing.slice(0, 3).join(" / ") : ""));
      ok(used.size > 250, "按原文翻译的文案数 " + used.size + " 条");
    }


    i18n.setLocale("zh");
    eq(i18n.t("nav.accounts"), zh["nav.accounts"], "中文取词正确");
    i18n.setLocale("en");
    eq(i18n.t("nav.accounts"), en["nav.accounts"], "英文取词正确（切语言即时生效）");

    /* 占位替换 */
    eq(i18n.t("update.available", { v: "0.5.0" }), String(en["update.available"]).replace("{v}", "0.5.0"), "占位符 {v} 被替换");
    /* 缺词：en 没有 → 回落中文；都没有 → 原样返回键名 */
    ok(i18n.t("no.such.key") === "no.such.key", "缺词时返回键名（开发期一眼能看出漏了）");
    eq(i18n.coverage("en").pct, 100, "英文覆盖率 100%");
    eq(i18n.coverage("zh").pct, 100, "中文覆盖率 100%");

    /* labels.ts 跟着语言走 */
    const labels = await import("@/labels.ts");
    i18n.setLocale("en");
    eq(labels.statusOf("active").text, en["status.active"], "状态标签跟随语言");
    eq(labels.planText("free"), en["plan.free"], "套餐标签跟随语言");
    eq(labels.authModeOf("oauth"), en["auth_mode.oauth"], "登录方式跟随语言");
    eq(labels.tokenStateOf("expired").text, en["account.token.expired"], "令牌状态跟随语言");
    ok(labels.durationText(7200).includes("h"), "时长按英文风格输出：" + labels.durationText(7200));
    i18n.setLocale("zh");
    ok(labels.durationText(7200).includes("小时"), "切回中文后时长是中文：" + labels.durationText(7200));
    eq(labels.planText("self_serve_business_usage_based"), zh["plan.selfServeBusiness"], "带下划线的套餐键能映射到词条");

    i18n.setLocale("zh");
    g.localStorage = oldStorage;
  }

  console.log("\n[unit] 非流式聚合与参数剥离");
  {
    const { normalizeBody, stripUnsupported } = await import("#server/upstream/normalize.ts");
    const { buildResponseFromEvents } = await import("#server/translate/collect.ts");

    /* 上游只认流式 + 不认采样参数：normalizeBody 必须把这两件事做掉 */
    const n1 = normalizeBody(
      { model: "gpt-5.1-codex", stream: false, temperature: 0.7, top_p: 0.9, input: [] },
      { mode: "canonical", hasReasoning: false }
    );
    eq(n1.body.stream, true, "非流式请求被改写成 stream=true（上游否则 400）");
    ok(!("temperature" in n1.body), "temperature 被剥掉");
    ok(!("top_p" in n1.body), "top_p 被剥掉");
    ok(n1.droppedKeys.includes("temperature") && n1.droppedKeys.includes("top_p"), "剥掉的键有记录（进请求日志）");
    ok(n1.changed.includes("stream=true"), "改写有记录");

    const n2 = normalizeBody({ model: "m", stream: true, input: [] }, { mode: "canonical", hasReasoning: false });
    eq(n2.body.stream, true, "本来就是流式的不动");
    ok(!n2.changed.includes("stream=true"), "没有多此一举的改写记录");

    /* chat 转译路径用的轻量版 */
    const s1 = stripUnsupported({ stream: false, temperature: 1, top_p: 1, messages: [] });
    eq(s1.body.stream, true, "stripUnsupported 也强制 stream");
    ok(!("temperature" in s1.body) && s1.dropped.length === 2, "stripUnsupported 剥掉 2 个采样参数");

    /* 聚合：有 response.completed 就直接用它的 response */
    const full = { id: "resp_1", object: "response", model: "gpt-5.1-codex", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "hi" }] }], usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } };
    const c1 = buildResponseFromEvents([{ event: "response.completed", data: { type: "response.completed", response: full } }]);
    eq(c1.response?.id, "resp_1", "completed 事件 → 直接用整份 response");
    eq(c1.terminal, "completed", "终态是 completed");

    /* 没有 completed 事件：自己拼一个最小可用对象 */
    const c2 = buildResponseFromEvents([
      { event: "response.created", data: { type: "response.created", response: { id: "resp_2", model: "m", created_at: 1700000000 } } },
      { event: "response.output_item.done", data: { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "拼出来的" }] } } },
      { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "拼出来的" } }
    ]);
    eq(c2.response?.id, "resp_2", "没有 completed 也能拼出 response");
    eq(c2.response?.output?.[0]?.content?.[0]?.text, "拼出来的", "拼出来的文本正确");
    eq(c2.text, "拼出来的", "同时给出纯文本");

    /* 失败事件 → 明确失败，不伪造成功 */
    const c3 = buildResponseFromEvents([{ event: "response.failed", data: { type: "response.failed", response: { error: { message: "boom" } } } }]);
    ok(c3.response === null && /boom/.test(String(c3.error)), "失败事件透出原因");

    const c4 = buildResponseFromEvents([]);
    ok(c4.response === null && !!c4.error, "空流 → 报错而不是空对象");
  }

  console.log("\n[unit] 令牌自动刷新（tokenInfo / needsRefresh）");
  {
    const { tokenInfo } = await import("#server/pool/credentials.ts");
    const { jwtExp } = await import("#server/utils.ts");

    /* 造一个带 exp 的假 JWT（只需要 payload 段可解析） */
    const fakeJwt = (expSec: number) => {
      const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString("base64url");
      return b64({ alg: "RS256", typ: "JWT" }) + "." + b64({ exp: expSec, sub: "x" }) + ".sig";
    };
    const now = Math.floor(Date.now() / 1000);

    const base = {
      id: 1, name: "a", email: null, planType: null, accountId: null, authMode: "oauth" as const,
      accessToken: fakeJwt(now + 3600), refreshToken: "rt", idToken: null, apiKey: null,
      status: "active" as const, weight: 1, disabledReason: null, cooldownUntil: 0, exhaustedUntil: 0,
      primaryUsed: null, primaryWindowMin: null, primaryResetAt: null,
      secondaryUsed: null, secondaryWindowMin: null, secondaryResetAt: null,
      creditsBalance: null, creditsUnlimited: null, usageCheckedAt: null, usageRaw: null,
      usageNorm: null, usageError: null, fingerprintSeed: null,
      createdAt: 0, updatedAt: 0, lastRefresh: now - 120, lastError: null, lastErrorAt: null, inflight: 0
    };

    eq(jwtExp(fakeJwt(now + 100)) , now + 100, "jwtExp 能读出 exp");

    const ok1 = tokenInfo(base as any, 300, now);
    eq(ok1.state, "ok", "剩余 1 小时 → ok");
    eq(ok1.expiresAt, now + 3600, "带出过期时间戳");
    ok(ok1.refreshable && ok1.secondsLeft !== null && ok1.secondsLeft > 3000, "refreshable 且剩余秒数正确");

    eq(tokenInfo({ ...base, accessToken: fakeJwt(now + 100) } as any, 300, now).state, "expiring", "剩余 100 秒 < lead 300 → expiring");
    eq(tokenInfo({ ...base, accessToken: fakeJwt(now - 10) } as any, 300, now).state, "expired", "已过期 → expired");
    eq(tokenInfo({ ...base, refreshToken: null } as any, 300, now).refreshable, false, "没有 refresh_token → 不可刷新");
    eq(tokenInfo({ ...base, authMode: "api_key", apiKey: "sk-x", accessToken: null } as any, 300, now).state, "static", "API Key 账号 → static（不参与刷新）");
    eq(tokenInfo({ ...base, accessToken: "not-a-jwt" } as any, 300, now).state, "ok", "解析不出 exp 但能刷新 → 不报警");

    /* needsRefresh：只有快过期/过期才刷 */
    const { CredentialManager } = await import("#server/pool/credentials.ts");
    const { loadConfig } = await import("#server/config.ts");
    const mgr = new CredentialManager({} as any, loadConfig({ TOKEN_REFRESH_LEAD_SEC: "300" }), { info() {}, warn() {}, error() {} } as any);
    ok(!mgr.needsRefresh({ ...base, accessToken: fakeJwt(now + 3600) } as any), "剩余充足时不刷");
    ok(mgr.needsRefresh({ ...base, accessToken: fakeJwt(now + 60) } as any), "剩余 < lead 时刷");
    ok(mgr.needsRefresh({ ...base, accessToken: fakeJwt(now - 5) } as any), "已过期时刷");
    ok(!mgr.needsRefresh({ ...base, authMode: "api_key" } as any), "API Key 账号永不刷");
    ok(!mgr.needsRefresh({ ...base, refreshToken: null } as any), "没有 refresh_token 不刷");

    console.log("\n[unit] 令牌刷新：错误体解析 / refresh_token 失效判定 / 并发去重 / 用量 401 恢复");
    {
      const {
        parseOAuthError, isDeadRefreshError, oauthHttpError,
        DEAD_REFRESH_CODES
      } = await import("#server/oauth.ts");
      const {
        CredentialManager: CM, isRefreshDeadAccount, REFRESH_DEAD_REASON, tokenInfo: tokenInfo2
      } = await import("#server/pool/credentials.ts");
      const { openDb } = await import("#server/store/db.ts");
      const {
        createAccount: createAcc, getAccount: getAcc, updateAccountTokens, setAccountStatus, recordError
      } = await import("#server/store/accounts.ts");
      const { refreshAccountUsage } = await import("#server/pool/usage.ts");
      const http = await import("node:http");

      /* 1) OAuth 错误体：error 可能是对象（token 端点新格式）也可能是字符串（标准 OAuth） */
      const objErr = parseOAuthError(JSON.stringify({
        error: { message: "Invalid refresh token.", type: "invalid_request_error", param: null, code: "invalid_refresh_token" }
      }));
      eq(objErr.code, "invalid_refresh_token", "error 是对象时解析出 code（不再 [object Object]）");
      eq(objErr.message, "Invalid refresh token.", "error 是对象时解析出 message");
      eq(parseOAuthError(JSON.stringify({ error: "invalid_grant", error_description: "bad code" })).code, "invalid_grant", "error 是字符串时解析出标准 OAuth 码");
      eq(parseOAuthError(JSON.stringify({ error: { message: "Encountered invalidated oauth token", code: "token_revoked" } })).code, "token_revoked", "revoked 错误码能解出");
      ok(!parseOAuthError("<html>cloudflare</html>").code && parseOAuthError("<html>cloudflare</html>").message.includes("cloudflare"), "非 JSON 错误体不抛异常、保留原文");

      const httpErr = oauthHttpError("refresh failed", 401, JSON.stringify({
        error: { message: "Invalid refresh token.", type: "invalid_request_error", code: "invalid_refresh_token" }
      }));
      ok(httpErr.message.includes("invalid_refresh_token") && httpErr.message.includes("Invalid refresh token."), "refresh 失败信息带错误码与 message");
      ok(!httpErr.message.includes("[object Object]"), "refresh 失败信息不再是 [object Object]");
      eq((httpErr as any).oauthCode, "invalid_refresh_token", "错误对象带 oauthCode");
      eq((httpErr as any).status, 401, "错误对象带 HTTP status");

      /* 2) dead 判定：永久失效码 → 死；网络/5xx → 临时 */
      ok(isDeadRefreshError(httpErr), "invalid_refresh_token → refresh_token 已死");
      ok(DEAD_REFRESH_CODES.includes("token_revoked") && DEAD_REFRESH_CODES.includes("token_expired") && DEAD_REFRESH_CODES.includes("refresh_token_reused"), "dead 码覆盖 revoked/expired/reused");
      ok(isDeadRefreshError(new Error("refresh failed: HTTP 401 token_revoked")), "只有 message 文本也能认出 token_revoked");
      ok(!isDeadRefreshError(Object.assign(new Error("getaddrinfo ENOTFOUND auth.openai.com"), { status: 0 })), "网络错误 → 不是死号（继续重试）");
      ok(!isDeadRefreshError(Object.assign(new Error("refresh failed: HTTP 500 upstream down"), { status: 500 })), "5xx → 不是死号（继续重试）");

      const dir = mkTmp("tokens-");
      const db = openDb(dir);
      const cfgT = loadConfig({ TOKEN_REFRESH_LEAD_SEC: "300" });
      const noopLog = { info() {}, warn() {}, error() {}, debug() {} } as any;
      const fakeJwt2 = (expSec: number) => {
        const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString("base64url");
        return b64({ alg: "RS256", typ: "JWT" }) + "." + b64({ exp: expSec, sub: "x" }) + ".sig";
      };
      const now2 = Math.floor(Date.now() / 1000);

      /* 3) 并发刷新只真的刷一次：ensure+ensure+forceRefresh 同时打过来 */
      const acc = createAcc(db, {
        name: "并发测试", authMode: "oauth", accessToken: fakeJwt2(now2 - 60), refreshToken: "rt-old"
      });
      const calls: string[] = [];
      const mgr2 = new CM(db, cfgT, noopLog, async (_cfg, _rt, reason) => {
        calls.push(reason ?? "");
        await new Promise((r) => setTimeout(r, 30));
        return { accessToken: fakeJwt2(now2 + 3600), refreshToken: "rt-new", idToken: null };
      });
      const got = await Promise.all([mgr2.ensure(acc.id), mgr2.ensure(acc.id), mgr2.forceRefresh(acc.id)]);
      eq(calls.length, 1, "ensure×2 + forceRefresh 并发：只发了一次 refresh");
      ok(got.every((x) => x.accessToken === fakeJwt2(now2 + 3600)), "所有并发调用都拿到同一份新令牌");
      ok(got.every((x) => x.refreshToken === "rt-new"), "轮换后的 refresh_token 已写回（避免同族失效）");
      const afterRefresh = getAcc(db, acc.id)!;
      eq(afterRefresh.refreshToken, "rt-new", "DB 里的 refresh_token 是最新值");
      eq(afterRefresh.lastError, null, "刷新成功后清掉 last_error");

      /* 3b) 模拟多实例共享 DB：两个独立的 CredentialManager 同时刷同一账号，只允许一个真的去换票
         （OpenAI 的 refresh_token 轮换，并发换票会让后到的那次拿 invalid_refresh_token，严重时整族失效） */
      const accM = createAcc(db, {
        name: "多实例测试", authMode: "oauth", accessToken: fakeJwt2(now2 - 60), refreshToken: "rt-m1"
      });
      let multiCalls = 0;
      const mkMgr = () => new CM(db, cfgT, noopLog, async () => {
        multiCalls++;
        await new Promise((r2) => setTimeout(r2, 30));
        return { accessToken: fakeJwt2(now2 + 3600), refreshToken: "rt-m2", idToken: null };
      });
      const mA = mkMgr();
      const mB = mkMgr();
      const [ra, rb] = await Promise.all([mA.ensure(accM.id), mB.ensure(accM.id)]);
      eq(multiCalls, 1, "两个实例同时 ensure：跨实例租约只让一个真的刷新（另一实例等新令牌）");
      eq(ra.refreshToken, "rt-m2", "实例 A 拿到轮换后的 refresh_token");
      eq(rb.refreshToken, "rt-m2", "实例 B 等到的是 A 写回的新令牌，没有抢着换票");
      eq(getAcc(db, accM.id)!.inflight, 0, "跨实例租约用完释放");

      /* 4) 刷新成功要把 error 状态拉回 active */
      recordError(db, acc.id, "old failure");
      setAccountStatus(db, acc.id, "error", REFRESH_DEAD_REASON);
      updateAccountTokens(db, acc.id, { accessToken: fakeJwt2(now2 + 3600) });
      const revived = getAcc(db, acc.id)!;
      eq(revived.status, "active", "重新登录/刷新写回令牌后 error 状态恢复 active");
      eq(revived.disabledReason, null, "恢复 active 时清掉 disabled_reason");
      eq(revived.lastError, null, "写回令牌时清掉 last_error");
      eq(revived.inflight, 0, "刷新租约已释放（inflight=0）");

      /* 5) refresh_token 已死：标 error + 人话原因，后续 ensure/forceRefresh 不再发刷新请求 */
      const deadAcc = createAcc(db, {
        name: "死票测试", authMode: "oauth", accessToken: fakeJwt2(now2 - 60), refreshToken: "rt-dead"
      });
      let deadCalls = 0;
      const deadMgr = new CM(db, cfgT, noopLog, async () => {
        deadCalls++;
        throw oauthHttpError("refresh failed", 401, JSON.stringify({
          error: { message: "Invalid refresh token.", type: "invalid_request_error", param: null, code: "invalid_refresh_token" }
        }));
      });
      let deadErr: any = null;
      try { await deadMgr.ensure(deadAcc.id); } catch (e) { deadErr = e; }
      ok(!!deadErr, "死票 ensure 抛错（让调用方知道刷新失败）");
      ok(String(deadErr?.message ?? "").includes("invalid_refresh_token"), "抛出的错误带 invalid_refresh_token");
      const deadRow = getAcc(db, deadAcc.id)!;
      eq(deadRow.status, "error", "refresh_token 失效 → 账号标 error");
      eq(deadRow.disabledReason, REFRESH_DEAD_REASON, "disabled_reason 写明需要重新登录");
      ok(isRefreshDeadAccount(deadRow), "isRefreshDeadAccount 能认出失效账号");
      eq(tokenInfo2(deadRow, 300, now2).refreshable, false, "失效账号在面板上显示不可刷新");
      let again = false;
      try { await deadMgr.ensure(deadAcc.id); } catch { again = true; }
      ok(again && deadCalls === 1, "已判死的账号再次 ensure 不会再打刷新接口");
      let forced = false;
      try { await deadMgr.forceRefresh(deadAcc.id); } catch { forced = true; }
      ok(forced && deadCalls === 1, "forceRefresh 对已判死账号也直接拒绝（不再白打 OpenAI）");
      ok(deadCalls === 1, "整段只发了一次失败刷新（不再无限重试）");

      /* 6) API Key 账号 ensure 原样返回（不能因为不能刷新就报错） */
      const keyAcc = createAcc(db, { name: "key", authMode: "api_key", apiKey: "sk-x" });
      const keyBack = await mgr2.ensure(keyAcc.id);
      eq(keyBack.id, keyAcc.id, "ensure(API Key 账号) 原样返回，不抛 account cannot refresh");

      /* 7) 用量 401：forceRefresh 后重试一次成功；refresh_token 已死则不拿死票打用量 */
      let usageHits = 0;
      let usageAuth = "";
      const srv = http.createServer((req, res) => {
        usageHits++;
        usageAuth = String(req.headers.authorization ?? "");
        if (usageAuth === "Bearer old-token") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Provided authentication token is expired. Please try signing in again.", code: "token_expired", status: 401 } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_after_seconds: 1800 } } }));
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
      const portU = (srv.address() as any).port;
      const cfgU = loadConfig({ UPSTREAM_BASE: "http://127.0.0.1:" + portU, TOKEN_REFRESH_LEAD_SEC: "300" });
      const uAcc = createAcc(db, { name: "用量401", authMode: "oauth", accessToken: "old-token", refreshToken: "rt-usage" });
      /* 不设过期 exp（"old-token" 非 JWT、lastRefresh 是现在）→ ensure 不会预刷，
         用量请求先 401，再 forceRefresh 换到 "new-token" 重试一次 */
      let usageRefresh = 0;
      const usageMgr = new CM(db, cfgU, noopLog, async () => {
        usageRefresh++;
        return { accessToken: "new-token", refreshToken: "rt-usage-2", idToken: null };
      });
      await refreshAccountUsage(db, cfgU, noopLog, uAcc.id, usageMgr);
      eq(usageHits, 2, "用量 401 → forceRefresh 后重试一次（共 2 次请求）");
      eq(usageRefresh, 1, "用量 401 触发一次刷新");
      eq(usageAuth, "Bearer new-token", "重试带的是刷新后的 access_token");
      eq(getAcc(db, uAcc.id)!.usageError, null, "重试成功后 usage_error 清空");
      eq(getAcc(db, uAcc.id)!.planType, "plus", "用量返回的 plan_type 落库");

      /* refresh_token 已死的账号：先判死，直接跳过，用量接口一次都不打 */
      const deadUsageAcc = createAcc(db, {
        name: "死票用量", authMode: "oauth", accessToken: fakeJwt2(now2 - 60), refreshToken: "rt-dead-usage"
      });
      const hitsBefore = usageHits;
      const deadUsageMgr = new CM(db, cfgU, noopLog, async () => {
        throw oauthHttpError("refresh failed", 401, JSON.stringify({
          error: { message: "Invalid refresh token.", type: "invalid_request_error", code: "invalid_refresh_token" }
        }));
      });
      await refreshAccountUsage(db, cfgU, noopLog, deadUsageAcc.id, deadUsageMgr);
      eq(usageHits, hitsBefore, "refresh_token 已死的账号不拿死票打用量接口（0 次 401）");
      ok(String(getAcc(db, deadUsageAcc.id)!.usageError ?? "").includes("重新登录"), "usage_error 写明需要重新登录");
      eq(getAcc(db, deadUsageAcc.id)!.status, "error", "用量查询发现死票也会把账号标 error");
      await refreshAccountUsage(db, cfgU, noopLog, deadUsageAcc.id, deadUsageMgr);
      eq(usageHits, hitsBefore, "之后每次轮询都跳过死票账号（不再每小时 401）");

      /* 8) 用量 401 且 refresh_token 已死：重试请求前就停，并把账号标 error */
      let usageHits2 = 0;
      const srv2 = http.createServer((_req, res) => {
        usageHits2++;
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Encountered invalidated oauth token for user, failing request", code: "token_revoked", status: 401 } }));
      });
      await new Promise<void>((resolve) => srv2.listen(0, "127.0.0.1", () => resolve()));
      const cfgU2 = loadConfig({ UPSTREAM_BASE: "http://127.0.0.1:" + (srv2.address() as any).port, TOKEN_REFRESH_LEAD_SEC: "300" });
      const uAcc2 = createAcc(db, { name: "用量401死票", authMode: "oauth", accessToken: "old-token-2", refreshToken: "rt-u2" });
      const deadUsageMgr2 = new CM(db, cfgU2, noopLog, async () => {
        throw oauthHttpError("refresh failed", 401, JSON.stringify({
          error: { message: "Invalid refresh token.", code: "invalid_refresh_token", type: "invalid_request_error" }
        }));
      });
      await refreshAccountUsage(db, cfgU2, noopLog, uAcc2.id, deadUsageMgr2);
      eq(usageHits2, 1, "用量先 401，刷新发现死票后不再重试用量");
      eq(getAcc(db, uAcc2.id)!.status, "error", "死票账号被标 error（巡检/轮询都会跳过）");
      eq(tokenInfo2(getAcc(db, uAcc2.id)!, 300, now2).refreshable, false, "面板显示不可刷新");

      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await new Promise<void>((resolve) => srv2.close(() => resolve()));
      db.raw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log("\n[unit] 落盘加密（vault）");
  {
    const dir = mkTmp("vault-");
    const { sealString, openString, sealNullable, openNullable, forgetMasterKey } = await import("#server/crypto/vault.ts");
    const sealed = sealString(dir, "sk-secret-token", "accounts:1:access_token");
    ok(sealed.startsWith("enc1:"), "密文带版本前缀");
    ok(!sealed.includes("sk-secret-token"), "密文里看不到明文");
    eq(openString(dir, sealed, "accounts:1:access_token"), "sk-secret-token", "能解回明文");
    let threw = false;
    try {
      openString(dir, sealed, "accounts:2:access_token");
    } catch {
      threw = true;
    }
    ok(threw, "AAD 不一致时解密失败（防密文搬家）");
    eq(sealNullable(dir, "", "x"), null, "空值不加密");
    eq(openNullable(dir, null, "x"), null, "空密文返回 null");
    ok(fs.existsSync(path.join(dir, "master.key")), "主密钥已落盘");

    /* 账号/Key 敏感字段落盘加密：库里看不到明文，API 读回来是明文，跨行搬家解不开 */
    const { openDb: openVaultDb } = await import("#server/store/db.ts");
    const { createAccount: createVaultAcc, listAccounts: listVaultAcc, getAccount: getVaultAcc, updateAccountTokens } = await import("#server/store/accounts.ts");
    const { createKey: createVaultKey, listKeys: listVaultKeys } = await import("#server/store/keys.ts");
    const { encryptLegacySecrets } = await import("#server/store/secrets-migrate.ts");
    const vdb = openVaultDb(dir);
    const vAcc = createVaultAcc(vdb, {
      name: "vault", authMode: "oauth", accessToken: "at-secret-1", refreshToken: "rt-secret-1", idToken: "it-secret-1", apiKey: null
    });
    const rawRow = vdb.raw.prepare("SELECT access_token, refresh_token, id_token FROM accounts WHERE id = ?").get(vAcc.id) as any;
    ok(String(rawRow.access_token).startsWith("enc1:") && !String(rawRow.access_token).includes("at-secret-1"), "access_token 落库是密文");
    ok(String(rawRow.refresh_token).startsWith("enc1:") && !String(rawRow.refresh_token).includes("rt-secret-1"), "refresh_token 落库是密文");
    ok(String(rawRow.id_token).startsWith("enc1:") && !String(rawRow.id_token).includes("it-secret-1"), "id_token 落库是密文");
    const readBack = getVaultAcc(vdb, vAcc.id)!;
    eq(readBack.accessToken, "at-secret-1", "读出来是明文 access_token");
    eq(readBack.refreshToken, "rt-secret-1", "读出来是明文 refresh_token");
    eq(readBack.idToken, "it-secret-1", "读出来是明文 id_token");
    updateAccountTokens(vdb, vAcc.id, { accessToken: "at-secret-2", refreshToken: "rt-secret-2" });
    const rawRow2 = vdb.raw.prepare("SELECT access_token, refresh_token, id_token FROM accounts WHERE id = ?").get(vAcc.id) as any;
    ok(String(rawRow2.access_token).startsWith("enc1:") && !String(rawRow2.access_token).includes("at-secret-2"), "刷新写回也是密文");
    eq(getVaultAcc(vdb, vAcc.id)!.accessToken, "at-secret-2", "刷新后读回新令牌");
    eq(getVaultAcc(vdb, vAcc.id)!.idToken, "it-secret-1", "只改 access/refresh 时 id_token 保持可解");

    /* 密文在账号之间搬家必须解不开（AAD 绑定行 id） */
    const vAcc2 = createVaultAcc(vdb, { name: "vault2", authMode: "api_key", apiKey: "ak-secret-2" });
    const raw2 = vdb.raw.prepare("SELECT access_token FROM accounts WHERE id = ?").get(vAcc.id) as any;
    vdb.raw.prepare("UPDATE accounts SET access_token = ? WHERE id = ?").run(raw2.access_token, vAcc2.id);
    eq(getVaultAcc(vdb, vAcc2.id)!.accessToken, null, "把密文搬到另一个账号上解不开（AAD 绑定行 id）");

    /* 历史明文自动补加密，且幂等 */
    vdb.raw.prepare("INSERT INTO accounts (name, auth_mode, access_token, refresh_token, status, weight, created_at, updated_at, last_refresh) VALUES (?,?,?,?, 'active', 1, 1, 1, 1)")
      .run("legacy", "oauth", "old-plain-at", "old-plain-rt");
    const migrated = encryptLegacySecrets(vdb);
    ok(migrated.accounts >= 1, "历史明文账号被补加密");
    const legacyRow = vdb.raw.prepare("SELECT id, access_token FROM accounts WHERE name = ?").get("legacy") as any;
    ok(String(legacyRow.access_token).startsWith("enc1:") && !String(legacyRow.access_token).includes("old-plain-at"), "老库明文令牌变成密文");
    eq(getVaultAcc(vdb, Number(legacyRow.id))!.accessToken, "old-plain-at", "迁移后仍能读回原值");
    eq(encryptLegacySecrets(vdb).accounts, 0, "迁移是幂等的（第二次不动任何行）");

    /* Key 的透传上游 Key 同样加密 */
    const vKey = createVaultKey(vdb, { name: "vk", passthroughKey: "sk-upstream-pt" });
    const rawKey = vdb.raw.prepare("SELECT passthrough_key FROM api_keys WHERE id = ?").get(vKey.key.id) as any;
    ok(String(rawKey.passthrough_key).startsWith("enc1:") && !String(rawKey.passthrough_key).includes("sk-upstream-pt"), "透传 Key 落库是密文");
    eq(listVaultKeys(vdb).find((k) => k.id === vKey.key.id)?.passthroughKey, "sk-upstream-pt", "透传 Key 读回是明文");

    /* admin.json 里的自动派发令牌也是密文 */
    const { ensureAdminToken: ensureVaultAdmin } = await import("#server/tokens.ts");
    const vcfg = loadConfig({ DATA_DIR: dir, ADMIN_TOKEN: "" });
    const gen = ensureVaultAdmin(vdb, vcfg);
    ok(gen.generated && gen.token.startsWith("cgk_"), "自动派发 admin token");
    const adminFile = fs.readFileSync(path.join(dir, "admin.json"), "utf8");
    ok(!adminFile.includes(gen.token), "admin.json 里没有明文令牌");
    eq(ensureVaultAdmin(vdb, vcfg).token, gen.token, "重启后能从密文解回同一令牌");

    vdb.raw.close();
    forgetMasterKey();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n[unit] 面板凭据（scrypt / 票据）");
  {
    const dir = mkTmp("admin-");
    const db = openDb2(dir);
    const { isInitialized, setAdminPassword, verifyAdminPassword, issueTicket, checkTicket, revokeAllTickets, resetAdmin, ticketCount } = await import("#server/store/admin.ts");
    ok(!isInitialized(db), "初始状态未初始化");
    setAdminPassword(db, "hunter2hunter2");
    ok(isInitialized(db), "设口令后已初始化");
    ok(verifyAdminPassword(db, "hunter2hunter2"), "正确口令通过");
    ok(!verifyAdminPassword(db, "wrong-password"), "错误口令拒绝");
    const row = db.raw.prepare("SELECT hash FROM panel_admin WHERE id = 1").get() as any;
    ok(!String(row.hash).includes("hunter2"), "库里只有哈希，没有明文口令");
    const ticket = issueTicket(db, "test");
    ok(checkTicket(db, ticket), "票据校验通过");
    ok(!checkTicket(db, "nope"), "伪造票据拒绝");
    /* H4：票据不再永不过期——30 天不活动失效；一直在用最长 90 天 */
    {
      const { TICKET_IDLE_SEC, TICKET_MAX_AGE_SEC } = await import("#server/store/admin.ts");
      const old = Math.floor(Date.now() / 1000) - TICKET_IDLE_SEC - 10;
      db.raw.prepare("UPDATE panel_tickets SET last_used_at = ?, created_at = ?").run(old, old);
      ok(!checkTicket(db, ticket), "超过 30 天未使用的票据失效");
      eq(ticketCount(db), 0, "过期票据直接被删掉（不留死票据）");
      const maxAge = Math.floor(Date.now() / 1000) - TICKET_MAX_AGE_SEC - 10;
      const aged = issueTicket(db, "aged");
      db.raw.prepare("UPDATE panel_tickets SET created_at = ?, last_used_at = ? WHERE hash = ?")
        .run(maxAge, Math.floor(Date.now() / 1000), crypto.createHash("sha256").update(aged).digest("hex"));
      ok(!checkTicket(db, aged), "即使一直在用，超过 90 天也必须重新登录");
      const active = issueTicket(db, "active");
      db.raw.prepare("UPDATE panel_tickets SET created_at = ? WHERE hash = ?")
        .run(Math.floor(Date.now() / 1000) - 10 * 24 * 3600, crypto.createHash("sha256").update(active).digest("hex"));
      ok(checkTicket(db, active), "10 天前签发、仍在用的票据有效");
      revokeAllTickets(db);
    }
    setAdminPassword(db, "another-pass-1");
    ok(!checkTicket(db, ticket), "改口令吊销所有票据");
    resetAdmin(db);
    ok(!isInitialized(db) && ticketCount(db) === 0, "reset-key 后回到未初始化");
    db.raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n[unit] 面板加密通道（ECDH + HKDF + AES-GCM）");
  {
    const dir = mkTmp("hs-");
    const { beginHandshake, completeHandshake, getSession, sealForSession, openFromSession, identityFingerprint, resetHandshakeState } = await import("#server/crypto/handshake.ts");
    const hs = beginHandshake(dir);
    ok(hs.sid.length > 10 && hs.ephemeralPub.length > 40, "拿到 sid 与临时公钥");
    ok(identityFingerprint(dir).includes(" "), "身份指纹按 4 位分组便于核对");

    /* H2：前端必须自己对 identityPub 算指纹，不能信服务端回显的 fingerprint 字段。
       这里验证算法与服务端一致：SHA-256(SPKI DER) 前 16 字节分组大写。 */
    {
      const { spkiFingerprint } = await import("@/crypto/noble-fallback.ts");
      const spkiDer = Buffer.from(hs.identityPub, "base64");
      eq(spkiFingerprint(new Uint8Array(spkiDer)), hs.fingerprint, "前端现算的指纹与服务端回显一致");
      eq(spkiFingerprint(new Uint8Array(spkiDer)), identityFingerprint(dir), "前端现算的指纹与 CLI 显示一致");
      /* 校验算法本身：与服务端同样用 sha256(spki) 截断分组 */
      const manual = crypto.createHash("sha256").update(spkiDer).digest("hex").toUpperCase().slice(0, 32).replace(/(.{4})(?!$)/g, "$1 ");
      eq(spkiFingerprint(new Uint8Array(spkiDer)), manual, "指纹 = SHA-256(SPKI DER) 前 32 hex、4 位一组");
    }

    const ecdh = crypto.createECDH("prime256v1");
    ecdh.generateKeys();
    ok(completeHandshake(hs.sid, ecdh.getPublicKey().toString("base64")), "握手完成");
    const session = getSession(hs.sid)!;
    ok(!!session.key, "会话密钥已推导");

    /* 客户端侧同样推导，验证双向可解 */
    const shared = ecdh.computeSecret(Buffer.from(hs.ephemeralPub, "base64"));
    const clientKey = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.from(hs.sid, "utf8"), Buffer.from("codexgate-panel-v1", "utf8"), 32));
    eq(clientKey.toString("hex"), session.key!.toString("hex"), "双方推导出同一把会话密钥");

    const sealed = sealForSession(session, { hello: "世界" });
    const buf = Buffer.from(sealed.c, "base64");
    const dec = crypto.createDecipheriv("aes-256-gcm", clientKey, Buffer.from(sealed.n, "base64"));
    dec.setAuthTag(buf.subarray(buf.length - 16)); // 密文 || tag（WebCrypto 布局）
    const plain = Buffer.concat([dec.update(buf.subarray(0, buf.length - 16)), dec.final()]).toString("utf8");
    eq(JSON.parse(plain).hello, "世界", "服务端密文客户端能解（响应也是密文）");

    const back = { n: sealed.n, c: sealed.c };
    eq(openFromSession(session, back).hello, "世界", "服务端也能解自己的信封");
    resetHandshakeState(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n[unit] 生图自检（/images/generations）");
  {
    const dir = mkTmp("img-");
    const mock = await startMock2();
    const cfg = loadConfig({ UPSTREAM_BASE: mock.url, UPSTREAM_PROXY: "", IP_CHECK: "off" });
    const db = openDb2(dir);
    const acc = createAccount2(db, { name: "img", authMode: "api_key", apiKey: "sk-img" });
    const { probeImage } = await import("#server/audit/image-probe.ts");
    const good = await probeImage(cfg, acc, "gpt-image-1");
    ok(good.ok, "生图自检通过（模型 id 正确 + 图片可解码）");
    eq(good.format, "png", "嗅探出 png");
    ok(good.bytes > 50, "拿到真实图片字节");
    eq(good.accountId, acc.id, "结果里带上是哪个账号跑的");
    const bad = await probeImage(cfg, acc, "gpt-image-9");
    ok(!bad.ok, "模型 id 不对时自检失败");
    ok(bad.message.includes("生图模型") || bad.message.includes("HTTP 404"), "错误信息给出人话：" + bad.message.slice(0, 40));
    const sent = mock.hits.filter((h: any) => /\/images\/generations/.test(h.path)).pop();
    eq(JSON.parse(sent.body).model, "gpt-image-9", "请求体确实把模型 id 转发到上游");
    ok(JSON.parse(sent.body).prompt.length > 0, "请求体带 prompt");
    db.raw.close();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n[unit] 账号昵称（id_token）");
  {
    const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const jwt = b64({ alg: "none" }) + "." + b64({
      email: "momail@vip.qq.com",
      name: "小墨",
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-1", chatgpt_plan_type: "team" }
    }) + ".sig";
    const info = parseIdToken(jwt);
    eq(info.name, "小墨", "从 id_token 取昵称，不再把邮箱当账号名");
    eq(info.email, "momail@vip.qq.com", "邮箱照常保留（tooltip 里展示）");
    eq(info.accountId, "acct-1", "账号标识");
    eq(parseIdToken(null).name, null, "没有 id_token 时不报错");
  }

  console.log("\n[unit] 重置倒计时与本地时区");
  {
    const L = await import("@/labels.ts");
    const now = 1796100000;
    eq(L.resetText(now + 6 * 86400 + 9 * 3600, now), "6.4 天后", "倒计时按天显示");
    eq(L.resetText(now + 3600 * 3, now), "3 小时后", "倒计时按小时显示");
    eq(L.resetText(now + 600, now), "10 分钟后", "倒计时按分钟显示");
    eq(L.resetText(now - 10, now), "已到期", "过期显示已到期");
    ok(/^\d{2}-\d{2} \d{2}:\d{2}$/.test(L.fmtShort(now)), "本地时间格式 MM-DD HH:mm（浏览器时区）");
    const line = L.resetLine(now + 3600);
    ok(line.includes(L.tzName()), "重置行里带时区名，避免 UTC/本地歧义");
    ok(line.includes(L.resetText(now + 3600)), "重置行里带倒计时说法：" + line);
    ok(typeof L.tzName() === "string" && L.tzName().length > 2, "能取到当前时区名");
  }

  console.log("\n[unit] 操作列宽度自适应（空间够就平铺，不够才折叠）");
  {
    const { accountColumns } = await import("@/columns/accounts.ts");
    const noop = () => {};
    const h2 = {
      isBusy: () => false, onDetail: noop, onProbe: noop, onUsage: noop,
      onRevive: noop, onRemove: noop, probes: () => ({}), wide: () => false
    };
    const narrow = accountColumns(h2 as any);
    const opsNarrow = narrow.find((c: any) => c.key === "ops") as any;
    eq(opsNarrow.width, 210, "窄容器：操作列 210px（收进 ⋯）");
    const wideCols = accountColumns({ ...h2, wide: () => true } as any);
    const opsWide = wideCols.find((c: any) => c.key === "ops") as any;
    eq(opsWide.width, 360, "宽容器：操作列 360px（含「刷新令牌」，全部平铺）");
    ok(typeof opsWide.render === "function" && opsWide.render !== opsNarrow.render, "两种宽度渲染不同");
  }

  console.log("\n[unit] 顶部加载进度（请求计数）");
  {
    const g: any = globalThis;
    const oldStorage = g.localStorage;
    g.localStorage = { getItem: () => "t", setItem: () => {}, removeItem: () => {} };
    const net = await import("@/composables/useNetActivity.ts");
    const api = await import("@/api.ts");
    /* 传输层注入：不跑真加密，只测请求计数 */
    api.setTransport(async () => ({ ok: true }));
    const n = net.useNetActivity();
    eq(n.active.value, false, "空闲时进度条不显示");
    const p1 = api.call("overview");
    eq(n.pending.value, 1, "发一个请求 → 计数 1");
    ok(n.progress.value > 0, "进度条开始推进");
    const p2 = api.call("accounts");
    eq(n.label.value, "请求中 2", "并发请求计数合并显示");
    await Promise.all([p1, p2]);
    eq(n.pending.value, 0, "请求结束计数归零");
    eq(n.progress.value, 100, "结束时补满到 100%");
    await new Promise((r) => setTimeout(r, 420));
    eq(n.progress.value, 0, "稍后自动淡出复位");
    api.setTransport(null);
    g.localStorage = oldStorage;
  }

  console.log("\n[unit] 前端组合逻辑（探活弹窗状态机）");
  {
    /* 用桩 fetch 跑一遍 useProbe：确认 12 个模型只露 6 个、搜索有效、每个模型独立 loading */
    const g: any = globalThis;
    const oldStorage = g.localStorage;
    g.localStorage = { getItem: () => "t", setItem: () => {}, removeItem: () => {} };
    const modelsBody = {
      models: Array.from({ length: 12 }, (_, i) => ({
        slug: i === 0 ? "gpt-6.2-sol" : "gpt-6.2-" + i,
        displayName: "m" + i, contextWindow: 500000, maxContextWindow: 872000
      })),
      fetchedAt: 1796105000, source: "account"
    };
    const seen: string[] = [];
    const apiMod = await import("@/api.ts");
    apiMod.setTransport(async (payload: any) => {
      const body = payload.body ?? {};
      seen.push(payload.action + (body.model ? " [" + body.model + "]" : ""));
      if (payload.action === "models.refresh") return { ok: true, count: 12, message: "已更新", tookMs: 1234, models: modelsBody };
      if (payload.action === "account.probe") {
        return { accountId: 1, model: body.model, servedModel: body.model, ttftMs: 210, at: 1796105000, ok: true, latencyMs: 480, status: 200, degraded: false, message: "通过", challenge: "A:", expected: "49", got: "49" };
      }
      if (payload.action === "models") return modelsBody;
      return { ok: true };
    });
    const { useProbe } = await import("@/composables/useProbe.ts");
    const p = useProbe(() => {});
    await p.openFor({ id: 1, name: "a", status: "active", authMode: "oauth" } as any);
    eq(p.models.value.length, 12, "模型清单拉全（12 个）");
    eq(p.visible.value.length, 6, "默认只显示 6 个，先不看花眼");
    eq(p.hiddenCount.value, 6, "其余折叠");
    eq(p.selected.value, "gpt-6.2-sol", "自动选中该账号首选模型");
    p.keyword.value = "6.2-1";
    eq(p.filtered.value.length, 3, "搜索过滤生效");
    p.keyword.value = "";
    p.expanded.value = true;
    eq(p.visible.value.length, 12, "展开后全显示");
    const pending = p.test("gpt-6.2-3");
    ok(p.isProbing("gpt-6.2-3"), "被点的模型按钮有 loading");
    ok(!p.isProbing("gpt-6.2-4"), "其他模型按钮不被连带 loading");
    await pending;
    ok(!p.isProbing("gpt-6.2-3"), "结束后 loading 复位");
    eq(p.result.value?.ttftMs, 210, "结果里带首字耗时");
    ok(seen.includes("models.refresh"), "打开弹窗会刷新该账号模型");
    apiMod.setTransport(null);
    g.localStorage = oldStorage;
  }

  console.log("\n[unit] 按账号模型目录（没有全局默认模型）");
  {
    const dir = mkTmp("models-");
    const db2 = openDb2(dir);
    const svc = new ModelsService(db2, loadConfig({}), { debug() {}, info() {}, warn() {}, error() {} } as any);
    const bodyA = JSON.stringify({ models: [
      { slug: "gpt-5.1-codex", display_name: "GPT-5.1 Codex", context_window: 272000 },
      { slug: "gpt-5.1", display_name: "GPT-5.1", context_window: 400000 }
    ]});
    const bodyB = JSON.stringify({ models: [
      { slug: "gpt-6-astra", display_name: "GPT-6 Astra", context_window: 500000 }
    ]});
    saveAccountModels(db2, 1, bodyA, null);
    saveAccountModels(db2, 2, bodyB, null);
    eq(svc.slugsFor(1).length, 2, "账号 1 有 2 个模型");
    eq(svc.slugsFor(2).length, 1, "账号 2 有 1 个模型");
    eq(svc.preferredFor(2), "gpt-6-astra", "首选模型来自该账号自己的列表");
    eq(svc.preferredFor(1), "gpt-5.1-codex", "有 codex 字样时优先选它");
    ok(svc.slugs().includes("gpt-6-astra") && svc.slugs().includes("gpt-5.1"), "并集包含两个账号的模型");
    eq(svc.listForPanel(2).models[0].slug, "gpt-6-astra", "面板按账号查模型列表");
    {
      const pub = svc.publicList();
      const ids = pub.data.map((m: any) => m.id);
      ok(ids.includes("gpt-6-astra") && ids.includes("gpt-5.1-codex") && ids.includes("gpt-5.1"),
        "并集模型出现在 /v1/models（data[] 与 models[] 都在）");
      ok(pub.models.length === ids.length, "codex 形状与 OpenAI 形状数量一致");
    }
    eq(svc.limitFor("gpt-6-astra", 2), 475000, "按账号算上下文窗口（500k × 95%）");
    eq(svc.limitFor("gpt-6-astra", 1), 0, "账号 1 没有这个模型 → 0");
    eq(svc.guardContextFor("gpt-5.1-codex").window, 272000, "守卫拿到原始上下文窗口");
    eq(svc.guardContextFor("gpt-5.1-codex").usable, 258400, "可用窗口 = 窗口 × 95%");
    eq(svc.guardContextFor("gpt-5.1-codex").autoCompact, 244800, "自动压缩阈值缺省 = 窗口 × 90%");
    eq(svc.guardContextFor("gpt-6-astra", 2).autoCompact, 450000, "自动压缩阈值按账号窗口算");
    eq(svc.guardContextFor("gpt-6-astra", 1).window, 0, "账号没这个模型 → 守卫不启用");
    ok(!Object.prototype.hasOwnProperty.call(loadConfig({}), "defaultModel"), "配置里已经没有默认模型这一项");
    db2.raw.close();
  console.log("\n[unit] 日志统计（时长 / 首字 / 速度 / token 口径）");
  {
    const { fmtDuration, fmtServiceTier, fmtSpeed } = await import("@/format.ts");
    eq(fmtDuration(0), "—", "0 当成没测到");
    eq(fmtDuration(null), "—", "null 给破折号");
    eq(fmtDuration(820), "820ms", "不到 1 秒用毫秒");
    eq(fmtDuration(3240), "3.24s", "1~10 秒给两位小数");
    eq(fmtDuration(15006), "15.0s", "10 秒以上给一位小数");
    eq(fmtDuration(108693), "1m 49s", "六位数毫秒不再撑爆列宽");
    eq(fmtDuration(3600000), "1h 0m", "超过一小时用时分");

    /* 速度：分母是「总耗时 − 首字」，思考时间不算吐字 */
    eq(fmtSpeed(0, 1000, 200), "—", "没有输出就没有速度");
    eq(fmtSpeed(100, 5000, 1000), "25.0 tok/s", "100 token / 4 秒 = 25 tok/s");
    eq(fmtSpeed(100, 5000, 5000), "—", "首字等于总耗时（没有生成阶段）给破折号");

    /* 服务档位显示：priority 就是 Codex 的 Fast */
    eq(fmtServiceTier("priority"), "Fast (priority)", "priority 显示成 Fast");
    eq(fmtServiceTier("FLEX"), "Flex", "flex 显示 Flex");
    eq(fmtServiceTier(""), "-", "空档位给破折号");
    eq(fmtServiceTier("default"), "default", "其他档位原样显示");
    eq(fmtSpeed(2000, 21000, 1000), "100 tok/s", "大于 100 时不带小数");

    /* token 口径：三种协议的字段名都要认 */
    const { usageFromResponseBody } = await import("#server/audit/model-audit.ts");
    const resp = usageFromResponseBody({ usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 64 }, output_tokens: 300, output_tokens_details: { reasoning_tokens: 128 }, total_tokens: 1500 } });
    eq(resp.inputTokens, 1200, "Responses：input_tokens 直取（已含缓存）");
    eq(resp.cachedInputTokens, 1024, "Responses：cached_tokens 是子集");
    eq(resp.cacheWriteInputTokens, 64, "Responses：cache_write_tokens");
    eq(resp.reasoningTokens, 128, "Responses：reasoning_tokens");
    eq(resp.totalTokens, 1500, "Responses：total_tokens 直取");

    const chatStyle = usageFromResponseBody({ usage: { prompt_tokens: 800, prompt_tokens_details: { cached_tokens: 512 }, completion_tokens: 200, total_tokens: 1000 } });
    eq(chatStyle.inputTokens, 800, "Chat：prompt_tokens 当输入");
    eq(chatStyle.cachedInputTokens, 512, "Chat：prompt_tokens_details.cached_tokens");
    eq(chatStyle.outputTokens, 200, "Chat：completion_tokens 当输出");

    const anthropicStyle = usageFromResponseBody({ usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 50, output_tokens: 40 } });
    eq(anthropicStyle.inputTokens, 1050, "Anthropic 口径：输入 = 未缓存 + 缓存读 + 缓存写");
    eq(anthropicStyle.cachedInputTokens, 900, "Anthropic 口径：cache_read 当缓存命中");
    eq(anthropicStyle.cacheWriteInputTokens, 50, "Anthropic 口径：cache_creation 当缓存写入");
    eq(anthropicStyle.totalTokens, 1090, "没有 total 时自己加");
  }

    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n[unit] 用量解析（/wham/usage 真实结构）");
  {
    const raw = {
      user_id: "user-CpRmgyk2PaxPVWA4T4YOFHth",
      account_id: "738c5342-2e3e-487a-a59a-895865ce2d41",
      email: "momail@vip.qq.com",
      plan_type: "team",
      rate_limit: {
        allowed: true, limit_reached: false,
        primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_after_seconds: 18000, reset_at: 1796121505 },
        secondary_window: { used_percent: 0, limit_window_seconds: 604800, reset_after_seconds: 558359, reset_at: 1796661864 }
      },
      code_review_rate_limit: null, additional_rate_limits: null,
      model_usage: { "gpt-6-astra": { available: true, available_at: null, credits_would_enable: false } },
      credits: { has_credits: false, unlimited: false, overage_limit_reached: false, balance: null },
      spend_control: { reached: false, individual_limit: null },
      rate_limit_reached_type: null, promo: null,
      rate_limit_reset_credits: { available_count: 0, applicable_available_count: 0 }
    };
    const u = parseUsageSnapshot(raw, 1796100000);
    eq(u.planType, "team", "解析套餐类型");
    eq(u.email, "momail@vip.qq.com", "解析邮箱");
    eq(u.primary.windowSec, 18000, "主窗口 5 小时（秒）");
    eq(u.secondary.windowMin, 10080, "次窗口 7 天（分钟）");
    eq(u.primary.usedPercent, 0, "主窗口已用百分比");
    eq(u.primary.resetAt, 1796121505, "主窗口重置时间戳");
    eq(u.allowed, true, "解析 allowed");
    eq(u.limitReached, false, "解析 limit_reached");
    eq(u.credits.balance, null, "balance 为 null 时保持 null（不能变成 NaN）");
    eq(u.credits.hasCredits, false, "解析 has_credits");
    eq(u.spendControl.reached, false, "解析消费控制");
    eq(u.resetCredits.availableCount, 0, "解析限流重置券");
    eq(u.models.length, 1, "解析模型可用性");
    eq(u.models[0].name, "gpt-6-astra", "模型名");
    eq(u.models[0].available, true, "模型可用");
    ok(JSON.stringify(u).includes('"balance":null'), "序列化后 balance 仍是 null 而不是 undefined");
  }

  console.log("\n[unit] 模型实锤");
  eq(normalizeModelName("gpt-5.1-codex-latest"), "gpt-5.1-codex", "去掉 -latest");
  eq(normalizeModelName("gpt-5.1-codex-2026-11-01"), "gpt-5.1-codex", "去掉日期后缀");
  eq(modelVerdict("gpt-5.1-codex", "gpt-5.1-codex"), "match", "同名 → match");
  eq(modelVerdict("gpt-5.1-codex", "gpt-5.1-codex-latest"), "variant", "别名 → variant");
  eq(modelVerdict("gpt-5.1-codex", "gpt-4o-mini"), "mismatch", "降级 → mismatch");
  eq(modelVerdict("gpt-5.1-codex", ""), "unknown", "空自报 → unknown");

  const audit = new ModelAudit();
  audit.observe({ type: "response.created", response: { model: "gpt-5.1-codex" } }, "response.created");
  audit.observe({ type: "response.completed", response: { model: "gpt-4o-mini" } }, "response.completed");
  eq(audit.model(), "gpt-4o-mini", "终态声明优先");
  ok(audit.hasConflict(), "声明不一致 → conflict");

  eq(usageFromResponseBody({ usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 1 }, total_tokens: 13 } }),
    { inputTokens: 10, cachedInputTokens: 4, cacheWriteInputTokens: 2, outputTokens: 3, reasoningTokens: 1, totalTokens: 13 }, "六维 usage");

  console.log("[unit] 引擎指纹");
  const signals = [{ type: "header_prefix" as const, match: ["x-codex-"], required: true }];
  eq(evaluateEngine({ "x-codex-window-id": "w1" }, null, signals), "engine_ok", "带 x-codex-* → ok");
  eq(evaluateEngine({ "content-type": "text/event-stream" }, null, signals), "engine_missing", "缺 x-codex-* → missing");
  eq(evaluateEngine({}, null, [{ type: "body_path" as const, match: ["a.b"], required: false }]), "not_evaluated", "无 required → 不评估");

  console.log("[unit] 错误分类");
  const rl = classifyFailure(429, JSON.stringify({ error: { type: "usage_limit_reached", code: "usage_limit_reached", resets_at: 1, limit_window_minutes: 300 } }), {});
  eq(rl.kind, "usage_limit", "429 usage_limit_reached → usage_limit");
  ok(shouldFailover("rate_limit"), "rate_limit 可换号");
  ok(!shouldFailover("context"), "context 不换号");
  eq(cooldownSeconds("cloudflare"), 1800, "CF 冷却 30 分钟");
  const now = 1000;
  eq(sealUntil(now + 100, null, now), now + 100, "封印到上游重置时刻");
  eq(sealUntil(now + 999999, null, now), now + 6 * 3600, "封印封顶 6 小时");
  eq(classifyFailure(400, JSON.stringify({ error: { code: "context_length_exceeded", message: "x" } }), {}).kind, "context", "400 context → context");
  eq(classifyFailure(403, "Access blocked by Cloudflare", {}).kind, "cloudflare", "CF 403 → cloudflare");

  console.log("[unit] 自用模式与账号查重");
  {
    const { loadConfig } = await import("#server/config.ts");
    const { hintFor, detailFor } = await import("#server/selfuse.ts");

    const off = loadConfig({ SELF_USE_MODE: "off" });
    const on = loadConfig({ SELF_USE_MODE: "on" });
    eq(off.selfUseMode, false, "默认不开自用模式（不泄露内部指引）");
    eq(hintFor(off, "把 streamPolicy 改成 aggregate"), "", "自用关闭时 hint 为空");
    ok(hintFor(on, "把 streamPolicy 改成 aggregate").includes("streamPolicy"), "自用开启时才带内部提示");
    eq(detailFor(off, "去面板改 streamPolicy", "服务暂不可用"), "服务暂不可用", "对外只给通用错误");
    eq(detailFor(on, "去面板改 streamPolicy", "服务暂不可用"), "去面板改 streamPolicy", "自用时给详细指引");

    /* 账号查重：同工作区（account_id 相同）但不同用户必须算两个账号 */
    const { openDb } = await import("#server/store/db.ts");
    const { createAccount, findSameOauthAccount } = await import("#server/store/accounts.ts");
    const fs2 = await import("node:fs");
    const path2 = await import("node:path");
    const dir = path2.join(TMPBASE, "dedupe-" + Date.now());
    fs2.mkdirSync(dir, { recursive: true });
    const db = openDb(dir);
    const a1 = createAccount(db, { name: "甲", email: "a@x.com", accountId: "acct_shared", userId: "user_a", authMode: "oauth", accessToken: "t1", refreshToken: "r1" });
    const dup = findSameOauthAccount(db, { accountId: "acct_shared", userId: "user_a", email: "a@x.com" });
    eq(dup?.id, a1.id, "同一个人再次登录 → 命中已有账号（更新令牌，不新建）");
    const other = findSameOauthAccount(db, { accountId: "acct_shared", userId: "user_b", email: "b@x.com" });
    eq(other, null, "同工作区的另一个用户 → 不算重复（这就是第二个账号加不进去的根因）");
    const a2 = createAccount(db, { name: "乙", email: "b@x.com", accountId: "acct_shared", userId: "user_b", authMode: "oauth", accessToken: "t2", refreshToken: "r2" });
    ok(a2.id !== a1.id, "两个账号真的都在库里（id 不同）");
  console.log("\n[unit] 请求日志去重（一个 req_id 只留一行）");
  {
    const fs4 = await import("node:fs");
    const path4 = await import("node:path");
    const { openDb } = await import("#server/store/db.ts");
    const { insertRequestLog, queryRequestLogs, hasLogFor } = await import("#server/store/logs.ts");
    const dir = path4.join(TMPBASE, "logdedupe-" + Date.now());
    fs4.mkdirSync(dir, { recursive: true });
    const db = openDb(dir);

    insertRequestLog(db, { reqId: "req_x", ts: 1000, protocol: "responses", model: "a", status: 200, outcome: "ok", errorCode: "unlogged" });
    ok(hasLogFor(db, "req_x"), "兜底占位日志写进去了");
    insertRequestLog(db, { reqId: "req_x", ts: 1001, protocol: "responses", model: "gpt-5.1-codex", status: 200, outcome: "ok", latencyMs: 42 });
    const rows = queryRequestLogs(db, { limit: 10 });
    eq(rows.length, 1, "同一个 req_id 只留一行（后写的覆盖占位）");
    eq(rows[0].model, "gpt-5.1-codex", "留下的是路由写的完整日志，不是占位");
    eq(rows[0].latencyMs, 42, "耗时等字段是真实值");
    db.raw.close();
  }

    db.raw.close();
  }

  console.log("\n[unit] 超时兜底（读请求体 / 读上游响应体不会挂死）与冷却单位");
  {
    const { EventEmitter } = await import("node:events");
    const { readRaw, classifyClientBodyError } = await import("#server/http/body.ts");
    const { readDecoded } = await import("#server/upstream/decode.ts");

    /* 客户端发一半不发：readRaw 必须超时报错，而不是永远等 */
    /* readRaw/readDecoded 的定时器都 unref 了（生产环境别拖着进程不退出）；
       单测里 setTimeout 的 Promise 本身不占事件循环，必须自己保活，否则进程会"干净地"提前退出 */
    const keepAlive = setInterval(() => { /* keep event loop alive for unref'd timers */ }, 50);
    const fakeReq: any = new EventEmitter();
    fakeReq.destroy = () => { /* nothing */ };
    const t0 = Date.now();
    const bodyErr = await readRaw(fakeReq, 1024, 150).then(() => null, (e: any) => e);
    ok(!!bodyErr && bodyErr.code === "body_timeout", "读客户端请求体超时会报 body_timeout");
    ok(Date.now() - t0 < 3000, "而且是在超时窗口内返回的，不会挂死");

    /* 客户端中途断开：要能区分出来，v1 兜底据此记 499 client_error，而不是 502 handler_error */
    const abortReq: any = new EventEmitter();
    abortReq.destroy = () => { /* nothing */ };
    const abortP = readRaw(abortReq, 1024, 5000).then(() => null, (e: any) => e);
    abortReq.emit("aborted");
    const abortErr = await abortP;
    ok(!!abortErr && abortErr.code === "client_aborted", "客户端断开报 client_aborted（不再只是一句无码的 client aborted）");
    eq(classifyClientBodyError(abortErr)?.status, 499, "client aborted 归为客户端的 499，不记网关 502");
    eq(classifyClientBodyError(abortErr)?.errorCode, "client_aborted", "错误码 client_aborted");
    eq(classifyClientBodyError(bodyErr)?.status, 408, "body_timeout 归为 408 客户端错误");
    eq(classifyClientBodyError(new Error("request body too large"))?.errorCode, "body_too_large", "请求体超限归为 413 body_too_large");
    eq(classifyClientBodyError(new Error("boom")), null, "真正的内部异常仍走 handler_error，不误分类");

    /* 上游发完不关连接（keep-alive）：readDecoded 必须空闲超时 */
    const stream: any = new EventEmitter();
    stream.destroy = () => { /* nothing */ };
    const idleErr = await readDecoded(stream, {}, 1024 * 1024, 150).then(() => null, (e: any) => e);
    ok(!!idleErr && idleErr.code === "upstream_idle_timeout", "读上游响应体空闲超时会报 upstream_idle_timeout");

    /* 流已被别处读空/销毁（end 永远不来）：close 也必须收尾，不能永远 pending */
    const closed: any = new EventEmitter();
    closed.destroy = () => { /* nothing */ };
    const closedP = readDecoded(closed, {}, 1024, 5000).then(() => null, (e: any) => e);
    closed.emit("close");
    const closeErr = await closedP;
    ok(!!closeErr && /closed before end/.test(String(closeErr?.message ?? "")), "上游提前关闭 → readDecoded 立刻 reject（不再二次 await 同一个读空的流）");

    /* 正常结束要能读到数据 */
    const okStream: any = new EventEmitter();
    okStream.destroy = () => { /* nothing */ };
    const got = readDecoded(okStream, {}, 1024, 5000);
    okStream.emit("data", Buffer.from("hello"));
    okStream.emit("end");
    eq((await got).toString("utf8"), "hello", "正常流能完整读出");

    /* scheduler.report 的 cooldown 单位是"相对秒数"：以前调用方传 nowSec()+secs，这里再加一次 nowSec() → 2083 年 */
    const { openDb: openSdb } = await import("#server/store/db.ts");
    const { createAccount: mkAcc, getAccount: readAcc } = await import("#server/store/accounts.ts");
    const { Scheduler } = await import("#server/pool/scheduler.ts");
    const { loadConfig: loadCfg } = await import("#server/config.ts");
    const sdir = mkTmp("sched-");
    const sdb = openSdb(sdir);
    const sAcc = mkAcc(sdb, { name: "冷却单位", authMode: "api_key", apiKey: "sk-up" });
    const sch = new Scheduler(sdb, loadCfg({}));
    const now0 = Math.floor(Date.now() / 1000);
    sch.report(sAcc.id, "cooldown", 60, "test cooldown");
    const cd = readAcc(sdb, sAcc.id)!.cooldownUntil;
    ok(cd >= now0 + 55 && cd <= now0 + 65, "report(cooldown, 60) 的截止时间是 now+60，不是 now+epoch（实际 " + cd + "，now=" + now0 + "）");
    ok(cd < 2000000000, "冷却截止时间没有跑到 2083 年");
    sdb.raw.close();
    fs.rmSync(sdir, { recursive: true, force: true });
    clearInterval(keepAlive);
  }

  console.log("\n[unit] HTTP/2 响应头前超时不能崩进程（PassThrough 未处理 error 回归）");
  {
    const http2 = await import("node:http2");
    const net = await import("node:net");
    const { callUpstreamH2, H2SetupError, closeH2Sessions } = await import("#server/upstream/h2.ts");
    const { readDecoded } = await import("#server/upstream/decode.ts");
    const makeH2 = async (mode: "ok" | "hang") => {
      const srv = http2.createServer();
      srv.on("sessionError", () => { /* 测试收尾可能带 GOAWAY 关会话，别让测试进程崩 */ });
      srv.on("error", () => { /* ignore */ });
      srv.on("stream", (stream) => {
        /* 测试收尾关闭会话时，挂起的服务端流会收到 ERR_HTTP2_SESSION_ERROR；挂监听防止把测试进程崩掉 */
        stream.on("error", () => { /* ignore */ });
        if (mode === "hang") return; /* 永远不回响应头：模拟上游卡死 */
        stream.respond({ ":status": 200, "content-type": "text/plain" });
        stream.end("h2-ok");
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      return { srv, port: (srv.address() as any).port };
    };
    /*
     * 两个独立 origin：/ok 的正常会话 与 /hang 超时后的会话互不影响。
     * 同一个 session 上先超时取消再复用，在 Linux/Node 24 上会偶发 Protocol error。
     */
    const okSrv = await makeH2("ok");
    const hangSrv = await makeH2("hang");
    /* 极简 HTTP CONNECT 代理：proxyTls="terminated" 走明文 h2c，不依赖 TLS 证书 */
    const proxy = net.createServer((client) => {
      let buf = Buffer.alloc(0);
      const onData = (c: Buffer) => {
        buf = Buffer.concat([buf, c]);
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) return;
        client.removeListener("data", onData);
        const target = String(buf.subarray(0, idx).toString("latin1").split("\r\n")[0]).split(" ")[1] ?? "";
        const cut = target.lastIndexOf(":");
        const host = target.slice(0, cut), port = Number(target.slice(cut + 1));
        const up = net.connect(port, host, () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          const rest = buf.subarray(idx + 4);
          if (rest.length) up.write(rest);
          up.pipe(client); client.pipe(up);
        });
        up.on("error", () => client.destroy());
      };
      client.on("data", onData);
      client.on("error", () => { /* ignore */ });
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const pport = (proxy.address() as any).port;
    const cfg: any = { transportAlpn: "h2,http/1.1", upstreamProxy: "http://127.0.0.1:" + pport, proxyTls: "terminated", upstreamTimeoutMs: 200 };
    /* 先测正常路径（独立 origin），超时用例不污染它 */
    let call: any = null, okErr: any = null;
    try { call = await callUpstreamH2(cfg, "http://127.0.0.1:" + okSrv.port + "/ok", { headers: {} }); } catch (e) { okErr = e; }
    ok(!okErr, "正常 h2 请求不报错" + (okErr ? "：" + okErr.message : ""));
    if (call) {
      eq(call.status, 200, "正常 h2 请求仍可用");
      const h2body = await readDecoded(call.stream, call.headers, 1024, 2000).catch((e: any) => e);
      ok(Buffer.isBuffer(h2body) && h2body.toString("utf8") === "h2-ok", "正常 h2 响应体能读完整" + (Buffer.isBuffer(h2body) ? "" : "：" + h2body?.message));
    }
    const timeoutErr = await callUpstreamH2(cfg, "http://127.0.0.1:" + hangSrv.port + "/hang", { headers: {} }).then(() => null, (e: any) => e);
    ok(!!timeoutErr, "响应头前超时必须 reject");
    ok(timeoutErr instanceof H2SetupError, "超时是 H2SetupError，上层可回落 HTTP/1.1 重试（旧实现会 uncaughtException 崩进程）");
    closeH2Sessions();
    const closeSrv = (srv: any) => Promise.race([
      new Promise<void>((r) => srv.close(() => r())),
      new Promise<void>((r) => { const t = setTimeout(r, 1500); (t as any).unref?.(); })
    ]);
    await closeSrv(okSrv.srv);
    await closeSrv(hangSrv.srv);
    await closeSrv(proxy);
  }

  console.log("[unit] 上游错误信息拆壳");
  {
    const { classifyFailure } = await import("#server/pool/exhaustion.ts");

    const f1 = classifyFailure(400, JSON.stringify({ detail: "Unsupported parameter: temperature" }), {});
    eq(f1.kind, "client", "400 + detail → client");
    eq(f1.message, "Unsupported parameter: temperature", "FastAPI 的 detail 直接当人话");
    ok(!f1.message.includes("{"), "不再把 JSON 外壳甩给用户");

    const f2 = classifyFailure(400, JSON.stringify({ error: { message: JSON.stringify({ detail: "Stream must be set to true" }) } }), {});
    eq(f2.message, "Stream must be set to true", "JSON 套 JSON 也能拆开");

    const f3 = classifyFailure(429, JSON.stringify({ error: { type: "usage_limit_reached", message: "usage limit reached", resets_at: 123 } }), {});
    eq(f3.kind, "usage_limit", "429 的常规形状不受影响");
    eq(f3.resetsAt, 123, "resets_at 仍然解析");

    const f4 = classifyFailure(400, "not json at all", {});
    eq(f4.message, "not json at all", "非 JSON 原样截断返回");
  }

  console.log("[unit] 转译与 reasoning");
  const rs = chatToResponses({
    model: "gpt-5.1-codex",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "f", arguments: "{\"a\":1}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "42" }
    ],
    tools: [{ type: "function", function: { name: "f", description: "d", parameters: { type: "object" } } }],
    tool_choice: { type: "function", function: { name: "f" } },
    max_tokens: 128,
    reasoning_effort: "medium"
  }, { defaultModel: "x" });
  eq(rs.model, "gpt-5.1-codex", "model 透传");
  eq(rs.input.length, 4, "messages → 4 个 input item");
  eq(rs.input[3].type, "function_call_output", "tool 消息 → function_call_output");
  eq(rs.tools[0].name, "f", "tools 摊平");
  eq(rs.tool_choice, { type: "function", name: "f" }, "tool_choice 映射");
  eq(rs.max_output_tokens, 128, "max_tokens → max_output_tokens");
  eq(rs.reasoning, { effort: "medium" }, "reasoning_effort 映射");
  eq(rs.store, false, "store 恒 false");
  ok(typeof rs.prompt_cache_key === "string" && rs.prompt_cache_key.startsWith("cgw_"), "派生 prompt_cache_key");
  const rsFastTier = chatToResponses({ model: "gpt-5.1-codex", messages: [], service_tier: "fast" }, { defaultModel: "x" });
  eq(rsFastTier.service_tier, "priority", "chat service_tier=fast → priority");
  const rsFlexTier = chatToResponses({ model: "gpt-5.1-codex", messages: [], service_tier: "FLEX" }, { defaultModel: "x" });
  eq(rsFlexTier.service_tier, "flex", "chat service_tier=flex 直通（大小写不敏感）");
  const rsAutoTier = chatToResponses({ model: "gpt-5.1-codex", messages: [], service_tier: "auto" }, { defaultModel: "x" });
  ok(!("service_tier" in rsAutoTier), "chat service_tier=auto/default 不发给上游");

  const body = { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "x" }] }, { type: "reasoning", encrypted_content: "abc" }, { type: "function_call", call_id: "c", name: "f", arguments: "{}" }] };
  ok(hasReasoningItems(body), "识别 reasoning 项");
  eq(stripReasoningItems(body).removed, 1, "剔除 1 个 reasoning 项");
  eq(body.input.length, 2, "工具项保留");
  ok(estimateInputTokens({ input: [{ type: "message", content: [{ type: "input_text", text: "hello world" }] }] }) > 0, "token 估算 > 0");

  /* 上下文守卫的 token 估算：对齐 codex，不把 base64 图片/密文当文本 */
  {
    const png = (w: number, h: number, extra = 0): string => {
      const buf = Buffer.alloc(33 + extra);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
      buf.writeUInt32BE(13, 8);
      buf.write("IHDR", 12, "ascii");
      buf.writeUInt32BE(w, 16);
      buf.writeUInt32BE(h, 20);
      for (let i = 33; i < buf.length; i++) buf[i] = i & 0xff;
      return "data:image/png;base64," + buf.toString("base64");
    };
    const big = png(1920, 1080, 300_000);
    ok(big.length > 400_000, "构造的截图 base64 超过 40 万字符");
    const imgBody = {
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "看下截图" }] },
        {
          type: "custom_tool_call_output", call_id: "call_1", output: [
            { type: "input_text", text: "captured 3 screenshots" },
            { type: "input_image", image_url: png(1920, 1080, 300_000), detail: "original" },
            { type: "input_image", image_url: png(2560, 720, 300_000), detail: "original" },
            { type: "input_image", image_url: png(1920, 720, 300_000), detail: "original" }
          ]
        }
      ]
    };
    /* 文本 3 + 6 + call_id 2；图片 patch：60×34=2040、80×23=1840、60×23=1380 */
    eq(estimateInputTokens(imgBody), 3 + 6 + 2 + 2040 + 1840 + 1380, "截图按 32px patch 估算（不数 base64）");
    ok(estimateInputTokens(imgBody) < 7000, "三张 1080p 截图估算 < 7k tokens（旧实现约 30 万）");
    eq(estimateInputTokens({ input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: big }] }] }), 1844, "非 original 图片按 1,844 tokens 计");
    eq(estimateInputTokens({ input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: big, detail: "original" }] }] }), 2040, "original 图片按宽高 patch 数计");
    eq(estimateInputTokens({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "你好世界" }] }] }), 3, "文本按 UTF-8 字节 / 4（4 个汉字 12 字节 → 3）");
    eq(estimateInputTokens({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "x".repeat(950_000) }] }] }), 237500, "长文本仍按字节 / 4（950k 字符 → 237,500）");
    eq(estimateInputTokens({ input: [{ type: "reasoning", encrypted_content: "A".repeat(10000) }] }), 1713, "reasoning 密文按 len×3/4−650 再 /4");
    eq(estimateInputTokens({ input: [{ type: "compaction", encrypted_content: "A".repeat(1200) }] }), 100, "compaction 密文按 len/3 再 /4");
    ok(estimateInputTokens({ input: [{ type: "input_audio", audio_url: "data:audio/mpeg;base64," + "A".repeat(400000) }] }) <= 12000, "音频不按 base64 计（按最长 20 分钟预留）");
    eq(estimateInputTokens({ input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "https://example.com/a.png", detail: "original" }] }] }), 1844, "非 base64 图片退回 1,844");
  }

  console.log("[unit] Fast 档位（service_tier=priority）与 -fast 虚拟模型");
  {
    const fast = await import("#server/fast.ts");
    const rawFast = { slug: "m1", service_tiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }] };
    ok(fast.supportsFastTier(rawFast), "service_tiers 含 priority → 支持 Fast");
    ok(fast.supportsFastTier({ additional_speed_tiers: ["fast"] }), "additional_speed_tiers 含 fast → 支持 Fast");
    ok(!fast.supportsFastTier({ service_tiers: [], additional_speed_tiers: [] }), "没有档位 → 不支持 Fast");
    const entries = [
      { slug: "m1", raw: rawFast },
      { slug: "m2", raw: {} },
      { slug: "m3-fast", raw: { service_tiers: [{ id: "priority", name: "Fast" }] } }
    ];
    eq(fast.resolveFastAlias("m1-fast", entries)?.base.slug, "m1", "m1-fast 解析回 m1");
    eq(fast.resolveFastAlias("m2-fast", entries), null, "基础模型不支持 Fast → 不解析");
    eq(fast.resolveFastAlias("m3-fast", entries), null, "真实存在的 -fast 模型不被当成别名");
    eq(fast.fastAliasOf("gpt-6.3-astra-fast"), "gpt-6.3-astra", "fastAliasOf 取基础名");
    eq(fast.fastAliasOf("gpt-6.3-astra"), null, "非 -fast 后缀返回 null");
    const alias = fast.fastAliasEntry({ slug: "m1", displayName: "M1", contextWindow: 1, maxContextWindow: 1, autoCompactTokenLimit: 1, raw: { ...rawFast, base_instructions: "keep" } });
    eq(alias.slug, "m1-fast", "别名 slug");
    eq(alias.displayName, "M1 (Fast)", "别名显示名带 (Fast)");
    eq(alias.raw.service_tiers.length, 0, "别名不挂 Fast 档位（避免嵌套开关）");
    eq(alias.raw.base_instructions, "keep", "别名保留基础说明（客户端目录需要）");
    eq(rawFast.service_tiers.length, 1, "不修改原始模型条目");
    const ordered = fast.withPriorityTier({ model: "m1", stream: true, input: [{ type: "message" }] });
    eq(Object.keys(ordered).join(","), "model,stream,service_tier,input", "service_tier=priority 插在 stream 之后（codex 规范顺序）");
    eq(ordered.service_tier, "priority", "强制 priority");
    eq(fast.canonicalServiceTier("fast"), "priority", "fast → priority");
    eq(fast.canonicalServiceTier("priority"), "priority", "priority 保持");
    eq(fast.canonicalServiceTier("flex"), "flex", "flex 保持");
    eq(fast.canonicalServiceTier("auto"), null, "auto 不发给上游");
    eq(fast.canonicalServiceTier(undefined), null, "缺省不发给上游");

    const fdir = mkTmp("fast-");
    const fdb = openDb2(fdir);
    const flog = { debug() {}, info() {}, warn() {}, error() {} } as any;
    const fsvc = new ModelsService(fdb, loadConfig({}), flog);
    saveAccountModels(fdb, 1, JSON.stringify({ models: [
      { slug: "gpt-a", display_name: "GPT A", context_window: 100000, service_tiers: [{ id: "priority", name: "Fast" }], additional_speed_tiers: ["fast"] },
      { slug: "gpt-b", display_name: "GPT B", context_window: 100000 },
      { slug: "gpt-c-fast", display_name: "Real Fast", context_window: 100000 }
    ] }), null);
    const pub = fsvc.publicList();
    eq(pub.models.length, 4, "codex 目录：3 个真实 + 1 个 -fast 别名");
    eq(pub.data.length, 4, "OpenAI 目录：同样 3 + 1");
    ok(pub.models.some((m: any) => m.slug === "gpt-a-fast" && m.display_name === "GPT A (Fast)"), "生成 gpt-a-fast 别名");
    ok(!pub.models.some((m: any) => m.slug === "gpt-b-fast"), "不支持 Fast 的模型不生成别名");
    ok(pub.models.some((m: any) => m.slug === "gpt-c-fast" && m.display_name === "Real Fast"), "真实 -fast 模型原样保留");
    eq(fsvc.fastBaseFor("gpt-a-fast"), "gpt-a", "fastBaseFor 解析回真实模型");
    eq(fsvc.fastBaseFor("gpt-b-fast"), null, "不支持 Fast → null");
    eq(fsvc.fastBaseFor("gpt-c-fast"), null, "真实 -fast 模型不解析");
    eq(fsvc.fastBaseFor("gpt-a"), null, "普通模型不是别名");
    const aliasDisabled = new ModelsService(fdb, loadConfig({ MODEL_DISABLED: "gpt-a-fast" }), flog);
    ok(!aliasDisabled.publicList().models.some((m: any) => m.slug === "gpt-a-fast"), "MODEL_DISABLED 可单独隐藏别名");
    ok(aliasDisabled.publicList().models.some((m: any) => m.slug === "gpt-a"), "隐藏别名不影响真实模型");
    const baseDisabled = new ModelsService(fdb, loadConfig({ MODEL_DISABLED: "gpt-a" }), flog);
    ok(!baseDisabled.publicList().models.some((m: any) => m.slug === "gpt-a-fast"), "隐藏基础模型同时隐藏别名");
    eq(baseDisabled.fastBaseFor("gpt-a-fast"), "gpt-a", "隐藏基础模型的别名仍返回基础名（路由据此回 404）");
    fdb.raw.close();
    fs.rmSync(fdir, { recursive: true, force: true });
  }

  console.log("[unit] 指纹对齐（rustls / codex 0.172.0）");
  const def = loadConfig({});
  eq(def.fingerprintUaVersion, CODEX_CLI_VERSION, "UA 版本对齐 npm @openai/codex 最新版");
  ok(CODEX_CLI_VERSION === "0.172.0", "版本常量是 0.172.0");
  eq(def.transportAlpn, RUSTLS_ALPN, "ALPN 默认 h2,http/1.1（reqwest 默认）");
  eq(def.tlsEcdhCurve, RUSTLS_ECDH_GROUPS, "ECDH 组顺序对齐 rustls");
  eq(def.tlsSigalgs, RUSTLS_SIGALGS, "签名算法顺序对齐 rustls");
  eq(def.tlsCiphers, RUSTLS_CIPHERS, "套件表对齐 rustls 顺序");
  const suiteList = def.tlsCiphers.split(":");
  ok(suiteList[0] === "TLS_AES_256_GCM_SHA384", "TLS1.3 首选 AES256-GCM");
  ok(suiteList[3] === "ECDHE-ECDSA-AES256-GCM-SHA384", "TLS1.2 段先 ECDSA");
  ok(!suiteList.some((s) => /CBC|SHA1|3DES|RC4/.test(s)), "不含 CBC/SHA1/3DS/RC4 老套件");
  ok(def.tlsEcdhCurve.startsWith("X25519MLKEM768"), "混合后量子组排第一（与 rustls 默认一致）");
  ok(CODEX_ACCEPT_ENCODING === "gzip, zstd", "accept-encoding 只有 gzip,zstd（reqwest 只开了这两个 feature）");

  console.log("[unit] OAuth 授权流程（对齐 codex build_authorize_url）");
  const authUrl = buildAuthorizeUrl(loadConfig({}), { challenge: "CH" }, "ST", "http://127.0.0.1:1455/auth/callback");
  const au = new URL(authUrl);
  eq(au.searchParams.get("response_type"), "code", "OAuth response_type=code");
  ok(au.searchParams.get("client_id") === "app_EMoamEEZ73f0CkXaXp7hrann", "OAuth client_id 是官方 Codex CLI");
  ok((au.searchParams.get("scope") ?? "").includes("offline_access"), "OAuth 带 scope（缺了会 invalid_grant）");
  ok((au.searchParams.get("scope") ?? "").includes("openid"), "OAuth scope 含 openid");
  eq(au.searchParams.get("code_challenge_method"), "S256", "OAuth 用 PKCE S256");
  eq(au.searchParams.get("redirect_uri"), "http://127.0.0.1:1455/auth/callback", "OAuth redirect_uri 与官方一致");
  eq(au.searchParams.get("codex_cli_simplified_flow"), "true", "OAuth 带 codex_cli_simplified_flow");
  eq(au.searchParams.get("originator"), "codex_cli_rs", "OAuth 带 originator");
  ok(/地区|Country/.test(friendlyOAuthError(new Error("403 Country, region, or territory not supported"))), "地区封锁有人话提示");

  console.log("[unit] config.yaml 与热更新边界");
  {
    const dir = mkTmp("cfg-");
    const file = path.join(dir, "config.yaml");
    const created = ensureConfigFile(file, loadConfig({}));
    ok(created, "首次启动会生成 config.yaml");
    ok(!ensureConfigFile(file, loadConfig({})), "已有 config.yaml 不会覆盖");
    const loaded = loadConfigFile(file);
    ok(loaded.exists && !loaded.error, "生成的 config.yaml 能被 YAML 解析");
    ok(!!loaded.env.UPSTREAM_PROXY || loaded.values.upstreamProxy === "", "hot 段可映射到内部配置");
    const cfgFromFile = loadConfig({ ...loaded.env, UPSTREAM_PROXY: "http://127.0.0.1:10808", PORT: "9999" });
    eq(cfgFromFile.port, 9999, "环境变量优先于文件（restart 项）");
    ok(writeHotValueToFile(file, "upstreamProxy", "socks5h://127.0.0.1:1080"), "热更新能回写 config.yaml");
    ok(fs.readFileSync(file, "utf8").includes('upstreamProxy: "socks5h://127.0.0.1:1080"'), "回写内容正确");
    ok(isHotKey("upstreamProxy") && !isHotKey("transportAlpn"), "upstreamProxy 可热改、transportAlpn 需要重启");
    const overlap = (HOT_KEYS as readonly string[]).filter((k) => (RESTART_KEYS as readonly string[]).includes(k));
    eq(overlap.length, 0, "hot 与 restart 两类键不重叠");

    /* H3：默认只监听回环，不再一启动就暴露到所有网卡 */
    eq(loadConfig({}).host, "127.0.0.1", "默认 HOST=127.0.0.1（显式 HOST=0.0.0.0 才对外）");
    eq(loadConfig({ HOST: "0.0.0.0" }).host, "0.0.0.0", "显式 HOST 仍然生效");
    /* L1：带换行的值不能把配置行注入成新键（JSON 序列化后只是字符串里的 \n） */
    ok(writeHotValueToFile(file, "updateRepo", "evil/repo\n  adminToken: hacked"), "可疑值能安全回写");
    const afterInject = loadConfigFile(file);
    ok(!afterInject.error && afterInject.values.adminToken === "", "换行注入不会多出 adminToken 键");
    eq(afterInject.values.updateRepo, "evil/repo\n  adminToken: hacked", "值原样保留为字符串");
    /* M4：日志脱敏 */
    const { redact } = await import("#server/utils.ts");
    ok(!redact("出口 http://user:pass@127.0.0.1:1080").includes("pass"), "代理 userinfo 被脱敏");
    ok(redact("sk-cgw-ABCDEFGHIJKLMNOP").startsWith("sk-cgw-ABCD…"), "网关 Key 只留前缀");
    ok(!redact("Bearer cgk_abcdefghijklmnop").includes("abcdefghijklmnop"), "Bearer 令牌被脱敏");
    eq(redact("http://127.0.0.1:10808"), "http://127.0.0.1:10808", "普通地址不受影响");
    /* 死代理必须失败：这里锁死"配了代理却偷偷直连"这个回归 */
    let leaked = false;
    try {
      await requestBuffer("https://auth.openai.com/cdn-cgi/trace", {
        cfg: loadConfig({ UPSTREAM_PROXY: "http://127.0.0.1:9", UPSTREAM_ALPN: "http/1.1" }), timeoutMs: 3000
      });
      leaked = true;
    } catch { leaked = false; }
    ok(!leaked, "死代理会真的失败（不会静默直连）");
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("[unit] 请求规范化（防被识别为反代）");
  const dirty: HeaderPair[] = [
    { name: "authorization", value: "Bearer sk-cgw-x" },
    { name: "content-type", value: "application/json" },
    { name: "x-stainless-lang", value: "js" },
    { name: "x-stainless-os", value: "Windows" },
    { name: "accept-language", value: "zh-CN" },
    { name: "referer", value: "http://127.0.0.1:8787/" },
    { name: "sec-fetch-mode", value: "cors" },
    { name: "session-id", value: "s1" },
    { name: "x-codex-window-id", value: "w1" }
  ];
  const canon = normalizeHeaders(dirty, "canonical");
  ok(!canon.pairs.some((p) => p.name.toLowerCase() === "x-stainless-lang"), "canonical 剥掉 x-stainless-*");
  ok(!canon.pairs.some((p) => p.name.toLowerCase() === "accept-language"), "canonical 剥掉 accept-language");
  ok(!canon.pairs.some((p) => p.name.toLowerCase() === "referer"), "canonical 剥掉 referer");
  ok(!canon.pairs.some((p) => p.name.toLowerCase() === "sec-fetch-mode"), "canonical 剥掉 sec-fetch-*");
  ok(canon.pairs.some((p) => p.name === "session-id"), "canonical 保留 session-id");
  ok(canon.pairs.some((p) => p.name === "x-codex-window-id"), "canonical 保留 x-codex-*");
  ok(canon.pairs.some((p) => p.name.toLowerCase() === "accept-encoding"), "canonical 补 accept-encoding");
  const union = normalizeHeaders(dirty, "union");
  ok(union.pairs.some((p) => p.name.toLowerCase() === "x-stainless-lang") === false, "union 也挡 SDK 痕迹");

  const chatty = {
    model: "gpt-5.1-codex", stream: true, store: true,
    messages: [{ role: "user", content: "hi" }],
    temperature: 0.2, max_tokens: 10, presence_penalty: 0.1,
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }]
  };
  const nb = normalizeBody(chatty, { mode: "canonical", hasReasoning: false });
  eq(nb.body.store, false, "store 强制 false");
  ok(!("messages" in nb.body), "去掉 chat 专有字段 messages");
  ok(!("max_tokens" in nb.body), "去掉 max_tokens");
  ok(!("presence_penalty" in nb.body), "去掉 presence_penalty");
  eq(nb.body.tool_choice, "auto", "tool_choice 补 auto");
  ok((nb.body.include ?? []).includes("reasoning.encrypted_content"), "include 必带 reasoning.encrypted_content");
  ok(typeof promptFingerprint(nb.body, "gpt-5.1-codex") === "string", "prompt 指纹可算");

  const trace = parseTrace("fl=1\nip=1.2.3.4\nloc=SG\ncolo=SIN\nwarp=off\ngateway=off\ntls=TLSv1.3\nhttp=http/1.1\n", "chatgpt.com");
  eq(trace.ip, "1.2.3.4", "trace 解析 ip");
  eq(trace.loc, "SG", "trace 解析 loc");
  eq(trace.colo, "SIN", "trace 解析 colo");
  eq(trace.warp, "off", "trace 解析 warp");

  console.log("[unit] 守卫与代理");
  const cfg = loadConfig({ GUARD_REQUIRE: "user-agent,originator", HEADER_MODE: "union" });
  ok(loadConfig({}).headerMode === "canonical", "默认头模式是 canonical");
  const good: HeaderPair[] = [{ name: "user-agent", value: "codex_cli_rs/0.9.0 (Windows 11; x86_64) vscode/1.104.0" }, { name: "originator", value: "codex_cli_rs" }];
  ok(checkIdentity(good, cfg).ok, "真 codex 头通过");
  ok(!checkIdentity([{ name: "originator", value: "codex_cli_rs" }], cfg).ok, "缺 UA 拒绝");
  const injected: HeaderPair[] = [];
  const ids = injectProtocol(injected, cfg, "seed", "", "");
  ok(!!injected.find((p) => p.name === "session-id"), "注入 session-id");
  ok(!!injected.find((p) => p.name === "session_id"), "union 模式补老命名");
  ok(injected.find((p) => p.name === "x-client-request-id")?.value === ids.threadId, "x-client-request-id = thread-id");

  eq(parseProxyUrl("socks5h://u:p@127.0.0.1:1080")?.protocol, "socks5h", "socks5h 解析");
  eq(parseProxyUrl("http://127.0.0.1:8080")?.port, 8080, "http 代理端口");
  eq(parseProxyUrl("") === null, true, "空代理");
}

async function smokeTests(): Promise<void> {
  console.log("\n[integration] 面板初始化与登录（/api 加密通道）");
  {
    const dir = mkTmp("setup-");
    const mock = await startMock2();
    const app = await createApp({
      PORT: "0", HOST: "127.0.0.1", DATA_DIR: dir, UPSTREAM_BASE: mock.url,
      UPDATE_API_BASE: mock.url, UPDATE_REPO: "mock/repo", UPDATE_USE_PROXY: "false",
      IP_CHECK: "off", ADMIN_TOKEN: "", CG_ENV_FILE: "", CG_CONFIG: path.join(TMPBASE, "test-config-secure.yaml"),
      LOG_LEVEL: "error", PROBE_ENABLED: "off", USAGE_POLL_SEC: "999999", TOKEN_REFRESH_INTERVAL_SEC: "999999"
    });
    const base = "http://" + (await app.listen(0, "127.0.0.1"));
    const { PanelClient } = await import("#test/panel-client.ts");

    /* 1) 旧接口在没令牌时必须是 401 */
    const legacy = await fetch(base + "/panel/api?action=overview");
    eq(legacy.status, 401, "未登录访问 /panel/api 被拒（401）");

    /* 2) 握手 + 签名校验 */
    const c = new PanelClient(base);
    await c.handshake();
    ok(c.fingerprint.length > 10, "握手返回身份指纹");
    ok(!c.initialized, "首次访问：未初始化");
    ok(await c.verifySignature(), "身份签名覆盖 sid + 临时公钥，可被验签");

    /* 3) 未初始化时普通动作被拒 */
    const before = await c.call({ action: "overview" });
    eq(before.status, 401, "未初始化时普通动作 401");

    /* 4) 初始化 */
    const weak = await c.call({ action: "auth.setup", body: { password: "123" } });
    eq(weak.status, 400, "口令太短被拒");
    const setup = await c.call({ action: "auth.setup", body: { password: "init-pass-2026" } });
    eq(setup.status, 200, "初始化成功");
    ok(!!setup.data.ticket, "初始化后直接给出持久票据");
    const st = await c.call({ action: "sys.status" });
    ok(st.data.initialized === true && st.data.authed === true, "初始化后已认证");
    const twice = await c.call({ action: "auth.setup", body: { password: "another-pass" } });
    eq(twice.status, 409, "重复初始化被拒（409）");

    /* 5) 加密通道下能正常调面板动作 */
    const ov = await c.call({ action: "overview" });
    eq(ov.status, 200, "加密信封里调 overview 成功");
    ok(typeof ov.data.accounts?.total === "number", "返回的是正常业务数据");

    /* 6) 票据自动登录（相当于服务重启后再来） */
    const c2 = new PanelClient(base);
    await c2.handshake();
    c2.ticket = setup.data.ticket;
    const relog = await c2.call({ action: "sys.status" });
    ok(relog.data.authed === true, "带票据的会话自动认证");
    const viaLogin = await c2.call({ action: "auth.login", body: {} });
    eq(viaLogin.status, 200, "票据登录成功");

    /* 7) 错口令拒绝 + 改口令 */
    const c3 = new PanelClient(base);
    await c3.handshake();
    const bad = await c3.call({ action: "auth.login", body: { password: "nope-nope-nope" } });
    eq(bad.status, 401, "错误口令 401");
    const wrongCur = await c.call({ action: "auth.password", body: { current: "nope", next: "brand-new-pass" } });
    eq(wrongCur.status, 401, "改口令要求当前口令正确");
    const changed = await c.call({ action: "auth.password", body: { current: "init-pass-2026", next: "brand-new-pass" } });
    eq(changed.status, 200, "改口令成功");
    const oldTicket = new PanelClient(base);
    await oldTicket.handshake();
    oldTicket.ticket = setup.data.ticket;
    const dead = await oldTicket.call({ action: "sys.status" });
    ok(dead.data.authed !== true, "改口令后旧票据失效");

    /* 8) 浏览器同款 WebCrypto 走一遍：信封布局必须是「密文 || tag」，
       否则浏览器 AES-GCM 解不开（tag 放前面就会 bad_cipher） */
    {
      const { webcrypto } = await import("node:crypto");
      const enc = new TextEncoder();
      const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
      const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

      const info = (await (await fetch(base + "/panel/api/handshake")).json()) as any;
      const pair = (await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
      const clientPub = new Uint8Array(await webcrypto.subtle.exportKey("raw", pair.publicKey));
      await fetch(base + "/panel/api/handshake", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sid: info.sid, clientPub: b64(clientPub) })
      });
      const peer = await webcrypto.subtle.importKey("raw", unb64(info.ephemeralPub), { name: "ECDH", namedCurve: "P-256" }, false, []);
      const shared = await webcrypto.subtle.deriveBits({ name: "ECDH", public: peer }, pair.privateKey, 256);
      const hk = await webcrypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
      const okm = await webcrypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: enc.encode(info.sid), info: enc.encode("codexgate-panel-v1") },
        hk, 256
      );
      const aes = await webcrypto.subtle.importKey("raw", okm, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);

      const iv = webcrypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
      const ct = new Uint8Array(await webcrypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        aes,
        enc.encode(JSON.stringify({ action: "auth.login", body: { password: "brand-new-pass" } }))
      ));
      const res = await fetch(base + "/panel/api", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sid: info.sid, n: b64(iv), c: b64(ct) })
      });
      const raw = (await res.json()) as any;
      eq(res.status, 200, "浏览器 WebCrypto 加密的请求被服务端接受（不再 bad_cipher）");
      ok(!!raw.n && !!raw.c, "响应也是密文信封");
      const plain = JSON.parse(new TextDecoder().decode(
        await webcrypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(raw.n) }, aes, unb64(raw.c))
      ));
      ok(plain.ok === true && !!plain.ticket, "浏览器能解出响应并拿到票据");
    }

    {
      const st2 = await c.call({ action: "sys.status" });
      ok(/^\d+\.\d+\.\d+/.test(String(st2.data.version)), "sys.status 返回后端版本（前端据此比对 GitHub）");
      const st3 = await c.call({ action: "settings" });
      eq(st3.data.version, st2.data.version, "settings 里的版本一致");

      /* 令牌健康：插一个 oauth 账号（access_token 已过期、有 refresh_token），列表应带出 token 状态 */
      const fakeJwt = (expSec: number) => {
        const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString("base64url");
        return b64({ alg: "RS256", typ: "JWT" }) + "." + b64({ exp: expSec, sub: "fake" }) + ".sig";
      };
      const past = Math.floor(Date.now() / 1000) - 60;
      app.ctx.db.raw.prepare(
        "INSERT INTO accounts (name, email, auth_mode, access_token, refresh_token, status, weight, created_at, updated_at, last_refresh) VALUES (?,?,?,?,?, 'active', 1, ?, ?, ?)"
      ).run("令牌测试", "tok@example.com", "oauth", fakeJwt(past), "rt-x", past, past, past);

      const accList = await c.call({ action: "accounts" });
      const probeRow = (accList.data.accounts ?? []).find((a: any) => a.name === "令牌测试");
      ok(!!probeRow, "账号列表能拿到刚插入的账号");
      eq(probeRow.token?.state, "expired", "令牌列带出过期状态（access_token 已过期）");
      eq(probeRow.token?.refreshable, true, "有 refresh_token → 标记为可刷新");
      ok(typeof probeRow.token?.expiresAt === "number", "带出过期时间戳（面板据此显示剩余时间）");

      /* 手动刷新接口：API Key 账号不可刷新，要给人话错误而不是 500 */
      const apiKeyAcc = await c.call({ action: "account.create", body: { name: "key-only", apiKey: "sk-test-not-real" } });
      const keyId = apiKeyAcc.data.id;
      const badRefresh = await c.call({ action: "account.refresh", body: { id: keyId } });
      eq(badRefresh.status, 400, "API Key 账号点「刷新令牌」返回 400");
      ok(/refresh_failed/.test(String(badRefresh.data?.error?.code)), "错误码是 refresh_failed（不是 500）");
      const noId = await c.call({ action: "account.refresh", body: {} });
      eq(noId.status, 400, "缺少 id 返回 400");

      /* 面板动作 update.check：走服务端出口（这里指向 mock），返回最新版本 */
      const u1 = await c.call({ action: "update.check", body: {} });
      eq(u1.status, 200, "update.check 动作可用（加密通道内）");
      eq(u1.data.latest, "9.9.9", "服务端替前端查到了最新版本");
      eq(u1.data.source.apiBase, mock.url, "用的是配置的 API 基址（镜像源生效）");
      const u2 = await c.call({ action: "update.check", body: {} });
      ok(u2.data.cached === true, "第二次命中服务端缓存（6 小时）");
      const u3 = await c.call({ action: "update.check", body: { force: true } });
      ok(u3.data.cached === false, "force 绕过服务端缓存");
    }

    /* 9) 响应头：面板 HTML 有 CSP 且不缓存，接口有不缓存 + request-id，静态资源 immutable */
    {
      const htmlRes = await fetch(base + "/panel/");
      ok((htmlRes.headers.get("content-security-policy") ?? "").includes("default-src 'self'"), "面板 HTML 带 CSP");
    ok((htmlRes.headers.get("content-security-policy") ?? "").includes("connect-src 'self' https://api.github.com"), "CSP 放行浏览器直连 GitHub Releases 的更新兜底");
      ok((htmlRes.headers.get("cache-control") ?? "").includes("no-store"), "面板 HTML 不缓存（HTML 锁死旧版本最坑）");
      ok(htmlRes.headers.get("x-frame-options") === "DENY", "禁止被 iframe 嵌套");
      ok((htmlRes.headers.get("x-content-type-options") ?? "") === "nosniff", "禁止内容嗅探");
      ok((htmlRes.headers.get("x-robots-tag") ?? "").includes("noindex"), "面板不被搜索引擎收录");

      const apiRes = await fetch(base + "/panel/api/handshake");
      ok(/^cgw_[0-9a-f]+$/.test(apiRes.headers.get("x-request-id") ?? ""), "接口响应带 x-request-id（cgw_…）");
      ok((apiRes.headers.get("cache-control") ?? "").includes("no-store"), "接口响应不缓存");

      const html = await fetch(base + "/panel/").then((r) => r.text());
      const assetPath = (/\.\/assets\/([\w.-]+\.js)/.exec(html) ?? [])[1];
      if (assetPath) {
        const asset = await fetch(base + "/panel/assets/" + assetPath);
        ok((asset.headers.get("cache-control") ?? "").includes("immutable"), "hash 静态资源 immutable 缓存");
        ok((asset.headers.get("x-content-type-options") ?? "") === "nosniff", "静态资源也 nosniff");
      }

      /* 根路径：浏览器（Accept: text/html）拿到的是空 body 的裸 404，不泄露面板地址 */
      const notFound = await fetch(base + "/", { headers: { accept: "text/html" } });
      eq(notFound.status, 404, "根路径 404（不渲染说明页）");
      eq(await notFound.text(), "", "根路径不返回任何 HTML 说明（空 body）");
      ok((notFound.headers.get("content-type") ?? "").includes("text/plain"), "裸 404 用 text/plain，不给浏览器渲染机会");
      ok((notFound.headers.get("cache-control") ?? "").includes("no-store"), "404 也不缓存（CDN 别存）");
      ok(!(notFound.headers.get("content-type") ?? "").includes("html"), "不再有 HTML 404 页面");
    }

    /* 10) 面板独立路径：根域不提供面板，未知路径不兜底 */
    const panelHome = await fetch(base + "/panel/");
    eq(panelHome.status, 200, "/panel/ 返回面板（根域不放面板）");
    const rootPage = await fetch(base + "/");
    eq(rootPage.status, 404, "根路径是 404（面板不在根域）");
    const rootJson = await (await fetch(base + "/", { headers: { accept: "application/json" } })).json() as any;
    eq(rootJson.error?.code, "not_found", "根路径给 JSON 404");
    const unknownPanel = await fetch(base + "/panel/no-such-page");
    eq(unknownPanel.status, 404, "面板下未知路径 404（不拿首页兜底）");
    const unknownRoot = await fetch(base + "/definitely-not-here");
    eq(unknownRoot.status, 404, "根域未知路径 404");

    /* 10) 已认证会话带了被吊销的票据 → 403（触发前端 403 页） */
    const revokedTicket = setup.data.ticket; // 改口令时已吊销
    c.ticket = revokedTicket;
    const stale = await c.call({ action: "overview" });
    eq(stale.status, 403, "已登录会话拿被吊销票据 → 403");
    eq(stale.data?.error?.code, "ticket_revoked", "错误码 ticket_revoked");
    c.ticket = "";
    const stillOk = await c.call({ action: "overview" });
    eq(stillOk.status, 200, "会话本身仍认证时不带票据照样能用");

    /* 新会话直接拿被吊销票据 → 401（走登录页，不是 403） */
    const fresh = new PanelClient(base);
    await fresh.handshake();
    fresh.ticket = revokedTicket;
    const freshRes = await fresh.call({ action: "sys.status" });
    ok(freshRes.data?.authed !== true, "新会话的坏票据不会被自动登录");

    /* 11) 非安全上下文（http://192.168.x.x）没有 crypto.subtle：验证纯 JS 兜底能完整跑通 */
    {
      const noble = await import("@/crypto/noble-fallback.ts");
      const enc2 = new TextEncoder();
      const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
      const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

      const info = (await (await fetch(base + "/panel/api/handshake")).json()) as any;

      /* 用纯 JS 验签（浏览器在 http 下只能走这条路） */
      const signedMsg = new Uint8Array([...enc2.encode(info.sid), ...unb64(info.ephemeralPub)]);
      ok(noble.verifyEcdsaP256(unb64(info.identityPub), signedMsg, unb64(info.signature)), "纯 JS 能验服务端身份签名");
      /* 连验 12 轮：ECDSA 签名约一半是 high-S，noble 默认策略会拒绝，必须 lowS:false */
      let rounds = 0;
      for (let i = 0; i < 12; i++) {
        const h = (await (await fetch(base + "/panel/api/handshake")).json()) as any;
        const m = new Uint8Array([...enc2.encode(h.sid), ...unb64(h.ephemeralPub)]);
        if (noble.verifyEcdsaP256(unb64(h.identityPub), m, unb64(h.signature))) rounds++;
      }
      eq(rounds, 12, "12 轮握手签名全部验过（含 high-S 情况）");
      const tampered = new Uint8Array(signedMsg);
      tampered[0] ^= 0xff;
      ok(!noble.verifyEcdsaP256(unb64(info.identityPub), tampered, unb64(info.signature)), "签名被篡改时纯 JS 验签失败");

      /* 纯 JS 生成 ECDH 密钥并握手 */
      const kp = noble.generateKeypair();
      ok(kp.pub.length === 65 && kp.priv.length === 32, "纯 JS 生成 P-256 密钥对（65/32 字节）");
      const hs = await fetch(base + "/panel/api/handshake", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sid: info.sid, clientPub: b64(kp.pub) })
      });
      eq(hs.status, 200, "服务端接受纯 JS 生成的公钥");

      const shared = noble.ecdhSharedX(kp.priv, unb64(info.ephemeralPub));
      const key = noble.hkdfSha256(shared, enc2.encode(info.sid), enc2.encode("codexgate-panel-v1"), 32);
      const iv = crypto.randomBytes(12);
      const ct = noble.gcmEncrypt(key, new Uint8Array(iv), enc2.encode(JSON.stringify({ action: "sys.status" })));
      const res = await fetch(base + "/panel/api", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sid: info.sid, n: b64(new Uint8Array(iv)), c: b64(ct) })
      });
      eq(res.status, 200, "纯 JS 加密的请求被服务端接受（非安全上下文可用）");
      const raw = (await res.json()) as any;
      const plain = JSON.parse(new TextDecoder().decode(noble.gcmDecrypt(key, unb64(raw.n), unb64(raw.c))));
      ok(plain.initialized === true && typeof plain.version === "string", "纯 JS 能解出服务端响应");

      /* 服务端侧也可解纯 JS 客户端：上面 200 已经证明；再验一次篡改会被拒 */
      const bad = await fetch(base + "/panel/api", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sid: info.sid, n: b64(new Uint8Array(iv)), c: b64(ct) && b64(Buffer.concat([Buffer.from(ct).subarray(0, ct.length - 1), Buffer.from([0])])) })
      });
      eq(bad.status, 400, "密文被篡改时服务端拒绝");
    }

    await app.close();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n[smoke] 端到端");
  const tmp = mkTmp("cgw-");
  const mock = await startMock();
  const app = await createApp({
    PORT: "0", HOST: "127.0.0.1", DATA_DIR: tmp, UPSTREAM_BASE: mock.url,
    IP_CHECK: "off", ADMIN_TOKEN: "adm_test", CG_ENV_FILE: "", CG_CONFIG: path.join(TMPBASE, "test-config.yaml"), LOG_LEVEL: "error",
    PROBE_ENABLED: "off", USAGE_POLL_SEC: "999999", TOKEN_REFRESH_INTERVAL_SEC: "999999",
    FINGERPRINT_UA_VERSION: "0.9.0", MODEL_VALIDATION: "strict"
  });
  const base = "http://" + (await app.listen(0, "127.0.0.1"));

  const admin = { "x-admin-token": "adm_test", "content-type": "application/json" };
  let r = await fetch(base + "/panel/api?action=account.create", { method: "POST", headers: admin, body: JSON.stringify({ apiKey: "sk-upstream-test" }) });
  const acc1 = await r.json();
  ok(!!acc1.ok, "面板建 API Key 账号");

  r = await fetch(base + "/panel/api?action=key.create", { method: "POST", headers: admin, body: JSON.stringify({ name: "t", modelAllow: ["gpt-5.1-codex", "gpt-image-1"] }) });
  const key = await r.json();
  ok(typeof key.key === "string" && key.key.startsWith("sk-cgw-"), "面板签发 Key");

  /* 面板的生图自检：现在起后台任务立刻返回 taskId（生图几十秒，同步等会被 CDN 切掉） */
  const runImageTask = async (body: any) => {
    const started = await (await fetch(base + "/panel/api?action=image.test", {
      method: "POST", headers: admin, body: JSON.stringify(body)
    })).json();
    ok(typeof started.taskId === "string" && started.taskId.startsWith("task_"), "生图自检立刻返回 taskId（不等生图）");
    for (let i = 0; i < 60; i++) {
      await new Promise((r2) => setTimeout(r2, 120));
      const st = await (await fetch(base + "/panel/api?action=task.status&id=" + started.taskId, { headers: admin })).json();
      if (st.status !== "running") return st;
    }
    return { status: "timeout", result: null, error: "poll timeout" };
  };

  const st1 = await runImageTask({ model: "gpt-image-1" });
  eq(st1.status, "done", "任务完成状态 done");
  const imgOk = st1.result;
  ok(imgOk?.ok === true, "生图自检接口通过（模型 id 与账号权限都对）");
  eq(imgOk?.format, "png", "自检拿到 png");
  ok(imgOk?.bytes > 50, "自检拿到真实图片字节");

  // 允许清单内但上游不支持的模型：转发出去，由上游拒绝，错误要说人话
  const st2 = await runImageTask({ model: "gpt-image-2" });
  eq(st2.status, "done", "上游拒绝时任务也是 done（结果里带 ok:false）");
  const imgBad = st2.result;
  ok(imgBad?.ok === false, "上游不认的模型 → 自检失败");
  ok(/生图模型|HTTP 404/.test(String(imgBad?.message)), "错误信息可读：" + String(imgBad?.message ?? "").slice(0, 40));

  // 不在允许清单里的模型：网关直接拒，不转发
  r = await fetch(base + "/panel/api?action=image.test", {
    method: "POST", headers: admin, body: JSON.stringify({ model: "gpt-image-9" })
  });
  const imgReject = await r.json();
  eq(r.status, 400, "不在白名单的模型 → 400");
  eq(imgReject.error?.code, "model_not_available", "错误码 model_not_available（不转发给上游）");

  // 白名单：多选数组直接落库
  r = await fetch(base + "/panel/api?action=key.create", {
    method: "POST", headers: admin,
    body: JSON.stringify({ name: "multi", modelAllow: ["gpt-5.1-codex", "gpt-5.1", "gpt-image-1"] })
  });
  const multi = await r.json();
  ok(typeof multi.key === "string", "签发带多模型白名单的 Key");
  r = await fetch(base + "/panel/api?action=keys", { headers: admin });
  const keyList = await r.json();
  const multiRow = (keyList.keys ?? []).find((k2: any) => k2.id === multi.id);
  eq((multiRow?.modelAllow ?? []).length, 3, "Key 白名单支持多模型（3 个）");

  /* 接口白名单（Key 级）：只给 chat 的 Key 打 responses 应该被拒 */
  r = await fetch(base + "/panel/api?action=key.create", {
    method: "POST", headers: admin,
    body: JSON.stringify({ name: "chat-only", modelAllow: ["gpt-5.1-codex"], protocols: ["chat"] })
  });
  const chatOnly = await r.json();
  ok(typeof chatOnly.key === "string", "签发只允许 chat 的 Key");
  const chatOnlyHeaders = {
    authorization: "Bearer " + chatOnly.key,
    "user-agent": "codex_cli_rs/0.9.0 (Windows 11; x86_64) vscode/1.104.0",
    originator: "codex_cli_rs", "content-type": "application/json", accept: "application/json"
  };
  r = await fetch(base + "/v1/responses", {
    method: "POST", headers: chatOnlyHeaders, body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, input: [] })
  });
  const denied = await r.json();
  eq(r.status, 403, "白名单不含 responses → 403");
  eq(denied.error?.code, "endpoint_not_allowed", "错误码 endpoint_not_allowed");
  ok(!String(denied.error?.message).includes("protocols"), "对外错误不泄露内部配置名");
  eq(String(denied.error?.message), "当前凭据无权调用该接口", "非自用模式只给通用话术（不列白名单）");
  r = await fetch(base + "/v1/models", { headers: { authorization: "Bearer " + chatOnly.key } });
  eq(r.status, 403, "models 不在白名单同样被拒");

  /* 放开白名单后立刻可用 */
  r = await fetch(base + "/panel/api?action=key.update", {
    method: "POST", headers: admin, body: JSON.stringify({ id: chatOnly.id, protocols: [] })
  });
  ok((await r.json()).ok === true, "把白名单清空（= 全部接口）");
  r = await fetch(base + "/v1/models", { headers: { authorization: "Bearer " + chatOnly.key } });
  eq(r.status, 200, "放开后 /v1/models 可以调了");

  /* 账号级白名单：账号只承接 chat 时，responses 请求找不到可用号 */
  const codexHdrs = {
    authorization: "Bearer " + key.key,
    "user-agent": "codex_cli_rs/0.9.0 (Windows 11; x86_64) vscode/1.104.0",
    originator: "codex_cli_rs", "content-type": "application/json", accept: "text/event-stream"
  };
  r = await fetch(base + "/panel/api?action=account.update", {
    method: "POST", headers: admin, body: JSON.stringify({ id: acc1.id, protocols: ["chat"] })
  });
  ok((await r.json()).ok === true, "把账号限制成只接 chat");
  r = await fetch(base + "/v1/responses", {
    method: "POST", headers: codexHdrs,
    body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, input: [] })
  });
  const noResp = await r.json();
  eq(noResp.error?.code, "no_available_account", "没有账号愿意接 responses → 503 没有可用账号");
  r = await fetch(base + "/panel/api?action=accounts", { headers: admin });
  const accNow = ((await r.json()).accounts ?? []).find((a: any) => a.id === acc1.id);
  eq(JSON.stringify(accNow?.protocols), JSON.stringify(["chat"]), "账号协议白名单已落库");
  /* 还原，别影响后面的用例 */
  await fetch(base + "/panel/api?action=account.update", {
    method: "POST", headers: admin, body: JSON.stringify({ id: acc1.id, protocols: [] })
  });

  const clientHeaders = {
    authorization: "Bearer " + key.key,
    "user-agent": "codex_cli_rs/0.9.0 (Windows 11; x86_64) vscode/1.104.0",
    originator: "codex_cli_rs",
    "content-type": "application/json",
    accept: "text/event-stream"
  };

  // 守卫：缺身份头 → 400
  r = await fetch(base + "/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer " + key.key, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, input: [] })
  });
  const guardBody = await r.json();
  eq(r.status, 400, "缺指纹头 → 400");
  eq(guardBody.error.code, "invalid_client_identity", "错误码 invalid_client_identity");

  // /v1/responses 主流程
  r = await fetch(base + "/v1/responses", {
    method: "POST", headers: clientHeaders,
    body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, store: false, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }], include: ["reasoning.encrypted_content"] })
  });
  const sse = await r.text();
  eq(r.status, 200, "responses 200");
  ok(sse.includes("response.completed"), "SSE 透传 completed 事件");
  ok(sse.includes('"delta":"hello "') && sse.includes('"delta":"world"'), "SSE 文本增量透传（逐字节保真）");
  ok(r.headers.get("x-codex-turn-state") === "ts_mock_1", "透传 turn-state 头");

  /* 默认策略 reject：非流式请求由网关直接拒绝，并说清楚该怎么做 */
  r = await fetch(base + "/v1/responses", {
    method: "POST", headers: { ...clientHeaders, accept: "application/json" },
    body: JSON.stringify({ model: "gpt-5.1-codex", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] })
  });
  const rejectBody = await r.json();
  eq(r.status, 400, "默认 streamPolicy=reject：非流式请求 400");
  eq(rejectBody.error?.code, "stream_required", "错误码 stream_required");
  ok(/stream\"?\s*:\s*true|stream:true/.test(String(rejectBody.error?.message)), "错误里写明要加 stream:true");

  r = await fetch(base + "/v1/chat/completions", {
    method: "POST", headers: { ...clientHeaders, accept: "application/json" },
    body: JSON.stringify({ model: "gpt-5.1-codex", messages: [{ role: "user", content: "hi" }] })
  });
  eq(r.status, 400, "chat 入口同样拒绝非流式");
  eq((await r.json()).error?.code, "stream_required", "chat 的错误码也是 stream_required");

  /* 被网关拒绝的请求也要进日志（否则面板上"这次请求从没发生过"） */
  await new Promise((res2) => setTimeout(res2, 120));
  r = await fetch(base + "/panel/api?action=logs&limit=50", { headers: { "x-admin-token": "adm_test" } });
  const logRows = (await r.json()).logs ?? [];
  ok(logRows.some((x: any) => x.errorCode === "stream_required"), "stream_required 被拒的请求进了请求日志");
  ok(logRows.some((x: any) => x.outcome === "client_error"), "拒绝类请求标成 client_error（不是 ok）");

  /* 上下文守卫：图片按 image token 计，不把 base64 当文本（回归：3 张截图被误判 27 万 tokens 拒掉） */
  const pngData = (w: number, h: number, extra = 0): string => {
    const buf = Buffer.alloc(33 + extra);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
    buf.writeUInt32BE(13, 8);
    buf.write("IHDR", 12, "ascii");
    buf.writeUInt32BE(w, 16);
    buf.writeUInt32BE(h, 20);
    for (let i = 33; i < buf.length; i++) buf[i] = i & 0xff;
    return "data:image/png;base64," + buf.toString("base64");
  };
  const shotInput = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "看下截图" }] },
    {
      type: "custom_tool_call_output", call_id: "call_shot", output: [
        { type: "input_text", text: "captured 3 screenshots" },
        { type: "input_image", image_url: pngData(1920, 1080, 300_000), detail: "original" },
        { type: "input_image", image_url: pngData(2560, 720, 300_000), detail: "original" },
        { type: "input_image", image_url: pngData(1920, 720, 300_000), detail: "original" }
      ]
    }
  ];
  const hitsBeforeImg = mock.hits.length;
  r = await fetch(base + "/v1/responses", {
    method: "POST", headers: clientHeaders,
    body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, store: false, input: shotInput })
  });
  const imgSse = await r.text();
  eq(r.status, 200, "带大 base64 截图的请求不再被守卫误判为超窗");
  ok(imgSse.includes("response.completed"), "图片请求正常收到 response.completed");
  ok(mock.hits.length > hitsBeforeImg, "图片请求真的发到了上游");

  /* 守卫预算对齐 codex 自动压缩阈值：237,500 tokens 在旧预算（232,560）下会被误杀，现在放行 */
  const hitsBeforeText = mock.hits.length;
  r = await fetch(base + "/v1/responses", {
    method: "POST", headers: clientHeaders,
    body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, store: false, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "x".repeat(950_000) }] }] })
  });
  await r.text();
  eq(r.status, 200, "237,500 tokens 的请求放行（不抢在 codex 自动压缩前拦截）");
  ok(mock.hits.length > hitsBeforeText, "放行的请求发到了上游");

  const hitsBeforeBlock = mock.hits.length;
  r = await fetch(base + "/v1/responses", {
    method: "POST", headers: clientHeaders,
    body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, store: false, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "x".repeat(1_000_000) }] }] })
  });
  const guardBlocked = await r.json();
  eq(r.status, 400, "超出预算的纯文本请求被守卫拦截");
  eq(guardBlocked.error?.code, "context_length_exceeded", "拦截仍用 context_length_exceeded（codex 认这个码）");
  ok(/context_window=272000/.test(String(guardBlocked.error?.message)), "错误信息带真实上下文窗口 272000");
  eq(mock.hits.length, hitsBeforeBlock, "被守卫拦截的请求不会发到上游");
  await new Promise((res2) => setTimeout(res2, 120));
  r = await fetch(base + "/panel/api?action=logs&limit=10", { headers: { "x-admin-token": "adm_test" } });
  ok(((await r.json()).logs ?? []).some((x: any) => x.errorCode === "context_length_exceeded"), "守卫拦截进了请求日志");

  /* Fast 模式：-fast 虚拟模型 → 上游收到真实模型 + service_tier=priority */
  const hitsBeforeFast = mock.hits.length;
  r = await fetch(base + "/v1/responses", {
    method: "POST", headers: clientHeaders,
    body: JSON.stringify({ model: "gpt-5.1-codex-fast", stream: true, store: false, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] })
  });
  const fastSse = await r.text();
  eq(r.status, 200, "gpt-5.1-codex-fast（虚拟模型）200");
  ok(fastSse.includes("response.completed"), "别名请求正常收到 response.completed");
  const fastHit = mock.hits.slice(hitsBeforeFast).find((h2: any) => String(h2.path).endsWith("/responses"));
  const fastSent = JSON.parse(String(fastHit?.body ?? "{}"));
  eq(fastSent.model, "gpt-5.1-codex", "别名请求发到上游时换回真实模型");
  eq(fastSent.service_tier, "priority", "别名请求强制 service_tier=priority");
  ok(!JSON.stringify(fastSent).includes("gpt-5.1-codex-fast"), "上游请求体里不出现别名");

  /* 显式 service_tier：普通模型也透传；fast 归一成 priority */
  const hitsBeforeTier = mock.hits.length;
  r = await fetch(base + "/v1/responses", {
    method: "POST", headers: clientHeaders,
    body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, store: false, service_tier: "fast", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] })
  });
  await r.text();
  eq(r.status, 200, "显式 service_tier=fast 请求 200");
  const tierHit = mock.hits.slice(hitsBeforeTier).find((h2: any) => String(h2.path).endsWith("/responses"));
  const tierSent = JSON.parse(String(tierHit?.body ?? "{}"));
  eq(tierSent.service_tier, "priority", "显式 service_tier=fast 归一成 priority 透传");

  /* 别名继承基础模型的 Key 白名单；不相关的 Key 仍被拒 */
  r = await fetch(base + "/panel/api?action=key.create", { method: "POST", headers: admin, body: JSON.stringify({ name: "fast-deny", modelAllow: ["gpt-image-1"] }) });
  const fastDeny = await r.json();
  r = await fetch(base + "/v1/responses", {
    method: "POST", headers: { ...clientHeaders, authorization: "Bearer " + fastDeny.key },
    body: JSON.stringify({ model: "gpt-5.1-codex-fast", stream: true, input: [] })
  });
  const fastDenyBody = await r.json();
  eq(r.status, 403, "白名单只有别的模型 → 别名 403");
  eq(fastDenyBody.error?.code, "model_not_allowed", "错误码 model_not_allowed");

  /* chat 入口同样支持 -fast 别名与 service_tier 透传 */
  const hitsBeforeChatFast = mock.hits.length;
  r = await fetch(base + "/v1/chat/completions", {
    method: "POST", headers: clientHeaders,
    body: JSON.stringify({ model: "gpt-5.1-codex-fast", stream: true, messages: [{ role: "user", content: "hi" }] })
  });
  const chatFastSse = await r.text();
  eq(r.status, 200, "chat 入口的 -fast 别名 200");
  ok(chatFastSse.includes("chat.completion.chunk"), "chat 流正常");
  const chatFastHit = mock.hits.slice(hitsBeforeChatFast).find((h2: any) => String(h2.path).endsWith("/responses"));
  const chatFastSent = JSON.parse(String(chatFastHit?.body ?? "{}"));
  eq(chatFastSent.model, "gpt-5.1-codex", "chat 别名请求也换回真实模型");
  eq(chatFastSent.service_tier, "priority", "chat 别名请求也强制 priority");

  const hitsBeforeChatTier = mock.hits.length;
  r = await fetch(base + "/v1/chat/completions", {
    method: "POST", headers: clientHeaders,
    body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, service_tier: "priority", messages: [{ role: "user", content: "hi" }] })
  });
  await r.text();
  eq(r.status, 200, "chat 显式 service_tier=priority 200");
  const chatTierHit = mock.hits.slice(hitsBeforeChatTier).find((h2: any) => String(h2.path).endsWith("/responses"));
  eq(JSON.parse(String(chatTierHit?.body ?? "{}")).service_tier, "priority", "chat service_tier=priority 透传");

  /* 日志：model 记别名、sentModel 记真实模型，实锤按真实模型比对 */
  await new Promise((res2) => setTimeout(res2, 150));
  r = await fetch(base + "/panel/api?action=logs&limit=30", { headers: { "x-admin-token": "adm_test" } });
  const fastLogs = (await r.json()).logs ?? [];
  const fastLogRow = fastLogs.find((x: any) => x.model === "gpt-5.1-codex-fast");
  ok(!!fastLogRow, "Fast 别名请求进了日志（model=请求别名）");
  eq(fastLogRow?.sentModel, "gpt-5.1-codex", "日志 sentModel 记真实下发模型");
  eq(fastLogRow?.modelAudit, "match", "模型实锤按真实模型比对（不误报 mismatch）");

  /* 切成 aggregate：网关替老客户端把流聚合成 JSON（下面这些断言验证这条兼容路径） */
  app.ctx.cfg.streamPolicy = "aggregate";

  /* 非流式客户端（很多 SDK 默认不设 stream）+ 带了上游不认的 temperature：
     网关要强制 stream=true、剥掉 temperature，再把 SSE 聚合成 JSON 返回 */
  const beforeHits = mock.hits.length;
  r = await fetch(base + "/v1/responses", {
    method: "POST", headers: { ...clientHeaders, accept: "application/json" },
    body: JSON.stringify({
      model: "gpt-5.1-codex", temperature: 0.7, top_p: 0.9,
      store: false, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }]
    })
  });
  const aggBody = await r.json();
  eq(r.status, 200, "非流式请求也 200（不再 400 Stream must be set to true）");
  eq(r.headers.get("x-cgw-aggregated"), "1", "标记 x-cgw-aggregated（说明是网关聚合的）");
  eq(aggBody.object, "response", "返回的是标准 response 对象");
  eq(aggBody.output?.[0]?.content?.[0]?.text, "hello world", "聚合出来的文本正确");
  eq(aggBody.usage?.input_tokens, 100, "聚合带上 usage");

  const aggHit = mock.hits.slice(beforeHits).find((h2: any) => String(h2.path).endsWith("/responses"));
  const aggSent = JSON.parse(String(aggHit?.body ?? "{}"));
  eq(aggSent.stream, true, "发给上游时 stream 被强制成 true");
  ok(!("temperature" in aggSent), "temperature 被剥掉（否则上游 400 Unsupported parameter）");
  ok(!("top_p" in aggSent), "top_p 同样被剥掉");

  /* chat 入口的非流式：同样合成 chat completion JSON */
  r = await fetch(base + "/v1/chat/completions", {
    method: "POST", headers: { ...clientHeaders, accept: "application/json" },
    body: JSON.stringify({ model: "gpt-5.1-codex", temperature: 0.2, messages: [{ role: "user", content: "hi" }] })
  });
  const chatJson = await r.json();
  eq(r.status, 200, "chat 非流式 200");
  eq(chatJson.object, "chat.completion", "返回 chat.completion 对象");
  ok(String(chatJson.choices?.[0]?.message?.content ?? "").includes("hello"), "chat 内容来自聚合：" + String(chatJson.choices?.[0]?.message?.content ?? "").slice(0, 40));

  await new Promise((res2) => setTimeout(res2, 150));

  // 模型目录（codex 形状 + OpenAI 形状）
  r = await fetch(base + "/v1/models?client_version=0.9.0", { headers: { authorization: "Bearer " + key.key } });
  const mcodex = await r.json();
  ok(Array.isArray(mcodex.models) && mcodex.models.length === 3, "codex 形状 {models:[…]}（2 个真实 + gpt-5.1-codex-fast）");
  ok(mcodex.models.some((m: any) => m.slug === "gpt-5.1-codex-fast"), "codex 形状带 -fast 虚拟模型");
  ok(!mcodex.models.some((m: any) => m.slug === "gpt-image-1-fast"), "不支持 Fast 的模型不生成别名");
  r = await fetch(base + "/v1/models", { headers: { authorization: "Bearer " + key.key } });
  const mlist = await r.json();
  eq(mlist.object, "list", "OpenAI 形状 object=list");
  ok(mlist.data[0].id === "gpt-5.1-codex", "模型 id");
  ok(mlist.data[0].context_window === 272000, "带 context_window");
  ok(mlist.data.some((m: any) => m.id === "gpt-5.1-codex-fast"), "OpenAI 形状也带 -fast 虚拟模型");
  r = await fetch(base + "/v1/models/gpt-5.1-codex-fast", { headers: { authorization: "Bearer " + key.key } });
  const fastModel = await r.json();
  eq(r.status, 200, "GET /v1/models/gpt-5.1-codex-fast 200");
  eq(fastModel.id, "gpt-5.1-codex-fast", "别名模型可查");

  // 模型目录按账号 + 探活（上游强制流式）
  r = await fetch(base + "/panel/api?action=models.refresh", { method: "POST", headers: admin, body: JSON.stringify({ accountId: acc1.id }) });
  const mr = await r.json();
  ok(mr.ok === true && mr.models.models.length === 2, "按账号拉模型目录");
  ok(typeof mr.tookMs === "number", "模型刷新返回耗时");
  r = await fetch(base + "/panel/api?action=models&accountId=" + acc1.id, { headers: admin });
  const ml2 = await r.json();
  eq(ml2.models[0].slug, "gpt-5.1-codex", "面板模型列表来自该账号");
  ok(ml2.models[0].maxContextWindow === 272000, "模型列表带上限上下文");
  r = await fetch(base + "/panel/api?action=account.probe", { method: "POST", headers: admin, body: JSON.stringify({ id: acc1.id }) });
  const pr1 = await r.json();
  ok(pr1.ok === true, "探活（流式）通过");
  eq(pr1.status, 200, "探活 HTTP 200");
  ok(pr1.model === "gpt-5.1-codex", "探活默认用该账号首选模型（不再有全局默认模型）");
  ok(typeof pr1.ttftMs === "number" && pr1.ttftMs >= 0, "探活记录首字耗时");
  ok(pr1.servedModel === "gpt-5.1-codex", "探活读到上游自报模型");
  const probeHit = mock.hits.filter((h: any) => /Calculate and respond/.test(h.body ?? "")).pop();
  ok(probeHit !== undefined && JSON.parse(probeHit.body).stream === true, "探活请求带 stream:true（否则上游 400）");
  r = await fetch(base + "/panel/api?action=account.probe", { method: "POST", headers: admin, body: JSON.stringify({ id: acc1.id, model: "gpt-not-exist" }) });
  const pr2 = await r.json();
  eq(pr2.error.code, "model_not_available", "测一个不在列表里的模型 → 拒绝");

  // 生图
  r = await fetch(base + "/v1/images/generations", {
    method: "POST", headers: clientHeaders,
    body: JSON.stringify({ model: "gpt-image-1", prompt: "a cat", size: "1024x1024" })
  });
  const img = await r.json();
  eq(r.status, 200, "生图 200");
  ok(typeof img.data?.[0]?.b64_json === "string", "生图返回 b64_json");
  eq(r.headers.get("x-codex-imagegen-request-id"), "imggen_mock_1", "透传 imagegen request id");

  /* M1：Key 级模型白名单对生图同样生效（gpt-image-2 不在这个 Key 的白名单里） */
  const imgHitsBefore = mock.hits.filter((h: any) => /\/images\/generations/.test(h.path)).length;
  r = await fetch(base + "/v1/images/generations", {
    method: "POST", headers: clientHeaders,
    body: JSON.stringify({ model: "gpt-image-2", prompt: "a cat" })
  });
  const imgDenied = await r.json();
  eq(r.status, 403, "生图模型不在 Key 白名单 → 403");
  eq(imgDenied.error?.code, "model_not_allowed", "错误码 model_not_allowed");
  eq(mock.hits.filter((h: any) => /\/images\/generations/.test(h.path)).length, imgHitsBefore, "被拒的生图请求没有发到上游");

  /* M3：管理令牌不能当 API Key 调 /v1（之前 /v1/usage 还会返回全局汇总） */
  r = await fetch(base + "/v1/models", { headers: { authorization: "Bearer adm_test" } });
  eq(r.status, 401, "admin 令牌调 /v1/models → 401");
  r = await fetch(base + "/v1/usage", { headers: { authorization: "Bearer adm_test" } });
  eq(r.status, 401, "admin 令牌调 /v1/usage → 401");
  r = await fetch(base + "/v1/usage", { headers: clientHeaders });
  eq(r.status, 200, "普通 Key 调 /v1/usage 正常");
  const usageBody = await r.json();
  ok(usageBody.today !== undefined && usageBody.summary === undefined, "/v1/usage 只给本 Key 用量，不含全局汇总");

  // chat completions（非流式）
  r = await fetch(base + "/v1/chat/completions", {
    method: "POST", headers: clientHeaders,
    body: JSON.stringify({ model: "gpt-5.1-codex", messages: [{ role: "user", content: "hi" }] })
  });
  const chat = await r.json();
  eq(r.status, 200, "chat 200");
  eq(chat.choices[0].message.content, "hello world", "chat 文本合成（上游流式 → 网关聚合成 chat JSON）");
  ok(chat.usage.prompt_tokens === 100 && chat.usage.completion_tokens === 12, "chat usage 映射（来自聚合后的 response.usage）");

  // chat completions（流式）
  r = await fetch(base + "/v1/chat/completions", {
    method: "POST", headers: clientHeaders,
    body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, messages: [{ role: "user", content: "hi" }] })
  });
  const chatStream = await r.text();
  ok(chatStream.includes("chat.completion.chunk"), "chat 流式 chunk");
  ok(chatStream.includes("[DONE]"), "chat 流式 DONE");

  // 会话粘性：同 session 两次请求都落到同一个号
  const stickyHeaders = { ...clientHeaders, "thread-id": "thread-abc", "session-id": "sess-abc" };
  await fetch(base + "/v1/responses", { method: "POST", headers: stickyHeaders, body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, input: [] }) }).then((x) => x.text());
  await fetch(base + "/v1/responses", { method: "POST", headers: stickyHeaders, body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, input: [{ type: "reasoning", encrypted_content: "x" }] }) }).then((x) => x.text());
  r = await fetch(base + "/panel/api?action=sticky", { headers: admin });
  const sticky = await r.json();
  ok(sticky.bindings.length >= 1, "会话已绑定账号");

  // 请求日志与实锤字段
  r = await fetch(base + "/panel/api?action=logs&limit=50", { headers: admin });
  const logs = await r.json();
  ok(logs.logs.length >= 4, "请求日志已落库");
  const ok1 = logs.logs.find((l: any) => l.protocol === "responses" && l.outcome === "ok");
  ok(!!ok1, "有成功的 responses 日志");
  eq(ok1.modelAudit, "match", "实锤 verdict=match");
  ok(ok1.inputTokens === 100 && ok1.outputTokens === 12, "六维 usage 落库");
  ok(ok1.engineOk === 1, "引擎信号命中（x-codex-*）");

  // 请求规范化：第三方 SDK 的头/字段不会漏到上游
  r = await fetch(base + "/v1/responses", {
    method: "POST",
    headers: {
      ...clientHeaders,
      "x-stainless-lang": "js",
      "x-stainless-os": "Windows",
      "accept-language": "zh-CN",
      referer: "http://127.0.0.1/"
    },
    body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, store: true, messages: [{ role: "user", content: "hi" }], temperature: 0.3, input: [] })
  });
  await r.text();
  const lastHit = mock.hits.filter((x: any) => x.method === "POST" && x.path === "/responses").pop();
  ok(!lastHit.headers["x-stainless-lang"] && !lastHit.headers["accept-language"] && !lastHit.headers["referer"], "上游看不到 SDK 痕迹头");
  ok(lastHit.headers["originator"] === "codex_cli_rs", "上游看到 originator");
  ok(lastHit.headers["session-id"] && lastHit.headers["thread-id"], "上游看到会话头");
  eq(lastHit.headers["accept-encoding"], CODEX_ACCEPT_ENCODING, "上游收到 accept-encoding: gzip, zstd");
  const sentBody = JSON.parse(lastHit.body);
  eq(sentBody.store, false, "上游收到 store=false（客户端写了 true）");
  ok(!("messages" in sentBody), "上游收不到 chat 字段");
  eq(sentBody.tool_choice, "auto", "上游收到 tool_choice=auto");
  ok((sentBody.include ?? []).includes("reasoning.encrypted_content"), "上游收到 include=reasoning.encrypted_content");

  // 面板概览
  r = await fetch(base + "/panel/api?action=overview", { headers: admin });
  const ov = await r.json();
  ok(ov.accounts.total === 1 && ov.keys >= 1, "概览统计（账号 1 个，Key 至少 1 个，含多模型白名单那条）");

  /*
   * 客户端上传请求体中途断开：不能记成 502 handler_error，应记 499/client_error/client_aborted，
   * 运行日志只记一条 info；否则用户取消/代理断线会在面板上冒出一条吓人的"请求处理异常"。
   */
  {
    const http = await import("node:http");
    const u = new URL(base + "/v1/responses");
    await new Promise<void>((resolve) => {
      const cref = http.request({
        hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search, method: "POST",
        headers: {
          authorization: "Bearer " + key.key, "content-type": "application/json", "content-length": "999999",
          "user-agent": "codex_cli_rs/0.172.0 (Windows 11; x86_64)", originator: "codex_cli_rs"
        }
      });
      cref.on("error", () => { /* 预期：destroy 触发 ECONNRESET */ });
      cref.write('{"model":"gpt-5.1-codex","stream":true,"input":[');
      setTimeout(() => { cref.destroy(); resolve(); }, 250);
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
  }

  /*
   * 日志唯一性：等兜底日志的窗口（4s）过去，再确认每条请求只有一行。
   * 之前的坑是 v1 与路由各生成一个 reqId，去重失效 → 每次请求两行。
   */
  await new Promise((res2) => setTimeout(res2, 5000));
  r = await fetch(base + "/panel/api?action=logs&limit=200", { headers: admin });
  const finalLogs = (await r.json()).logs ?? [];
  const ids = finalLogs.map((x: any) => x.reqId);
  eq(ids.length, new Set(ids).size, "每条请求只有一行日志（reqId 不重复）");
  const unlogged = finalLogs.filter((x: any) => x.errorCode === "unlogged");
  if (unlogged.length) console.log("  [debug] unlogged 行：" + unlogged.map((x: any) => x.protocol + "/" + x.status + "/" + x.reqId + "/" + String(x.detail).slice(0, 60)).join(" | "));
  eq(unlogged.length, 0, "没有残留的 unlogged 占位日志");
  ok(finalLogs.filter((x: any) => x.totalTokens > 0).length >= 1, "真实日志（带 token 用量）确实落库了");
  const withTtft = finalLogs.filter((x: any) => typeof x.ttftMs === "number" && x.ttftMs > 0);
  ok(withTtft.length >= 1, "首字耗时落库（TTFT > 0）");
  ok(withTtft.every((x: any) => x.ttftMs <= x.latencyMs), "首字耗时不会大于总耗时");

  const abortedRow = finalLogs.find((x: any) => x.errorCode === "client_aborted");
  ok(abortedRow?.status === 499 && abortedRow?.outcome === "client_error", "客户端中途断开记为 499/client_error/client_aborted，不是 502 handler_error");
  ok(!finalLogs.some((x: any) => x.errorCode === "handler_error" && String(x.detail).includes("client aborted")), "client aborted 不再被记成网关内部异常");
  r = await fetch(base + "/panel/api?action=runtimeLogs&limit=200", { headers: admin });
  const rl = (await r.json()).logs ?? [];
  ok(rl.some((x: any) => x.level === "info" && String(x.msg).includes("客户端提前结束")), "客户端断开在运行日志里只记 info");
  ok(!rl.some((x: any) => x.level === "error" && String(x.msg).includes("client aborted")), "client aborted 不再出现在运行日志 error");

  await app.close();
  await mock.close();

  /*
   * 流式乱码回归：让上游把中文/emoji 按 7 字节切开（TCP 分片不按字符边界）。
   * 每个 chunk 各自 toString("utf8") 会产出 U+FFFD（「���」），必须用 StringDecoder 增量解码。
   */
  console.log("\n[smoke] UTF-8 分片（流式不乱码）");
  {
    const tmpU = mkTmp("cgw-utf8-");
    const mockU = await startMock({ utf8Split: true });
    const appU = await createApp({
      PORT: "0", HOST: "127.0.0.1", DATA_DIR: tmpU, UPSTREAM_BASE: mockU.url,
      IP_CHECK: "off", ADMIN_TOKEN: "adm_test", CG_ENV_FILE: "", CG_CONFIG: path.join(TMPBASE, "test-config-utf8.yaml"), LOG_LEVEL: "error",
      PROBE_ENABLED: "off", USAGE_POLL_SEC: "999999", TOKEN_REFRESH_INTERVAL_SEC: "999999", MODEL_VALIDATION: "strict"
    });
    const baseU = "http://" + (await appU.listen(0, "127.0.0.1"));
    const adminU = { "x-admin-token": "adm_test", "content-type": "application/json" };
    await fetch(baseU + "/panel/api?action=account.create", { method: "POST", headers: adminU, body: JSON.stringify({ apiKey: "sk-u" }) });
    const keyU = await (await fetch(baseU + "/panel/api?action=key.create", { method: "POST", headers: adminU, body: JSON.stringify({ name: "u" }) })).json();
    const hdrU = { authorization: "Bearer " + keyU.key, "content-type": "application/json", "user-agent": "codex_cli_rs/0.172.0", originator: "codex_cli_rs" };
    const EXPECT = "中文流式测试，乱码不该出现😀";

    /* chat 流式：网关要重新编码成 chat chunk，最容易踩这个坑 */
    let ru = await fetch(baseU + "/v1/chat/completions", { method: "POST", headers: hdrU, body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, messages: [{ role: "user", content: "hi" }] }) });
    const chatText = await ru.text();
    const deltas: string[] = [];
    for (const mm of chatText.matchAll(/data: (.+)/g)) {
      try { const j = JSON.parse(mm[1]); const d = j?.choices?.[0]?.delta?.content; if (d !== undefined) deltas.push(d); } catch { /* ignore */ }
    }
    const joined = deltas.join("");
    ok(!joined.includes("\uFFFD"), "chat 流式没有 U+FFFD 乱码");
    eq(joined, EXPECT, "chat 流式中文字符与 emoji 完整（跨块半个字符被拼回来了）");

    /* responses 流式：逐字节透传，不能被旁路嗅探拖累 */
    ru = await fetch(baseU + "/v1/responses", { method: "POST", headers: hdrU, body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, input: "hi" }) });
    const rsText = await ru.text();
    ok(!rsText.includes("\uFFFD"), "responses 透传没有 U+FFFD 乱码");
    ok(rsText.includes(EXPECT), "responses 透传里完成文本完整（含 emoji）");

    /* 日志：usage 与首字都要正常落库（嗅探器在分片下也能拿到完整帧） */
    await new Promise((res2) => setTimeout(res2, 2500));
    const lr = await (await fetch(baseU + "/panel/api?action=logs&limit=10", { headers: adminU })).json();
    const chatLog = lr.logs.find((x: any) => x.protocol === "chat" && x.outcome === "ok");
    ok(!!chatLog, "chat 请求有成功日志");
    eq(chatLog?.inputTokens, 100, "chat 日志 usage 输入 token 正确（分片下嗅探器仍能解出 completed 帧）");
    eq(chatLog?.outputTokens, 12, "chat 日志 usage 输出 token 正确");
    ok(typeof chatLog?.ttftMs === "number" && chatLog.ttftMs >= 0, "chat 日志有首字耗时");
    const rsLog = lr.logs.find((x: any) => x.protocol === "responses" && x.outcome === "ok");
    eq(rsLog?.outputTokens, 12, "responses 流式日志 usage 正确（以前按块抽 usage 会丢）");

    await appU.close();
    await mockU.close();
    fs.rmSync(tmpU, { recursive: true, force: true });
  }

  // 掺水场景：上游谎报 gpt-4o-mini
  const tmp2 = mkTmp("cgw2-");
  const mock2 = await startMock({ downgradeTo: "gpt-4o-mini" });
  const app2 = await createApp({
    PORT: "0", HOST: "127.0.0.1", DATA_DIR: tmp2, UPSTREAM_BASE: mock2.url,
    IP_CHECK: "off", ADMIN_TOKEN: "adm_test", CG_ENV_FILE: "", CG_CONFIG: path.join(TMPBASE, "test-config.yaml"), LOG_LEVEL: "error",
    PROBE_ENABLED: "off", USAGE_POLL_SEC: "999999", TOKEN_REFRESH_INTERVAL_SEC: "999999", FINGERPRINT_UA_VERSION: "0.9.0"
  });
  const base2 = "http://" + (await app2.listen(0, "127.0.0.1"));
  await fetch(base2 + "/panel/api?action=account.create", { method: "POST", headers: admin, body: JSON.stringify({ apiKey: "sk-up" }) });
  r = await fetch(base2 + "/panel/api?action=key.create", { method: "POST", headers: admin, body: JSON.stringify({ name: "t" }) });
  const key2 = await r.json();
  await fetch(base2 + "/v1/responses", {
    method: "POST", headers: { ...clientHeaders, authorization: "Bearer " + key2.key },
    body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, input: [] })
  }).then((x) => x.text());
  await new Promise((r3) => setTimeout(r3, 150));
  r = await fetch(base2 + "/panel/api?action=logs&audit=mismatch", { headers: admin });
  const mm = await r.json();
  ok(mm.logs.length === 1 && mm.logs[0].responseModel === "gpt-4o-mini", "掺水被识别为 mismatch");

  await app2.close();
  await mock2.close();

  // 额度耗尽 → 封印
  const tmp3 = mkTmp("cgw3-");
  const mock3 = await startMock({ failStatus: 429 });
  const app3 = await createApp({
    PORT: "0", HOST: "127.0.0.1", DATA_DIR: tmp3, UPSTREAM_BASE: mock3.url,
    IP_CHECK: "off", ADMIN_TOKEN: "adm_test", CG_ENV_FILE: "", CG_CONFIG: path.join(TMPBASE, "test-config.yaml"), LOG_LEVEL: "error",
    PROBE_ENABLED: "off", USAGE_POLL_SEC: "999999", TOKEN_REFRESH_INTERVAL_SEC: "999999", FINGERPRINT_UA_VERSION: "0.9.0"
  });
  const base3 = "http://" + (await app3.listen(0, "127.0.0.1"));
  await fetch(base3 + "/panel/api?action=account.create", { method: "POST", headers: admin, body: JSON.stringify({ apiKey: "sk-up" }) });
  r = await fetch(base3 + "/panel/api?action=key.create", { method: "POST", headers: admin, body: JSON.stringify({ name: "t" }) });
  const key3 = await r.json();
  r = await fetch(base3 + "/v1/responses", {
    method: "POST", headers: { ...clientHeaders, authorization: "Bearer " + key3.key },
    body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, input: [] })
  });
  await r.text();
  r = await fetch(base3 + "/panel/api?action=accounts", { headers: admin });
  const accs = await r.json();
  eq(accs.accounts[0].status, "exhausted", "429 usage_limit_reached → 封印");

  await app3.close();
  await mock3.close();

  /*
   * 回归：401 后刷新失败，chat 绝不能挂死。
   * 旧实现把 401 的错误体读掉后，刷新失败又去 await 同一个已经读空的流 → 永远 pending，
   * 客户端（尤其是 new-api 这种中间层）一直等到超时；日志里只有 4 秒后的 unlogged 占位。
   */
  console.log("\n[smoke] 401 刷新失败不挂死（chat / responses）+ 日志落库");
  {
    const tmp4 = mkTmp("cgw4-");
    const mock4 = await startMock({
      failStatus: 401,
      failBody: { error: { message: "Provided authentication token is expired. Please try signing in again.", type: "invalid_request_error", param: null, code: "token_expired", status: 401 } }
    });
    const app4 = await createApp({
      PORT: "0", HOST: "127.0.0.1", DATA_DIR: tmp4, UPSTREAM_BASE: mock4.url,
      IP_CHECK: "off", ADMIN_TOKEN: "adm_test", CG_ENV_FILE: "", CG_CONFIG: path.join(TMPBASE, "test-config.yaml"), LOG_LEVEL: "error",
      PROBE_ENABLED: "off", USAGE_POLL_SEC: "999999", TOKEN_REFRESH_INTERVAL_SEC: "999999", FINGERPRINT_UA_VERSION: "0.9.0",
      SSE_IDLE_TIMEOUT_MS: "5000", STREAM_POLICY: "aggregate"
    });
    const base4 = "http://" + (await app4.listen(0, "127.0.0.1"));
    await fetch(base4 + "/panel/api?action=account.create", { method: "POST", headers: admin, body: JSON.stringify({ apiKey: "sk-up" }) });
    const key4 = await (await fetch(base4 + "/panel/api?action=key.create", { method: "POST", headers: admin, body: JSON.stringify({ name: "t401" }) })).json();
    const hdr4 = { ...clientHeaders, authorization: "Bearer " + key4.key };

    /* chat：API Key 账号没有 refresh_token，刷新必然失败——旧代码在这里无限等 */
    const t401 = Date.now();
    const r4 = await Promise.race([
      fetch(base4 + "/v1/chat/completions", { method: "POST", headers: hdr4, body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, messages: [{ role: "user", content: "hi" }] }) }),
      new Promise((resolve) => setTimeout(() => resolve(null), 4000))
    ]);
    ok(r4 !== null, "chat 401+刷新失败：4 秒内返回，没有挂死（旧实现会永远 pending）");
    if (r4) {
      const j4 = await (r4 as any).json();
      eq((r4 as any).status, 401, "chat 把上游 401 原样回给客户端");
      eq(j4.error?.code, "token_expired", "错误码带出上游 token_expired（不是笼统 500）");
      ok(Date.now() - t401 < 4000, "而且是真的很快返回");
    }

    /* chat 已经把账号冷却 10 分钟；先解除冷却，让 responses 自己走一遍 401 → 刷新失败 → 回 401 的路径 */
    await fetch(base4 + "/panel/api?action=account.update", {
      method: "POST", headers: admin, body: JSON.stringify({ id: 1, action: "revive" })
    });
    /* responses：同一账号 401 后刷新失败 → 冷却 10 分钟（相对秒数），并把上游 401 原样回给客户端
       （以前 refresh 失败后 continue 到"没有可用账号"变成 503，中间层看不到真实原因） */
    const rr4 = await fetch(base4 + "/v1/responses", { method: "POST", headers: hdr4, body: JSON.stringify({ model: "gpt-5.1-codex", stream: true, input: [] }) });
    const rr4j = await rr4.json();
    eq(rr4.status, 401, "responses 刷新失败时把上游 401 原样返回（不是含糊的 503）");
    eq(rr4j.error?.code, "token_expired", "responses 错误码也带出 token_expired");
    ok(!!rr4j.error, "responses 有结构化错误体");
    await new Promise((res2) => setTimeout(res2, 200));
    const acc4 = ((await (await fetch(base4 + "/panel/api?action=accounts", { headers: admin })).json()).accounts ?? [])[0];
    const now4 = Math.floor(Date.now() / 1000);
    ok(acc4.cooldownUntil > now4 && acc4.cooldownUntil < now4 + 3600, "401 后冷却截止时间在 now+10 分钟内（不是 2083 年）：" + acc4.cooldownUntil);

    /* 日志：401 的 chat 必须有真实一行（errorCode=token_expired），不能只剩 unlogged 占位 */
    await new Promise((res2) => setTimeout(res2, 500));
    const logs4 = ((await (await fetch(base4 + "/panel/api?action=logs&limit=50", { headers: admin })).json()).logs ?? []);
    const chat401 = logs4.find((x: any) => x.protocol === "chat" && x.status === 401);
    ok(!!chat401, "401 的 chat 请求有真实日志行");
    eq(chat401?.errorCode, "token_expired", "日志 errorCode 是上游 token_expired");
    eq(chat401?.outcome, "upstream_error", "日志 outcome=upstream_error");
    ok(!!String(chat401?.detail ?? "").includes("stream=1"), "chat 日志带请求摘要（stream/msgs/tools）");

    /* /v1/models 与 /v1/models/:id 进日志（以前完全不记；:id 还引用了未定义的 startedAt） */
    const m4 = await fetch(base4 + "/v1/models", { headers: { authorization: "Bearer " + key4.key } });
    eq(m4.status, 200, "GET /v1/models 正常 200");
    const m4b = await fetch(base4 + "/v1/models/no-such-model", { headers: { authorization: "Bearer " + key4.key } });
    eq(m4b.status, 404, "GET /v1/models/:id 不存在 → 404（不再 ReferenceError 空 500）");
    await fetch(base4 + "/v1/usage", { headers: { authorization: "Bearer " + key4.key } }).then((x) => x.text());
    await new Promise((res2) => setTimeout(res2, 300));
    const logs4b = ((await (await fetch(base4 + "/panel/api?action=logs&limit=100", { headers: admin })).json()).logs ?? []);
    ok(logs4b.some((x: any) => x.protocol === "models" && x.status === 200), "GET /v1/models 进了请求日志");
    ok(logs4b.some((x: any) => x.protocol === "models" && x.status === 404 && x.errorCode === "model_not_found"), "GET /v1/models/:id 的 404 也进日志");
    ok(logs4b.some((x: any) => x.protocol === "usage"), "GET /v1/usage 进了请求日志");
    const unlogged4 = logs4b.filter((x: any) => x.errorCode === "unlogged");
    if (unlogged4.length) console.log("  [debug] unlogged：" + unlogged4.map((x: any) => x.protocol + "/" + x.sub).join(" | "));
    eq(unlogged4.length, 0, "401 / models / usage 场景没有 unlogged 占位残留");

    await app4.close();
    await mock4.close();
    fs.rmSync(tmp4, { recursive: true, force: true });
  }
}

export async function runAll(): Promise<{ pass: number; fail: number; failures: string[] }> {
  console.log("CodexGate 测试开始");
  await renderStaticChecks(ok, eq);
  await unitTests();
  await smokeTests();
  console.log("\n结果：通过 " + pass + " / 失败 " + fail);
  return { pass, fail, failures };
}

if ((import.meta as any).main) {
  runAll().then((r) => process.exit(r.fail ? 1 : 0)).catch((e) => { console.error(e); process.exit(1); });
}
