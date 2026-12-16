# 面板安全模型（初始化 / 登录 / 通道加密）

## 一句话

**没有环境变量密钥了**：第一次打开网页自己设口令；口令只存 scrypt 哈希，忘了用命令行重置；
浏览器与服务器之间走 ECDH + AES-256-GCM 加密通道，口令与令牌不在明文里出现。

## 0. 面板不在根域

```
http://<host>:8787/panel/           面板本体（哈希路由 #/xxx）
http://<host>:8787/panel/api        加密接口
http://<host>:8787/v1               客户端 API（根域）
```

挂载路径：`panelPath`（默认 `/panel`，restart 级；接口与静态资源都跟着它搬）。
前端用相对的 `base: "./"`，接口前缀由 `new URL(".", location.href)` 推出，改前缀不用动前端代码。

不存在的路径一律 404：`/panel/no-such` 不会拿首页兜底，前端未知 hash 也一样。
而且 **404 是"哑"的**：根域 `/` 与面板下的未知路径对浏览器只返回空 body（`text/plain`, 0 字节），
不渲染任何"面板在 xxx"的说明页 —— 少一个信息泄露面，也省得被人夸这个网关很贴心。
403 用 naive-ui 的 `NResult` 插图页展示（触发场景：登录票据被吊销后仍带着旧票据请求）。

## 1. 初始化（首次访问）

```
打开 http://<host>:8787/            → 页面问你要口令
输入口令（≥8 位）→ 服务端 scrypt 哈希入库 → 浏览器拿到一张持久票据
```

- 存储：`panel_admin(salt, hash, updated_at)`，scrypt N=2^15 / r=8 / p=1
- **不可逆**：服务端也拿不回明文，所以没有"找回口令"这种东西
- `ADMIN_TOKEN` 环境变量/旧版 `X-Admin-Token` 仍被 `/panel/api` 接受，**只给本机自动化/CI 用**；正常部署不要设。
  它不能当 `/v1` 的 API Key 用，只能访问旧动作式 `/panel/api?action=`（且该入口只接受本机回环请求）
- 首次自动派发的 `admin.json` 令牌用 `master.key` 加密落盘（AAD=`admin:token`），日志里只打印一次

## 2. 忘记口令 / 重置

```bash
node server/cli.ts status           # 看是否初始化、身份指纹、票据数
node server/cli.ts reset-key        # 清口令 + 吊销所有票据 → 下次访问重新初始化
node server/cli.ts set-key <新口令>  # 直接设新口令（同样吊销票据）
node server/cli.ts reset-all --yes  # 彻底重来：清数据库 + 主密钥 + 身份密钥
```

面板里登录后也可以在「设置 → 安全」里改口令（需要当前口令）。

## 3. 通道加密（防中间人 / 防抓包）

```
浏览器                                   服务端
  │  GET /api/handshake                  │
  │ ───────────────────────────────────► │ 生成临时 ECDH(P-256) 密钥
  │  { sid, ephemeralPub, identityPub,   │
  │    signature, fingerprint }          │ 用**持久身份密钥**签 sid+ephemeralPub
  │ ◄─────────────────────────────────── │
  │ 验签 + 钉身份指纹（TOFU）              │
  │ 生成自己的临时 ECDH 密钥               │
  │  POST /api/handshake { sid, clientPub }  │
  │ ───────────────────────────────────► │ ECDH → HKDF-SHA256 → 会话密钥
  │  POST /api { sid, n, c }             │
  │ ───────────────────────────────────► │ AES-256-GCM 解密
  │ ◄─────────────────────────────────── │ 响应用同一把密钥加密
```

- 会话密钥 30 分钟闲置过期；`sid` 失效时前端自动重新握手一次
- **身份指纹钉在 localStorage**（类似 ssh known_hosts）：指纹变了浏览器直接拒绝连接。
  指纹由浏览器对 `identityPub`（SPKI DER）**本地现算** SHA-256 后取前 16 字节分组，不信服务端回显的
  `fingerprint` 字段（否则中间人同步改回显值就能绕过 pin）
- 请求头里没有任何令牌；`action / query / body / ticket` 全在密文里
- 身份密钥落盘 `data/identity.json`（0600），签名用 `ieee-p1363` 格式（WebCrypto 只认这个）
- 信封布局固定为 **「密文 || 16 字节 tag」**（WebCrypto 的 AES-GCM 原生布局）。早期把 tag 放在前面，
  浏览器解密必然报 `bad_cipher` —— 现在有 WebCrypto 端到端回归测试盯着这条
- 前端源码统一用 `@/xxx` 指向 `web/src`（vite alias + tsconfig paths + 测试用的 Node loader hook）

### 诚实说明局限

- 首次访问仍是 TOFU：如果第一次就被主动中间人接管，指纹会被钉错。要彻底解决就上 TLS
  （反代 Caddy/Nginx，或用自带证书），那时这层是 TLS 之外的额外一层。
- 明文 HTTP 下，中间人能看见"你访问了 8787 端口"，但看不见口令与任何业务数据。
- 默认只监听 `127.0.0.1`；`HOST=0.0.0.0` 时公网能看到面板 HTML（不含秘密），但 TOFU 首连可被在途攻击者
  利用 —— 对公网请把面板放在 HTTPS 反代/内网后面。
- `X-Forwarded-Proto` 只在来源是本机回环（反代）时采信，直连客户端伪造它不再影响安全头判断。

## 3.1 内网 HTTP 也能用（不需要 HTTPS）

浏览器的 `crypto.subtle`（WebCrypto）**只在安全上下文存在**：HTTPS，或 `localhost` / `127.0.0.1`。
内网用 `http://192.168.x.x:8787` 打开面板时 `crypto.subtle` 是 undefined，握手就跑不起来。

所以前端有两套实现，自动选择：

| 环境 | 实现 | 说明 |
|---|---|---|
| https / localhost | WebCrypto | 原生，快 |
| 内网 http | `@noble/curves` + `@noble/ciphers` + `@noble/hashes`（纯 JS） | 同一套协议，功能一致，稍慢 |

面板「设置 → 安全」里能看到当前用的是哪套。

顺带说明控制台那条 `Cross-Origin-Opener-Policy header has been ignored`：
COOP/CORP 对非安全上下文无效，浏览器只是提醒一句，**不影响任何功能**（我们没用 SharedArrayBuffer）。
现在这两个头只在请求确实走 HTTPS（直连或 `X-Forwarded-Proto: https`）时才发，控制台就不吵了。

## 4. 落盘加密

- `data/master.key`（32 字节，0600）加密敏感字段：账号 `access_token` / `refresh_token` / `id_token` /
  API Key 账号的上游 `api_key`、网关 Key 的透传上游 Key（`passthrough_key`）、`admin.json` 里的管理令牌
- 算法 AES-256-GCM，AAD 绑定记录位置（`accounts:3:access_token`、`api_keys:passthrough_key`、
  `admin:token`），密文在行/列之间搬家都会解不开
- 兼容老库：启动时把还是明文的令牌自动补加密（幂等；损坏的密文不动，读取端按"解不开返回空"处理）
- `identity.json`（身份私钥）、`master.key` 权限 0600；`admin.json` 里只有密文
- 诚实的边界：主密钥与数据库在同一台机器，拿到整盘的人仍能解开；要更强就用容器 secret 或 KMS

## 5. 三种身份的边界

| 身份 | 用途 | 存储 |
|---|---|---|
| 面板口令 | 登录控制台 | scrypt 哈希（不可逆） |
| 面板票据 | 免重复输入口令（30 天不活动失效；一直在用最长 90 天；改口令即吊销） | 服务端存 sha256 |
| `ADMIN_TOKEN` / `admin.json` | 本机自动化/CI 调旧 `/panel/api?action=`；**不能**调 `/v1` | 环境变量 / 哈希 + 加密文件 |
| `sk-cgw-*` API Key | 调 `/v1` 网关 | 服务端存哈希 + 前缀 |
