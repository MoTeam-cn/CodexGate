# rustls-transport（可选边车）

把 TLS 握手交给 **rustls**，让发到 OpenAI/Cloudflare 的 ClientHello 与 codex 同源。

## 为什么需要

| | codex CLI | 本网关（默认） |
|---|---|---|
| HTTP 栈 | reqwest | node:http / node:http2 |
| TLS 栈 | **rustls + aws-lc-rs** | **OpenSSL** |
| ClientHello | rustls 生成 | OpenSSL 生成 |

套件表、曲线顺序、签名算法这些**内容**可以对齐；但**扩展顺序、GREASE、会话票据细节**是
TLS 实现决定的，OpenSSL 改不了。要逐字节一致，只能让 rustls 亲自握手 —— 就是这个边车。

## 构建

```bash
cd tools/rustls-transport
cargo build --release        # 产物：target/release/codexgate-rustls-transport
```

## 运行

```bash
LISTEN=127.0.0.1:8899 ALPN=h2,http/1.1 ./target/release/codexgate-rustls-transport
```

网关侧（`.env`）：

```ini
UPSTREAM_PROXY=http://127.0.0.1:8899
UPSTREAM_PROXY_TLS=terminated
UPSTREAM_ALPN=h2,http/1.1
```

`UPSTREAM_PROXY_TLS=terminated` 的含义：TLS 已由边车做完，网关在 CONNECT 隧道里
只说协议本身（ALPN=h2 时用 h2c，否则 HTTP/1.1），**不要重复握手**。

## 校验

```bash
node tools/fingerprint.mjs --connect      # 看我们要求什么 / 对端选了什么
```

要抓真实 JA3：在与 OpenAI 通信的机器上 tcpdump/Wireshark 抓 ClientHello，
对比"直连 codex CLI"与"经本边车"的 `ja3` 指纹，两者应完全一致（同一 rustls 版本 + 同一 provider）。

## 边界

- 只做 CONNECT 隧道，不改写任何 HTTP 语义（头/体仍由网关负责）
- 不代理 UDP、不做 WebSocket 升级
- 根证书用 webpki-roots；codex 用系统根证（不影响指纹，只影响信任链）
- 若你的 rustls 版本与 codex 二进制的 rustls 版本不同，套件表可能差一两个 —— 对齐版本号即可
