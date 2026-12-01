# CodexGate

[![docker](https://github.com/MoTeam-cn/CodexGate/actions/workflows/docker.yml/badge.svg)](https://github.com/MoTeam-cn/CodexGate/actions/workflows/docker.yml)
[![ci](https://github.com/MoTeam-cn/CodexGate/actions/workflows/ci.yml/badge.svg)](https://github.com/MoTeam-cn/CodexGate/actions/workflows/ci.yml)
[![ghcr](https://img.shields.io/badge/ghcr.io-moteam--cn%2Fcodexgate-blue)](https://github.com/MoTeam-cn/CodexGate/pkgs/container/codexgate)


把多个 ChatGPT（Codex）账号聚合成号池，对外只暴露标准 OpenAI 协议。
**Fastify 5（插件化）+ Vue 3 + naive-ui + TypeScript**。

```text
codex-gateway/
  apps/                     ← 应用
    package.json            运行时依赖：fastify / fastify-plugin / @fastify/static
    server/                 Fastify 5 后端（TS 直跑，无构建）
      http/
        fastify-app.ts      组装（4 个插件 + 全局错误处理 + WS 降级）
        raw.ts              reply.hijack() 收敛点
        plugins/health.ts   /healthz、/（response schema）
        plugins/v1.ts       /v1/**（SSE 路由用 route 级 onRequest）
        plugins/panel-api.ts
        plugins/panel-static.ts  @fastify/static + SPA 回退 + 无产物回退
      routes/ pool/ audit/ store/ translate/ upstream/ net/
    web/                    Vue 3 + Vite + naive-ui
    test/                   122 项断言
  docs/
  tools/
    fingerprint.mjs         看我们发出去的指纹 / 实连看协商结果
    rustls-transport/       可选边车：ClientHello 交给 rustls
    fetch-deps.mjs          无 npm 时应急装包
```

## 生图模型（不在 /models 里，靠常量 + 白名单）

codex 客户端把生图模型写死在源码里（`IMAGE_MODEL = "gpt-image-2"`），`/models` 不会返回 image 模型。
所以网关：

- `imageModel`（默认 `gpt-image-2`）是"请求没写 model 时用哪个"
- `imageModels`（默认 `gpt-image-2,gpt-image-1.5,gpt-image-1`）是**允许转发的白名单**，
  清单外的 model 直接 404，不再"调用方传啥就转发啥"
- 面板「设置 → 模型与生图」里可以从白名单里选，并有「测试生图」按钮真发一次请求验证

## 前端交互约定

- **API Key 的模型白名单**：多选下拉，选项来自号池并集（`/v1/models` 的内容），可搜索、可自定义输入，
  支持多模型；号池还没有模型时会提示"先去号池登录账号"
- **操作列按空间自适应**：容器 ≥1080px 时"详情 / 模型探活 / 刷新额度 / 恢复 / 删除"全部平铺，
  窄了才收进「⋯」下拉（不是无条件折叠）
- **模型清单**：行内只有"名字 + 上下文标签 + 每个思考等级标签 + 测试"，展开/收起固定在列表底部，
  展开后不用再往下滑
- **顶部**：header 常驻置顶；最上面两条进度条——细的是页面滚动位置，亮的是请求/资源加载；
  右上角显示当前请求数与加载状态

## 前端结构（视图只放视图代码）

```
apps/web/src/
├─ views/            只做拼装：Accounts.vue 89 行、Settings.vue 89 行
├─ composables/      逻辑：useAccounts / useOAuthLogin / useProbe / useSettings
├─ components/
│  ├─ accounts/      AddAccountModal · ProbeModal · ModelTestList · AccountDetailModal · AccountMobileList · UsageBar
│  └─ settings/      NetworkSection · FingerprintSection · ModelSection · RestartSection
├─ columns/          NDataTable 列定义（表格交互不写在视图里）
├─ styles/           base.css · scrollbar.css · transitions.css（styles.css 只做 @import）
├─ labels.ts         全站中文词表（枚举 → 文案）
├─ busy.ts           按 key 的加载态（useBusy）
└─ api.ts            面板接口封装
```

约定：**单个文件不超过 300 行**；视图里不写业务逻辑与样式；组件一律优先复用 naive-ui
（NDataTable / NModal / NDescriptions / NCollapse / NProgress / NSelect / NTabs / NSteps / NTag / NEmpty / NSpin / NSwitch / NAlert / NGrid）。

## 模型与探活（没有"默认模型"这一项）

模型列表**按账号**从上游 `GET /models?client_version=` 实时拉取（不同套餐能看到的模型不一样），
落在 `account_models` 表里，同时维护一份并集给 `/v1/models` 用。因此：

- 配置里**没有** `defaultModel`；请求没写 model 时用并集里第一个，探活循环用"该账号的首选模型"（优先带 codex 的）
- 探活不再是全局一个模型：面板 → 号池 → 「模型/探活」弹窗里，从**这个账号自己的列表**里选模型，
  点「开始测试」看结果（判定 / 延迟 / HTTP 状态 / 题目 / 期望答案 / 模型回答 / 说明），也可以逐个模型快速测试
- **探活必须走流式**：上游 `/responses` 对 `stream:false` 直接回 400「Stream must be set to true」，
  探活现在发 `stream:true` 并解析 SSE，能拿到首字耗时、上游自报模型（顺手校验有没有掺水）和 token 用量
- 上下文窗口**原样显示**上游的 `context_window`（千分位），并额外显示 `max_context_window`，不做 `500k` 这种换算
- 上游回 `model_not_found`（例如「The 'gpt-5.1-codex' model is not supported when using Codex with a ChatGPT account」）时，
  面板会直说"该账号不支持这个模型，请从模型列表里换一个再测"，而不是把原始 JSON 甩在 `got` 字段里

## 额度与用量展示

`GET /wham/usage` 的真实响应会被规范化成一份快照（`accounts.usage_norm`）并落库，面板直接消费结构化字段：

| 字段 | 含义 |
|---|---|
| `plan_type` | 套餐（team/plus/pro… → 团队版/Plus/Pro…） |
| `rate_limit.primary_window` / `secondary_window` | 已用百分比、窗口时长（5 小时 / 7 天）、重置时间（绝对 + "3 小时后重置"） |
| `rate_limit.allowed` / `limit_reached` | 是否可调用、是否触达限流上限 |
| `credits` | `unlimited` → 「无限额度」；`balance` 为 `null` → 「按套餐计费」，**不会把 null 甩到界面上**；`has_credits=false` → 「无额度」 |
| `spend_control` | 是否触达消费上限、个人上限 |
| `rate_limit_reset_credits` | 限流重置券可用张数 |
| `model_usage` | 每个模型的可用性（`gpt-6-astra` 这类） |

号池列表直接显示 5 小时 / 7 天两条进度条 + 额度状态；点「详情」能看到套餐、额度、调用开关、消费控制、重置券、
模型可用性、更新时间，以及可展开的**上游原始响应**。

## Docker / GHCR

镜像：`ghcr.io/moteam-cn/codexgate`，基础镜像 **`node:24-bookworm-slim`**（官方 Node.js slim，多阶段构建，
运行时非 root，`/data` 卷持久化数据库与 config.yaml）。

```bash
# 拉取（main / latest / vX.Y.Z / sha-xxxx）
docker pull ghcr.io/moteam-cn/codexgate:latest

# 跑起来：数据放卷里，面板密钥固定
docker run -d --name codexgate \
  -p 8787:8787 \
  -e ADMIN_TOKEN=cgk-换成你的密钥 \
  -e IP_CHECK=warn \
  -v codexgate-data:/data \
  --restart unless-stopped \
  ghcr.io/moteam-cn/codexgate:latest
```

docker compose（`deploy/docker-compose.yml` 同款）：

```yaml
services:
  codexgate:
    image: ghcr.io/moteam-cn/codexgate:latest
    ports: ["8787:8787"]
    environment:
      ADMIN_TOKEN: cgk-换成你的密钥
      IP_CHECK: warn
      TZ: Asia/Shanghai
    volumes:
      - codexgate-data:/data
    restart: unless-stopped
volumes:
  codexgate-data:
```

> 仓库是私有的，GHCR 包默认继承私有可见性。别人要拉就先登录，或把包的可见性改成 Public
> （GitHub → 个人/组织设置 → Packages → codexgate → Change visibility）：
>
> ```bash
> echo <带 read:packages 的 PAT> | docker login ghcr.io -u <你的用户名> --password-stdin
> ```

面板：`http://<host>:8787/panel`**（首次访问会让你设置面板口令）**，**不占用根域**。
挂载路径由 `panelPath` 控制（默认 `/panel`，可用 `PANEL_PATH` 环境变量或 config.yaml 改，需重启），
面板接口全部跟着走：`{panelPath}/api/handshake`、`{panelPath}/api`。

前端是哈希路由，刷新不会丢当前页：`/panel/#/accounts`、`#/keys`、`#/logs`、`#/settings`、`#/overview`、`#/sticky`、`#/runtime`。
**不存在的 hash 路由 → 404 页，不会兜底首页**；不存在的 HTTP 路径也返回 404（浏览器请求给一张带面板入口的 HTML 页，接口请求给 JSON）。
根域只保留 `/v1`（客户端 API）与 `/healthz`。
首次启动会在 `/data/config.yaml` 生成带注释的配置；改「需重启」的项要重建容器。

自建镜像：

```bash
docker build -t codexgate:local .
docker run -d -p 8787:8787 -e ADMIN_TOKEN=dev -v "$PWD/data:/data" codexgate:local
```

## 初始化与登录（没有环境变量密钥）

第一次打开网页会让你**设置面板口令**：口令只以 scrypt 哈希存库，服务端也拿不回明文。
浏览器与服务器之间的所有请求都走 **ECDH(P-256) + HKDF + AES-256-GCM** 加密通道，
口令和令牌都不以明文出现（详见 [docs/security.md](docs/security.md)）。

忘了口令（只能命令行重置）：

```bash
node server/cli.ts status          # 是否初始化 / 身份指纹 / 票据数
node server/cli.ts reset-key       # 清口令 → 下次访问重新初始化
node server/cli.ts set-key <口令>   # 直接设新口令
node server/cli.ts reset-all --yes # 彻底重置（删库 + 主密钥 + 身份密钥）
```

登录后可在「设置 → 安全」里改口令、退出登录、查看服务器身份指纹。
`ADMIN_TOKEN` 环境变量只保留给自动化/CI，正常部署不要设。

## 配置：config.yaml（分可热更 / 需重启）

首次启动会在 `apps/config.yaml` 生成一份带注释的完整配置，分两段：

| 段 | 含义 | 怎么改 |
|---|---|---|
| `hot` | 立刻生效：出站代理、上游基址、守卫/指纹模式、模型与上下文、探活、超时… | 面板「设置」里改，保存即生效（同时落库并回写文件） |
| `restart` | 必须重启：监听端口、数据目录、TLS 栈（套件/曲线/ALPN）、OAuth 回调端口、日志级别… | 改文件后重启进程 |

优先级：**面板改的值（数据库覆盖层） > 环境变量 > config.yaml**

出站代理可以在面板里热切：填好点「测试连通性」→ 通过后点保存，会弹二次确认（换代理会影响所有在跑的请求）。
测试会并行做三件事：TCP 连通、经代理打 `/cdn-cgi/trace`、直连对照，然后告诉你出口 IP / 地区 / 机房，
以及"代理是否真的生效"。

> 代理地址支持 `http://` / `https://` / `socks5://` / `socks5h://`。`socks5` 也按域名交给代理解析 ——
> 本地解析会变成"按 IP 请求"，某些代理按 IP 规则分流就直接走直连了（症状：配了代理但出口 IP 没变）。

启动是秒级的（实测 ~0.8s 到 `/healthz` 可用）：出口自检和模型目录都放后台跑，不再阻塞监听。

## 快速开始

```bash
cd apps
npm install
npm --prefix web install && npm --prefix web run build   # 面板变 Vue 版
node server/index.ts                                     # 8787，面板 /panel
# 或 Windows 下：start.cmd / stop.cmd
```

`web/dist` 缺失时自动回退到内置单页（功能等价）。首次启动日志会打印面板密钥 `cgk_…`。

## 这套 Fastify 用得标准吗

标准的部分：

- **插件化**：4 个 `fastify-plugin` 模块（`health` / `v1` / `panel-api` / `panel-static`），
  各自 `register(plugin, options)`，不共享全局状态，可单独测。
- **@fastify/static**：面板走官方静态插件（`sendFile` + SPA 深链回退），不是手写 fs 读文件。
- **response schema**：`/healthz`、`/v1/usage` 带 JSON Schema，Fastify 用 fast-json-stringify 序列化。
- **setErrorHandler / setNotFoundHandler**：统一错误信封，不再每个 handler 自己 try/catch。
- **route 级 `onRequest` hook**：只挂在需要的路由上，不用全局路径扫描。

唯一"非典型"的地方，也是必须的：`/v1/responses` 这类要**逐字节转发 SSE**、**自己限流 body** 的路由，
用 `reply.hijack()` 交回 Node 原生 `req/res`。这是 Fastify 官方为 SSE / 流式场景给出的做法
（它不是绕过框架，而是框架留的逃生口），并且被收敛进 `http/raw.ts` 一个函数里，全项目只有这一处使用：

```ts
export function raw(h) {
  return async (request, reply) => {
    reply.hijack();              // 之后 Fastify 不再碰这个响应
    await h(request.raw, reply.raw, request, reply);
  };
}
```

为什么不干脆用普通 handler 读 `request.body`：Fastify 的 content-type 解析会在 handler 之前把流读走，
我们既要保留原始字节（SSE 不能重编码），又要自己决定 `accept-encoding`/解压/上限，
所以必须在解析前抢流 —— 这就是 `onRequest` 而不是 `preHandler` 的原因。

## 对齐的是 codex 的哪个指纹（证据链）

1. **npm 上的 `@openai/codex` 只是壳**：latest = `0.172.0`，`bin/codex.js` 是个启动器，
   真正发包的是它 spawn 的**平台原生二进制**（`@openai/codex-win32-x64` 等 optionalDependencies）。
   → 所以"npm 的库"不等于"Node 的 TLS 指纹"。
2. **那个二进制用 `codex-http-client`**，依赖写的是
   `reqwest` features = `gzip, json, rustls-tls, rustls-tls-native-roots, stream, zstd`。
   → HTTP 栈 = reqwest，TLS 栈 = **rustls**。
3. **crypto provider 是 aws-lc-rs**：`codex-utils-rustls-provider` 里
   `rustls::crypto::aws_lc_rs::default_provider().install_default()`，
   并要求必须支持 `ECDSA_NISTP521_SHA512`（ring 不支持，所以不用 ring）。
   → 套件/签名算法集合由 aws-lc-rs 决定。
4. **ALPN 是 `h2, http/1.1`**：reqwest 默认开 http2（未设置 `http2_prior_knowledge`），
   TLS 后端显式 `use_rustls_tls()`。
5. **`accept-encoding: gzip, zstd`**：reqwest 只开了这两个 decompress feature，不是浏览器的 `br, deflate` 那串。

据此把网关默认值改成：

| 项 | 值 | 依据 |
|---|---|---|
| UA 版本 | `codex_cli_rs/0.172.0` | npm latest |
| 套件表顺序 | TLS1.3 三项（AES256→AES128→CHACHA），TLS1.2 先 ECDSA 三项再 RSA 三项，CHACHA 排本族末 | rustls `DEFAULT_CIPHER_SUITES` |
| supported_groups | `X25519MLKEM768:X25519:P-256:P-384` | rustls(aws-lc-rs) 默认组顺序 |
| signature_algorithms | ECDSA 三项 + ed25519 + RSA-PSS 三项 + RSA 三项 | aws-lc-rs `supported_schemes()` |
| ALPN | `h2,http/1.1`，且**真的说 HTTP/2** | reqwest 默认 |
| accept-encoding | `gzip, zstd` | reqwest features |
| 重协商/压缩 | 关闭（`NO_RENEGOTIATION \| NO_COMPRESSION`） | rustls 从不做 |
| 老套件 | 一个都不带（无 CBC/SHA1/3DES/RC4） | rustls 不支持 |

实测（本机，`node tools/fingerprint.mjs --connect`）：

```text
[auth.openai.com] alpn=h2  proto=TLSv1.3  cipher=TLS_AES_256_GCM_SHA384
```

即：协商结果与 rustls 的首选项一致，HTTP/2 通道确实在用。

### 还差什么 —— 以及为什么必须有边车

ClientHello 里 **扩展顺序、GREASE、会话票据细节**由 TLS 实现决定，OpenSSL 改不了。所以：

- **JA3/JA4 的"内容"**（套件、组、签名算法）→ 已对齐
- **JA3/JA4 的"顺序与扩展集合"** → OpenSSL ≠ rustls，**只能换实现**

`tools/rustls-transport` 就是那个"换实现"：一个 130 行的 Rust 边车，接 CONNECT、用
**rustls + aws-lc-rs 默认 provider** 建 TLS、字节双向转发。网关侧：

```ini
UPSTREAM_PROXY=http://127.0.0.1:8899
UPSTREAM_PROXY_TLS=terminated    # TLS 由边车做完，隧道里只说 h2c
UPSTREAM_ALPN=h2,http/1.1
```

这样发到 Cloudflare 的 ClientHello 由 rustls 亲自生成 —— **同一个库、同一份默认配置，
与 codex 同源**。这不是"模仿"，是"同一个实现"。（代价：多一个进程。）

## 请求规范（最容易被判成反代的地方）

真 Codex 的发包集合固定，第三方 SDK 会带 `x-stainless-*`（OpenAI 各语言 SDK 必带）、
`accept-language`、`referer`、`sec-fetch-*`；chat 转译器会漏 `messages`/`max_tokens`。
网关按白名单剥掉并补齐：

```text
头：白名单 → 强制 accept-encoding: gzip, zstd → 补 originator / session-id / thread-id / x-codex-exclude
体：去 chat 专有字段 → store=false → tool_choice=auto → include+=reasoning.encrypted_content
             → 有 tools 时 parallel_tool_calls=true
```

端到端测试喂了"带满 SDK 痕迹 + `store:true` + `messages`"的请求，断言上游**实际收到**的头/体里
没有 `x-stainless-*`、`accept-language`、`referer`、`messages`，且有 `accept-encoding: gzip, zstd`、
`store:false`、`tool_choice:auto`、`include:[reasoning.encrypted_content]`。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/responses` | 主力，SSE 逐字节透传 |
| POST | `/v1/chat/completions` | 转译成 Responses |
| POST | `/v1/images/generations` \| `/edits` | 生图 / 改图 |
| GET | `/v1/models` | 带 `client_version` 给 codex 形状，否则 OpenAI 形状 |
| GET | `/v1/usage` / `/healthz` | 用量 / 探活（含 `h2`、`panelBuilt`） |
| GET | `/panel`、`/panel/api` | 面板 |

WebSocket 传输不支持 → `400 unsupported_transport`。

## 能力一览

面板（Vue 3 + naive-ui：message/dialog/notification 全套、手机端抽屉导航 + 卡片列表、四通道登录）·
请求规范化 · 指纹守卫/收敛（off/device/session/full）· 会话硬绑定 + reasoning 冲突 strict/strip ·
turn-state 溯源 · 模型实锤（match/variant/mismatch）+ 引擎指纹 + 算术探活 · 防降智（service_tier /
reasoning_effort / prompt 指纹 / 档位下降告警）· 生图 · 额度（wham/usage + x-codex-* 头）·
出口自检（Cloudflare `/cdn-cgi/trace` 的 ip/loc/colo/warp/gateway）· 出站代理（http/https/socks5(h)）·
HTTP/2 上游 · Vue 3 面板。

## 测试

```bash
cd apps && node test/run-all.ts     # 122 项断言
```

## 文档

[设计稿](docs/DESIGN.md) · [实现说明](docs/implementation.md) · [上游契约](docs/codex-wire.md) · [sub2api 笔记](docs/sub2api-notes.md)

## 已知限制

- 只支持 HTTP/1.1 SSE 客户端；不支持 responses over WebSocket
- `GET /v1/responses/{id}` 无意义（`store:false`）
- chat 入口拿不到 reasoning 密文，走该入口不回放思考链
- API Key 账号没有用量接口，额度只能靠响应头观测
- 模型目录是单账号快照，不同套餐可见模型可能不同
- JA3 逐字节一致需要 rustls 边车（见上）；Node 单独跑只能做到"内容一致"
- 前端构建需要真 npm（esbuild/rollup 是原生二进制）
