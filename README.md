# CodexGate

把多个 Codex / ChatGPT 账号聚合成一个 OpenAI 兼容网关。请求按账号池调度，
发出去的流量在 TLS 指纹、请求头、请求体上都对齐 codex 客户端。

- **协议**：`/v1/responses`（含 SSE）、`/v1/chat/completions`、`/v1/models`、`/v1/images/generations|edits`
- **号池**：OAuth 账号（本机回调 / 手动粘贴授权码）与 API Key 账号混用；会话粘性、冷却、额度感知调度
- **模型**：每个账号的模型列表从 `/models` 实时拉取，没有"全局默认模型"这回事
- **探活**：真实发一次流式请求，核对上游自报的模型是不是你要的那个（掺水会记录）
- **生图**：`gpt-image-2` 白名单转发，面板里可以一键自检
- **指纹**：rustls 套件顺序 / ALPN / UA / 请求头白名单 / 请求体归一，对齐 codex 0.172.0
- **面板**：挂在 `/panel`，首次访问自己设口令，请求与响应全程 ECDH+AES-GCM 加密
- **更新检查**：面板直接问 GitHub Releases 拿最新版本，跟后端版本比；结果在浏览器缓存 6 小时
- **依赖**：单进程 + SQLite，不需要 Redis，也不需要 Docker

## 兼容性处理（客户端少踩坑）

上游（codex backend）有两个硬限制，网关替你抹平：

| 上游限制 | 网关行为 |
|---|---|
| 只接受 `stream: true`，非流式直接 400 `Stream must be set to true` | 一律按流式发上游，客户端要 JSON 就把 SSE 聚合成完整 `response` 返回（响应头带 `x-cgw-aggregated: 1`） |
| 不认 `temperature` / `top_p` 等采样参数（400 `Unsupported parameter`） | 转发前剥掉（`temperature` `top_p` `top_k` `logit_bias` `presence_penalty` `frequency_penalty` `stop` `seed` `user` `n`），请求日志里记 `drop:temperature` |

`/v1/chat/completions` 同样支持非流式：内部照样走流式，回来再合成 `chat.completion`。
上游报错里如果是 `{"detail":"…"}` 这种形状，会拆掉 JSON 外壳直接给人话。

## 令牌自动刷新

订阅账号的 access_token 由**服务端自己维持**，不用你管：

- 巡检：每 `tokenRefreshIntervalSec` 秒（默认 60）扫一遍，剩余寿命小于 `tokenRefreshLeadSec`（默认 300）就刷
- 请求路径：每次调用前确认令牌还够用，快过期就先刷（同一账号并发只刷一次）
- 401 兜底：上游突然 401 时，立即强制刷新并重发同一份请求（responses / chat / images 三条路都有）
- refresh_token 失效（invalid_grant 等）：账号自动标成「异常」并提示重新登录，不再拿死票打接口
- 全部热更：设置页「令牌刷新」里改开关/间隔/提前量，保存即生效

账号列表新增「令牌」列：有效 / 即将过期 / 已过期 / 不可刷新，tooltip 里有精确到期时间、剩余时长、上次刷新时间；行内还有「刷新令牌」按钮（想立刻换票时用）。

## 多语言

面板支持中文 / English 切换（顶栏右侧），选择记在 localStorage；naive-ui 组件内部文案、日期格式也跟着切。

```
apps/web/src/i18n/zh.ts   基准词典（新增文案先写这里）
apps/web/src/i18n/en.ts   英文词典（测试会强制两边键一致）
```

用法：`const { t } = useI18n();` → `t("account.col.token")`，支持 `{n}` 占位；缺词回落到中文，再缺则原样输出键名（开发期一眼能看见漏了）。

## 快速开始

Docker（镜像在 GHCR，基于 `node:24-bookworm-slim`）：

```bash
docker run -d --name codexgate -p 8787:8787 \
  -v codexgate-data:/data --restart unless-stopped \
  ghcr.io/moteam-cn/codexgate:latest
```

或者用 compose：`cd deploy && docker compose up -d`。

本地跑（Node ≥ 22.18，直接执行 TypeScript）：

```bash
cd apps
npm install && npm --prefix web install && npm --prefix web run build
npm start          # Windows 也可以直接双击 start.cmd
```

打开 `http://127.0.0.1:8787/panel/`，设置面板口令即可使用。
面板路径可以用环境变量改（重启生效）：`-e PANEL_PATH=/manage` → 面板与接口都搬到 `/manage/`。

## 路径

| 路径 | 用途 |
|---|---|
| `/v1/*` | 客户端 API（给 Codex / OpenAI SDK 用） |
| `/{panelPath}/` | 管理面板，默认 `/panel/`，前端哈希路由 `#/accounts` |
| `/{panelPath}/api` | 面板接口（加密信封） |

`panelPath` 可配（`PANEL_PATH` 或 config.yaml），面板与接口一起搬走，根域不放面板。
NaN

## 配置

配置写在 `data/config.yaml`（首次启动自动生成，带注释），分两类：

- **热更**：出站代理、超时、探活、模型校验、生图模型、上下文守卫…… 面板里改完立即生效
- **需重启**：端口、面板路径、TLS/ALPN 套件、UA 指纹、数据目录…… 只能在文件里改

优先级：**面板覆盖（数据库）> 环境变量 > config.yaml**。

```yaml
restart:
  port: 8787
  panelPath: "/panel"
  fingerprintOriginator: "codex_cli_rs"
  fingerprintUaVersion: "0.172.0"
hot:
  upstreamProxy: "http://127.0.0.1:10808"   # 留空则直连
  probeEnabled: true
  imageModel: "gpt-image-2"
  imageModels: "gpt-image-2,gpt-image-1.5,gpt-image-1"
```

## 命令行

面板口令是单向 scrypt 哈希，忘了只能靠命令行（在 `apps/` 下执行）：

```bash
node server/cli.ts status            # 是否初始化 / 身份指纹 / 票据数
node server/cli.ts reset-key         # 清口令，下次访问重新初始化
node server/cli.ts set-key <新口令>   # 直接设新口令
node server/cli.ts reset-all --yes   # 删库 + 主密钥 + 身份密钥
```

## 开发

```bash
npm test                              # 后端测试 + 前端静态检查 + 端到端（含 mock 上游）
npm --prefix web run build            # 构建面板
npm --prefix web run dev              # 面板热更新（自动代理 /api）
```

## 文档

- [docs/codex-wire.md](docs/codex-wire.md) —— 上游接口、SSE 语义、生图协议（源码级核对）
- [docs/security.md](docs/security.md) —— 初始化、口令、通道加密、落盘加密与它的边界
- [docs/implementation.md](docs/implementation.md) —— 代码结构与关键实现
- [docs/DESIGN.md](docs/DESIGN.md) —— 设计取舍

## 更新检查

有新版时**进面板就会弹一次窗**（同一版本只弹一次，之后顶栏留一个黄色标签）。链路：

1. 前端先问服务端 `update.check` —— 走网关自己的出口，可套代理、可换镜像源，国内也能查；
2. 服务端查不到时，浏览器再直连 `api.github.com` 兜底；
3. 两边都失败就明说原因，**不伪造版本、不亮"可更新"标记**。

结果在浏览器 localStorage 缓存 **6 小时**（GitHub 未登录限额 60 次/小时），服务端另有 6 小时内存缓存；
点「重新检查」会强制绕过两层缓存。

```yaml
hot:
  updateRepo: "MoTeam-cn/CodexGate"
  updateApiBase: "https://api.github.com"   # 国内换反代前缀，例 https://gh-proxy.com/https://api.github.com
  updateUseProxy: true                      # 服务端查询走「网络与出口」里的代理
  updateCacheSec: 21600                     # 服务端缓存 6 小时
```

仓库已公开，检查开箱可用。国内浏览器直连 `api.github.com` 不稳时，把 `updateApiBase` 换成反代前缀
（实测可用：`https://gh-proxy.com/https://api.github.com`），或让服务端出口走代理（`updateUseProxy: true`）。

## 许可

Apache-2.0，见 [LICENSE](LICENSE)。
