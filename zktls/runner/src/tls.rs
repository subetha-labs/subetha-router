//! MPC-TLS session actors (phase 3), adapted from phase 2 / the phase-1 spike / upstream crates/examples-zk.
//!
//! Prover (executor process): opens a real TCP connection to the target server, runs MPC-TLS with the
//!           verifier over a loopback TCP socket, writes the EXACT agreed private-POST bytes (request.rs) with raw
//!           writes (no HTTP library rewriting), reveals the public request prefix and the CRLFCRLF separator,
//!           makes two SHA-256 SENT commitments (executor credential value, request body), reveals the response
//!           status line + headers and makes ONE SHA-256 RECEIVED commitment to the full response body.
//! Verifier (separate process): co-runs MPC-TLS, validates the server certificate against the configured
//!           trust, exact server name, the sent layout against the order it received BEFORE the session
//!           (request::check_sent), restricted response framing, body not revealed, exactly one received
//!           commitment over exactly the body, and no other commitments.

use std::{
    future::IntoFuture,
    net::SocketAddr,
    time::{Duration, Instant},
};

use anyhow::{Result, anyhow, bail};
use futures::AsyncWriteExt;
use spansy::http::Responses;
use tlsn::{
    Session,
    config::{
        prove::ProveConfig,
        prover::ProverConfig,
        tls::TlsClientConfig,
        tls_commit::{mpc::MpcTlsConfig, proxy::ProxyTlsConfig},
        verifier::VerifierConfig,
    },
    connection::ServerName,
    hash::HashAlgId,
    rangeset::{iter::FromRangeIterator, set::RangeSet},
    transcript::{
        Direction, TranscriptCommitConfig, TranscriptCommitConfigBuilder, TranscriptCommitment,
        TranscriptCommitmentKind, TranscriptSecret,
        hash::{PlaintextHash, PlaintextHashSecret},
    },
    verifier::{ServerCertVerifier, VerifierCommitStart, VerifierOutput},
    webpki::{CertificateDer, RootCertStore},
};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_util::compat::TokioAsyncReadCompatExt;

use crate::relay::LimitedIo;
use crate::request::{self, SentLayout};
use crate::types::{MAX_PAYLOAD, ProverRequestSecret, ProverSecret, RequestRecord, RequestSpec, ServerChain, Target, VerifierRecord};

pub const MAX_SENT_DATA: usize = 1 << 12;
pub const MAX_RECV_DATA: usize = 1 << 14;
pub const HTTP_FRAMING: &str = "content-length-identity-single-response";

// ------------------------------------------------------------------ TLS commitment mode (phase5/PROXY-DESIGN.md)

/// `mpc` (default, unchanged behaviour) or `proxy` (Router increment v1.5). Declared by `delivery capabilities`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TlsMode {
    Mpc,
    Proxy,
}

impl TlsMode {
    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "mpc" => Ok(Self::Mpc),
            "proxy" => Ok(Self::Proxy),
            other => bail!("unknown --tls-mode '{other}' (mpc|proxy)"),
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::Mpc => "mpc",
            Self::Proxy => "proxy",
        }
    }
}

/// The exact `delivery capabilities` output (LX-6): fixed form, no other key, ≤ 256 B.
pub const CAPABILITIES_JSON: &str = r#"{"tls_modes":["mpc","proxy"]}"#;

/// Verifier-side proxy parameters (LX-1, LX-4): a literal address (never resolved here) and per-direction byte limits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProxyParams {
    pub provider_addr: SocketAddr,
    pub max_sent: usize,
    pub max_recv: usize,
}

/// Upper bound accepted for either relay limit (the Router passes 16 KiB / 64 KiB).
pub const MAX_RELAY_LIMIT: usize = 16 << 20;
/// Bound on the TCP connect to the Provider (inside the session timeout).
pub const PROXY_DIAL_TIMEOUT: Duration = Duration::from_secs(10);

impl ProxyParams {
    pub fn parse(provider_addr: &str, max_sent: &str, max_recv: &str) -> Result<Self> {
        let provider_addr: SocketAddr = provider_addr.parse().map_err(|_| anyhow!("--provider-addr must be a literal ip:port"))?;
        if provider_addr.ip().is_unspecified() || provider_addr.port() == 0 {
            bail!("--provider-addr must be a specified ip and a non-zero port");
        }
        let limit = |k: &str, v: &str| -> Result<usize> {
            let n: usize = v.parse().map_err(|_| anyhow!("--{k} must be an integer"))?;
            if n == 0 || n > MAX_RELAY_LIMIT {
                bail!("--{k} outside 1..={MAX_RELAY_LIMIT}");
            }
            Ok(n)
        };
        Ok(Self { provider_addr, max_sent: limit("max-relay-sent", max_sent)?, max_recv: limit("max-relay-recv", max_recv)? })
    }
}

/// The three proxy-mode failures the verifier reports through `failure.json` (LX-7). Fixed words only: no address,
/// no exception text, no relayed byte.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyFailure {
    DialFailed,
    ServerNameMismatch,
    Limit,
}

impl ProxyFailure {
    pub fn reason(self) -> &'static str {
        match self {
            Self::DialFailed => "proxy_dial_failed",
            Self::ServerNameMismatch => "proxy_server_name_mismatch",
            Self::Limit => "proxy_limit",
        }
    }
}

impl std::fmt::Display for ProxyFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.reason())
    }
}

impl std::error::Error for ProxyFailure {}

/// How the prover reaches the server: a direct TCP connection (MPC mode) or the verifier's relay (proxy mode).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProverTransport<'a> {
    Direct { connect_addr: &'a str },
    Proxy,
}

// ------------------------------------------------------------------ trust

/// Which root store validates the server certificate (both actors use the same enum).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trust {
    /// Public web PKI: Mozilla root program via `webpki-root-certs` (compiled into the binary).
    Mozilla,
    /// Upstream `tls-server-fixture` test CA. LOCAL REGRESSION ONLY; never satisfies the external gate.
    LabFixtureCa,
    /// Empty store (structural negative tests only).
    None,
}

impl Trust {
    pub fn parse(s: &str) -> Result<Self> {
        Ok(match s {
            "mozilla" | "mozilla-webpki-roots" => Trust::Mozilla,
            "lab-fixture-ca" => Trust::LabFixtureCa,
            "none" => Trust::None,
            other => bail!("unknown trust '{other}' (mozilla | lab-fixture-ca | none)"),
        })
    }
    pub fn label(self) -> &'static str {
        match self {
            Trust::Mozilla => "mozilla-webpki-roots",
            Trust::LabFixtureCa => "lab-fixture-ca",
            Trust::None => "none",
        }
    }
    pub fn external_gate(self) -> bool {
        self == Trust::Mozilla
    }
    pub fn root_store(self) -> RootCertStore {
        match self {
            Trust::Mozilla => RootCertStore::mozilla(),
            Trust::LabFixtureCa => RootCertStore { roots: vec![CertificateDer(tls_server_fixture::CA_CERT_DER.to_vec())] },
            Trust::None => RootCertStore::empty(),
        }
    }
}

/// The fixture's own end-entity certificate (public test data), for structural trust tests.
pub fn fixture_chain() -> Vec<CertificateDer> {
    vec![CertificateDer(tls_server_fixture::SERVER_CERT_DER.to_vec())]
}

pub fn dns_name(host: &str) -> Result<ServerName> {
    Ok(ServerName::Dns(host.try_into().map_err(|_| anyhow!("invalid DNS name '{host}'"))?))
}

/// Validate a target the payer orders (strict: DNS host, absolute query-free path, printable ASCII).
pub fn validate_target(t: &Target) -> Result<()> {
    dns_name(&t.host)?;
    if t.host != t.host.to_ascii_lowercase() {
        bail!("host must be lowercase");
    }
    if t.port == 0 {
        bail!("port must be nonzero");
    }
    if !t.path.starts_with('/') || t.path.len() > 256 {
        bail!("path must be absolute and short");
    }
    if t.path.bytes().any(|b| !(0x21..=0x7e).contains(&b) || b == b'?' || b == b'#') {
        bail!("path must be printable ASCII without query/fragment");
    }
    Ok(())
}

// ------------------------------------------------------------------ pure HTTP checks (unit-tested)

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Framing {
    pub header_end: usize,
    pub content_length: usize,
}

fn is_tchar(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b)
}

fn find_header_end(b: &[u8]) -> Option<usize> {
    b.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4)
}

/// Header lines (without the start line); fails closed on non-ASCII, NUL, bare CR/LF and obs-fold.
fn header_lines(block: &[u8]) -> Result<Vec<(String, String)>> {
    if block.iter().any(|b| *b == 0 || *b >= 0x80) {
        bail!("non-ASCII/NUL byte in HTTP head");
    }
    let s = std::str::from_utf8(block)?;
    let s = s.strip_suffix("\r\n\r\n").ok_or_else(|| anyhow!("head does not end with CRLFCRLF"))?;
    if s.contains('\r') && s.split("\r\n").any(|l| l.contains('\r') || l.contains('\n')) {
        bail!("bare CR/LF in HTTP head");
    }
    let mut lines = s.split("\r\n");
    let _start = lines.next().ok_or_else(|| anyhow!("empty head"))?;
    let mut out = vec![];
    for l in lines {
        if l.starts_with(' ') || l.starts_with('\t') {
            bail!("obs-fold / continuation line not allowed");
        }
        let (k, v) = l.split_once(':').ok_or_else(|| anyhow!("malformed header line"))?;
        // RFC 9110 field-name = token (tchar only); no whitespace before the colon.
        if k.is_empty() || !k.bytes().all(is_tchar) {
            bail!("malformed header name (non-token character): {k:?}");
        }
        // field-value: VCHAR / SP / HTAB only (obs-text already excluded above); other CTLs rejected.
        if v.bytes().any(|b| (b < 0x20 && b != b'\t') || b == 0x7f) {
            bail!("control character in header value of {k:?}");
        }
        out.push((k.to_ascii_lowercase(), v.trim_matches([' ', '\t']).to_string()));
    }
    Ok(out)
}

/// Restricted response framing accepted by the verifier:
///   * start line exactly `HTTP/1.1 200 OK`
///   * exactly one `Content-Length` (digits only), no `Transfer-Encoding` at all
///   * no `Content-Encoding` other than `identity`
///   * body = received[header_end..] with length == Content-Length (exactly one response, nothing after)
///   * 0 < body length <= MAX_PAYLOAD
pub fn validate_response_framing(recv: &[u8]) -> Result<Framing> {
    let header_end = find_header_end(recv).ok_or_else(|| anyhow!("header terminator not found"))?;
    let head = &recv[..header_end];
    if !head.starts_with(b"HTTP/1.1 200 OK\r\n") {
        bail!("status line not 'HTTP/1.1 200 OK'");
    }
    let hs = header_lines(head)?;
    let cls: Vec<&String> = hs.iter().filter(|(k, _)| k == "content-length").map(|(_, v)| v).collect();
    if cls.len() != 1 {
        bail!("expected exactly one Content-Length header, got {}", cls.len());
    }
    if cls[0].is_empty() || !cls[0].bytes().all(|b| b.is_ascii_digit()) {
        bail!("Content-Length is not a plain decimal");
    }
    let content_length: usize = cls[0].parse()?;
    if hs.iter().any(|(k, _)| k == "transfer-encoding") {
        bail!("Transfer-Encoding not supported (chunked/duplicate framing rejected)");
    }
    if hs.iter().any(|(k, v)| k == "content-encoding" && !v.eq_ignore_ascii_case("identity")) {
        bail!("non-identity Content-Encoding not supported");
    }
    if recv.len() != header_end + content_length {
        bail!("Content-Length {content_length} inconsistent with received length {} (header_end {header_end})", recv.len());
    }
    if content_length == 0 || content_length > MAX_PAYLOAD {
        bail!("body length {content_length} outside circuit bounds (1..={MAX_PAYLOAD})");
    }
    Ok(Framing { header_end, content_length })
}

// ------------------------------------------------------------------ helpers

fn hash_commitments(c: &[TranscriptCommitment], d: Direction) -> Vec<&PlaintextHash> {
    c.iter()
        .filter_map(|c| match c {
            TranscriptCommitment::Hash(h) if h.direction == d => Some(h),
            _ => None,
        })
        .collect()
}

fn received_hash_commitments(c: &[TranscriptCommitment]) -> Vec<&PlaintextHash> {
    hash_commitments(c, Direction::Received)
}

fn hash_secrets(s: &[TranscriptSecret], d: Direction) -> Vec<&PlaintextHashSecret> {
    s.iter()
        .filter_map(|s| match s {
            TranscriptSecret::Hash(h) if h.direction == d => Some(h),
            _ => None,
        })
        .collect()
}

fn received_hash_secrets(s: &[TranscriptSecret]) -> Vec<&PlaintextHashSecret> {
    hash_secrets(s, Direction::Received)
}

fn range_of(idx: &RangeSet<usize>) -> Result<[usize; 2]> {
    let (a, b) = (idx.min().ok_or_else(|| anyhow!("empty idx"))?, idx.end().ok_or_else(|| anyhow!("empty idx"))?);
    if b - a != idx.len() {
        bail!("range not contiguous");
    }
    Ok([a, b])
}

/// Lab-only test hooks for LIVE local negatives (never used in honest/external runs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tamper {
    None,
    /// same-length change of the `model` field in the body (prefix/framing unchanged) -> request proof unsatisfiable
    BodyModel,
    /// different path in the revealed request line -> verifier rejects
    Path,
    /// behaviour-changing header added to the revealed head -> verifier rejects
    ExtraHeader,
    /// header injection through the hidden credential hole -> circuit charset constraint
    CredInject,
    /// phase 5 GET: a query string appended to the revealed path -> Provider/verifier reject
    Query,
    /// phase 5 GET: another method on the revealed request line -> Provider/verifier reject
    Method,
}

impl Tamper {
    pub fn parse(s: &str) -> Result<Self> {
        Ok(match s {
            "none" => Tamper::None,
            "body-model" => Tamper::BodyModel,
            "path" => Tamper::Path,
            "extra-header" => Tamper::ExtraHeader,
            "cred-inject" => Tamper::CredInject,
            "query" => Tamper::Query,
            "method" => Tamper::Method,
            o => bail!("unknown --lab-tamper {o}"),
        })
    }
    pub fn label(self) -> &'static str {
        match self {
            Tamper::None => "none",
            Tamper::BodyModel => "body-model",
            Tamper::Path => "path",
            Tamper::ExtraHeader => "extra-header",
            Tamper::CredInject => "cred-inject",
            Tamper::Query => "query",
            Tamper::Method => "method",
        }
    }
}

/// Phase 5 GET bytes. Honest: request::get_request. Tampered variants change exactly one public element.
pub fn build_sent_get(target: &Target, spec: &RequestSpec, tamper: Tamper) -> Result<Vec<u8>> {
    let honest = request::get_request(target, spec)?;
    let s = String::from_utf8(honest.clone())?;
    let line = format!("GET {} HTTP/1.1\r\n", target.path);
    Ok(match tamper {
        Tamper::None => honest,
        Tamper::Path => s.replacen(&line, &format!("GET {}-other HTTP/1.1\r\n", target.path), 1).into_bytes(),
        Tamper::Query => s.replacen(&line, &format!("GET {}?x=1 HTTP/1.1\r\n", target.path), 1).into_bytes(),
        Tamper::Method => s.replacen(&line, &format!("POST {} HTTP/1.1\r\n", target.path), 1).into_bytes(),
        Tamper::ExtraHeader => s.replacen("Connection: close\r\n", "Connection: close\r\nX-HTTP-Method-Override: DELETE\r\n", 1).into_bytes(),
        t => bail!("--lab-tamper {} does not apply to the GET mode", t.label()),
    })
}

/// Build the bytes the executor writes. Honest: request::serialize. Tampered variants keep everything else exact.
pub fn build_sent(target: &Target, order_id_hex: &str, spec: &RequestSpec, body: &[u8], cred: &[u8], tamper: Tamper) -> Result<(Vec<u8>, SentLayout)> {
    let assemble = |prefix: Vec<u8>, cred: &[u8], body: &[u8]| {
        let p = prefix.len();
        let mut v = prefix;
        v.extend_from_slice(cred);
        v.extend_from_slice(request::SEP);
        v.extend_from_slice(body);
        let c = cred.len();
        let l = SentLayout { prefix: 0..p, cred: p..p + c, sep: p + c..p + c + 4, body: p + c + 4..v.len() };
        (v, l)
    };
    Ok(match tamper {
        Tamper::None => request::serialize(target, order_id_hex, spec, body, cred)?,
        Tamper::BodyModel => {
            let s = std::str::from_utf8(body)?;
            let i = s.find("\"model\":\"").ok_or_else(|| anyhow!("tamper body-model: no model field"))? + 9;
            let mut b = body.to_vec();
            b[i] = if b[i] == b'X' { b'Y' } else { b'X' };
            request::serialize(target, order_id_hex, spec, &b, cred)?
        }
        Tamper::Path => {
            let t = Target { path: format!("{}-other", target.path), ..target.clone() };
            assemble(request::public_prefix(&t, order_id_hex, spec), cred, body)
        }
        Tamper::ExtraHeader => {
            let p = String::from_utf8(request::public_prefix(target, order_id_hex, spec))?
                .replace("Connection: close\r\n", "Connection: close\r\nX-HTTP-Method-Override: DELETE\r\n");
            assemble(p.into_bytes(), cred, body)
        }
        Tamper::CredInject => {
            // short enough to pass the length bound (<= 64): only the circuit's VCHAR rule can stop it
            let _ = cred;
            let c = b"x\r\nX-HTTP-Method-Override:DELETE".to_vec();
            assemble(request::public_prefix(target, order_id_hex, spec), &c, body)
        }
        // canonical POST only: a query appended to the exact path (the legacy profile already carries ?order_id)
        Tamper::Query if spec.framing == request::FRAMING_CANONICAL => {
            let p = String::from_utf8(request::public_prefix(target, order_id_hex, spec))?
                .replacen(&format!("POST {} HTTP/1.1\r\n", target.path), &format!("POST {}?x=1 HTTP/1.1\r\n", target.path), 1);
            assemble(p.into_bytes(), cred, body)
        }
        Tamper::Query | Tamper::Method => bail!("--lab-tamper {} does not apply to this POST profile", tamper.label()),
    })
}

pub struct ProverOutcome {
    pub secret: ProverSecret,
    pub chain: ServerChain,
    pub tls_version: String,
    pub len_sent: usize,
    pub len_received: usize,
    pub server_peer_addr: String,
}

// ------------------------------------------------------------------ prover (executor process)

/// Executor inputs for the request: payer-approved body (private hand-off), own credential, lab tamper hook.
pub struct RequestInput<'a> {
    pub spec: &'a RequestSpec,
    pub body: &'a [u8],
    pub cred: &'a [u8],
    pub tamper: Tamper,
}

pub async fn prover<T: AsyncWrite + AsyncRead + Send + Unpin + 'static>(
    verifier_socket: T,
    target: &Target,
    transport: ProverTransport<'_>,
    trust: Trust,
    order_id_hex: &str,
    req: &RequestInput<'_>,
) -> Result<ProverOutcome> {
    validate_target(target)?;
    let server_name = dns_name(&target.host)?;
    // Exact bytes decided BEFORE connecting (fails closed on a bad body / credential for honest runs).
    // GET mode: the whole request is public (prefix == everything, no hidden ranges).
    let get_mode = request::is_get(req.spec);
    let (request_bytes, layout) = if get_mode {
        let b = build_sent_get(target, req.spec, req.tamper)?;
        let n = b.len();
        (b, SentLayout { prefix: 0..n, cred: n..n, sep: n..n, body: n..n })
    } else {
        build_sent(target, order_id_hex, req.spec, req.body, req.cred, req.tamper)?
    };

    let session = Session::new(verifier_socket.compat());
    let (driver, mut handle) = session.split();
    let driver_task = tokio::spawn(driver);

    let prover = handle.new_prover(ProverConfig::builder().build()?)?;
    // Only the commitment protocol and the transport differ between the modes; everything written, revealed and
    // committed below is the same code (LX-2).
    let (mut tls_connection, prover_task, server_peer_addr) = match transport {
        ProverTransport::Direct { connect_addr } => {
            let prover = prover.commit(MpcTlsConfig::builder().max_sent_data(MAX_SENT_DATA).max_recv_data(MAX_RECV_DATA).build()?).await?;

            let client_socket = tokio::net::TcpStream::connect(connect_addr).await?;
            client_socket.set_nodelay(true)?;
            let server_peer_addr = client_socket.peer_addr()?.to_string();

            let (tls_connection, prover) = prover.connect(
                TlsClientConfig::builder().server_name(server_name).root_store(trust.root_store()).build()?,
                client_socket.compat(),
            )?;
            (tls_connection, tokio::spawn(prover.into_future()), server_peer_addr)
        }
        ProverTransport::Proxy => {
            // Proxy-TLS: the verifier learns the server name from the commit config, checks it against its order
            // and opens the TCP connection itself; the TLS client runs here, through the verifier's relay.
            let ServerName::Dns(dns) = &server_name;
            let prover = prover.commit(ProxyTlsConfig::builder().server_name(dns.clone()).build()?).await?;
            let (tls_connection, prover) =
                prover.connect(TlsClientConfig::builder().server_name(server_name).root_store(trust.root_store()).build()?)?;
            (tls_connection, tokio::spawn(prover.into_future()), "proxy".to_string())
        }
    };

    // Raw write of the exact agreed bytes; read one Content-Length response; close.
    tls_connection.write_all(&request_bytes).await?;
    tls_connection.flush().await?;
    let _response = crate::fixture::read_http_message(&mut tls_connection).await?;
    tls_connection.close().await?;

    let mut prover = prover_task.await??;
    let tls_transcript = prover.tls_transcript().clone();
    let transcript = prover.transcript().clone();
    let sent: &[u8] = transcript.sent();
    let received: &[u8] = transcript.received();

    if sent != request_bytes.as_slice() {
        bail!("sent transcript differs from the bytes written");
    }
    let framing = validate_response_framing(received)?;

    let mut prove_cfg = ProveConfig::builder(&transcript);
    prove_cfg.server_identity();
    prove_cfg.reveal_sent(&layout.prefix)?;
    let mut commit_cfg: TranscriptCommitConfigBuilder = TranscriptCommitConfig::builder(&transcript);
    commit_cfg.default_kind(TranscriptCommitmentKind::Hash { alg: HashAlgId::SHA256 });
    if !get_mode {
        prove_cfg.reveal_sent(&layout.sep)?;
        commit_cfg.commit_sent(&layout.cred)?;
        commit_cfg.commit_sent(&layout.body)?;
    }
    let (body_start, body_end) = {
        let resps = Responses::new_from_slice(received).collect::<Result<Vec<_>, _>>()?;
        if resps.len() != 1 {
            bail!("expected exactly one HTTP response, parsed {}", resps.len());
        }
        let resp = &resps[0];
        let body = resp.body.as_ref().ok_or_else(|| anyhow!("response body missing"))?;
        let body_ranges = RangeSet::from_range_iter(body);
        let start = body_ranges.min().ok_or_else(|| anyhow!("empty body"))?;
        let end = body_ranges.end().ok_or_else(|| anyhow!("empty body"))?;
        if end - start != body_ranges.len() {
            bail!("body range not contiguous");
        }
        if start != framing.header_end || end != received.len() {
            bail!("parsed body range [{start},{end}) != framing [{},{})", framing.header_end, received.len());
        }
        prove_cfg.reveal_recv(0..start)?;
        commit_cfg.commit_recv(start..end)?;
        (start, end)
    };
    prove_cfg.transcript_commit(commit_cfg.build()?);
    let prove_config = prove_cfg.build()?;

    let prover_output = prover.prove(&prove_config).await?;
    prover.close().await?;
    handle.close();
    let _socket = driver_task.await??;

    let commitments = received_hash_commitments(&prover_output.transcript_commitments);
    let commitment = commitments.first().ok_or_else(|| anyhow!("no received commitment"))?;
    let secrets = received_hash_secrets(&prover_output.transcript_secrets);
    let secret = secrets.first().ok_or_else(|| anyhow!("no received secret"))?;
    if commitment.hash.alg != HashAlgId::SHA256 || secret.alg != HashAlgId::SHA256 {
        bail!("unexpected hash alg");
    }
    let c_start = commitment.idx.min().ok_or_else(|| anyhow!("empty commitment idx"))?;
    let c_end = commitment.idx.end().ok_or_else(|| anyhow!("empty commitment idx"))?;
    if (c_start, c_end) != (body_start, body_end) {
        bail!("commitment range mismatch");
    }
    let payload = received[body_start..body_end].to_vec();
    let blinder = secret.blinder.as_bytes().to_vec();
    let committed_hash = commitment.hash.value.as_bytes().to_vec();
    if crate::crypto::tlsn_commitment(&payload, &blinder).as_slice() != committed_hash.as_slice() {
        bail!("local recomputation of TLSN commitment failed");
    }

    // Sent commitments: exactly the credential and body ranges; local recomputation must match.
    let sent_c = hash_commitments(&prover_output.transcript_commitments, Direction::Sent);
    let sent_s = hash_secrets(&prover_output.transcript_secrets, Direction::Sent);
    let find = |r: &std::ops::Range<usize>| -> Result<(Vec<u8>, Vec<u8>)> {
        let c = sent_c.iter().find(|c| range_of(&c.idx).ok() == Some([r.start, r.end])).ok_or_else(|| anyhow!("sent commitment {r:?} missing"))?;
        let s = sent_s.iter().find(|s| range_of(&s.idx).ok() == Some([r.start, r.end])).ok_or_else(|| anyhow!("sent secret {r:?} missing"))?;
        let (h, b) = (c.hash.value.as_bytes().to_vec(), s.blinder.as_bytes().to_vec());
        if c.hash.alg != HashAlgId::SHA256 || crate::crypto::tlsn_commitment(&sent[r.clone()], &b).as_slice() != h.as_slice() {
            bail!("local recomputation of sent commitment {r:?} failed");
        }
        Ok((h, b))
    };
    let ((cred_hash, cred_blinder), (body_hash, body_blinder)) = if get_mode {
        if !sent_c.is_empty() {
            bail!("GET mode produced sent commitments");
        }
        ((vec![], vec![]), (vec![], vec![]))
    } else {
        (find(&layout.cred)?, find(&layout.body)?)
    };
    let request_secret = ProverRequestSecret {
        sent_body_hex: hex::encode(&sent[layout.body.clone()]),
        cred_hex: hex::encode(&sent[layout.cred.clone()]),
        cred_blinder_hex: hex::encode(cred_blinder),
        cred_hash_hex: hex::encode(cred_hash),
        body_blinder_hex: hex::encode(body_blinder),
        body_hash_hex: hex::encode(body_hash),
        cred_range: [layout.cred.start, layout.cred.end],
        body_range: [layout.body.start, layout.body.end],
        lab_tamper: req.tamper.label().into(),
    };

    let certs = tls_transcript.server_cert_chain().ok_or_else(|| anyhow!("server cert chain missing"))?;
    let chain = ServerChain {
        server_name: target.host.clone(),
        tls_time_unix: tls_transcript.time(),
        certs_der_hex: certs.iter().map(|c| hex::encode(&c.0)).collect(),
    };

    Ok(ProverOutcome {
        secret: ProverSecret {
            order_id: order_id_hex.to_string(),
            payload_len: payload.len(),
            payload_hex: hex::encode(&payload),
            blinder_hex: hex::encode(&blinder),
            committed_hash_hex: hex::encode(&committed_hash),
            committed_range: [body_start, body_end],
            request: request_secret,
        },
        chain,
        tls_version: format!("{:?}", tls_transcript.version()),
        len_sent: sent.len(),
        len_received: received.len(),
        server_peer_addr,
    })
}

// ------------------------------------------------------------------ verifier (verifier process)

pub struct VerifierParams<'a> {
    pub expected_order_id_hex: &'a str,
    pub target: &'a Target,
    /// Payer-approved request spec, held by the verifier BEFORE the executor connects.
    pub spec: &'a RequestSpec,
    pub trust: Trust,
    pub listen_addr: String,
    pub peer_addr: String,
    /// `Mpc` (default; `proxy` must be `None`) or `Proxy` (`proxy` must be `Some`).
    pub mode: TlsMode,
    pub proxy: Option<ProxyParams>,
    /// Set at the moment a proxy failure is detected (before any cleanup await), so the caller keeps the
    /// classification even if the session deadline expires during the cleanup.
    pub failure_latch: Option<std::sync::Arc<std::sync::OnceLock<ProxyFailure>>>,
}

/// Best-effort, bounded rejection notice to the prover: the classification decided BEFORE this call is what the
/// verifier reports, whatever happens to the notice (a disconnected or non-reading prover must not turn a known
/// failure into an unclassified error or a wait until the session timeout).
async fn notify_reject<P>(v: tlsn::verifier::Verifier<tlsn::verifier::state::CommitStart<P>>, msg: &str) {
    let _ = tokio::time::timeout(Duration::from_secs(2), v.reject(Some(msg))).await;
}

pub async fn verifier<T: AsyncWrite + AsyncRead + Send + Sync + Unpin + 'static>(
    socket: T,
    p: VerifierParams<'_>,
) -> Result<VerifierRecord> {
    validate_target(p.target)?;
    let proxy_params = match (p.mode, p.proxy) {
        (TlsMode::Mpc, None) => None,
        (TlsMode::Proxy, Some(px)) => Some(px),
        _ => bail!("tls mode / proxy parameters mismatch"),
    };
    let wall = Instant::now();
    let session = Session::new(socket.compat());
    let (driver, mut handle) = session.split();
    let mut driver_task = tokio::spawn(driver);

    let verifier_config = VerifierConfig::builder().root_store(p.trust.root_store()).build()?;
    let verifier = handle.new_verifier(verifier_config)?;

    let mpc_t = Instant::now();
    let mut provider_addr_connected: Option<String> = None;
    let commit = async {
    Ok::<_, anyhow::Error>(match (verifier.commit().await?, proxy_params) {
        (VerifierCommitStart::Mpc(v), None) => {
            let cfg = v.config();
            if cfg.max_sent_data() > MAX_SENT_DATA || cfg.max_recv_data() > MAX_RECV_DATA {
                v.reject(Some("limits too large")).await?;
                bail!("protocol configuration rejected");
            }
            v.accept().await?.run().await?
        }
        (VerifierCommitStart::Proxy(v), None) => {
            v.reject(Some("expecting MPC-TLS")).await?;
            bail!("proxy mode rejected");
        }
        (VerifierCommitStart::Mpc(v), Some(_)) => {
            // Not one of the three LX-7 words: no failure.json (the Router reads this as a session failure).
            notify_reject(v, "expecting Proxy-TLS").await;
            bail!("mpc commit rejected in proxy mode");
        }
        (VerifierCommitStart::Proxy(v), Some(px)) => {
            // LX-1: the committed server name is compared with the order's host (== --expect-host, checked by the
            // caller) BEFORE anything is dialed, and the dial goes to the literal address only (never resolved).
            let latch = |f: ProxyFailure| {
                if let Some(l) = &p.failure_latch {
                    let _ = l.set(f);
                }
            };
            if v.config().server_name().as_str() != p.target.host {
                latch(ProxyFailure::ServerNameMismatch);
                notify_reject(v, "server name mismatch").await;
                return Err(ProxyFailure::ServerNameMismatch.into());
            }
            let socket = match tokio::time::timeout(PROXY_DIAL_TIMEOUT, tokio::net::TcpStream::connect(px.provider_addr)).await {
                Ok(Ok(s)) => s,
                _ => {
                    latch(ProxyFailure::DialFailed);
                    notify_reject(v, "dial failed").await;
                    return Err(ProxyFailure::DialFailed.into());
                }
            };
            if socket.set_nodelay(true).is_err() {
                latch(ProxyFailure::DialFailed);
                notify_reject(v, "dial failed").await;
                return Err(ProxyFailure::DialFailed.into());
            }
            provider_addr_connected = match socket.peer_addr() {
                Ok(a) => Some(a.to_string()),
                Err(_) => {
                    latch(ProxyFailure::DialFailed);
                    return Err(ProxyFailure::DialFailed.into());
                }
            };
            // LX-4: per-direction byte limits on the relay (upstream `run` relays without a limit of its own).
            let (relay, trip) = LimitedIo::new(socket.compat(), px.max_sent, px.max_recv);
            match v.accept().await?.run(relay).await {
                Ok(v) => v,
                Err(e) => {
                    if trip.tripped() {
                        latch(ProxyFailure::Limit);
                        return Err(ProxyFailure::Limit.into());
                    }
                    return Err(e.into());
                }
            }
        }
    })
    };
    let verifier = match commit.await {
        Ok(v) => v,
        Err(e) => {
            if proxy_params.is_some() {
                // Proxy mode: end the session explicitly so the prover sees the end at once (the process exit does
                // the same for the Router; this matters for in-process peers). The MPC path is unchanged.
                handle.close();
                if tokio::time::timeout(Duration::from_secs(2), &mut driver_task).await.is_err() {
                    driver_task.abort(); // drops the socket: what the process exit does for the Router
                }
            }
            return Err(e);
        }
    };
    let mpc_tls_ms = mpc_t.elapsed().as_millis();

    let verifier = verifier.verify().await?;
    let request = verifier.request();
    if !request.server_identity() || request.reveal().is_none() {
        let v = verifier.reject(Some("expecting server identity + reveal")).await?;
        v.close().await?;
        bail!("prover did not reveal server identity / transcript data");
    }
    // accept() performs the server certificate verification against OUR root store (web PKI for the
    // external gate) and the server-name check; it fails closed on a bad chain / wrong name.
    // Only a certificate-verification failure is reported as a trust rejection; any other accept() failure
    // (IO, EOF, transcript mismatch, protocol) is reported as a non-rejection so it cannot pass as a negative.
    let (VerifierOutput { server_name, transcript, transcript_commitments, .. }, verifier) =
        verifier.accept().await.map_err(|e| {
            let m = e.to_string();
            if m.contains("certificate verification failed") {
                anyhow!("tls_trust_reject: {m}")
            } else {
                anyhow!("verifier accept failed (not a certificate rejection): {m}")
            }
        })?;
    verifier.close().await?;
    handle.close();
    let _socket = driver_task.await??;

    let server_name = server_name.ok_or_else(|| anyhow!("server name missing"))?;
    let transcript = transcript.ok_or_else(|| anyhow!("transcript missing"))?;
    let ServerName::Dns(dns) = server_name;
    if dns.as_str() != p.target.host {
        bail!("server name mismatch: got '{}', expected '{}'", dns.as_str(), p.target.host);
    }

    // Sent: exact public prefix + CRLFCRLF revealed; credential value and body hidden behind exactly two SHA-256
    // sent commitments; nothing else (request::check_sent, unit-tested).
    let len_sent = transcript.len_sent();
    let len_received = transcript.len_received();
    request::validate_spec(p.spec).map_err(|e| anyhow!("{} {e}", request::REJECT))?;
    let authed: Vec<std::ops::Range<usize>> = transcript.sent_authed().iter().collect();
    let sent_view = transcript.sent_unsafe(len_sent)?;
    if transcript_commitments.iter().any(|c| !matches!(c, TranscriptCommitment::Hash(h) if h.hash.alg == HashAlgId::SHA256)) {
        bail!("{} only SHA-256 hash commitments are accepted", request::REJECT);
    }
    let sent_commits = hash_commitments(&transcript_commitments, Direction::Sent);
    let request_record = if request::is_get(p.spec) {
        // Phase 5 GET: the whole public transcript must equal the order's exact GET bytes; nothing hidden.
        let expected = request::get_request(p.target, p.spec).map_err(|e| anyhow!("{} {e}", request::REJECT))?;
        request::check_sent_get(&expected, len_sent, &authed, &sent_view, sent_commits.len())?;
        RequestRecord {
            framing: request::FRAMING_GET.into(),
            spec: p.spec.clone(),
            revealed_prefix: String::from_utf8_lossy(&sent_view).to_string(),
            prefix_range: [0, len_sent],
            cred_range: [len_sent, len_sent],
            sep_range: [len_sent, len_sent],
            body_range: [len_sent, len_sent],
            cred_len: 0,
            sent_cred_hash_hex: String::new(),
            sent_body_hash_hex: String::new(),
        }
    } else {
    let prefix = request::public_prefix(p.target, p.expected_order_id_hex, p.spec);
    let sent_idx: Vec<Vec<std::ops::Range<usize>>> = sent_commits.iter().map(|c| c.idx.iter().collect()).collect();
    let layout = request::check_sent(&prefix, p.spec.body_len, len_sent, &authed, &sent_view, &sent_idx)?;
    let hash_for = |r: &std::ops::Range<usize>| -> Result<String> {
        let c = sent_commits.iter().find(|c| range_of(&c.idx).ok() == Some([r.start, r.end])).ok_or_else(|| anyhow!("{} commitment {r:?} missing", request::REJECT))?;
        Ok(hex::encode(c.hash.value.as_bytes()))
    };
    RequestRecord {
        // the private POST profile the verifier checked (legacy query-bound or canonical path), from the pre-fixed order
        framing: p.spec.framing.clone(),
        spec: p.spec.clone(),
        revealed_prefix: String::from_utf8_lossy(&sent_view[layout.prefix.clone()]).to_string(),
        prefix_range: [layout.prefix.start, layout.prefix.end],
        cred_range: [layout.cred.start, layout.cred.end],
        sep_range: [layout.sep.start, layout.sep.end],
        body_range: [layout.body.start, layout.body.end],
        cred_len: layout.cred.len(),
        sent_cred_hash_hex: hash_for(&layout.cred)?,
        sent_body_hash_hex: hash_for(&layout.body)?,
    }
    };
    drop(sent_view);

    // Received: head revealed, body hidden. Framing restricted.
    let recv_authed = transcript.received_authed();
    // `received_unsafe` materializes the full length; unauthenticated positions are zero. We only ever
    // look at the authenticated prefix, whose end we take from the authenticated index itself.
    let recv_all = transcript.received_unsafe(len_received)?;
    let revealed_prefix_end = recv_authed.end().unwrap_or(0).min(len_received);
    let hdr_end = find_header_end(&recv_all[..revealed_prefix_end]).ok_or_else(|| anyhow!("header terminator not revealed"))?;
    if !(recv_authed.min() == Some(0) && recv_authed.end() == Some(hdr_end) && recv_authed.len() == hdr_end) {
        bail!("received authenticated range must be exactly the response head [0,{hdr_end}) (partial body reveal rejected)");
    }
    let head = recv_all[..hdr_end].to_vec();
    drop(recv_all);
    // Framing is validated against head + claimed total length (the body itself is hidden from us).
    let mut framing_view = head.to_vec();
    framing_view.resize(len_received, 0);
    let framing = validate_response_framing(&framing_view)?;
    if framing.header_end != hdr_end {
        bail!("framing header end mismatch");
    }

    // Exactly one SHA-256 hash commitment over exactly the body range.
    let commitments = received_hash_commitments(&transcript_commitments);
    if commitments.len() != 1 {
        bail!("expected exactly one received hash commitment, got {}", commitments.len());
    }
    let c = commitments[0];
    if c.hash.alg != HashAlgId::SHA256 {
        bail!("commitment alg is not SHA256");
    }
    let c_start = c.idx.min().ok_or_else(|| anyhow!("empty commitment"))?;
    let c_end = c.idx.end().ok_or_else(|| anyhow!("empty commitment"))?;
    if c_end - c_start != c.idx.len() {
        bail!("commitment range not contiguous");
    }
    if c_start != hdr_end || c_end != len_received {
        bail!("commitment range [{c_start},{c_end}) is not the body range [{hdr_end},{len_received})");
    }
    let body_len = c_end - c_start;
    if body_len != framing.content_length {
        bail!("body length {body_len} != Content-Length {}", framing.content_length);
    }

    Ok(VerifierRecord {
        role: "verifier".into(),
        pid: std::process::id(),
        listen_addr: p.listen_addr,
        peer_addr: p.peer_addr,
        order_id: p.expected_order_id_hex.to_string(),
        target: p.target.clone(),
        trust: p.trust.label().into(),
        external_gate: p.trust.external_gate(),
        server_name: dns.as_str().to_string(),
        committed_hash_hex: hex::encode(c.hash.value.as_bytes()),
        hash_alg: "SHA256".into(),
        committed_range: [c_start, c_end],
        body_len,
        len_sent,
        len_received,
        revealed_recv_headers: String::from_utf8_lossy(&head).to_string(),
        http_framing: HTTP_FRAMING.into(),
        content_length: framing.content_length,
        mpc_tls_ms,
        session_wall_ms: wall.elapsed().as_millis(),
        order_digest: String::new(),
        order_fixed_unix_ms: 0,
        tls_accept_unix_ms: 0,
        request: request_record,
        intent_binding: None,
        tls_mode: proxy_params.map(|_| TlsMode::Proxy.label().to_string()),
        provider_addr: provider_addr_connected,
    })
}

// ------------------------------------------------------------------ structural TLS identity check

/// Classification of a web-PKI check on a certificate chain (same `ServerCertVerifier` the MPC-TLS verifier uses).
pub fn check_server_identity(chain: &[CertificateDer], server_name: &str, trust: Trust, time_unix: u64) -> Result<()> {
    let v = ServerCertVerifier::new(&trust.root_store())?;
    let (ee, inter) = chain.split_first().ok_or_else(|| anyhow!("empty chain"))?;
    v.verify_server_cert(ee, inter, &dns_name(server_name)?, time_unix).map_err(|e| anyhow!("tls_identity: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t() -> Target {
        Target { host: "httpbin.org".into(), port: 443, path: "/uuid".into() }
    }

    fn resp(head: &str, body: &[u8]) -> Vec<u8> {
        let mut v = head.as_bytes().to_vec();
        v.extend_from_slice(body);
        v
    }

    #[test]
    fn accepts_single_content_length_identity_response() {
        let r = resp("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 5\r\nconnection: close\r\n\r\n", b"hello");
        assert_eq!(validate_response_framing(&r).unwrap(), Framing { header_end: r.len() - 5, content_length: 5 });
    }

    #[test]
    fn rejects_chunked_transfer_encoding() {
        let r = resp("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n", b"5\r\nhello\r\n0\r\n\r\n");
        let e = validate_response_framing(&r).unwrap_err().to_string();
        assert!(e.contains("Content-Length"), "{e}");
        let r = resp("HTTP/1.1 200 OK\r\ncontent-length: 5\r\ntransfer-encoding: chunked\r\n\r\n", b"hello");
        let e = validate_response_framing(&r).unwrap_err().to_string();
        assert!(e.contains("Transfer-Encoding"), "{e}");
    }

    #[test]
    fn rejects_duplicate_or_malformed_content_length() {
        let r = resp("HTTP/1.1 200 OK\r\ncontent-length: 5\r\nContent-Length: 5\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).unwrap_err().to_string().contains("exactly one Content-Length"));
        let r = resp("HTTP/1.1 200 OK\r\ncontent-length: 5, 5\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).unwrap_err().to_string().contains("plain decimal"));
        let r = resp("HTTP/1.1 200 OK\r\ncontent-length: 4\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).unwrap_err().to_string().contains("inconsistent"));
    }

    #[test]
    fn rejects_non_identity_encoding_non_200_obs_fold_and_oversize() {
        let r = resp("HTTP/1.1 200 OK\r\ncontent-length: 5\r\ncontent-encoding: gzip\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).unwrap_err().to_string().contains("Content-Encoding"));
        let r = resp("HTTP/1.1 200 OK\r\ncontent-length: 5\r\ncontent-encoding: identity\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).is_ok());
        let r = resp("HTTP/1.1 206 Partial Content\r\ncontent-length: 5\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).unwrap_err().to_string().contains("status line"));
        let r = resp("HTTP/1.1 200 OK\r\nx-a: 1\r\n  folded\r\ncontent-length: 5\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).unwrap_err().to_string().contains("obs-fold"));
        let big = vec![b'a'; MAX_PAYLOAD + 1];
        let r = resp(&format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n", big.len()), &big);
        assert!(validate_response_framing(&r).unwrap_err().to_string().contains("outside circuit bounds"));
    }

    #[test]
    fn rejects_non_token_header_names_and_ctl_values_but_keeps_valid_headers() {
        // HTAB before the colon must not turn Transfer-Encoding into an unknown header name.
        let r = resp("HTTP/1.1 200 OK\r\ncontent-length: 5\r\nTransfer-Encoding\t: chunked\r\n\r\n", b"hello");
        let e = validate_response_framing(&r).unwrap_err().to_string();
        assert!(e.contains("header name"), "{e}");
        let r = resp("HTTP/1.1 200 OK\r\nContent-Length\x01: 5\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).unwrap_err().to_string().contains("header name"));
        let r = resp("HTTP/1.1 200 OK\r\nContent-Length : 5\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).unwrap_err().to_string().contains("header name"));
        let r = resp("HTTP/1.1 200 OK\r\nContent{Length: 5\r\ncontent-length: 5\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).unwrap_err().to_string().contains("header name"));
        // CTL (other than HTAB) inside a value is rejected
        let r = resp("HTTP/1.1 200 OK\r\ncontent-length: 5\r\nserver: gun\x0bicorn\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).unwrap_err().to_string().contains("control"));
        let r = resp("HTTP/1.1 200 OK\r\ncontent-length: 5\r\nserver: gun\x7ficorn\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).unwrap_err().to_string().contains("control"));
        // the real httpbin head and HTAB inside a value stay accepted
        let r = resp("HTTP/1.1 200 OK\r\nDate: Thu, 15 Oct 2026 05:43:14 GMT\r\nContent-Type: application/json\r\nContent-Length: 5\r\nConnection: close\r\nServer: gunicorn/19.9.0\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Credentials: true\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).is_ok());
        let r = resp("HTTP/1.1 200 OK\r\ncontent-length: 5\r\nx-note: a\tb\r\n\r\n", b"hello");
        assert!(validate_response_framing(&r).is_ok());
    }

    #[test]
    fn target_validation() {
        assert!(validate_target(&t()).is_ok());
        assert!(validate_target(&Target { host: "HTTPBIN.org".into(), port: 443, path: "/uuid".into() }).is_err());
        assert!(validate_target(&Target { host: "httpbin.org".into(), port: 443, path: "/uuid?x=1".into() }).is_err());
        assert!(validate_target(&Target { host: "httpbin.org".into(), port: 443, path: "uuid".into() }).is_err());
        assert!(validate_target(&Target { host: "not a host".into(), port: 443, path: "/".into() }).is_err());
    }

    #[test]
    fn fixture_chain_is_rejected_by_public_web_pki_and_accepted_only_by_fixture_ca() {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
        let ch = fixture_chain();
        assert!(check_server_identity(&ch, tls_server_fixture::SERVER_DOMAIN, Trust::Mozilla, now).is_err());
        assert!(check_server_identity(&ch, tls_server_fixture::SERVER_DOMAIN, Trust::None, now).is_err());
        assert!(check_server_identity(&ch, tls_server_fixture::SERVER_DOMAIN, Trust::LabFixtureCa, now).is_ok());
        let e = check_server_identity(&ch, "httpbin.org", Trust::LabFixtureCa, now).unwrap_err().to_string();
        assert!(e.contains("server name"), "{e}");
    }
}

// ------------------------------------------------------------------ proxy-mode loopback sessions (phase5/PROXY-DESIGN.md §4)
//
// Real prover + verifier (this crate's actors) as tokio tasks over an in-memory duplex, the lab TLS fixture
// (`fixture::serve`, lab test CA, `test-server.io`) as the Provider on a loopback TCP port. No network.
#[cfg(test)]
mod proxy_tests {
    use super::*;
    use crate::types::PaymentHeader;
    use std::{collections::HashSet, net::SocketAddr};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
    };

    const ORDER_ID: &str = "0000000000000000000000000000000000000000000000000000000000000001";
    const CRED: &[u8] = b"lab-dummy-not-a-secret-0000000000000000";
    const LIMITS: (usize, usize) = (16_384, 65_536); // the Router's PROXY_RELAY_LIMITS

    fn host() -> String {
        tls_server_fixture::SERVER_DOMAIN.to_string()
    }
    fn target(host: &str) -> Target {
        Target { host: host.into(), port: 443, path: "/post".into() }
    }
    fn post_spec() -> RequestSpec {
        RequestSpec {
            framing: request::FRAMING.into(),
            method: "POST".into(),
            content_type: "application/json".into(),
            body_len: 3,
            body_commitment_hex: "00".repeat(32),
            executor_header: request::EXECUTOR_HEADER.into(),
            max_executor_value_len: 64,
            payment_header: None,
        }
    }
    fn get_spec() -> RequestSpec {
        RequestSpec {
            framing: request::FRAMING_GET.into(),
            method: request::METHOD_GET.into(),
            content_type: String::new(),
            body_len: 0,
            body_commitment_hex: String::new(),
            executor_header: String::new(),
            max_executor_value_len: 0,
            payment_header: Some(PaymentHeader { name: "PAYMENT-SIGNATURE".into(), value: "abc".into() }),
        }
    }
    fn proxy(addr: SocketAddr, max_sent: usize, max_recv: usize) -> Option<ProxyParams> {
        Some(ProxyParams { provider_addr: addr, max_sent, max_recv })
    }

    async fn listener() -> (TcpListener, SocketAddr) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a = l.local_addr().unwrap();
        (l, a)
    }

    /// The lab fixture Provider on a loopback port (one connection; bodyless GET opted in for the GET test).
    async fn fixture() -> SocketAddr {
        let (l, a) = listener().await;
        tokio::spawn(crate::fixture::serve_with(l, 1, true));
        a
    }

    /// A TCP tap in front of the fixture: records every relayed byte in both directions (the ciphertext canary).
    async fn tapped_fixture() -> (SocketAddr, tokio::sync::oneshot::Receiver<Vec<u8>>) {
        let upstream = fixture().await;
        let (l, a) = listener().await;
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut c, _) = l.accept().await.unwrap();
            let mut s = TcpStream::connect(upstream).await.unwrap();
            let (mut cr, mut cw) = c.split();
            let (mut sr, mut sw) = s.split();
            let mut c2s = Vec::new();
            let mut s2c = Vec::new();
            let a = async {
                let mut b = [0u8; 4096];
                loop {
                    let n = cr.read(&mut b).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    c2s.extend_from_slice(&b[..n]);
                    if sw.write_all(&b[..n]).await.is_err() {
                        break;
                    }
                }
                let _ = sw.shutdown().await;
            };
            let b = async {
                let mut b = [0u8; 4096];
                loop {
                    let n = sr.read(&mut b).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    s2c.extend_from_slice(&b[..n]);
                    if cw.write_all(&b[..n]).await.is_err() {
                        break;
                    }
                }
                let _ = cw.shutdown().await;
            };
            tokio::join!(a, b);
            c2s.extend_from_slice(&s2c);
            let _ = tx.send(c2s);
        });
        (a, rx)
    }

    struct Run {
        verifier: Result<VerifierRecord>,
        prover: Result<ProverOutcome>,
    }

    /// One session: verifier (its own target/spec/mode) and prover (its own target) over a duplex pair.
    async fn session(vt: Target, pt: Target, spec: RequestSpec, mode: TlsMode, px: Option<ProxyParams>, prover_proxy: bool, timeout: Duration) -> Run {
        let (vs, ps) = tokio::io::duplex(1 << 16);
        let spec_v = spec.clone();
        let v = tokio::spawn(async move {
            let params = VerifierParams {
                expected_order_id_hex: ORDER_ID,
                target: &vt,
                spec: &spec_v,
                trust: Trust::LabFixtureCa,
                listen_addr: "127.0.0.1:0".into(),
                peer_addr: "127.0.0.1:1".into(),
                mode,
                proxy: px,
                failure_latch: None,
            };
            tokio::time::timeout(timeout, verifier(vs, params)).await.map_err(|_| anyhow!("verifier session timeout"))?
        });
        let p = tokio::spawn(async move {
            let body: &[u8] = if request::is_get(&spec) { b"" } else { b"abc" };
            let req = RequestInput { spec: &spec, body, cred: if request::is_get(&spec) { b"" } else { CRED }, tamper: Tamper::None };
            let transport = if prover_proxy { ProverTransport::Proxy } else { ProverTransport::Direct { connect_addr: "127.0.0.1:1" } };
            tokio::time::timeout(timeout, prover(ps, &pt, transport, Trust::LabFixtureCa, ORDER_ID, &req)).await.map_err(|_| anyhow!("prover session timeout"))?
        });
        let t0 = Instant::now();
        let verifier = v.await.unwrap();
        eprintln!("session: verifier returned after {} ms", t0.elapsed().as_millis());
        let mut p = p;
        let prover = if verifier.is_ok() {
            p.await.unwrap()
        } else {
            // Observed: the upstream prover does not end on its own when the verifier drops the session during the
            // handshake (it runs into its own timeout). The executor process bounds that with --timeout-secs.
            match tokio::time::timeout(Duration::from_secs(5), &mut p).await {
                Ok(r) => r.unwrap(),
                Err(_) => {
                    p.abort();
                    Err(anyhow!("prover still running 5 s after the verifier failed"))
                }
            }
        };
        eprintln!("session: prover returned after {} ms", t0.elapsed().as_millis());
        Run { verifier, prover }
    }

    fn failure_of(r: &Result<VerifierRecord>) -> Option<ProxyFailure> {
        r.as_ref().err().and_then(|e| e.downcast_ref::<ProxyFailure>().copied())
    }

    /// No 16-byte window of the relayed bytes (both directions) may appear in `hay`, raw or hex.
    fn assert_no_ciphertext(relayed: &[u8], hay: &[u8], what: &str) {
        assert!(relayed.len() > 1024, "tap recorded {} bytes", relayed.len());
        let windows: HashSet<&[u8]> = relayed.windows(16).collect();
        assert!(!hay.windows(16).any(|w| windows.contains(w)), "{what} contains relayed bytes");
        let hex = hex::encode(relayed).into_bytes();
        let hex_windows: HashSet<&[u8]> = hex.windows(32).collect();
        assert!(!hay.windows(32).any(|w| hex_windows.contains(w)), "{what} contains relayed bytes (hex)");
    }

    const T: Duration = Duration::from_secs(120);

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn proxy_post_session_records_mode_and_provider_addr_and_leaks_no_ciphertext() {
        let (addr, tap) = tapped_fixture().await;
        let t0 = Instant::now();
        let r = session(target(&host()), target(&host()), post_spec(), TlsMode::Proxy, proxy(addr, LIMITS.0, LIMITS.1), true, T).await;
        let rec = r.verifier.expect("verifier");
        let out = r.prover.expect("prover");
        eprintln!("proxy POST session: {} ms", t0.elapsed().as_millis());
        assert_eq!(rec.tls_mode.as_deref(), Some("proxy"));
        assert_eq!(rec.provider_addr.as_deref(), Some(addr.to_string().as_str()));
        assert_eq!(rec.server_name, host());
        assert_eq!(rec.request.framing, request::FRAMING);
        assert_eq!(rec.request.cred_len, CRED.len());
        assert_ne!(rec.request.cred_range, rec.request.body_range);
        assert_eq!(rec.request.sent_cred_hash_hex, out.secret.request.cred_hash_hex);
        assert_eq!(rec.request.sent_body_hash_hex, out.secret.request.body_hash_hex);
        assert_eq!(rec.committed_hash_hex, out.secret.committed_hash_hex);
        assert_eq!(rec.committed_range, out.secret.committed_range);
        assert_eq!(rec.body_len, out.secret.payload_len);
        assert_eq!((rec.len_sent, rec.len_received), (out.len_sent, out.len_received));
        assert_eq!(out.server_peer_addr, "proxy");
        let payload = hex::decode(&out.secret.payload_hex).unwrap();
        let j: serde_json::Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(j["credential_present"], true);
        assert_eq!(j["received_sha256"], crate::crypto::sha256_hex(b"abc"));
        // The record (the only verifier output) carries nothing of what was relayed.
        let relayed = tap.await.unwrap();
        assert_no_ciphertext(&relayed, &serde_json::to_vec_pretty(&rec).unwrap(), "record.json");
        assert_no_ciphertext(&relayed, &serde_json::to_vec(&serde_json::json!({ "tls_mode": rec.tls_mode, "provider_addr": rec.provider_addr, "mpc_tls_ms": rec.mpc_tls_ms })).unwrap(), "stdout line");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn proxy_get_session_succeeds() {
        let addr = fixture().await;
        let r = session(target(&host()), target(&host()), get_spec(), TlsMode::Proxy, proxy(addr, LIMITS.0, LIMITS.1), true, T).await;
        let rec = r.verifier.expect("verifier");
        let out = r.prover.expect("prover");
        assert_eq!(rec.tls_mode.as_deref(), Some("proxy"));
        assert_eq!(rec.request.framing, request::FRAMING_GET);
        assert_eq!(rec.committed_hash_hex, out.secret.committed_hash_hex);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn mpc_session_record_has_no_proxy_fields() {
        // MPC control: the same actors through the direct transport; the record keeps its pre-change shape.
        let addr = fixture().await;
        let (vs, ps) = tokio::io::duplex(1 << 16);
        let vt = target(&host());
        let spec = post_spec();
        let v = tokio::spawn(async move {
            let params = VerifierParams {
                expected_order_id_hex: ORDER_ID,
                target: &vt,
                spec: &spec,
                trust: Trust::LabFixtureCa,
                listen_addr: "127.0.0.1:0".into(),
                peer_addr: "127.0.0.1:1".into(),
                mode: TlsMode::Mpc,
                proxy: None,
                failure_latch: None,
            };
            verifier(vs, params).await
        });
        let connect = addr.to_string();
        let pt = target(&host());
        let spec = post_spec();
        let p = tokio::spawn(async move {
            let req = RequestInput { spec: &spec, body: b"abc", cred: CRED, tamper: Tamper::None };
            prover(ps, &pt, ProverTransport::Direct { connect_addr: &connect }, Trust::LabFixtureCa, ORDER_ID, &req).await
        });
        let rec = v.await.unwrap().expect("verifier");
        let out = p.await.unwrap().expect("prover");
        assert_eq!(rec.tls_mode, None);
        assert_eq!(rec.provider_addr, None);
        assert_eq!(out.server_peer_addr, addr.to_string());
        let json = serde_json::to_string_pretty(&rec).unwrap();
        assert!(!json.contains("tls_mode") && !json.contains("provider_addr"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn server_name_mismatch_is_classified_and_nothing_is_dialed() {
        let (l, addr) = listener().await; // a Provider that must never be reached
        let r = session(target("other.test"), target(&host()), post_spec(), TlsMode::Proxy, proxy(addr, LIMITS.0, LIMITS.1), true, T).await;
        assert_eq!(failure_of(&r.verifier), Some(ProxyFailure::ServerNameMismatch));
        assert!(r.prover.is_err());
        assert!(tokio::time::timeout(Duration::from_millis(300), l.accept()).await.is_err(), "the Provider was dialed");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn dial_failure_is_classified() {
        let (l, addr) = listener().await;
        drop(l); // closed port
        let r = session(target(&host()), target(&host()), post_spec(), TlsMode::Proxy, proxy(addr, LIMITS.0, LIMITS.1), true, T).await;
        assert_eq!(failure_of(&r.verifier), Some(ProxyFailure::DialFailed));
        assert!(r.prover.is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn recv_limit_trips_as_proxy_limit() {
        let addr = fixture().await;
        let r = session(target(&host()), target(&host()), post_spec(), TlsMode::Proxy, proxy(addr, LIMITS.0, 256), true, T).await;
        assert_eq!(failure_of(&r.verifier), Some(ProxyFailure::Limit));
        assert!(r.prover.is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn sent_limit_trips_as_proxy_limit() {
        let addr = fixture().await;
        let r = session(target(&host()), target(&host()), post_spec(), TlsMode::Proxy, proxy(addr, 64, LIMITS.1), true, T).await;
        assert_eq!(failure_of(&r.verifier), Some(ProxyFailure::Limit));
        assert!(r.prover.is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn mode_mismatch_is_rejected_without_a_proxy_failure_and_without_a_dial() {
        // verifier MPC (unchanged path), prover proxy
        let r = session(target(&host()), target(&host()), post_spec(), TlsMode::Mpc, None, true, T).await;
        let e = r.verifier.err().expect("rejected");
        assert!(e.downcast_ref::<ProxyFailure>().is_none());
        assert!(e.to_string().contains("proxy mode rejected"), "{e}");
        assert!(r.prover.is_err());
        // verifier proxy, prover MPC: rejected before any dial, no LX-7 word
        let (l, addr) = listener().await;
        let r = session(target(&host()), target(&host()), post_spec(), TlsMode::Proxy, proxy(addr, LIMITS.0, LIMITS.1), false, T).await;
        let e = r.verifier.err().expect("rejected");
        assert!(e.downcast_ref::<ProxyFailure>().is_none());
        assert!(e.to_string().contains("mpc commit rejected in proxy mode"), "{e}");
        assert!(r.prover.is_err());
        assert!(tokio::time::timeout(Duration::from_millis(300), l.accept()).await.is_err(), "the Provider was dialed");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn mode_and_params_must_agree() {
        let (vs, _ps) = tokio::io::duplex(64);
        let t = target(&host());
        let spec = post_spec();
        let p = VerifierParams {
            expected_order_id_hex: ORDER_ID,
            target: &t,
            spec: &spec,
            trust: Trust::LabFixtureCa,
            listen_addr: String::new(),
            peer_addr: String::new(),
            mode: TlsMode::Proxy,
            proxy: None,
            failure_latch: None,
        };
        let e = verifier(vs, p).await.err().unwrap();
        assert!(e.to_string().contains("mismatch"), "{e}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn stalled_provider_is_a_timeout_not_a_proxy_failure() {
        let (l, addr) = listener().await;
        let hold = tokio::spawn(async move {
            let (s, _) = l.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(30)).await; // never answers
            drop(s);
        });
        let r = session(target(&host()), target(&host()), post_spec(), TlsMode::Proxy, proxy(addr, LIMITS.0, LIMITS.1), true, Duration::from_secs(4)).await;
        let e = r.verifier.err().expect("timeout");
        assert!(e.downcast_ref::<ProxyFailure>().is_none());
        assert_eq!(e.to_string(), "verifier session timeout");
        hold.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn garbage_from_the_provider_fails_without_a_proxy_word_and_without_leaking_it() {
        let (l, addr) = listener().await;
        let mut junk = vec![0u8; 2048];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut junk);
        let junk2 = junk.clone();
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut b = [0u8; 1024];
            let _ = s.read(&mut b).await; // the ClientHello
            let _ = s.write_all(&junk2).await;
            let _ = s.shutdown().await;
        });
        let r = session(target(&host()), target(&host()), post_spec(), TlsMode::Proxy, proxy(addr, LIMITS.0, LIMITS.1), true, Duration::from_secs(20)).await;
        let e = r.verifier.err().expect("failed");
        assert!(e.downcast_ref::<ProxyFailure>().is_none(), "{e}");
        assert_ne!(e.to_string(), "verifier session timeout", "protocol failure expected, not the harness deadline");
        let chain = format!("{e:?}");
        let windows: HashSet<&[u8]> = junk.windows(16).collect();
        assert!(!chain.as_bytes().windows(16).any(|w| windows.contains(w)), "error chain contains relayed bytes");
        assert!(!chain.contains(&hex::encode(&junk[..16])), "error chain contains relayed bytes (hex)");
    }
}
