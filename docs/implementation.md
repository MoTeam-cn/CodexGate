## 引入路径约定

JS/TS/Vue 里**不写相对路径**，一律用别名：

| 范围 | 写法 | 配置位置 |
|---|---|---|
| 服务端 `apps/server/**` | `#server/store/db.ts` | `apps/package.json` 的 `imports` 字段 |
| 测试 `apps/test/**` | `#test/mock-upstream.ts`、`#server/app.ts` | 同上 |
| 前端 `apps/web/src/**` | `@/i18n/index.ts` | `web/vite.config.ts` alias + 两份 tsconfig 的 `paths` |

例外只有 CSS 的 `@import`（CSS 没有别名机制）。
`test/static-checks.ts` 里有断言兜底：出现 `import "./x"` 或 `from "../x"` 直接测试失败。

# 实现说明（v0.3：Fastify 5 插件化 + Vue 3）

代码在 `apps/server`，前端在 `apps/web`，测试在 `apps/test`。
设计动机见 [DESIGN.md](DESIGN.md)，上游契约见 [codex-wire.md](codex-wire.md)。

## 目录

```text
apps/
  package.json             fastify / fastify-plugin / @fastify/static
  server/
    index.ts               入口：读 .env → createApp → listen
    app.ts                 装配（db/logger/pool/models/oauth/egress/定时器）+ listen/close
    http/
      fastify-app.ts       组装 4 个插件 + setErrorHandler + setNotFoundHandler + WS 降级
      raw.ts               reply.hijack() 的唯一收敛点
      plugins/v1.ts        /v1/**，SSE 与自管 body 走 route 级 onRequest
      plugins/secure-api.ts /panel/api（ECDH 信封 + 本机旧式 ?action=）
      plugins/panel-static.ts @fastify/static / sendFile / 无产物时 503 纯文本
    routes/{responses,chat,images,models}.ts  业务（Node 原生 req/res）
    upstream/{headers,request,h2,sse,normalize,decode}.ts
    pool/ audit/ translate/ store/ net/ guard.ts auth.ts oauth.ts models.ts config.ts constants.ts
    crypto/{handshake,vault}.ts 面板 ECDH 会话 / 落盘 AES-256-GCM（master.key）
    store/secrets-migrate.ts    老库明文令牌启动时自动补加密
  web/                     Vue 3 + Vite + naive-ui（dist 由 @fastify/static 托管）
  test/                    run-all.ts（122 断言）/ mock-upstream.ts / static-checks.ts
tools/rustls-transport/    可选边车（rustls 出口）
```

## Fastify 结构：插件 + 一处 hijack

`buildFastify()` 只做组装：

```ts
const f = Fastify({ logger: false, bodyLimit, trustProxy: false });
f.addHook("onRequest", ...)                     // 唯一全局 hook：WS 升级 → 400
f.register(v1Plugin, { ctx })                   // /v1/**
f.register(secureApiPlugin, { ctx })            // /panel/api（加密通道）
f.register(panelStaticPlugin, { distDir })      // 面板静态资源
f.setErrorHandler(...); f.setNotFoundHandler(...)
```

流式 / 自管 body 的路由用 route 级 `onRequest` + `reply.hijack()`：

```ts
f.post("/v1/responses", {
  onRequest: raw(async (req, res) => {
    const state = gate(res, req);               // 鉴权失败直接写原生 res
    if (!state) return;
    await handleResponses(ctx, req, res, state);
  })
}, async () => {});                              // 占位 handler，不会被执行
```

理由：Fastify 的 content-type 解析在 handler 之前把流读走，而我们要保留原始字节（SSE 不重编码）、
自己决定 `accept-encoding` 与解压、自己限流。`reply.hijack()` 是 Fastify 为这类场景提供的官方逃生口。

## 一次 POST /v1/responses 的路径

```text
 1. onRequest 抢流（WS 升级 → 400 unsupported_transport）
 2. 鉴权：Bearer sk-cgw-… → sha256 查库
 3. 身份守卫（GUARD_MODE=strict 校验 UA/originator）
 4. 读 body（MAX_BODY_BYTES）
 5. BODY_NORMALIZE：去 chat 字段 → store=false → tool_choice=auto → include+=reasoning.encrypted_content
 6. 模型校验 / 上下文守卫 / Key 白名单
 7. 会话键：thread-id → session-id → prompt_cache_key
 8. scheduler.pick()：粘性命中 / strict 409 / strip 换号 / 加权轮询
 9. credentials.ensure()：JWT 剩余 < lead 就刷新（并发去重）
10. buildOutboundHeaders：剥凭据 → 身份注入 → 协议注入 → 指纹收敛 → turn-state 跨号剥离
11. HEADER_MODE 归一化：白名单 + 强制 accept-encoding: gzip, zstd
12. callUpstream：ALPN 首 h2 → HTTP/2（h2.ts，失败回落 HTTP/1.1）；TLS 走 rustls 参数或边车
13. 非 200 → classifyFailure → 封印 / 冷却换号 / 原样回
14. 200 → decodeStream（gzip/zstd 自解）→ turn-state / 降级标记 / x-request-id → SSE 写回
    → 旁路嗅探模型自报、六维 usage、限流头、service_tier
15. 收尾 → request_logs（含 model_audit / engine_ok / service_tier / reasoning_effort / prompt_fingerprint）
```

## 传输层：h2 与 rustls 对齐

`upstream/h2.ts`：当 `UPSTREAM_ALPN` 首项是 `h2` 时用 `node:http2` 说 HTTP/2（与 reqwest 默认一致），
连接阶段失败（ALPN 不是 h2 / 握手错）才回落 HTTP/1.1，且只对 `H2SetupError` 回落，避免重复发包。

TLS 参数集中在 `net/proxy.ts` 的 `tlsConnectOptions()`：

```text
minVersion/maxVersion  TLS_MIN/TLS_MAX
ciphers                rustls DEFAULT_CIPHER_SUITES 顺序
ecdhCurve              X25519MLKEM768:X25519:P-256:P-384
sigalgs                ECDSA项 + ed25519 + RSA-PSS项 + RSA项
ALPNProtocols          h2,http/1.1
secureOptions          NO_RENEGOTIATION | NO_COMPRESSION
```

`UPSTREAM_PROXY_TLS=terminated` 时，CONNECT 之后不再自己做 TLS（`connectVia(..., plaintextOnly)`），
交给 `tools/rustls-transport` 边车 —— 那样 ClientHello 由 rustls 生成，与 codex 同源。

## 三个踩过的坑（都已加回归测试）

1. **HTTP/2 客户端写 body 的顺序**：`session.request()` 的 `endStream` 默认是 `true`，
   有 body 时必须传 `{ endStream: false }` 并在等响应**之前**写出去；否则服务端永远等不到请求体，
   一直挂到超时，然后被 http/1.1 回落路径读成 `Parse Error`。
2. **`https.Agent` 不认构造参数里的 `createConnection`**：prototype 上的 `tls.connect` 会覆盖它，
   必须在 `new https.Agent(base)` 之后覆盖实例属性。否则代理形同虚设 —— 请求静默直连，
   症状是"配了代理但出口 IP 没变"、OAuth 照样被地区拦。回归测试：给死代理必须失败。
3. **hijack 之后必须自己兜错**：`reply.hijack()` 交回原生 res 后，handler 抛错 Fastify 帮不上忙，
   客户端会一直挂着（我漏实现一个 `models.etag()` 就复现了"请求永不返回"）。现在 `http/raw.ts` 统一 try/catch 并写 500。
4. **socks5 本地解析**：按 IP 请求会被代理按 IP 规则分流去直连，统一改成域名（远程解析）。
5. **h2 响应头前超时不能 `pt.destroy(new Error(...))`**：0.4.26/0.4.27 线上出现过
   `Error: upstream timeout ... Unhandled 'error' event on PassThrough instance` 把整个网关进程崩掉
   （`upstream/h2.ts` 超时定时器在 `await responsePromise` 期间触发，此时 PassThrough 还没交给调用方、
   没人监听 `error`）。现在响应头之前超时改为 reject 成 `H2SetupError`（上层回落 HTTP/1.1 重试），
   拿到响应头之后才允许带错误销毁；并给 PassThrough 挂一个兜底 `error` 监听防止未处理 error 崩进程。
   回归测试用本地 h2c 服务 + 极简 CONNECT 代理验证"响应头前超时 reject 且进程不崩 / 正常 h2 仍可用"。
6. **CONNECT 解析后必须 pause 再 unshift**：代理的 200 响应可能和上游数据粘在同一个 TCP chunk 里
   （例如 CONNECT 后马上到的明文 h2 SETTINGS）。旧 `httpConnect` 摘掉 `data` 监听后直接 `socket.unshift(rest)`，
   此时 stream 仍是 flowing，unshift 的数据会在当前循环里再次 emit、而这一刻没人监听 → 数据丢掉；
   h2 客户端收不到 SETTINGS，随后报 `Protocol error`。Linux CI 的 h2c 回归测试暴露了它。
   修复：`httpConnect` 在 unshift 前 `socket.pause()`，把 socket 交给 `tls.connect` / `http2.connect` 后由消费方 resume。

## 客户端断开（client aborted）与请求体错误

`http/body.ts` 的 `classifyClientBodyError()` 把"客户端上传请求体时自己断开/太慢"与"网关内部异常"分开
（`http/plugins/v1.ts` 兜底使用）：

- `client aborted`（客户端还没把 body 发完就断开）：请求日志记 `status=499`、`outcome=client_error`、
  `error_code=client_aborted`，运行日志只记一条 `info`（客户端提前结束）；**不再写 error**，
  也不再尝试回 502（客户端已经走了）。常见原因：用户取消、Codex 重试/切换请求、本地代理（如 v2rayN）断线。
- `body_timeout`（连上后 30 秒没把请求体发完）：`status=408`、`error_code=body_timeout`，运行日志 warn。
- 请求体超过上限：`status=413`、`error_code=body_too_large`。
- 其余逃逸异常仍是 `status=502`、`outcome=upstream_error`、`error_code=handler_error` + 运行日志 error，
  并会把错误尽量回给客户端。

Codex 客户端默认走系统代理（`respect_system_proxy` 特性默认关闭时用 reqwest 默认代理，不读 Windows
`ProxyOverride` 的局域网绕过），所以在 `192.168.1.11:43461` 这种局域网网关上会经过本机 v2rayN/xray；
proxy 抖动时 Codex 会收到空 body 的 503（`proxy-connection: close`）并重试/取消，网关侧就可能出现
`client aborted`。要让 Codex 直连局域网网关：在 `~/.codex/config.toml` 的 `[features]` 里加
`respect_system_proxy = true`（走 WinHTTP 系统代理 + 绕过表），或给 Codex 进程设置
`NO_PROXY=192.168.1.11`；两种都在 0.177.3 上用局域网 mock 验证过会直连（2026-12-16 实测）。

## 为什么 rustls 边车是"唯一"的完全对齐手段

codex 的 TLS 实现是 rustls（aws-lc-rs provider）。ClientHello 的**扩展顺序、GREASE、票据细节**
由实现决定，OpenSSL 无法复现。所以：

```text
套件表 / 组顺序 / 签名算法 / 版本 / ALPN / 不重协商  →  Node 可控，已对齐
扩展顺序 / GREASE / session_ticket 细节             →  只有换实现，故提供 rustls 边车
```

边车不要改 HTTP 语义（头/体仍由网关负责），只负责把 TLS 换成 rustls，然后字节中转。
校验工具：`node tools/fingerprint.mjs --connect`（打印我方参数 + 实连协商结果 + 边缘看到的 ip/loc/tls/kex）。

## 前端按钮加载态：按 key 隔离

`web/src/busy.ts` 的 `useBusy()` 维护一个 key 集合，每个动作用独立 key：
`busy.is("usage:" + id)`、`busy.is("probe:" + model)`、`busy.is("net.test")`……
之前 Settings 的"测试连通性"和"出口自检"共用一个 `testing`，点一个另一个也转圈，现在不会了。

## 模型拉取为什么慢、怎么让它不阻塞

- 登录成功后台预热该账号模型（`refreshAccount` fire-and-forget），登录接口不再等模型
- `refresh()` 拉多个账号用 `Promise.all` 并发，不串行排队
- `GET /v1/models` 首次无快照时最多等 3 秒，超时就先回空并继续后台拉，避免把客户端拖死
- 面板"刷新模型"按钮显示**实时秒数**，结果里回 `tookMs`，服务端日志也打「模型目录已更新：N 个（xms）」

## 模型清单的展示取舍

一个账号能拉出 12+ 个模型，全铺在弹窗里根本看不清。现在的做法：
默认只露 6 行 → 搜索框实时过滤 → 「展开其余 N 个模型」。
每行右侧的"测试"按钮用独立 key（`probe:<account>:<model>`），点一个不会牵连其他行；
结果区展示判定 / 总耗时 / 首字耗时 / HTTP 状态 / 上游自报模型（与请求是否一致）/ 题目 / 期望 / 回答。

## 按账号模型目录

- `store/models.ts`：`account_models(account_id, body, etag, fetched_at)`，一个账号一份
- `ModelsService`：`entriesFor / slugsFor / preferredFor`（账号维度）、`unionEntries / slugs / firstSlug`（并集维度）、
  `listForPanel(accountId?)`（面板）、`refreshAccount(id)` / `refresh()`（后者遍历健康账号，最多 5 个）
- 没有 `defaultModel` 配置：请求兜底用 `firstSlug()`，探活循环用 `preferredFor(accountId)`
- 删账号时同步删掉它的模型快照

## 用量解析

`pool/usage.ts` 的 `parseUsageSnapshot()` 是唯一入口（`/wham/usage` 与面板共用）：

- 窗口统一成秒（`limit_window_seconds`），旧字段 `limit_window_minutes` 也兼容
- `reset_at` 缺失时用 `reset_after_seconds` + 当前时间推算；毫秒时间戳自动降级成秒
- `credits.balance` 保持 `null`（不转成 0 或 "null" 字符串），界面按 `unlimited / balance / has_credits` 三态展示
- `model_usage` 是字典，转成数组方便渲染
- 结果写 `accounts.usage_norm`（JSON），面板接口直接回结构体；老数据用 `usage_raw` 现场解析兜底

## 请求规范化

`upstream/normalize.ts` 三段：

- `canonical` 头白名单（默认）：只留 Codex 会发的头；`accept-encoding` 被强制成 `gzip, zstd`；
  剥 `x-stainless-*`/`anthropic-*`/`sec-fetch-*`/`sec-ch-*`/`accept-language`/`referer`/`priority`/`x-forwarded-*`
- `union`：白名单 + 其他 `x-*`（兼容），`off`：原样透传（排障）
- 体归一：只留 Responses 合法字段；`store=false`；`tool_choice=auto`；`include+=reasoning.encrypted_content`；
  有 tools 时 `parallel_tool_calls=true`
- 响应解码：发了 gzip/zstd 就自己解，并删 `content-encoding/content-length`（审计能看明文，下游不会二次解压）

## 配置分层与热更新

- `config.yaml` 分 `hot` / `restart` 两段（键表见 `server/config-file.ts` 的 `HOT_KEYS` / `RESTART_KEYS`）
- 启动顺序：`config.yaml` → 环境变量覆盖 → 数据库 `hot.*` 覆盖层 → `loadConfig`
- 面板 `settings.set` 只接受 hot 键：改 `cfg` 内存值 → 落库 → 回写 `config.yaml` 对应行 → 换代理时清 h2 会话池
- restart 键会被拒绝并返回 `restart_required`，提示改文件

## 出口自检

`GET https://{上游主机}/cdn-cgi/trace`，失败依次退 `auth.openai.com`、`api.openai.com`。
解析 `ip/loc/colo/tls/http/warp/gateway`，判定：直连 IP == 代理 IP（代理没生效）、
`loc` 命中黑名单、`warp`/`gateway` 不是 off。报告落 `settings.egressReport`，面板概览显示。

## 防降智三列

`service_tier`（上游自报档位）、`reasoning_effort`（请求档位）、`prompt_fingerprint`（model+tools+输入指纹）。
请求档位与自报档位不一致 → `detail=tier_downgrade A->B` + 运行日志告警。

## 测试

```bash
cd apps && node test/run-all.ts     # 122 项断言
```

端到端用 `apps/test/mock-upstream.ts`（可切换"谎报模型""429 耗尽"），断言包含"上游实际收到的头和体"。
前端用 `@vue/compiler-sfc` 编译 9 个 SFC、`@babel/parser` 校验 7 个 TS 文件（本机沙箱起不了 esbuild）。
