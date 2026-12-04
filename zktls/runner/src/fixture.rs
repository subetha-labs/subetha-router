//! Phase 3 LOCAL POST fixture (lab test CA from `tls_server_fixture`; NEVER the external gate).
//!
//! Accepts TLS on loopback, reads one HTTP/1.1 request with a Content-Length body, and answers
//! `200 OK` + Content-Length + `Connection: close` with a small JSON that depends on what it received:
//! `{"fixture":"phase3","method":..,"target":..,"received_len":N,"received_sha256":..,"credential_present":..}`.
//! The payer can therefore check after decryption that the server saw exactly the approved body.

use std::sync::Arc;

use anyhow::{Result, anyhow, bail};
use futures::{AsyncReadExt, AsyncWriteExt};
use futures_rustls::{
    TlsAcceptor,
    pki_types::{CertificateDer, PrivateKeyDer},
    rustls::ServerConfig,
};
use tokio_util::compat::TokioAsyncReadCompatExt;

use crate::crypto::sha256_hex;

const MAX_REQUEST: usize = 8192;

fn find(h: &[u8], n: &[u8]) -> Option<usize> {
    h.windows(n.len()).position(|w| w == n)
}

/// Pure: build the response for one raw request (unit-tested). Unchanged default: every request needs Content-Length.
#[cfg(test)]
pub fn respond(req: &[u8]) -> Result<Vec<u8>> {
    respond_with(req, false)
}

/// `allow_bodyless_get`: also answer a GET without Content-Length (opt-in, `fixture-serve --allow-get 1`; used by the
/// proxy-mode GET tests only).
pub fn respond_with(req: &[u8], allow_bodyless_get: bool) -> Result<Vec<u8>> {
    let he = find(req, b"\r\n\r\n").ok_or_else(|| anyhow!("no header terminator"))? + 4;
    let head = std::str::from_utf8(&req[..he])?;
    let mut lines = head.split("\r\n");
    let start = lines.next().unwrap_or_default();
    let mut parts = start.split(' ');
    let (method, target) = (parts.next().unwrap_or_default(), parts.next().unwrap_or_default());
    let mut cl = None;
    let mut cred = false;
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                cl = Some(v.trim().parse::<usize>()?);
            }
            if k.eq_ignore_ascii_case("x-lab-credential") {
                cred = !v.trim().is_empty();
            }
        }
    }
    // A GET without a body carries no Content-Length (the phase-5 GET mode); every other request must declare it.
    let n = match cl {
        Some(n) => n,
        None if allow_bodyless_get && method == "GET" => 0,
        None => bail!("no Content-Length"),
    };
    if req.len() != he + n {
        bail!("request length {} != head {he} + Content-Length {n}", req.len());
    }
    let body = serde_json::json!({
        "fixture": "phase3", "method": method, "target": target, "received_len": n,
        "received_sha256": sha256_hex(&req[he..]), "credential_present": cred,
    })
    .to_string();
    Ok(format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes())
}

/// Read until head + Content-Length bytes are present (or EOF / limit).
pub async fn read_http_message<R: futures::AsyncRead + Unpin>(r: &mut R) -> Result<Vec<u8>> {
    let mut buf = vec![];
    let mut chunk = [0u8; 2048];
    loop {
        if let Some(p) = find(&buf, b"\r\n\r\n") {
            let he = p + 4;
            let head = String::from_utf8_lossy(&buf[..he]).to_ascii_lowercase();
            let cl = head
                .split("\r\n")
                .find_map(|l| l.strip_prefix("content-length:").map(|v| v.trim().parse::<usize>()))
                .transpose()?
                .unwrap_or(0);
            if buf.len() >= he + cl {
                return Ok(buf);
            }
        }
        if buf.len() > MAX_REQUEST {
            bail!("message exceeds {MAX_REQUEST} bytes");
        }
        let n = r.read(&mut chunk).await?;
        if n == 0 {
            return Ok(buf);
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

/// Serve `max_conns` connections sequentially on an already-bound loopback listener.
/// `allow_bodyless_get` = false is the unchanged fixture; true adds the opt-in bodyless-GET answer (`respond_with`).
pub async fn serve_with(listener: tokio::net::TcpListener, max_conns: usize, allow_bodyless_get: bool) -> Result<()> {
    let key = PrivateKeyDer::Pkcs8(tls_server_fixture::SERVER_KEY_DER.into());
    let cert = CertificateDer::from(tls_server_fixture::SERVER_CERT_DER);
    let config = ServerConfig::builder().with_no_client_auth().with_single_cert(vec![cert], key)?;
    let acceptor = TlsAcceptor::from(Arc::new(config));
    for i in 0..max_conns {
        let (sock, peer) = listener.accept().await?;
        if !peer.ip().is_loopback() {
            bail!("non-loopback peer {peer}");
        }
        let res = async {
            let mut tls = acceptor.accept(sock.compat()).await?;
            let req = read_http_message(&mut tls).await?;
            let resp = respond_with(&req, allow_bodyless_get)?;
            tls.write_all(&resp).await?;
            tls.flush().await?;
            tls.close().await?;
            Ok::<usize, anyhow::Error>(req.len())
        }
        .await;
        match res {
            Ok(n) => eprintln!("fixture-serve: conn {i} from {peer}: request {n} bytes answered"),
            Err(e) => eprintln!("fixture-serve: conn {i} from {peer}: error {e}"),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn response_reflects_body_hash_and_is_bounded() {
        let req = b"POST /post?order_id=1 HTTP/1.1\r\nHost: test-server.io\r\nContent-Length: 2\r\nX-Lab-Credential: x\r\n\r\n{}";
        let r = respond(req).unwrap();
        let s = String::from_utf8(r).unwrap();
        assert!(s.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(s.contains(&sha256_hex(b"{}")));
        assert!(s.contains("\"credential_present\":true"));
        assert!(s.len() < 400);
        assert!(respond(b"POST / HTTP/1.1\r\nContent-Length: 3\r\n\r\n{}").is_err());
    }
}

#[cfg(test)]
mod get_tests {
    use super::*;

    #[test]
    fn get_without_content_length_is_answered_only_when_opted_in() {
        let get = b"GET /v1/paid-snapshot HTTP/1.1\r\nHost: test-server.io\r\nConnection: close\r\n\r\n";
        assert_eq!(respond(get).unwrap_err().to_string(), "no Content-Length", "default fixture behaviour changed");
        let r = respond_with(get, true).unwrap();
        assert!(r.starts_with(b"HTTP/1.1 200 OK\r\n"));
        let body = &r[r.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4..];
        let j: serde_json::Value = serde_json::from_slice(body).unwrap();
        assert_eq!((j["method"].as_str(), j["received_len"].as_u64(), j["credential_present"].as_bool()), (Some("GET"), Some(0), Some(false)));
        assert!(respond_with(b"POST /post HTTP/1.1\r\nHost: test-server.io\r\n\r\n", true).is_err());
    }
}
