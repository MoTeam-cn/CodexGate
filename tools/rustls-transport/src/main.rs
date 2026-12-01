//! rustls 出口边车。
//!
//! 为什么需要它：codex 的 HTTP 栈是 **reqwest + rustls（aws-lc-rs provider）**，
//! 而 Node 的 https 走 OpenSSL —— 两者的 ClientHello 在扩展顺序、GREASE、会话票据上
//! 永远不可能逐字节相同，这部分在 Node 侧改不了。
//!
//! 这个边车做的事只有一件：接 CONNECT，用 **rustls + 同一套默认 provider/套件/组** 把
//! TLS 建起来，然后把字节双向转发。于是真正发到 Cloudflare/OpenAI 的 ClientHello
//! 是 rustls 亲自生成的 —— 和 codex 同一个库、同一份默认配置。
//!
//! 用法：
//!   LISTEN=127.0.0.1:8899 ALPN=h2,http/1.1 cargo run --release
//! 网关侧：
//!   UPSTREAM_PROXY=http://127.0.0.1:8899
//!   UPSTREAM_PROXY_TLS=terminated      # 告诉网关：TLS 由边车做完，隧道里只说 h2c/HTTP1.1
//!   UPSTREAM_ALPN=h2,http/1.1
//!
//! 说明：ALPN 列里含 h2 时，隧道里跑的是 h2c（Node 侧用 node:http2 直接说 HTTP/2），
//! 对端看到的仍然是标准的 "TLS + h2 + 我们那套头"。

use std::sync::Arc;

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::rustls::pki_types::ServerName;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};
use tokio_rustls::TlsConnector;

#[tokio::main]
async fn main() -> std::io::Result<()> {
    // 与 codex 的 codex-utils-rustls-provider 一致：安装 aws-lc-rs 作为 crypto provider。
    // 这一点很重要 —— ring 与 aws-lc-rs 的套件/签名算法集合不同，指纹也就不同。
    if tokio_rustls::rustls::crypto::aws_lc_rs::default_provider()
        .install_default()
        .is_err()
    {
        eprintln!("warn: rustls crypto provider 已被别处安装，沿用现有的");
    }

    let listen = std::env::var("LISTEN").unwrap_or_else(|_| "127.0.0.1:8899".to_string());
    let alpn: Vec<Vec<u8>> = std::env::var("ALPN")
        .unwrap_or_else(|_| "h2,http/1.1".to_string())
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(String::into_bytes)
        .collect();

    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());

    let mut config = ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = alpn.clone();

    let connector = TlsConnector::from(Arc::new(config));
    let listener = TcpListener::bind(&listen).await?;

    let alpn_display: Vec<String> = alpn
        .iter()
        .map(|a| String::from_utf8_lossy(a).to_string())
        .collect();
    println!("rustls-transport 监听 {listen}  ALPN={alpn_display:?}  provider=aws-lc-rs");

    loop {
        let (sock, peer) = listener.accept().await?;
        let connector = connector.clone();
        tokio::spawn(async move {
            if let Err(e) = handle(sock, connector).await {
                eprintln!("[{peer}] {e}");
            }
        });
    }
}

/// 处理一个 CONNECT 隧道：先建 TLS（拿 ALPN 与证书），再回 200，然后双向转发。
async fn handle(sock: TcpStream, connector: TlsConnector) -> std::io::Result<()> {
    let mut reader = BufReader::new(sock);
    let mut line = String::new();
    reader.read_line(&mut line).await?;

    let mut parts = line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts
        .next()
        .ok_or_else(|| invalid("CONNECT 缺少目标"))?
        .to_string();
    if !method.eq_ignore_ascii_case("CONNECT") {
        return Err(invalid("只支持 CONNECT"));
    }

    // 吃掉剩余请求头
    loop {
        let mut h = String::new();
        if reader.read_line(&mut h).await? == 0 {
            break;
        }
        if h == "\r\n" || h == "\n" {
            break;
        }
    }

    let (host, port) = split_host_port(&target)?;
    let tcp = TcpStream::connect((host.as_str(), port)).await?;
    let server_name =
        ServerName::try_from(host.clone()).map_err(|_| invalid("非法主机名"))?;
    let mut tls = connector.connect(server_name, tcp).await?;

    let negotiated = tls
        .get_ref()
        .1
        .alpn_protocol()
        .map(|p| String::from_utf8_lossy(p).to_string())
        .unwrap_or_else(|| "-".to_string());
    println!("[隧道] {host}:{port} ALPN={negotiated}");

    let mut plain = reader.into_inner();
    plain
        .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
        .await?;

    tokio::io::copy_bidirectional(&mut plain, &mut tls).await?;
    Ok(())
}

fn split_host_port(target: &str) -> std::io::Result<(String, u16)> {
    let (host, port) = target
        .rsplit_once(':')
        .ok_or_else(|| invalid("CONNECT 目标缺少端口"))?;
    let port: u16 = port.parse().map_err(|_| invalid("端口非法"))?;
    let host = host.trim_start_matches('[').trim_end_matches(']').to_string();
    Ok((host, port))
}

fn invalid(msg: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, msg.to_string())
}
