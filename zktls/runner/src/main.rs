//! Phase 3: role-separated zkTLS delivery runner with PRIVATE POST request binding. Each subcommand is ONE role in
//! ONE OS process and works from its own artifact directory. Only explicit artifacts are handed between roles by
//! the controller (phase3/run_e2e.py): public order.json / bundle.json / verifier record.json, and the payer ->
//! executor PRIVATE request_private.json (approved body + commitment salt; never to the verifier).
//!
//!   payer-keygen     --payer-dir D --order-id <hex32> --host H --port P --path /p --body-file F
//!   verifier-serve   --verifier-dir D --order F --listen 127.0.0.1:0 --addr-file F --expect-host H
//!                    --expect-port P --expect-path /p --trust mozilla|lab-fixture-ca --timeout-secs N
//!                    [--tls-mode mpc|proxy] [proxy only: --provider-addr ip:port --max-relay-sent N --max-relay-recv N]
//!   executor-session --executor-dir D --order F --request-private F --verifier-addr A --host H --port P --path /p
//!                    [--connect host:port] --trust mozilla|lab-fixture-ca --timeout-secs N [--lab-tamper MODE]
//!                    [--tls-mode mpc|proxy]   (proxy: TLS through the verifier's relay, no --connect)
//!   capabilities                                                          (prints {"tls_modes":["mpc","proxy"]})
//!   executor-prove   --executor-dir D --order F --request-private F
//!   verifier-verify  --verifier-dir D --order F --bundle F --expect-host H --expect-port P --expect-path /p
//!                    [--require-external-gate]
//!   payer-decrypt    --payer-dir D --order F --record F --bundle F --expect-host H --expect-port P
//!                    --expect-path /p [--result-name N]
//!   negative         --order F --record F --bundle F --payer-dir D --executor-dir D --request-private F
//!                    --expect-host H --expect-port P --expect-path /p [--replay-record F --replay-order F
//!                    --replay-bundle F] [--server-chain F] --out F
//!   fixture-serve    --listen 127.0.0.1:0 --addr-file F --max-conns N [--allow-get 1]  (LOCAL lab test CA only)
//!   bench            --out F --repeats N [--body-len N]                 (in-process repeated proving)
//!
//! All role outputs are created with O_EXCL (never overwritten). Secret files 0600, private dirs 0700.

mod crypto;
mod fixture;
mod intent;
mod relay;
mod request;
mod tls;
mod types;
mod zk;
mod zk_request;

use std::{
    collections::HashMap,
    fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use anyhow::{Result, anyhow, bail};
use ark_ec::AffineRepr;
use rand::RngCore;
use serde::{Serialize, de::DeserializeOwned};
use tls::{ProxyFailure, ProxyParams, TlsMode, Trust};
use types::*;

// ---------------------------------------------------------------- io helpers (fail closed)

fn read_json<T: DeserializeOwned>(p: &Path) -> Result<T> {
    Ok(serde_json::from_slice(&fs::read(p).map_err(|e| anyhow!("{}: {e}", p.display()))?)?)
}

/// Create a new file (refuses to overwrite) with the given mode and write bytes.
fn write_new(p: &Path, mode: u32, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(p)
        .map_err(|e| anyhow!("refusing to overwrite / cannot create {}: {e}", p.display()))?;
    f.write_all(bytes)?;
    Ok(())
}

fn write_json_new<T: Serialize>(p: &Path, mode: u32, v: &T) -> Result<()> {
    write_new(p, mode, &serde_json::to_vec_pretty(v)?)
}

fn mkdir_private(p: &Path) -> Result<()> {
    if p.exists() {
        bail!("private dir {} already exists; refusing to reuse", p.display());
    }
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::DirBuilder::new().mode(0o700).create(p)?;
    Ok(())
}

// ---------------------------------------------------------------- args

struct Args {
    cmd: String,
    kv: HashMap<String, String>,
    flags: Vec<String>,
}

impl Args {
    fn req(&self, k: &str) -> Result<&str> {
        self.kv.get(k).map(String::as_str).ok_or_else(|| anyhow!("--{k} required"))
    }
    fn opt(&self, k: &str) -> Option<&str> {
        self.kv.get(k).map(String::as_str)
    }
    fn path(&self, k: &str) -> Result<PathBuf> {
        Ok(PathBuf::from(self.req(k)?))
    }
    fn flag(&self, k: &str) -> bool {
        self.flags.iter().any(|f| f == k)
    }
    fn u64(&self, k: &str, default: u64) -> Result<u64> {
        Ok(match self.opt(k) {
            Some(v) => v.parse()?,
            None => default,
        })
    }
}

const FLAGS: &[&str] = &["require-external-gate"];

fn parse_args() -> Result<Args> {
    let mut it = std::env::args().skip(1);
    let cmd = it.next().ok_or_else(|| anyhow!("missing subcommand"))?;
    let mut kv = HashMap::new();
    let mut flags = vec![];
    while let Some(k) = it.next() {
        let key = k.strip_prefix("--").ok_or_else(|| anyhow!("unknown arg {k}"))?.to_string();
        if FLAGS.contains(&key.as_str()) {
            flags.push(key);
            continue;
        }
        let v = it.next().ok_or_else(|| anyhow!("--{key} needs a value"))?;
        if kv.insert(key.clone(), v).is_some() {
            bail!("duplicate --{key}");
        }
    }
    Ok(Args { cmd, kv, flags })
}

fn expected_target(a: &Args, host_k: &str, port_k: &str, path_k: &str) -> Result<Target> {
    let t = Target { host: a.req(host_k)?.to_string(), port: a.req(port_k)?.parse()?, path: a.req(path_k)?.to_string() };
    tls::validate_target(&t)?;
    Ok(t)
}

fn tls_mode_of(a: &Args) -> Result<TlsMode> {
    TlsMode::parse(a.opt("tls-mode").unwrap_or("mpc"))
}

fn main() -> Result<()> {
    let a = parse_args()?;
    // Proxy-mode verifier: the process relays the Provider's TLS ciphertext, so upstream tracing (and the upstream
    // error chain at exit) is not an output channel here: no subscriber is installed and only fixed messages are
    // printed (phase5/PROXY-DESIGN.md §2). Every other subcommand keeps the subscriber and the plain error exit.
    let proxy_verifier = a.cmd == "verifier-serve" && tls_mode_of(&a).ok() == Some(TlsMode::Proxy);
    if !proxy_verifier {
        tracing_subscriber::fmt::init();
    }
    match a.cmd.as_str() {
        "payer-keygen" => payer_keygen(&a),
        "verifier-serve" if proxy_verifier => verifier_serve(&a).map_err(|e| anyhow!("{}", proxy_exit_message(&e))),
        "verifier-serve" => verifier_serve(&a),
        "capabilities" => capabilities(&a),
        "executor-session" => executor_session(&a),
        "executor-prove" => executor_prove(&a),
        "verifier-verify" => verifier_verify(&a),
        "payer-decrypt" => payer_decrypt(&a),
        "payer-finalize-order" => payer_finalize_order(&a),
        "negative" => negative_cmd(&a),
        "fixture-serve" => fixture_serve(&a),
        "bench" => bench(&a),
        other => bail!("unknown subcommand {other}"),
    }
}

// ---------------------------------------------------------------- payer-keygen (payer process)
fn payer_keygen(a: &Args) -> Result<()> {
    let dir = a.path("payer-dir")?;
    let order_id = a.req("order-id")?.to_string();
    crypto::fq_from_hex(&order_id)?; // canonical field element
    let target = expected_target(a, "host", "port", "path")?;
    // Phase 5: `--method GET` selects the public paid GET mode (no body, no request proof). Default: phase-3 POST.
    let get_mode = match a.opt("method").unwrap_or(request::METHOD) {
        request::METHOD => false,
        request::METHOD_GET => true,
        m => bail!("--method must be POST or GET, got {m}"),
    };
    if get_mode && a.opt("body-file").is_some() {
        bail!("GET mode takes no body");
    }
    // Phase 5: private POST profile. `legacy` (default) = path?order_id=<id>; `canonical` = exact path, no query.
    let post_framing = match a.opt("post-profile").unwrap_or("legacy") {
        "legacy" => request::FRAMING,
        "canonical" => request::FRAMING_CANONICAL,
        p => bail!("--post-profile must be legacy or canonical, got {p}"),
    };
    if get_mode && a.opt("post-profile").is_some() {
        bail!("--post-profile applies to POST only");
    }
    // Payer-approved body: exact bytes, a JSON object, 1..=MAX_BODY bytes (serialization is the payer's choice).
    let body = if get_mode { vec![] } else { fs::read(a.path("body-file")?)? };
    if !get_mode {
        let v: serde_json::Value = serde_json::from_slice(&body).map_err(|e| anyhow!("body is not JSON: {e}"))?;
        if !v.is_object() || body.is_empty() || body.len() > request::MAX_BODY {
            bail!("body must be a JSON object of 1..={} bytes", request::MAX_BODY);
        }
    }
    // Phase 5 (optional): the Router-issued native payment header for THIS order ({order_id, name, value} JSON).
    let payment_header = match a.opt("payment-header-file") {
        None => None,
        Some(p) => {
            let v: serde_json::Value = read_json(Path::new(p))?;
            if v.get("order_id").and_then(|x| x.as_str()) != Some(order_id.as_str()) {
                bail!("payment header file was issued for a different order");
            }
            let h = PaymentHeader {
                name: v.get("name").and_then(|x| x.as_str()).ok_or_else(|| anyhow!("payment header name missing"))?.to_string(),
                value: v.get("value").and_then(|x| x.as_str()).ok_or_else(|| anyhow!("payment header value missing"))?.to_string(),
            };
            request::validate_payment_header_max(&h, if get_mode { request::MAX_PAYMENT_VALUE_GET } else { request::MAX_PAYMENT_VALUE })?;
            Some(h)
        }
    };
    mkdir_private(&dir)?;
    let mut rng = rand::rngs::OsRng;
    let (sk, pk) = crypto::keygen(&mut rng);
    let mut salt = [0u8; BLINDER_LEN];
    rng.fill_bytes(&mut salt);
    let spec = if get_mode {
        RequestSpec {
            framing: request::FRAMING_GET.into(),
            method: request::METHOD_GET.into(),
            content_type: String::new(),
            body_len: 0,
            body_commitment_hex: String::new(),
            executor_header: String::new(),
            max_executor_value_len: 0,
            payment_header,
        }
    } else {
        RequestSpec {
            framing: post_framing.into(),
            method: request::METHOD.into(),
            content_type: request::CONTENT_TYPE.into(),
            body_len: body.len(),
            body_commitment_hex: hex::encode(crypto::tlsn_commitment(&body, &salt)),
            executor_header: request::EXECUTOR_HEADER.into(),
            max_executor_value_len: request::MAX_CRED,
            payment_header,
        }
    };
    // Phase 5 testnet: a GET order WITHOUT a payment header is the header-free intent SKELETON (TESTNET-DESIGN.md §3). It is
    // never sent; the final order (skeleton + released header) is validated by the unchanged GET rules at finalize/serve.
    let get_skeleton = get_mode && spec.payment_header.is_none();
    if get_skeleton {
        request::validate_get_skeleton(&spec)?;
    } else {
        request::validate_spec(&spec)?;
        if get_mode {
            request::get_request(&target, &spec)?;
        }
    }
    let pk_json = crypto::point_to_json(&pk)?;
    write_json_new(&dir.join("secret.json"), 0o600, &PayerSecret { sk: crypto::fq_hex(&sk), pk: pk_json.clone() })?;
    if !get_mode {
        write_json_new(&dir.join("request_private.json"), 0o600, &RequestPrivate { order_id: order_id.clone(), body_hex: hex::encode(&body), salt_hex: hex::encode(salt) })?;
    }
    write_json_new(&dir.join("order.json"), 0o644, &Order { order_id, payer_pk: pk_json, curve: "grumpkin".into(), target, request: spec })?;
    println!("payer-keygen: pid={} wrote {}/order.json ({}), secret.json{}", std::process::id(), dir.display(),
             if get_skeleton { "header-free GET intent skeleton" } else if get_mode { "public GET" } else { "public, body commitment only" },
             if get_mode { "" } else { " and request_private.json (0600)" });
    Ok(())
}

/// `--intent F --release R` (both or neither): the order must derive from the intent with the released header.
fn load_intent_binding(a: &Args, order: &Order) -> Result<Option<IntentBinding>> {
    match (a.opt("intent"), a.opt("release")) {
        (None, None) => Ok(None),
        (Some(i), Some(r)) => Ok(Some(intent::check_intent_binding(&fs::read(i)?, order, &fs::read(r)?)?)),
        _ => bail!("--intent and --release must be given together"),
    }
}

/// verify / decrypt side: with --intent/--release the record MUST carry exactly that binding.
fn check_recorded_intent_binding(a: &Args, order: &Order, record: &VerifierRecord) -> Result<()> {
    if let Some(b) = load_intent_binding(a, order)? {
        if record.intent_binding.as_ref() != Some(&b) {
            bail!("outer_consistency: {} verifier record is not bound to this intent/release", intent::REJECT);
        }
    }
    Ok(())
}

/// Every intent-binding failure on the verify/decrypt side is an explicit outer_consistency rejection.
fn intent_gate(a: &Args, order: &Order, record: &VerifierRecord) -> Result<()> {
    check_recorded_intent_binding(a, order, record).map_err(|e| {
        let m = e.to_string();
        if m.starts_with("outer_consistency:") { e } else { anyhow!("outer_consistency: {m}") }
    })
}

// ---------------------------------------------------------------- payer-finalize-order (payer process)
/// Final order = the precommitted intent order + the Router-released payment header (nothing else may change).
fn payer_finalize_order(a: &Args) -> Result<()> {
    let intent_bytes = fs::read(a.path("intent")?)?;
    let mut order = intent::intent_order(&intent_bytes)?;
    let v: serde_json::Value = read_json(&a.path("payment-header-file")?)?;
    if v.get("order_id").and_then(|x| x.as_str()) != Some(order.order_id.as_str()) {
        bail!("payment header was released for a different order");
    }
    if v.get("intent_sha256").and_then(|x| x.as_str()) != Some(crypto::sha256_hex(&intent_bytes).as_str()) {
        bail!("payment header was released for a different intent");
    }
    let h = PaymentHeader {
        name: v.get("name").and_then(|x| x.as_str()).ok_or_else(|| anyhow!("payment header name missing"))?.to_string(),
        value: v.get("value").and_then(|x| x.as_str()).ok_or_else(|| anyhow!("payment header value missing"))?.to_string(),
    };
    request::validate_payment_header_max(&h, if request::is_get(&order.request) { request::MAX_PAYMENT_VALUE_GET } else { request::MAX_PAYMENT_VALUE })?;
    order.request.payment_header = Some(h);
    request::validate_spec(&order.request)?;
    write_json_new(&a.path("out")?, 0o644, &order)?;
    println!("payer-finalize-order: pid={} order {} = intent {} + released header", std::process::id(), order.order_id, crypto::sha256_hex(&intent_bytes));
    Ok(())
}

// ---------------------------------------------------------------- capabilities (LX-6)
/// Side-effect free declaration of the TLS commitment modes this binary implements: exactly `CAPABILITIES_JSON`.
fn capabilities(a: &Args) -> Result<()> {
    if !a.kv.is_empty() || !a.flags.is_empty() {
        bail!("capabilities takes no arguments");
    }
    println!("{}", tls::CAPABILITIES_JSON);
    Ok(())
}

// ---------------------------------------------------------------- verifier-serve (verifier process)
const PROXY_ARGS: [&str; 3] = ["provider-addr", "max-relay-sent", "max-relay-recv"];
const FAILURE_FILE: &str = "failure.json";
const PROXY_LOCK_FILE: &str = "verifier.lock";

/// `--tls-mode` of `verifier-serve`: MPC (default) rejects the proxy-only arguments; proxy requires all three.
fn verifier_proxy_params(a: &Args) -> Result<Option<ProxyParams>> {
    match tls_mode_of(a)? {
        TlsMode::Mpc => {
            for k in PROXY_ARGS {
                if a.opt(k).is_some() {
                    bail!("--{k} is only valid with --tls-mode proxy");
                }
            }
            Ok(None)
        }
        TlsMode::Proxy => Ok(Some(ProxyParams::parse(a.req("provider-addr")?, a.req("max-relay-sent")?, a.req("max-relay-recv")?)?)),
    }
}

/// LX-7: exactly `{"reason":"<word>"}` (compact, ≤ 256 B), create-new; the only content is one of the three words.
fn failure_notice_bytes(f: ProxyFailure) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({ "reason": f.reason() })).expect("fixed-form json")
}

fn write_failure_notice(dir: &Path, f: ProxyFailure) -> Result<()> {
    let bytes = failure_notice_bytes(f);
    assert!(bytes.len() <= 256);
    write_new(&dir.join(FAILURE_FILE), 0o644, &bytes)
}

/// Marker context on every error raised by `tls::verifier` in proxy mode (the stage that relays ciphertext).
#[derive(Debug)]
struct ProxySessionStage;

impl std::fmt::Display for ProxySessionStage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("proxy session stage")
    }
}

impl std::error::Error for ProxySessionStage {}

const SESSION_TIMEOUT_MSG: &str = "verifier session timeout";

/// Proxy-mode process boundary (`main`): errors of the relay stage reach stderr only as fixed words (the three
/// LX-7 reasons, the session timeout, or "session failed"), never as an upstream error chain. Errors raised before
/// the session (arguments, order, listener) are the lab's own messages and are printed as they are.
fn proxy_exit_message(e: &anyhow::Error) -> String {
    if let Some(f) = e.downcast_ref::<ProxyFailure>() {
        return format!("verifier-serve (proxy): {}", f.reason());
    }
    if e.downcast_ref::<ProxySessionStage>().is_some() {
        if e.root_cause().to_string() == SESSION_TIMEOUT_MSG {
            return "verifier-serve (proxy): session timeout".into();
        }
        return "verifier-serve (proxy): session failed (upstream details suppressed in proxy mode)".into();
    }
    format!("verifier-serve (proxy): {e}")
}

/// Reserved outputs of a proxy-mode verifier directory: the address file (and its `.tmp` staging name) may not be any
/// of them. Compared after resolving the parent directories, so a directory alias cannot get around it.
fn check_addr_file_not_reserved(dir: &Path, addr_file: &Path) -> Result<()> {
    let canon_dir = fs::canonicalize(dir)?;
    for f in [addr_file.to_path_buf(), addr_file.with_extension("tmp")] {
        let name = f.file_name().ok_or_else(|| anyhow!("--addr-file has no file name"))?;
        let parent = match f.parent() {
            Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
            _ => PathBuf::from("."),
        };
        let canon_parent = fs::canonicalize(&parent).map_err(|e| anyhow!("--addr-file directory: {e}"))?;
        if canon_parent == canon_dir && ["record.json", FAILURE_FILE, PROXY_LOCK_FILE].iter().any(|r| name == std::ffi::OsStr::new(r)) {
            bail!("--addr-file must not be a reserved output of the verifier dir (record.json, failure.json, verifier.lock)");
        }
    }
    Ok(())
}

/// The session result after the outer deadline: a proxy failure latched before the deadline wins over the timeout of
/// its own cleanup (best-effort reject notice, driver shutdown). Without a latch (always so in MPC mode) the result is
/// exactly the previous `timeout(...)??`.
fn settle_session<T>(r: Result<Result<T>>, latched: Option<ProxyFailure>) -> Result<T> {
    match (r, latched) {
        (Err(_), Some(f)) => Err(f.into()),
        (r, _) => r.and_then(|x| x),
    }
}

/// Lexical existence (a dangling symlink counts as present: create-new would fail on it anyway).
fn present(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok()
}

fn verifier_serve(a: &Args) -> Result<()> {
    let dir = a.path("verifier-dir")?;
    let proxy = verifier_proxy_params(a)?;
    let mode = if proxy.is_some() { TlsMode::Proxy } else { TlsMode::Mpc };
    let order: Order = read_json(&a.path("order")?)?;
    let expect = expected_target(a, "expect-host", "expect-port", "expect-path")?;
    if order.target != expect {
        bail!("order target {:?} != verifier expectation {:?}", order.target, expect);
    }
    request::validate_spec(&order.request)?;
    // Phase 5 inbound binding: checked BEFORE the listener exists (no TLS session for a non-derived order)
    let intent_binding = load_intent_binding(a, &order)?;
    let trust = Trust::parse(a.req("trust")?)?;
    if trust == Trust::None {
        bail!("trust 'none' is not allowed for a live session");
    }
    let listen = a.req("listen")?.to_string();
    if !listen.starts_with("127.0.0.1:") {
        bail!("verifier must listen on loopback (127.0.0.1:<port>)");
    }
    let addr_file = a.path("addr-file")?;
    let timeout = Duration::from_secs(a.u64("timeout-secs", 120)?);
    let record_path = dir.join("record.json");
    if record_path.exists() {
        bail!("{} exists; refusing to overwrite", record_path.display());
    }
    fs::create_dir_all(&dir)?;
    // Directory ownership (phase5/PROXY-DESIGN.md §9): an advisory flock on the directory itself (no file is created),
    // taken before any terminal-file check and held until the process exits, i.e. through publication. Proxy takes it
    // EXCLUSIVE, MPC takes it SHARED: MPC verifiers coexist exactly as before, and a proxy verifier never shares a
    // directory with any other live verifier (either start order).
    // No mode runs without this lock (an unlocked path could share a directory with a proxy verifier of another user).
    // Contention and an unusable lock (unreadable directory, filesystem without flock) are reported separately.
    let _dir_lock = {
        let f = fs::File::open(&dir).map_err(|e| anyhow!("verifier dir cannot be opened for its lock: {}", e.kind()))?;
        let held = if mode == TlsMode::Proxy { f.try_lock() } else { f.try_lock_shared() };
        match held {
            Ok(()) => {}
            Err(fs::TryLockError::WouldBlock) => bail!(
                "{}",
                if mode == TlsMode::Proxy { "verifier dir is held by another verifier process (proxy mode needs it exclusively)" } else { "verifier dir is held by a proxy-mode verifier process" }
            ),
            Err(fs::TryLockError::Error(e)) => bail!("verifier dir lock unavailable: {}", e.kind()),
        }
        f
    };
    // `verifier.lock` is written only by a proxy-mode verifier (before anything else): a directory holding it belongs
    // to a proxy session, so a verifier of EITHER mode refuses to reuse it (keeps record.json / failure.json exclusive).
    if present(&dir.join(PROXY_LOCK_FILE)) {
        bail!("verifier dir belongs to a proxy-mode session (verifier.lock present); refusing to reuse it");
    }
    if mode == TlsMode::Proxy {
        if present(&dir.join(FAILURE_FILE)) {
            bail!("failure.json already present in the verifier dir");
        }
        // The address file must not land on (or be renamed over) a reserved output of this directory.
        check_addr_file_not_reserved(&dir, &addr_file)?;
        // One verifier process per directory (create-new lock held for the process lifetime), and neither terminal
        // file may pre-exist: record.json and failure.json are then published by exactly one process, exclusively.
        if present(&record_path) {
            bail!("record.json already present in the verifier dir");
        }
        write_new(&dir.join(PROXY_LOCK_FILE), 0o644, std::process::id().to_string().as_bytes()).map_err(|_| anyhow!("verifier dir is locked by another verifier process"))?;
    }

    let digest = order_digest(&order)?;
    let now_ms = || std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let order_fixed_unix_ms = now_ms();
    let mut accept_ms = 0u128;
    let rt = tokio::runtime::Runtime::new()?;
    let latch: std::sync::Arc<std::sync::OnceLock<ProxyFailure>> = Default::default();
    let session = rt.block_on(async {
        let listener = tokio::net::TcpListener::bind(&listen).await?;
        let listen_addr = listener.local_addr()?.to_string();
        // publish the bound address atomically for the controller
        let tmp = addr_file.with_extension("tmp");
        if mode == TlsMode::Proxy {
            // Proxy: the staging file is created new (an existing entry, a dangling symlink included, is refused), so
            // the address can never be written through a link onto a reserved output.
            write_new(&tmp, 0o644, listen_addr.as_bytes()).map_err(|_| anyhow!("--addr-file staging path already exists"))?;
        } else {
            fs::write(&tmp, &listen_addr)?;
        }
        fs::rename(&tmp, &addr_file)?;
        eprintln!("verifier-serve: pid={} listening on {listen_addr} (loopback TCP), trust={}", std::process::id(), trust.label());
        let (socket, peer) = tokio::time::timeout(timeout, listener.accept()).await.map_err(|_| anyhow!("accept timeout"))??;
        drop(listener); // exactly one prover connection
        accept_ms = now_ms();
        socket.set_nodelay(true)?;
        if !peer.ip().is_loopback() {
            bail!("non-loopback peer {peer}");
        }
        let params = tls::VerifierParams {
            expected_order_id_hex: &order.order_id,
            target: &order.target,
            spec: &order.request,
            trust,
            listen_addr: listen_addr.clone(),
            peer_addr: peer.to_string(),
            mode,
            proxy,
            failure_latch: Some(latch.clone()),
        };
        let r = tokio::time::timeout(timeout, tls::verifier(socket, params)).await.map_err(|_| anyhow!(SESSION_TIMEOUT_MSG));
        let r = settle_session(r, latch.get().copied());
        if mode == TlsMode::Proxy { r.map_err(|e| e.context(ProxySessionStage)) } else { r }
    });
    let mut record = match session {
        Ok(r) => r,
        Err(e) => {
            // LX-7: the fixed-form notice is written BEFORE the non-zero exit, only for the three proxy failures.
            if mode == TlsMode::Proxy {
                if let Some(f) = e.downcast_ref::<ProxyFailure>() {
                    if let Err(w) = write_failure_notice(&dir, *f) {
                        eprintln!("verifier-serve (proxy): failure notice not written: {w}");
                    }
                }
            }
            return Err(e);
        }
    };
    record.order_digest = digest;
    record.intent_binding = intent_binding;
    record.order_fixed_unix_ms = order_fixed_unix_ms;
    record.tls_accept_unix_ms = accept_ms;
    write_json_new(&record_path, 0o644, &record)?;
    let mut line = serde_json::json!({
        "role": "verifier", "pid": std::process::id(), "listen_addr": record.listen_addr, "peer_addr": record.peer_addr,
        "server_name": record.server_name, "trust": record.trust, "external_gate": record.external_gate,
        "committed_hash": record.committed_hash_hex, "committed_range": record.committed_range, "body_len": record.body_len,
        "request_cred_range": record.request.cred_range, "request_body_range": record.request.body_range,
        "mpc_tls_ms": record.mpc_tls_ms, "session_wall_ms": record.session_wall_ms
    });
    if mode == TlsMode::Proxy {
        line["tls_mode"] = serde_json::json!(record.tls_mode);
        line["provider_addr"] = serde_json::json!(record.provider_addr);
    }
    println!("{line}");
    Ok(())
}

// ---------------------------------------------------------------- executor-session (executor process)
fn executor_session(a: &Args) -> Result<()> {
    let dir = a.path("executor-dir")?;
    let order: Order = read_json(&a.path("order")?)?;
    let target = expected_target(a, "host", "port", "path")?;
    if order.target != target {
        bail!("order target {:?} != executor argument {:?}", order.target, target);
    }
    let trust = Trust::parse(a.req("trust")?)?;
    if trust == Trust::None {
        bail!("trust 'none' is not allowed for a live session");
    }
    let verifier_addr = a.req("verifier-addr")?.to_string();
    if !verifier_addr.starts_with("127.0.0.1:") {
        bail!("verifier address must be loopback");
    }
    let mode = tls_mode_of(a)?;
    if mode == TlsMode::Proxy && a.opt("connect").is_some() {
        bail!("--tls-mode proxy takes no --connect (the verifier dials the Provider)");
    }
    let connect = a.opt("connect").map(str::to_string).unwrap_or_else(|| format!("{}:{}", target.host, target.port));
    let timeout = Duration::from_secs(a.u64("timeout-secs", 120)?);
    let tamper = tls::Tamper::parse(a.opt("lab-tamper").unwrap_or("none"))?;
    request::validate_spec(&order.request)?;
    let get_mode = request::is_get(&order.request);
    // GET mode: nothing private to send (no body, no hidden hole); a request-private hand-off is refused.
    let rp = if get_mode {
        if a.opt("request-private").is_some() {
            bail!("GET mode takes no --request-private");
        }
        (vec![], vec![])
    } else {
        load_request_private(&a.path("request-private")?, &order)?
    };
    let private = dir.join("private");
    mkdir_private(&private)?;
    let order_id = order.order_id.clone();
    // Executor-owned credential: a fresh random DUMMY value (no real credential exists in this lab). Unused in GET.
    let mut cbytes = [0u8; 8];
    rand::rngs::OsRng.fill_bytes(&mut cbytes);
    let cred = if get_mode { String::new() } else { format!("lab-dummy-not-a-secret-{}", hex::encode(cbytes)) };
    let req = tls::RequestInput { spec: &order.request, body: &rp.0, cred: cred.as_bytes(), tamper };

    let rt = tokio::runtime::Runtime::new()?;
    let t = Instant::now();
    let (out, verifier_peer) = rt.block_on(async {
        let vsock = tokio::net::TcpStream::connect(&verifier_addr).await?;
        vsock.set_nodelay(true)?;
        let vpeer = vsock.peer_addr()?.to_string();
        let transport = match mode {
            TlsMode::Mpc => tls::ProverTransport::Direct { connect_addr: &connect },
            TlsMode::Proxy => tls::ProverTransport::Proxy,
        };
        let out = tokio::time::timeout(timeout, tls::prover(vsock, &target, transport, trust, &order_id, &req))
            .await
            .map_err(|_| anyhow!("prover session timeout"))??;
        Ok::<_, anyhow::Error>((out, vpeer))
    })?;
    let wall = t.elapsed().as_millis();
    let payload = hex::decode(&out.secret.payload_hex)?;
    let chain_bytes = serde_json::to_vec(&out.chain)?;
    write_json_new(&private.join("secret.json"), 0o600, &out.secret)?;
    write_json_new(
        &private.join("oracle.json"),
        0o600,
        &serde_json::json!({ "payload_sha256": crypto::sha256_hex(&payload), "payload_len": payload.len(), "lab_tamper": tamper.label(),
            "note": "EXECUTOR-PRIVATE lab oracle for the controller; never handed to verifier or payer" }),
    )?;
    write_new(&dir.join("server_chain.json"), 0o644, &chain_bytes)?;
    let public = SessionPublic {
        role: "executor".into(),
        pid: std::process::id(),
        order_id: out.secret.order_id.clone(),
        target: target.clone(),
        connect_addr: match mode {
            TlsMode::Mpc => format!("{connect} -> {}", out.server_peer_addr),
            TlsMode::Proxy => format!("proxy via {verifier_peer}"),
        },
        verifier_addr: verifier_peer,
        trust: trust.label().into(),
        server_name: target.host.clone(),
        tls_version: out.tls_version.clone(),
        tls_time_unix: out.chain.tls_time_unix,
        committed_hash_hex: out.secret.committed_hash_hex.clone(),
        committed_range: out.secret.committed_range,
        body_len: out.secret.payload_len,
        len_sent: out.len_sent,
        len_received: out.len_received,
        server_chain_sha256: crypto::sha256_hex(&chain_bytes),
        session_wall_ms: wall,
    };
    write_json_new(&dir.join("session.json"), 0o644, &public)?;
    // executor-side stdout: no plaintext, no blinder
    println!("{}", serde_json::to_string(&public)?);
    Ok(())
}

// ---------------------------------------------------------------- executor-prove (executor process)

fn build_prover_inputs(order: &Order, secret: &ProverSecret) -> Result<(PublicInputs, Vec<String>)> {
    let payer_pk = crypto::point_from_json(&order.payer_pk)?;
    let order_id = crypto::fq_from_hex(&order.order_id)?;
    let payload = hex::decode(&secret.payload_hex)?;
    let blinder = hex::decode(&secret.blinder_hex)?;
    let mut rng = rand::rngs::OsRng;
    let (eph_sk, eph_pk) = crypto::keygen(&mut rng);
    let mut iv = [0u8; 16];
    rng.fill_bytes(&mut iv);
    let shared = crypto::ecdh(&eph_sk, &payer_pk)?;
    let (sx, _) = shared.xy().ok_or_else(|| anyhow!("shared infinity"))?;
    let (ex, _) = eph_pk.xy().ok_or_else(|| anyhow!("eph infinity"))?;
    let (px, _) = payer_pk.xy().ok_or_else(|| anyhow!("payer infinity"))?;
    let key = crypto::derive_key(&sx, &ex, &px, &order_id);
    let ct = crypto::aes_cbc_encrypt_padded(&key, &iv, &payload)?;
    let public = PublicInputs {
        committed_hash_hex: secret.committed_hash_hex.clone(),
        payer_pk: order.payer_pk.clone(),
        order_id: order.order_id.clone(),
        eph_pk: crypto::point_to_json(&eph_pk)?,
        iv_hex: hex::encode(iv),
        payload_len: payload.len(),
        ciphertext_hex: hex::encode(&ct),
    };
    let w = zk::build_witness(
        &public,
        &zk::PrivateInputs { payload: &payload, blinder: &blinder, eph_sk_hex: &crypto::fq_hex(&eph_sk) },
    )?;
    Ok((public, w))
}

/// Payer -> executor private hand-off: (body, salt). Fails closed unless it opens the order's public commitment.
fn load_request_private(p: &Path, order: &Order) -> Result<(Vec<u8>, Vec<u8>)> {
    let rp: RequestPrivate = read_json(p)?;
    if rp.order_id != order.order_id {
        bail!("request_private order id mismatch");
    }
    let (body, salt) = (hex::decode(&rp.body_hex)?, hex::decode(&rp.salt_hex)?);
    if body.len() != order.request.body_len || hex::encode(crypto::tlsn_commitment(&body, &salt)) != order.request.body_commitment_hex {
        bail!("request_private does not open order.request.body_commitment");
    }
    Ok((body, salt))
}

/// Request-binding witness: the executor proves over the body bytes it ACTUALLY sent (recorded in its TLSN session
/// secret via the body commitment) together with the payer's salt; a changed body therefore cannot satisfy both.
fn build_request_inputs(order: &Order, secret: &ProverSecret, sent_body: &[u8], salt: &[u8]) -> Result<(RequestPublicInputs, Vec<String>)> {
    let r = &secret.request;
    let cred = hex::decode(&r.cred_hex)?;
    let public = RequestPublicInputs {
        tls_body_hash_hex: r.body_hash_hex.clone(),
        tls_cred_hash_hex: r.cred_hash_hex.clone(),
        payer_commitment_hex: order.request.body_commitment_hex.clone(),
        body_len: order.request.body_len,
        cred_len: cred.len(),
    };
    let (bb, cb) = (hex::decode(&r.body_blinder_hex)?, hex::decode(&r.cred_blinder_hex)?);
    let w = zk_request::build_witness(&public, &zk_request::PrivateInputs { body: sent_body, body_blinder: &bb, payer_salt: salt, cred: &cred, cred_blinder: &cb })?;
    Ok((public, w))
}

fn executor_prove(a: &Args) -> Result<()> {
    let dir = a.path("executor-dir")?;
    let order: Order = read_json(&a.path("order")?)?;
    let secret: ProverSecret = read_json(&dir.join("private/secret.json"))?;
    if secret.order_id != order.order_id {
        bail!("executor secret order id mismatch");
    }
    request::validate_spec(&order.request)?;
    // GET mode: the request is fully public and bound by the verifier record; there is no request proof.
    let request = if request::is_get(&order.request) {
        if a.opt("request-private").is_some() {
            bail!("GET mode takes no --request-private");
        }
        None
    } else {
        let (_, salt) = load_request_private(&a.path("request-private")?, &order)?;
        let sent_body = hex::decode(&secret.request.sent_body_hex)?;
        // request-binding proof first (cheaper; a changed request fails here before the delivery proof)
        let (rpub, rw) = build_request_inputs(&order, &secret, &sent_body, &salt)?;
        let rout = zk_request::prove(rw)?;
        Some(RequestBundle {
            public: rpub,
            proof_len: rout.proof.len(),
            proof_hex: hex::encode(&rout.proof),
            prover_vk_sha256: crypto::sha256_hex(&rout.vk),
            circuit_sha256: zk_request::circuit_sha256(),
            prove_ms: rout.prove_ms,
            srs_setup_ms: rout.srs_setup_ms,
            vk_ms: rout.vk_ms,
        })
    };
    let (public, witness) = build_prover_inputs(&order, &secret)?;
    let out = zk::prove(witness)?;
    let bundle = Bundle {
        request,
        public,
        proof_len: out.proof.len(),
        proof_hex: hex::encode(&out.proof),
        prover_vk_sha256: crypto::sha256_hex(&out.vk),
        circuit_sha256: zk::circuit_sha256(),
        prove_ms: out.prove_ms,
        srs_setup_ms: out.srs_setup_ms,
        srs_points: out.srs_points,
        vk_ms: out.vk_ms,
    };
    write_json_new(&dir.join("bundle.json"), 0o644, &bundle)?;
    let (rl, rp, rv) = bundle.request.as_ref().map(|r| (r.proof_len, r.prove_ms, r.vk_ms)).unwrap_or((0, 0, 0));
    println!(
        "executor-prove: pid={} ok mode={} request_proof_len={} request_prove_ms={} request_vk_ms={} delivery_proof_len={} prove_ms={} vk_ms={} srs_ms={} srs_points={}",
        std::process::id(), order.request.framing, rl, rp, rv,
        bundle.proof_len, bundle.prove_ms, bundle.vk_ms, bundle.srs_setup_ms, bundle.srs_points
    );
    Ok(())
}

// ---------------------------------------------------------------- verify (verifier / payer share this)
/// Pure verification: public data + the verifier's own record + the caller's expected target. No plaintext.
/// Every rejection before the UltraHonk call is an explicit `outer_consistency:` error; the UltraHonk call either
/// returns an explicit `false` (reject) or a backend error, which is NOT a rejection (see classify_verify_error).
/// Digest of the payer order as the verifier fixed it before the TLS session (canonical re-serialization).
fn order_digest(order: &Order) -> Result<String> {
    Ok(crypto::sha256_hex(&serde_json::to_vec(order)?))
}

/// The verifier must have fixed THIS order strictly before it accepted the executor's TLS session.
fn check_order_fixed_before_session(record_digest: &str, fixed_ms: u128, accept_ms: u128, order: &Order) -> Result<()> {
    if record_digest != order_digest(order)? {
        bail!("verifier record was fixed to a different order (digest mismatch)");
    }
    if fixed_ms >= accept_ms {
        bail!("verifier fixed the order at {fixed_ms} ms, not before accepting the TLS session at {accept_ms} ms");
    }
    Ok(())
}

/// Verifier-derived verification keys for both embedded circuits (never prover-supplied).
struct Vks {
    delivery: Vec<u8>,
    request: Vec<u8>,
}

fn load_vks() -> Result<Vks> {
    Ok(Vks { delivery: zk::verifier_vk()?, request: zk_request::verifier_vk()? })
}

/// Request mode, selected ONLY by the payer's order (never by what the bundle happens to contain).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RequestMode {
    /// phase 3: hidden POST body + hidden hole, request-binding Noir proof REQUIRED
    PostPrivate,
    /// phase 5 GET-local: whole request public, bound by the verifier record, request proof FORBIDDEN
    GetPublic,
}

/// Fail-closed dispatch: the order's framing selects the mode; the verifier record must be of the same mode, and the
/// bundle must carry a request proof exactly when the mode needs one (no omission, no wrong-mode proof).
fn check_request_mode(order: &Order, record_framing: &str, has_request_proof: bool) -> Result<RequestMode> {
    request::validate_spec(&order.request)?;
    // both private POST profiles map to PostPrivate; the record must carry the order's EXACT profile
    let (mode, want) = if request::is_get(&order.request) {
        (RequestMode::GetPublic, request::FRAMING_GET)
    } else if request::is_private_post(&order.request) {
        (RequestMode::PostPrivate, order.request.framing.as_str())
    } else {
        bail!("unsupported request framing {:?}", order.request.framing);
    };
    if record_framing != want {
        bail!("record request mode {record_framing:?} != order mode {want:?}");
    }
    match (mode, has_request_proof) {
        (RequestMode::PostPrivate, false) => bail!("POST mode: missing request proof"),
        (RequestMode::GetPublic, true) => bail!("GET mode: wrong-mode request proof present (the public GET has none)"),
        _ => Ok(mode),
    }
}

fn verify_bundle(record: &VerifierRecord, order: &Order, bundle: &Bundle, vk: &Vks, expect: &Target, require_external: bool) -> Result<Vec<String>> {
    let mode = check_request_mode(order, &record.request.framing, bundle.request.is_some()).map_err(|e| anyhow!("outer_consistency: {e}"))?;
    let (mut checks, proof) = verify_outer(record, order, bundle, expect, require_external).map_err(|e| anyhow!("outer_consistency: {e}"))?;
    checks.push(format!("request mode {mode:?} selected by the order; record mode and request-proof presence match"));
    let rproof = match mode {
        RequestMode::PostPrivate => {
            let (rchecks, rproof) = verify_request_outer(record, order, bundle, expect).map_err(|e| anyhow!("outer_consistency: {e}"))?;
            checks.extend(rchecks);
            Some(rproof)
        }
        RequestMode::GetPublic => {
            checks.extend(verify_get_outer(record, order, expect).map_err(|e| anyhow!("outer_consistency: {e}"))?);
            None
        }
    };
    let ok = zk::verify(proof, vk.delivery.clone())?;
    if !ok {
        bail!("UltraHonk proof verification returned false (delivery proof)");
    }
    checks.push("UltraHonk delivery proof verified against verifier-derived VK".into());
    if let Some(rproof) = rproof {
        let ok = zk_request::verify(rproof, vk.request.clone())?;
        if !ok {
            bail!("UltraHonk proof verification returned false (request proof)");
        }
        checks.push("UltraHonk request-binding proof verified against verifier-derived VK".into());
    }
    Ok(checks)
}

/// Phase 5 GET: the verifier's record of THIS session revealed the WHOLE sent transcript, equal to the order's exact
/// GET bytes (method, path without query, Host, Connection, payment header), with no hidden range.
fn verify_get_outer(record: &VerifierRecord, order: &Order, expect: &Target) -> Result<Vec<String>> {
    let rr = &record.request;
    if rr.spec != order.request || rr.framing != request::FRAMING_GET {
        bail!("record request spec != order.request");
    }
    let exact = request::get_request(expect, &order.request)?;
    if rr.revealed_prefix.as_bytes() != exact.as_slice() {
        bail!("record revealed request (GET) != exact GET bytes built from order + expected target");
    }
    let n = exact.len();
    if rr.prefix_range != [0, n] || rr.cred_range != [n, n] || rr.sep_range != [n, n] || rr.body_range != [n, n] || rr.cred_len != 0
        || !rr.sent_cred_hash_hex.is_empty() || !rr.sent_body_hash_hex.is_empty() || record.len_sent != n
    {
        bail!("record GET layout is not one fully revealed request covering the whole sent transcript");
    }
    Ok(vec!["GET: whole sent transcript revealed and == exact GET bytes of the order (no hidden range, no request proof)".into()])
}

/// Phase 3 request binding: the verifier's own record of THIS session (sent commitments, revealed prefix, layout)
/// + the payer's order (approved spec incl. body commitment) + the request proof's public inputs.
fn verify_request_outer(record: &VerifierRecord, order: &Order, bundle: &Bundle, expect: &Target) -> Result<(Vec<String>, Vec<u8>)> {
    let mut checks = vec![];
    let rr = &record.request;
    request::validate_spec(&order.request)?;
    if rr.spec != order.request || rr.framing != order.request.framing || !request::is_private_post(&order.request) {
        bail!("record request spec != order.request");
    }
    let prefix = request::public_prefix(expect, &order.order_id, &order.request);
    if rr.revealed_prefix.as_bytes() != prefix.as_slice() {
        bail!("record revealed request prefix != prefix built from order + expected target");
    }
    checks.push("revealed request prefix (method/path?order_id/host/headers/Content-Length/executor header name) == order".into());
    let (p, c, n) = (prefix.len(), rr.cred_len, order.request.body_len);
    if !(1..=request::MAX_CRED).contains(&c)
        || rr.prefix_range != [0, p]
        || rr.cred_range != [p, p + c]
        || rr.sep_range != [p + c, p + c + 4]
        || rr.body_range != [p + c + 4, p + c + 4 + n]
        || record.len_sent != p + c + 4 + n
    {
        bail!("record request layout is not prefix|cred|CRLFCRLF|body covering the whole sent transcript");
    }
    checks.push("sent transcript = revealed prefix | hidden credential | CRLFCRLF | hidden body (complete framing)".into());
    let proof = hex::decode(&bundle.req().proof_hex)?;
    let pi = zk_request::parse_public_inputs(&proof)?;
    if pi != bundle.req().public {
        bail!("request proof public inputs != bundle.request.public");
    }
    if pi.tls_body_hash_hex != rr.sent_body_hash_hex || pi.tls_cred_hash_hex != rr.sent_cred_hash_hex {
        bail!("request proof sent-commitment hashes != verifier's MPC-TLS sent commitments");
    }
    checks.push("request proof hashes == verifier MPC-TLS sent commitments (this session)".into());
    if pi.payer_commitment_hex != order.request.body_commitment_hex {
        bail!("request proof payer commitment != order.request.body_commitment");
    }
    checks.push("request proof payer commitment == payer order commitment".into());
    if pi.body_len != n || pi.cred_len != c {
        bail!("request proof lengths != order body_len / record credential length");
    }
    checks.push("request proof body_len/cred_len == order/record".into());
    Ok((checks, proof))
}

fn verify_outer(record: &VerifierRecord, order: &Order, bundle: &Bundle, expect: &Target, require_external: bool) -> Result<(Vec<String>, Vec<u8>)> {
    let mut checks = vec![];
    if record.order_id != order.order_id {
        bail!("record order id != order");
    }
    checks.push("record.order_id == order.order_id".into());
    check_order_fixed_before_session(&record.order_digest, record.order_fixed_unix_ms, record.tls_accept_unix_ms, order)?;
    checks.push("verifier fixed this exact order (digest) before accepting the TLS session".into());
    if record.target != *expect || order.target != *expect {
        bail!("target mismatch: record {:?} order {:?} expected {:?}", record.target, order.target, expect);
    }
    if record.server_name != expect.host {
        bail!("record server_name != expected host");
    }
    checks.push("record.target == order.target == expected (host/port/path)".into());
    if record.http_framing != tls::HTTP_FRAMING || record.content_length != record.body_len {
        bail!("record framing not the restricted content-length/identity framing");
    }
    if record.committed_range != [record.len_received - record.body_len, record.len_received] {
        bail!("record committed range is not the full contiguous body");
    }
    checks.push("record commitment covers exactly the full contiguous Content-Length body".into());
    if require_external && !(record.external_gate && record.trust == Trust::Mozilla.label()) {
        bail!("record was not produced under public web PKI trust (trust={})", record.trust);
    }
    checks.push(format!("record.trust = {} (external_gate={})", record.trust, record.external_gate));
    let proof = hex::decode(&bundle.proof_hex)?;
    let pi = zk::parse_public_inputs(&proof)?;
    checks.push(format!("proof carries {NUM_PUBLIC_INPUTS} well-formed public inputs"));
    if pi != bundle.public {
        bail!("public inputs embedded in proof != bundle.public");
    }
    checks.push("proof public inputs == bundle.public".into());
    if pi.committed_hash_hex != record.committed_hash_hex {
        bail!("committed_hash in proof != verifier's MPC-TLS commitment");
    }
    checks.push("committed_hash == verifier MPC-TLS SHA256 commitment".into());
    if pi.payer_pk != order.payer_pk {
        bail!("payer_pk in proof != order.payer_pk");
    }
    let _ = crypto::point_from_json(&pi.payer_pk)?;
    checks.push("payer_pk == order.payer_pk and is valid Grumpkin point".into());
    if pi.order_id != order.order_id {
        bail!("order_id in proof != order.order_id");
    }
    checks.push("order_id == order.order_id".into());
    if pi.payload_len != record.body_len {
        bail!("payload_len {} != committed body length {}", pi.payload_len, record.body_len);
    }
    checks.push("payload_len == committed body range length".into());
    let _ = crypto::point_from_json(&pi.eph_pk)?;
    checks.push("eph_pk is valid Grumpkin point".into());
    Ok((checks, proof))
}

fn verifier_verify(a: &Args) -> Result<()> {
    let dir = a.path("verifier-dir")?;
    let record: VerifierRecord = read_json(&dir.join("record.json"))?;
    let order: Order = read_json(&a.path("order")?)?;
    let bundle: Bundle = read_json(&a.path("bundle")?)?;
    let expect = expected_target(a, "expect-host", "expect-port", "expect-path")?;
    let require_external = a.flag("require-external-gate");
    let vk = load_vks()?;
    let t = Instant::now();
    let res = intent_gate(a, &order, &record).and_then(|_| verify_bundle(&record, &order, &bundle, &vk, &expect, require_external));
    let verify_ms = t.elapsed().as_millis();
    let (ok, error, checks) = match res {
        Ok(c) => (true, None, c),
        Err(e) => (false, Some(e.to_string()), vec![]),
    };
    let out = VerifyResult { ok, error, verify_ms, num_public_inputs: NUM_PUBLIC_INPUTS, verifier_vk_sha256: format!("delivery:{} request:{}", crypto::sha256_hex(&vk.delivery), crypto::sha256_hex(&vk.request)), checks };
    write_json_new(&dir.join("verify_result.json"), 0o644, &out)?;
    println!("verifier-verify: pid={} ok={} ms={} error={:?}", std::process::id(), out.ok, verify_ms, out.error);
    if !out.ok {
        std::process::exit(1);
    }
    Ok(())
}

// ---------------------------------------------------------------- payer-decrypt (payer process)
/// Payer-side authenticated decryption: verify the exact bundle against the trusted record + order FIRST,
/// then derive the key and CBC-decrypt. Never reads any executor file.
fn decrypt_core(payer: &PayerSecret, record: &VerifierRecord, order: &Order, bundle: &Bundle, vk: &Vks, expect: &Target) -> (Result<Vec<u8>>, bool, u128, u128) {
    let t = Instant::now();
    let verified = verify_bundle(record, order, bundle, vk, expect, false);
    let verify_ms = t.elapsed().as_millis();
    if let Err(e) = verified {
        return (Err(anyhow!("verify: {e}")), false, verify_ms, 0);
    }
    let t = Instant::now();
    let res = (|| -> Result<Vec<u8>> {
        let sk = crypto::fq_from_hex(&payer.sk)?;
        let payer_pk = crypto::point_from_json(&payer.pk)?;
        if payer.pk != order.payer_pk || bundle.public.payer_pk != order.payer_pk {
            bail!("payer pk mismatch (wrong payer key for this order)");
        }
        let eph_pk = crypto::point_from_json(&bundle.public.eph_pk)?;
        let order_id = crypto::fq_from_hex(&order.order_id)?;
        let shared = crypto::ecdh(&sk, &eph_pk)?;
        let (sx, _) = shared.xy().ok_or_else(|| anyhow!("infinity"))?;
        let (ex, _) = eph_pk.xy().ok_or_else(|| anyhow!("infinity"))?;
        let (px, _) = payer_pk.xy().ok_or_else(|| anyhow!("infinity"))?;
        let key = crypto::derive_key(&sx, &ex, &px, &order_id);
        let iv: [u8; 16] = hex::decode(&bundle.public.iv_hex)?.try_into().map_err(|_| anyhow!("iv"))?;
        let ct = hex::decode(&bundle.public.ciphertext_hex)?;
        let pt = crypto::aes_cbc_decrypt_padded(&key, &iv, &ct)?;
        let n = bundle.public.payload_len;
        if n == 0 || n > MAX_PAYLOAD {
            bail!("payload_len out of range");
        }
        if pt[n..].iter().any(|b| *b != 0) {
            bail!("non-zero tail after payload_len");
        }
        Ok(pt[..n].to_vec())
    })()
    .map_err(|e| anyhow!("decrypt_reject: {e}"));
    (res, true, verify_ms, t.elapsed().as_millis())
}

fn payer_decrypt(a: &Args) -> Result<()> {
    let dir = a.path("payer-dir")?;
    let payer: PayerSecret = read_json(&dir.join("secret.json"))?;
    let order: Order = read_json(&a.path("order")?)?;
    let record: VerifierRecord = read_json(&a.path("record")?)?;
    let bundle: Bundle = read_json(&a.path("bundle")?)?;
    let expect = expected_target(a, "expect-host", "expect-port", "expect-path")?;
    let name = a.opt("result-name").unwrap_or("decrypt").to_string();
    if name.contains('/') || name.contains("..") {
        bail!("bad result name");
    }
    let vk = load_vks()?;
    // inbound binding (integrated flow): rejected BEFORE any verification/decryption when the record is not bound
    let (res, verified, verify_ms, decrypt_ms) = match intent_gate(a, &order, &record) {
        Err(e) => (Err(anyhow!("verify: {e}")), false, 0, 0),
        Ok(()) => decrypt_core(&payer, &record, &order, &bundle, &vk, &expect),
    };
    let (ok, failed_stage, err, pt) = match res {
        Ok(pt) => (true, None, None, pt),
        Err(e) => (false, Some(if verified { "decrypt" } else { "verify" }.to_string()), Some(e.to_string()), vec![]),
    };
    if ok {
        write_new(&dir.join(format!("{name}.bin")), 0o600, &pt)?;
    }
    let out = DecryptResult {
        ok,
        failed_stage,
        error: err,
        verified_bundle_before_decrypt: verified,
        verify_ms,
        decrypt_ms,
        payload_len: pt.len(),
        decrypted_sha256: crypto::sha256_hex(&pt),
    };
    write_json_new(&dir.join(format!("{name}_result.json")), 0o644, &out)?;
    println!(
        "payer-decrypt: pid={} ok={} verified_before_decrypt={} failed_stage={:?} len={} sha256={} error={:?}",
        std::process::id(), out.ok, out.verified_bundle_before_decrypt, out.failed_stage, out.payload_len, out.decrypted_sha256, out.error
    );
    if !ok {
        std::process::exit(1);
    }
    Ok(())
}

// ---------------------------------------------------------------- negative tests (controller lab tool)
/// Backend diagnostics ACTUALLY OBSERVED for malformed proofs (external-1 `bitflipped_proof_tail`). Only these
/// exact diagnostics count as a proof rejection; any other backend error is an environment failure.
const OBSERVED_MALFORMED_PROOF_DIAGNOSTICS: &[&str] =
    &["verify_ultra_honk: circuit_verify failed: Backend error: Assertion failed: (val.on_curve())"];

/// Only explicit rejections count: `outer_consistency:` (our own checks), `decrypt_reject:` (payer-side post-verify
/// checks), the explicit UltraHonk `false`, or an observed malformed-proof diagnostic. Everything else
/// (unknown backend errors, EOF, IO, network, SRS/VK setup) is `environment` and fails acceptance.
fn classify_verify_error(e: &anyhow::Error) -> &'static str {
    let m = e.to_string();
    if m.contains("UltraHonk proof verification returned false") {
        "honk_reject"
    } else if OBSERVED_MALFORMED_PROOF_DIAGNOSTICS.iter().any(|d| m.contains(d)) {
        "honk_reject"
    } else if m.starts_with("outer_consistency:") || m.starts_with("verify: outer_consistency:") {
        "outer_consistency"
    } else if m.starts_with("decrypt_reject:") {
        "decrypt_reject"
    } else {
        "environment"
    }
}

fn classify_prove_error(e: &anyhow::Error) -> &'static str {
    let m = e.to_string();
    if m.starts_with("input_validation:") {
        "input_validation"
    } else if m.contains("srs setup") || m.contains("vk:") || m.contains("witness map") {
        "environment"
    } else if m.contains("Failed assertion") || m.contains("Cannot satisfy constraint") || m.contains("Failed constraint") {
        "circuit_constraint"
    } else {
        "environment"
    }
}

/// webpki causes actually observed from `ServerCertVerifier` (external-1 structural + live negatives).
const KNOWN_TLS_TRUST_CAUSES: &[&str] =
    &["failed to verify certificate path to provided trust anchors", "failed to verify certificate is valid for provided server name"];

fn classify_tls_error(e: &anyhow::Error) -> &'static str {
    let m = e.to_string();
    if m.starts_with("tls_identity:") && KNOWN_TLS_TRUST_CAUSES.iter().any(|c| m.contains(c)) { "tls_identity" } else { "environment" }
}

#[allow(clippy::too_many_arguments)]
fn record_case(cases: &mut Vec<NegativeCase>, name: &str, stage: &str, expected: &str, expected_reason: &str, res: Result<()>, classify: fn(&anyhow::Error) -> &'static str, ms: u128) {
    let (reason, error) = match &res {
        Ok(()) => ("none".to_string(), None),
        Err(e) => (classify(e).to_string(), Some(e.to_string())),
    };
    let outcome = match (expected, res.is_ok()) {
        ("pass", true) => "pass",
        ("pass", false) => "UNEXPECTED_FAIL",
        ("fail", true) => "UNEXPECTED_PASS",
        ("fail", false) => {
            if reason == expected_reason { "fail" } else { "WRONG_REASON" }
        }
        _ => "UNEXPECTED",
    };
    cases.push(NegativeCase {
        name: name.into(),
        stage: stage.into(),
        kind: "structural".into(),
        expected: expected.into(),
        expected_reason: expected_reason.into(),
        outcome: outcome.into(),
        reason,
        error,
        ms,
    });
}

fn negative_cmd(a: &Args) -> Result<()> {
    let record: VerifierRecord = read_json(&a.path("record")?)?;
    let order: Order = read_json(&a.path("order")?)?;
    let bundle: Bundle = read_json(&a.path("bundle")?)?;
    if request::is_get(&order.request) || bundle.request.is_none() {
        bail!("negative: phase-3 POST-mode artifacts only (GET-mode negatives live in phase5/run_phase5_get.py)");
    }
    let secret: ProverSecret = read_json(&a.path("executor-dir")?.join("private/secret.json"))?;
    let payer: PayerSecret = read_json(&a.path("payer-dir")?.join("secret.json"))?;
    let expect = expected_target(a, "expect-host", "expect-port", "expect-path")?;
    let out_path = a.path("out")?;
    let vk = load_vks()?;
    let mut cases: Vec<NegativeCase> = vec![];

    let run_verify = |cases: &mut Vec<NegativeCase>, name: &str, expected: &str, expected_reason: &str, r: &VerifierRecord, o: &Order, b: &Bundle, ex: &Target| {
        let t = Instant::now();
        let res = verify_bundle(r, o, b, &vk, ex, false).map(|_| ());
        record_case(cases, name, "verify", expected, expected_reason, res, classify_verify_error, t.elapsed().as_millis());
    };
    let run_decrypt = |cases: &mut Vec<NegativeCase>, name: &str, expected: &str, expected_reason: &str, p: &PayerSecret, r: &VerifierRecord, o: &Order, b: &Bundle| {
        let t = Instant::now();
        let (res, verified, _, _) = decrypt_core(p, r, o, b, &vk, &expect);
        let res = res.map(|_| ()).and_then(|_| if verified { Ok(()) } else { Err(anyhow!("decrypted without verification")) });
        record_case(cases, name, "decrypt", expected, expected_reason, res, classify_verify_error, t.elapsed().as_millis());
    };
    let run_prove = |cases: &mut Vec<NegativeCase>, name: &str, expected: &str, expected_reason: &str, o: &Order, s: &ProverSecret, patch: Option<&dyn Fn(&mut Vec<String>) -> Result<()>>| {
        let t = Instant::now();
        let res = (|| -> Result<()> {
            let (_, mut w) = build_prover_inputs(o, s).map_err(|e| anyhow!("input_validation: {e}"))?;
            if let Some(p) = patch {
                p(&mut w)?;
            }
            zk::prove(w).map(|_| ())
        })();
        record_case(cases, name, "prove", expected, expected_reason, res, classify_prove_error, t.elapsed().as_millis());
    };

    // Positive baselines on the SAME code paths as the negatives.
    run_verify(&mut cases, "baseline_valid_bundle", "pass", "none", &record, &order, &bundle, &expect);
    run_decrypt(&mut cases, "baseline_decrypt_valid_bundle", "pass", "none", &payer, &record, &order, &bundle);
    run_prove(&mut cases, "baseline_prove_valid_witness_same_path", "pass", "none", &order, &secret, None);

    let patch_proof_pi = |b: &Bundle, idx: usize, f: &dyn Fn(&mut [u8])| -> Bundle {
        let mut proof = hex::decode(&b.proof_hex).unwrap();
        let off = 4 + idx * 32;
        f(&mut proof[off..off + 32]);
        Bundle { proof_hex: hex::encode(&proof), ..b.clone() }
    };
    const PI_PAYER_X: usize = 32;
    const PI_PAYER_Y: usize = 33;
    const PI_ORDER_ID: usize = 34;
    const PI_IV: usize = 37;
    const PI_LEN: usize = 32 + 2 + 1 + 2 + 16;
    const PI_CT: usize = PI_LEN + 1;

    // modified ciphertext
    {
        let mut b = bundle.clone();
        let mut ct = hex::decode(&b.public.ciphertext_hex)?;
        ct[100] ^= 0x01;
        b.public.ciphertext_hex = hex::encode(&ct);
        run_verify(&mut cases, "altered_ciphertext_bundle_only", "fail", "outer_consistency", &record, &order, &b, &expect);
        run_decrypt(&mut cases, "payer_decrypt_altered_ciphertext_rejected_before_cbc", "fail", "outer_consistency", &payer, &record, &order, &b);
        let nb = ct[100];
        let b = patch_proof_pi(&b, PI_CT + 100, &|f: &mut [u8]| f[31] = nb);
        run_verify(&mut cases, "altered_ciphertext_in_proof_public_inputs", "fail", "honk_reject", &record, &order, &b, &expect);
    }
    // verifier commitment mismatch
    {
        let mut r = record.clone();
        let mut h = hex::decode(&r.committed_hash_hex)?;
        h[0] ^= 0xff;
        r.committed_hash_hex = hex::encode(&h);
        run_verify(&mut cases, "verifier_commitment_mismatch_in_record", "fail", "outer_consistency", &r, &order, &bundle, &expect);
        let mut b = bundle.clone();
        b.public.committed_hash_hex = hex::encode(&h);
        let nb = h[0];
        let b = patch_proof_pi(&b, 0, &|f: &mut [u8]| f[31] = nb);
        run_verify(&mut cases, "wrong_tls_commitment_relabelled_in_proof", "fail", "honk_reject", &r, &order, &b, &expect);
    }
    // wrong payer key: order relabel -> outer; payer holding another key -> decrypt rejects
    {
        let mut rng = rand::rngs::OsRng;
        let (sk2, pk2) = crypto::keygen(&mut rng);
        let mut o = order.clone();
        o.payer_pk = crypto::point_to_json(&pk2)?;
        run_verify(&mut cases, "wrong_payer_key_in_order", "fail", "outer_consistency", &record, &o, &bundle, &expect);
        let mut b = bundle.clone();
        b.public.payer_pk = o.payer_pk.clone();
        let x = hex::decode(&o.payer_pk.x)?;
        let y = hex::decode(&o.payer_pk.y)?;
        let b = patch_proof_pi(&b, PI_PAYER_X, &|f: &mut [u8]| f.copy_from_slice(&x));
        let b = patch_proof_pi(&b, PI_PAYER_Y, &|f: &mut [u8]| f.copy_from_slice(&y));
        let mut r = record.clone();
        r.order_digest = order_digest(&o)?; // relabel the verifier's order binding too, so only the proof can catch it
        run_verify(&mut cases, "wrong_payer_key_relabelled_in_proof", "fail", "honk_reject", &r, &o, &b, &expect);
        let wrong_payer = PayerSecret { sk: crypto::fq_hex(&sk2), pk: crypto::point_to_json(&pk2)? };
        let t = Instant::now();
        let (res, _, _, _) = decrypt_core(&wrong_payer, &record, &order, &bundle, &vk, &expect);
        let res = res.map(|_| ()).map_err(|e| anyhow!("{e}"));
        record_case(&mut cases, "payer_decrypt_with_wrong_payer_key", "decrypt", "fail", "decrypt_reject", res, classify_verify_error, t.elapsed().as_millis());
    }
    // mismatched order
    {
        let mut id = hex::decode(&order.order_id)?;
        id[31] ^= 0x01;
        let id_hex = hex::encode(&id);
        let mut o = order.clone();
        o.order_id = id_hex.clone();
        run_verify(&mut cases, "mismatched_order_id_in_order", "fail", "outer_consistency", &record, &o, &bundle, &expect);
        let mut r = record.clone();
        r.order_id = id_hex.clone();
        r.request.revealed_prefix = r.request.revealed_prefix.replace(&order.order_id, &id_hex);
        let mut b = bundle.clone();
        b.public.order_id = id_hex.clone();
        let b = patch_proof_pi(&b, PI_ORDER_ID, &|f: &mut [u8]| f.copy_from_slice(&id));
        r.order_digest = order_digest(&o)?;
        run_verify(&mut cases, "wrong_order_relabelled_everywhere_record_order_bundle_proof", "fail", "honk_reject", &r, &o, &b, &expect);
    }
    // wrong expected host / path (record, order, or caller expectation)
    {
        let mut r = record.clone();
        r.target.host = format!("evil-{}", r.target.host);
        run_verify(&mut cases, "wrong_host_in_record_target", "fail", "outer_consistency", &r, &order, &bundle, &expect);
        let mut o = order.clone();
        o.target.path = "/other".into();
        run_verify(&mut cases, "wrong_path_in_order_target", "fail", "outer_consistency", &record, &o, &bundle, &expect);
        let mut ex = expect.clone();
        ex.path = format!("{}x", ex.path);
        run_verify(&mut cases, "wrong_expected_path_from_caller", "fail", "outer_consistency", &record, &order, &bundle, &ex);
        let mut r2 = record.clone();
        r2.server_name = "example.org".into();
        run_verify(&mut cases, "wrong_server_name_in_record", "fail", "outer_consistency", &r2, &order, &bundle, &expect);
        let mut r3 = record.clone();
        r3.request.revealed_prefix = r3.request.revealed_prefix.replacen(&expect.path, "/other", 1);
        run_verify(&mut cases, "record_request_line_not_order_bound", "fail", "outer_consistency", &r3, &order, &bundle, &expect);
        let mut r4 = record.clone();
        r4.http_framing = "chunked".into();
        run_verify(&mut cases, "record_with_unsupported_framing_label", "fail", "outer_consistency", &r4, &order, &bundle, &expect);
    }
    // bad proof
    {
        let mut b = bundle.clone();
        b.proof_hex = b.proof_hex[..b.proof_hex.len() - 64].to_string();
        run_verify(&mut cases, "truncated_proof", "fail", "honk_reject", &record, &order, &b, &expect);
        let mut b2 = bundle.clone();
        let mut p = hex::decode(&b2.proof_hex)?;
        let last = p.len() - 1;
        p[last] ^= 0x01;
        b2.proof_hex = hex::encode(p);
        run_verify(&mut cases, "bitflipped_proof_tail", "fail", "honk_reject", &record, &order, &b2, &expect);
    }
    // payload_len / IV
    {
        let mut b = bundle.clone();
        b.public.payload_len -= 1;
        let n = b.public.payload_len as u32;
        let b = patch_proof_pi(&b, PI_LEN, &|f: &mut [u8]| f[28..32].copy_from_slice(&n.to_be_bytes()));
        run_verify(&mut cases, "wrong_payload_len", "fail", "outer_consistency", &record, &order, &b, &expect);
        let mut b = bundle.clone();
        let mut iv = hex::decode(&b.public.iv_hex)?;
        iv[0] ^= 0x01;
        let nb = iv[0];
        b.public.iv_hex = hex::encode(&iv);
        run_decrypt(&mut cases, "payer_decrypt_iv_mutated_bundle_only", "fail", "outer_consistency", &payer, &record, &order, &b);
        let b = patch_proof_pi(&b, PI_IV, &|f: &mut [u8]| f[31] = nb);
        run_decrypt(&mut cases, "payer_decrypt_iv_mutated_in_proof_public_inputs", "fail", "honk_reject", &payer, &record, &order, &b);
    }
    // replay: this bundle vs the verifier record / order of a DIFFERENT fresh session
    if let (Some(rr), Some(ro)) = (a.opt("replay-record"), a.opt("replay-order")) {
        let r2: VerifierRecord = read_json(Path::new(rr))?;
        let o2: Order = read_json(Path::new(ro))?;
        run_verify(&mut cases, "replay_old_bundle_against_fresh_session_record", "fail", "outer_consistency", &r2, &o2, &bundle, &expect);
        // previous request proof spliced into the fresh session's (otherwise valid) bundle
        if let Some(rb) = a.opt("replay-bundle") {
            let b2: Bundle = read_json(Path::new(rb))?;
            run_verify(&mut cases, "baseline_fresh_session_bundle_valid", "pass", "none", &r2, &o2, &b2, &expect);
            let spliced = Bundle { request: bundle.request.clone(), ..b2.clone() };
            run_verify(&mut cases, "replay_previous_request_proof_in_fresh_session", "fail", "outer_consistency", &r2, &o2, &spliced, &expect);
            // same, but also relabel the fresh record's sent hashes / order commitment to the old ones: proof binds
            // the OLD session, so the outer check must still catch the record/order mismatch for the fresh session.
            let spliced_d = Bundle { request: b2.request.clone(), ..bundle.clone() };
            run_verify(&mut cases, "replay_previous_delivery_proof_with_fresh_request_proof", "fail", "outer_consistency", &r2, &o2, &spliced_d, &expect);
        }
    }

    // ---------------- phase 3: order fixed by the verifier BEFORE the TLS session
    {
        let mut r = record.clone();
        r.order_fixed_unix_ms = r.tls_accept_unix_ms + 1;
        run_verify(&mut cases, "record_order_fixed_after_tls_session_accept", "fail", "outer_consistency", &r, &order, &bundle, &expect);
        let mut r = record.clone();
        r.order_digest = "00".repeat(32);
        run_verify(&mut cases, "record_session_bound_to_a_different_order", "fail", "outer_consistency", &r, &order, &bundle, &expect);
    }

    // ---------------- phase 3: request binding (structural, real artifacts)
    let patch_req_pi = |b: &Bundle, idx: usize, f: &dyn Fn(&mut [u8])| -> Bundle {
        let mut proof = hex::decode(&b.req().proof_hex).unwrap();
        let off = 4 + idx * 32;
        f(&mut proof[off..off + 32]);
        let mut nb = b.clone();
        nb.req_mut().proof_hex = hex::encode(&proof);
        nb
    };
    const RPI_BODY_HASH: usize = 0;
    const RPI_PAYER: usize = 64;
    const RPI_CRED_LEN: usize = 97;
    {
        // payer approved a DIFFERENT body (different commitment) than the one this executor proved
        let mut o = order.clone();
        let mut c = hex::decode(&o.request.body_commitment_hex)?;
        c[0] ^= 0x01;
        o.request.body_commitment_hex = hex::encode(&c);
        run_verify(&mut cases, "order_body_commitment_differs_changed_body", "fail", "outer_consistency", &record, &o, &bundle, &expect);
        // ... and the verifier record holds the same changed spec, bundle + proof public input relabelled to it
        let mut r = record.clone();
        r.request.spec = o.request.clone();
        r.order_digest = order_digest(&o)?;
        let mut b = bundle.clone();
        b.req_mut().public.payer_commitment_hex = o.request.body_commitment_hex.clone();
        let nb0 = c[0];
        let b = patch_req_pi(&b, RPI_PAYER, &|f: &mut [u8]| f[31] = nb0);
        run_verify(&mut cases, "request_proof_payer_commitment_relabelled", "fail", "honk_reject", &r, &o, &b, &expect);
    }
    {
        // record's sent body commitment differs (another session / changed sent body)
        let mut r = record.clone();
        let mut h = hex::decode(&r.request.sent_body_hash_hex)?;
        h[0] ^= 0x01;
        r.request.sent_body_hash_hex = hex::encode(&h);
        run_verify(&mut cases, "record_sent_body_commitment_mismatch", "fail", "outer_consistency", &r, &order, &bundle, &expect);
        let mut b = bundle.clone();
        b.req_mut().public.tls_body_hash_hex = r.request.sent_body_hash_hex.clone();
        let nb0 = h[0];
        let b = patch_req_pi(&b, RPI_BODY_HASH, &|f: &mut [u8]| f[31] = nb0);
        run_verify(&mut cases, "request_proof_sent_body_hash_relabelled", "fail", "honk_reject", &r, &order, &b, &expect);
        let mut r = record.clone();
        let mut h = hex::decode(&r.request.sent_cred_hash_hex)?;
        h[31] ^= 0x01;
        r.request.sent_cred_hash_hex = hex::encode(&h);
        run_verify(&mut cases, "record_sent_credential_commitment_mismatch", "fail", "outer_consistency", &r, &order, &bundle, &expect);
    }
    {
        // public request fields: changed path / header / body length / executor header / method in order vs record
        let mut o = order.clone();
        o.request.body_len += 1;
        run_verify(&mut cases, "order_body_len_changed", "fail", "outer_consistency", &record, &o, &bundle, &expect);
        let mut o = order.clone();
        o.request.executor_header = "Authorization".into();
        run_verify(&mut cases, "order_executor_header_changed", "fail", "outer_consistency", &record, &o, &bundle, &expect);
        let mut o = order.clone();
        o.request.method = "PUT".into();
        run_verify(&mut cases, "order_method_changed", "fail", "outer_consistency", &record, &o, &bundle, &expect);
        let mut r = record.clone();
        r.request.revealed_prefix = r.request.revealed_prefix.replace("Connection: close\r\n", "Connection: close\r\nX-HTTP-Method-Override: DELETE\r\n");
        run_verify(&mut cases, "record_prefix_with_behaviour_changing_header", "fail", "outer_consistency", &r, &order, &bundle, &expect);
        let mut r = record.clone();
        r.request.cred_len += 1;
        r.request.cred_range[1] += 1;
        run_verify(&mut cases, "record_layout_inconsistent_cred_len", "fail", "outer_consistency", &r, &order, &bundle, &expect);
        let mut b = bundle.clone();
        b.req_mut().public.cred_len += 1;
        let n = b.req().public.cred_len as u32;
        let b = patch_req_pi(&b, RPI_CRED_LEN, &|f: &mut [u8]| f[28..32].copy_from_slice(&n.to_be_bytes()));
        run_verify(&mut cases, "request_proof_cred_len_relabelled", "fail", "outer_consistency", &record, &order, &b, &expect);
    }
    {
        let mut b = bundle.clone();
        let p = b.req().proof_hex.clone();
        b.req_mut().proof_hex = p[..p.len() - 64].to_string();
        run_verify(&mut cases, "truncated_request_proof", "fail", "honk_reject", &record, &order, &b, &expect);
        let mut b = bundle.clone();
        let mut pr = hex::decode(&b.req().proof_hex)?;
        let mid = 4 + zk_request::NUM_PUBLIC_INPUTS * 32 + 200;
        pr[mid] ^= 0x01;
        b.req_mut().proof_hex = hex::encode(pr);
        run_verify(&mut cases, "bitflipped_request_proof_body", "fail", "honk_reject", &record, &order, &b, &expect);
        let b = Bundle { request: Some(RequestBundle { proof_hex: String::new(), ..bundle.req().clone() }), ..bundle.clone() };
        run_decrypt(&mut cases, "payer_decrypt_missing_request_proof_rejected_before_cbc", "fail", "outer_consistency", &payer, &record, &order, &b);
    }
    // prove-stage: request circuit must be unsatisfiable
    {
        let (_, salt) = load_request_private(&a.path("request-private")?, &order)?;
        let run_rprove = |cases: &mut Vec<NegativeCase>, name: &str, expected: &str, expected_reason: &str, s: &ProverSecret, salt: &[u8]| {
            let t = Instant::now();
            let res = (|| -> Result<()> {
                let body = hex::decode(&s.request.sent_body_hex)?;
                let (_, w) = build_request_inputs(&order, s, &body, salt).map_err(|e| anyhow!("input_validation: {e}"))?;
                zk_request::prove(w).map(|_| ())
            })();
            record_case(cases, name, "prove", expected, expected_reason, res, classify_prove_error, t.elapsed().as_millis());
        };
        run_rprove(&mut cases, "baseline_request_prove_valid_witness_same_path", "pass", "none", &secret, &salt);
        // changed body field consistently re-committed with the TLSN blinder (as if the executor had sent it)
        let mut s = secret.clone();
        let mut body = hex::decode(&s.request.sent_body_hex)?;
        let i = body.len() / 2;
        body[i] = if body[i] == b'X' { b'Y' } else { b'X' };
        let bb = hex::decode(&s.request.body_blinder_hex)?;
        s.request.sent_body_hex = hex::encode(&body);
        s.request.body_hash_hex = hex::encode(crypto::tlsn_commitment(&body, &bb));
        run_rprove(&mut cases, "prove_request_changed_body_field_vs_payer_commitment", "fail", "circuit_constraint", &s, &salt);
        let mut wrong_salt = salt.clone();
        wrong_salt[0] ^= 0x01;
        run_rprove(&mut cases, "prove_request_wrong_payer_salt", "fail", "circuit_constraint", &secret, &wrong_salt);
        // header injection via the credential hole, TLSN hash recomputed consistently: only the charset rule stops it
        let mut s = secret.clone();
        let cred = b"x\r\nX-HTTP-Method-Override:DELETE".to_vec();
        let cb = hex::decode(&s.request.cred_blinder_hex)?;
        s.request.cred_hex = hex::encode(&cred);
        s.request.cred_hash_hex = hex::encode(crypto::tlsn_commitment(&cred, &cb));
        run_rprove(&mut cases, "prove_request_credential_header_injection", "fail", "circuit_constraint", &s, &salt);
    }
    // prove-stage negatives: circuit must be unsatisfiable
    {
        let mut s = secret.clone();
        let mut p = hex::decode(&s.payload_hex)?;
        p[10] ^= 0x01;
        s.payload_hex = hex::encode(p);
        run_prove(&mut cases, "prove_tampered_payload_vs_commitment", "fail", "circuit_constraint", &order, &s, None);
        let mut s = secret.clone();
        let mut b = hex::decode(&s.blinder_hex)?;
        b[0] ^= 0x01;
        s.blinder_hex = hex::encode(b);
        run_prove(&mut cases, "prove_wrong_blinder", "fail", "circuit_constraint", &order, &s, None);
        let mut o = order.clone();
        let y = crypto::fq_from_hex(&o.payer_pk.y)? + ark_grumpkin::Fq::from(1u64);
        o.payer_pk.y = crypto::fq_hex(&y);
        run_prove(&mut cases, "prove_payer_pk_not_on_curve_rust_precheck", "fail", "input_validation", &o, &secret, None);
    }
    // structural TLS identity checks (same ServerCertVerifier the MPC-TLS verifier uses)
    {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs();
        let run_tls = |cases: &mut Vec<NegativeCase>, name: &str, expected: &str, chain: &[tlsn::webpki::CertificateDer], sn: &str, trust: Trust, time: u64| {
            let t = Instant::now();
            let res = tls::check_server_identity(chain, sn, trust, time);
            record_case(cases, name, "tls_identity", expected, if expected == "fail" { "tls_identity" } else { "none" }, res, classify_tls_error, t.elapsed().as_millis());
        };
        let fx = tls::fixture_chain();
        run_tls(&mut cases, "fixture_ca_chain_rejected_by_public_web_pki", "fail", &fx, tls_server_fixture::SERVER_DOMAIN, Trust::Mozilla, now);
        run_tls(&mut cases, "fixture_ca_chain_rejected_by_empty_trust", "fail", &fx, tls_server_fixture::SERVER_DOMAIN, Trust::None, now);
        if let Some(cp) = a.opt("server-chain") {
            let sc: ServerChain = read_json(Path::new(cp))?;
            let chain: Vec<tlsn::webpki::CertificateDer> = sc.certs_der_hex.iter().map(|h| hex::decode(h).map(tlsn::webpki::CertificateDer)).collect::<Result<_, _>>()?;
            let rec_trust = Trust::parse(&record.trust)?;
            run_tls(&mut cases, "live_server_chain_accepted_under_record_trust_and_exact_name", "pass", &chain, &record.server_name, rec_trust, sc.tls_time_unix);
            run_tls(&mut cases, "live_server_chain_rejected_for_wrong_server_name", "fail", &chain, "example.org", rec_trust, sc.tls_time_unix);
            run_tls(&mut cases, "live_server_chain_rejected_by_empty_trust", "fail", &chain, &record.server_name, Trust::None, sc.tls_time_unix);
            if rec_trust == Trust::Mozilla {
                run_tls(&mut cases, "live_server_chain_rejected_by_fixture_ca_only_trust", "fail", &chain, &record.server_name, Trust::LabFixtureCa, sc.tls_time_unix);
            } else {
                run_tls(&mut cases, "fixture_server_chain_rejected_by_public_web_pki", "fail", &chain, &record.server_name, Trust::Mozilla, sc.tls_time_unix);
            }
        }
    }

    let all_ok = cases.iter().all(|c| c.outcome == c.expected);
    write_json_new(&out_path, 0o644, &cases)?;
    for c in &cases {
        println!(
            "negative[{}] {} expected={}({}) outcome={} reason={} ms={} err={:?}",
            c.stage, c.name, c.expected, c.expected_reason, c.outcome, c.reason, c.ms,
            c.error.as_deref().map(|e| e.chars().take(120).collect::<String>())
        );
    }
    println!("negative: all_as_expected={all_ok} cases={}", cases.len());
    if !all_ok {
        std::process::exit(1);
    }
    Ok(())
}

// ---------------------------------------------------------------- fixture-serve (LOCAL lab test CA only)
fn fixture_serve(a: &Args) -> Result<()> {
    let listen = a.req("listen")?.to_string();
    if !listen.starts_with("127.0.0.1:") {
        bail!("fixture must listen on loopback");
    }
    let addr_file = a.path("addr-file")?;
    let max_conns = a.u64("max-conns", 1)? as usize;
    let rt = tokio::runtime::Runtime::new()?;
    rt.block_on(async {
        let listener = tokio::net::TcpListener::bind(&listen).await?;
        let addr = listener.local_addr()?.to_string();
        let tmp = addr_file.with_extension("tmp");
        fs::write(&tmp, &addr)?;
        fs::rename(&tmp, &addr_file)?;
        eprintln!("fixture-serve: pid={} listening on {addr} (lab test CA, server name {})", std::process::id(), tls_server_fixture::SERVER_DOMAIN);
        let allow_get = match a.opt("allow-get") {
            None => false,
            Some("1") => true,
            Some(v) => bail!("--allow-get takes 1, got {v}"),
        };
        fixture::serve_with(listener, max_conns, allow_get).await
    })
}

// ---------------------------------------------------------------- bench (in-process repeated proving, synthetic inputs)
/// One process: SRS + VK setup once per circuit (reported separately), then `repeats` request proofs and
/// `repeats` delivery proofs over synthetic inputs, each verified. Measures steady-state proving throughput.
/// Bench bounds: 1..=MAX_BENCH_REPEATS repeats, body 1..=MAX_BODY (rejected before any setup or output).
const MAX_BENCH_REPEATS: u64 = 100;

fn check_bench_params(repeats: i64, body_len: i64) -> Result<(usize, usize)> {
    if repeats < 1 || repeats as u64 > MAX_BENCH_REPEATS {
        bail!("--repeats {repeats} outside 1..={MAX_BENCH_REPEATS}");
    }
    if body_len < 1 || body_len as usize > request::MAX_BODY {
        bail!("--body-len {body_len} outside 1..={}", request::MAX_BODY);
    }
    Ok((repeats as usize, body_len as usize))
}

fn bench(a: &Args) -> Result<()> {
    let out_path = a.path("out")?;
    let (repeats, body_len) = check_bench_params(a.opt("repeats").unwrap_or("3").parse()?, a.opt("body-len").unwrap_or("64").parse()?)?;
    let mut rng = rand::rngs::OsRng;
    let rnd = |n: usize| {
        let mut v = vec![0u8; n];
        rand::rngs::OsRng.fill_bytes(&mut v);
        v
    };
    let body: Vec<u8> = rnd(body_len).iter().map(|b| b'a' + b % 26).collect();
    let cred = b"lab-dummy-not-a-secret-0000000000000000".to_vec();
    let (bb, salt, cb) = (rnd(16), rnd(16), rnd(16));
    let rpub = RequestPublicInputs {
        tls_body_hash_hex: hex::encode(crypto::tlsn_commitment(&body, &bb)),
        tls_cred_hash_hex: hex::encode(crypto::tlsn_commitment(&cred, &cb)),
        payer_commitment_hex: hex::encode(crypto::tlsn_commitment(&body, &salt)),
        body_len,
        cred_len: cred.len(),
    };
    let t = Instant::now();
    let vks = load_vks()?;
    let setup_ms = t.elapsed().as_millis();
    let mut req_ms = vec![];
    let mut req_verify_ms = vec![];
    let mut req_proof_len = 0;
    let t_all = Instant::now();
    for _ in 0..repeats {
        let w = zk_request::build_witness(&rpub, &zk_request::PrivateInputs { body: &body, body_blinder: &bb, payer_salt: &salt, cred: &cred, cred_blinder: &cb })?;
        let o = zk_request::prove(w)?;
        req_ms.push(o.prove_ms);
        req_proof_len = o.proof.len();
        let t = Instant::now();
        if !zk_request::verify(o.proof, vks.request.clone())? {
            bail!("bench request proof did not verify");
        }
        req_verify_ms.push(t.elapsed().as_millis());
    }
    let req_total_ms = t_all.elapsed().as_millis();
    // delivery circuit (unchanged), synthetic response payload of the same length (<= 704)
    let (_, ppk) = crypto::keygen(&mut rng);
    let mut oid = rnd(32);
    oid[0] = 0;
    let order = Order {
        order_id: hex::encode(&oid),
        payer_pk: crypto::point_to_json(&ppk)?,
        curve: "grumpkin".into(),
        target: Target { host: "bench.invalid".into(), port: 443, path: "/".into() },
        request: RequestSpec { framing: String::new(), method: String::new(), content_type: String::new(), body_len, body_commitment_hex: String::new(), executor_header: String::new(), max_executor_value_len: 0, payment_header: None },
    };
    let rb = rnd(16);
    let secret = ProverSecret {
        order_id: order.order_id.clone(),
        payload_hex: hex::encode(&body),
        payload_len: body.len(),
        blinder_hex: hex::encode(&rb),
        committed_hash_hex: hex::encode(crypto::tlsn_commitment(&body, &rb)),
        committed_range: [0, body.len()],
        request: ProverRequestSecret { sent_body_hex: String::new(), cred_hex: String::new(), cred_blinder_hex: String::new(), cred_hash_hex: String::new(), body_blinder_hex: String::new(), body_hash_hex: String::new(), cred_range: [0, 0], body_range: [0, 0], lab_tamper: "bench".into() },
    };
    let mut del_ms = vec![];
    let mut del_verify_ms = vec![];
    let mut del_proof_len = 0;
    let t_all = Instant::now();
    for _ in 0..repeats {
        let (_, w) = build_prover_inputs(&order, &secret)?;
        let o = zk::prove(w)?;
        del_ms.push(o.prove_ms);
        del_proof_len = o.proof.len();
        let t = Instant::now();
        if !zk::verify(o.proof, vks.delivery.clone())? {
            bail!("bench delivery proof did not verify");
        }
        del_verify_ms.push(t.elapsed().as_millis());
    }
    let del_total_ms = t_all.elapsed().as_millis();
    let res = serde_json::json!({
        "pid": std::process::id(), "repeats": repeats, "body_len": body_len, "setup_srs_and_both_vks_ms": setup_ms,
        "request": {"prove_ms": req_ms, "verify_ms": req_verify_ms, "proof_len": req_proof_len, "loop_total_ms": req_total_ms,
                    "note": "MEASURED loop: every iteration re-runs SRS setup + VK derivation inside zk_request::prove (NOT setup-reused / warm)"},
        "delivery": {"prove_ms": del_ms, "verify_ms": del_verify_ms, "proof_len": del_proof_len, "loop_total_ms": del_total_ms,
                     "note": "MEASURED loop: every iteration re-runs SRS setup + VK derivation inside zk::prove (unchanged phase-2 wrapper; NOT setup-reused / warm)"},
        "synthetic": true,
    });
    write_new(&out_path, 0o644, &serde_json::to_vec_pretty(&res)?)?;
    println!("{res}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(s: &str) -> anyhow::Error {
        anyhow!("{s}")
    }

    #[test]
    fn verify_classification_only_explicit_or_observed_rejects_count() {
        // explicit cryptographic reject
        assert_eq!(classify_verify_error(&e("UltraHonk proof verification returned false")), "honk_reject");
        assert_eq!(classify_verify_error(&e("verify: UltraHonk proof verification returned false")), "honk_reject");
        // the one malformed-proof backend diagnostic actually observed (external-1 bitflipped_proof_tail)
        assert_eq!(classify_verify_error(&e("verify_ultra_honk: circuit_verify failed: Backend error: Assertion failed: (val.on_curve())")), "honk_reject");
        // unknown backend / IO / EOF / network failures must NOT count as a rejection
        for m in ["verify_ultra_honk: circuit_verify failed: Backend error: out of memory",
                  "verify_ultra_honk: unexpected end of file",
                  "verify_ultra_honk: Backend error: Assertion failed: (something_else)",
                  "srs setup: failed to open file", "vk: backend crashed",
                  "connection is closed", "Connection reset by peer"] {
            assert_eq!(classify_verify_error(&e(m)), "environment", "{m}");
        }
        // our own checks are prefixed explicitly by verify_bundle / decrypt_core; an unprefixed message is unknown
        assert_eq!(classify_verify_error(&e("outer_consistency: committed_hash in proof != verifier's MPC-TLS commitment")), "outer_consistency");
        assert_eq!(classify_verify_error(&e("verify: outer_consistency: record order id != order")), "outer_consistency");
        assert_eq!(classify_verify_error(&e("decrypt_reject: payer pk mismatch (wrong payer key for this order)")), "decrypt_reject");
        assert_eq!(classify_verify_error(&e("committed_hash in proof != verifier's MPC-TLS commitment")), "environment");
    }

    fn order() -> Order {
        Order {
            order_id: "00".repeat(32),
            payer_pk: Point { x: "01".repeat(32), y: "02".repeat(32) },
            curve: "grumpkin".into(),
            target: Target { host: "httpbin.org".into(), port: 443, path: "/post".into() },
            request: RequestSpec { framing: request::FRAMING.into(), method: "POST".into(), content_type: "application/json".into(), body_len: 3,
                                   body_commitment_hex: "00".repeat(32), executor_header: request::EXECUTOR_HEADER.into(), max_executor_value_len: 64,
                                   payment_header: None },
        }
    }

    fn get_order() -> Order {
        let mut o = order();
        o.target.path = "/v1/paid-snapshot".into();
        o.request = RequestSpec {
            framing: request::FRAMING_GET.into(), method: request::METHOD_GET.into(), content_type: String::new(), body_len: 0,
            body_commitment_hex: String::new(), executor_header: String::new(), max_executor_value_len: 0,
            payment_header: Some(types::PaymentHeader { name: "PAYMENT-SIGNATURE".into(), value: "abc".into() }),
        };
        o
    }

    #[test]
    fn request_mode_dispatch_fails_closed() {
        let (p, g) = (order(), get_order());
        // POST: request proof required, POST record required
        assert_eq!(check_request_mode(&p, request::FRAMING, true).unwrap(), RequestMode::PostPrivate);
        assert!(check_request_mode(&p, request::FRAMING, false).unwrap_err().to_string().contains("missing request proof"));
        assert!(check_request_mode(&p, request::FRAMING_GET, true).is_err());
        // GET: NO request proof, GET record required
        assert_eq!(check_request_mode(&g, request::FRAMING_GET, false).unwrap(), RequestMode::GetPublic);
        assert!(check_request_mode(&g, request::FRAMING_GET, true).unwrap_err().to_string().contains("wrong-mode"));
        assert!(check_request_mode(&g, request::FRAMING, false).is_err());
        // unknown framing
        let mut u = g.clone();
        u.request.framing = "other".into();
        assert!(check_request_mode(&u, "other", false).is_err());
        assert!(check_request_mode(&u, request::FRAMING_GET, false).is_err());
    }

    #[test]
    fn canonical_post_mode_requires_proof_and_matching_record_profile() {
        let mut c = order();
        c.target.path = "/select".into();
        c.request.framing = request::FRAMING_CANONICAL.into();
        assert_eq!(check_request_mode(&c, request::FRAMING_CANONICAL, true).unwrap(), RequestMode::PostPrivate);
        assert!(check_request_mode(&c, request::FRAMING_CANONICAL, false).unwrap_err().to_string().contains("missing request proof"));
        // profile confusion in either direction, and GET relabelling, are rejected
        assert!(check_request_mode(&c, request::FRAMING, true).is_err());
        assert!(check_request_mode(&order(), request::FRAMING_CANONICAL, true).is_err());
        assert!(check_request_mode(&c, request::FRAMING_GET, false).is_err());
        assert!(check_request_mode(&get_order(), request::FRAMING_CANONICAL, true).is_err());
        // canonical orders are digest-distinct from the same legacy order
        assert_ne!(order_digest(&c).unwrap(), order_digest(&Order { request: RequestSpec { framing: request::FRAMING.into(), ..c.request.clone() }, ..c.clone() }).unwrap());
    }

    #[test]
    fn post_bundle_json_shape_unchanged_and_get_bundle_has_no_request_key() {
        let rb = RequestBundle {
            public: RequestPublicInputs { tls_body_hash_hex: String::new(), tls_cred_hash_hex: String::new(), payer_commitment_hex: String::new(), body_len: 1, cred_len: 1 },
            proof_hex: String::new(), proof_len: 0, prover_vk_sha256: String::new(), circuit_sha256: String::new(), prove_ms: 0, srs_setup_ms: 0, vk_ms: 0,
        };
        let pi = PublicInputs { committed_hash_hex: String::new(), payer_pk: Point { x: String::new(), y: String::new() }, order_id: String::new(),
                                eph_pk: Point { x: String::new(), y: String::new() }, iv_hex: String::new(), payload_len: 0, ciphertext_hex: String::new() };
        let mk = |r: Option<RequestBundle>| Bundle { request: r, public: pi.clone(), proof_hex: String::new(), proof_len: 0, prover_vk_sha256: String::new(),
                                                     circuit_sha256: String::new(), prove_ms: 0, srs_setup_ms: 0, srs_points: 0, vk_ms: 0 };
        let post = serde_json::to_string(&mk(Some(rb))).unwrap();
        assert!(post.starts_with(r#"{"request":{"public":"#), "{post}");
        let get = serde_json::to_string(&mk(None)).unwrap();
        assert!(!get.contains("\"request\""), "{get}");
        let back: Bundle = serde_json::from_str(&get).unwrap();
        assert!(back.request.is_none());
    }

    #[test]
    fn legacy_order_digest_unchanged_and_payment_header_is_bound_into_digest() {
        let o = order();
        // phase-3 orders carry no payment_header key; their canonical bytes (and hence digests) are unchanged
        let legacy = r#"{"order_id":"0000000000000000000000000000000000000000000000000000000000000000","payer_pk":{"x":"0101010101010101010101010101010101010101010101010101010101010101","y":"0202020202020202020202020202020202020202020202020202020202020202"},"curve":"grumpkin","target":{"host":"httpbin.org","port":443,"path":"/post"},"request":{"framing":"phase3-post-json-v1","method":"POST","content_type":"application/json","body_len":3,"body_commitment_hex":"0000000000000000000000000000000000000000000000000000000000000000","executor_header":"X-Lab-Credential","max_executor_value_len":64}}"#;
        assert_eq!(serde_json::to_string(&o).unwrap(), legacy);
        assert_eq!(order_digest(&o).unwrap(), crypto::sha256_hex(legacy.as_bytes()));
        let parsed: Order = serde_json::from_str(legacy).unwrap();
        assert_eq!(order_digest(&parsed).unwrap(), order_digest(&o).unwrap());
        let mut p1 = o.clone();
        p1.request.payment_header = Some(types::PaymentHeader { name: "PAYMENT-SIGNATURE".into(), value: "abc".into() });
        let mut p2 = p1.clone();
        p2.request.payment_header.as_mut().unwrap().value = "abd".into();
        let (d0, d1, d2) = (order_digest(&o).unwrap(), order_digest(&p1).unwrap(), order_digest(&p2).unwrap());
        assert!(d0 != d1 && d1 != d2 && d0 != d2);
        assert!(check_order_fixed_before_session(&d1, 100, 200, &p2).is_err());
    }

    #[test]
    fn order_digest_binds_every_order_field_and_session_must_follow_order() {
        let o = order();
        let d = order_digest(&o).unwrap();
        assert_eq!(d.len(), 64);
        let mut o2 = o.clone();
        o2.payer_pk.x = "03".repeat(32);
        assert_ne!(order_digest(&o2).unwrap(), d);
        let mut o3 = o.clone();
        o3.request.body_commitment_hex = "11".repeat(32);
        assert_ne!(order_digest(&o3).unwrap(), d);
        assert!(check_order_fixed_before_session(&d, 100, 200, &o).is_ok());
        assert!(check_order_fixed_before_session(&d, 200, 200, &o).is_err());
        assert!(check_order_fixed_before_session(&d, 300, 200, &o).is_err());
        assert!(check_order_fixed_before_session(&d, 100, 200, &o3).is_err());
    }

    #[test]
    fn bench_params_reject_zero_negative_and_unreasonable() {
        assert_eq!(check_bench_params(3, 64).unwrap(), (3, 64));
        assert_eq!(check_bench_params(100, 512).unwrap(), (100, 512));
        for (r, b) in [(0, 64), (-1, 64), (101, 64), (3, 0), (3, 513), (3, -5)] {
            assert!(check_bench_params(r, b).is_err(), "{r} {b}");
        }
    }

    #[test]
    fn prove_classification_unknown_is_environment() {
        assert_eq!(classify_prove_error(&e("prove_ultra_honk: Failed assertion")), "circuit_constraint");
        assert_eq!(classify_prove_error(&e("input_validation: public key not on Grumpkin curve")), "input_validation");
        for m in ["prove_ultra_honk: Backend error: segfault", "prove_ultra_honk: unexpected end of file", "witness map: bad", "some random text"] {
            assert_eq!(classify_prove_error(&e(m)), "environment", "{m}");
        }
    }

    #[test]
    fn tls_classification_requires_known_webpki_cause() {
        assert_eq!(classify_tls_error(&e("tls_identity: failed to verify certificate path to provided trust anchors")), "tls_identity");
        assert_eq!(classify_tls_error(&e("tls_identity: failed to verify certificate is valid for provided server name")), "tls_identity");
        for m in ["tls_identity: root certificate store contains invalid certificate: x", "tls_identity: end-entity certificate is invalid: y",
                  "tls_identity: connection is closed", "empty chain", "invalid DNS name 'x'"] {
            assert_eq!(classify_tls_error(&e(m)), "environment", "{m}");
        }
    }

    // ---------------------------------------------------------------- proxy mode (phase5/PROXY-DESIGN.md)

    fn args(cmd: &str, kv: &[(&str, &str)]) -> Args {
        Args { cmd: cmd.into(), kv: kv.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(), flags: vec![] }
    }

    #[test]
    fn capabilities_output_is_the_fixed_form() {
        assert_eq!(tls::CAPABILITIES_JSON, r#"{"tls_modes":["mpc","proxy"]}"#);
        assert!(tls::CAPABILITIES_JSON.len() + 1 <= 256);
        let v: serde_json::Value = serde_json::from_str(tls::CAPABILITIES_JSON).unwrap();
        assert_eq!(v, serde_json::json!({ "tls_modes": ["mpc", "proxy"] }));
        assert!(capabilities(&args("capabilities", &[])).is_ok());
        assert!(capabilities(&args("capabilities", &[("x", "1")])).is_err());
    }

    #[test]
    fn verifier_serve_mode_arguments_fail_closed() {
        // default and explicit MPC: no proxy params, and the proxy-only arguments are refused
        assert_eq!(verifier_proxy_params(&args("verifier-serve", &[])).unwrap(), None);
        assert_eq!(verifier_proxy_params(&args("verifier-serve", &[("tls-mode", "mpc")])).unwrap(), None);
        for k in PROXY_ARGS {
            assert!(verifier_proxy_params(&args("verifier-serve", &[(k, "1")])).is_err(), "{k} accepted in mpc mode");
        }
        assert!(verifier_proxy_params(&args("verifier-serve", &[("tls-mode", "bogus")])).is_err());
        // proxy: all three required, literal address only, bounded limits
        let ok = |addr: &str, s: &str, r: &str| verifier_proxy_params(&args("verifier-serve", &[("tls-mode", "proxy"), ("provider-addr", addr), ("max-relay-sent", s), ("max-relay-recv", r)]));
        let p = ok("203.0.113.9:443", "16384", "65536").unwrap().unwrap();
        assert_eq!((p.provider_addr.to_string().as_str(), p.max_sent, p.max_recv), ("203.0.113.9:443", 16384, 65536));
        assert_eq!(ok("[2001:db8::1]:443", "1", "16777216").unwrap().unwrap().provider_addr.to_string(), "[2001:db8::1]:443");
        for (addr, s, r) in [("localhost:443", "1", "1"), ("example.com:443", "1", "1"), ("0.0.0.0:443", "1", "1"), ("[::]:443", "1", "1"), ("203.0.113.9:0", "1", "1"),
                             ("203.0.113.9", "1", "1"), ("203.0.113.9:443", "0", "1"), ("203.0.113.9:443", "1", "16777217"), ("203.0.113.9:443", "x", "1")] {
            assert!(ok(addr, s, r).is_err(), "{addr} {s} {r} accepted");
        }
        assert!(verifier_proxy_params(&args("verifier-serve", &[("tls-mode", "proxy"), ("provider-addr", "203.0.113.9:443")])).is_err(), "limits missing");
    }

    #[test]
    fn failure_notice_is_exactly_the_fixed_form_and_create_new() {
        assert_eq!(failure_notice_bytes(ProxyFailure::DialFailed), br#"{"reason":"proxy_dial_failed"}"#);
        assert_eq!(failure_notice_bytes(ProxyFailure::ServerNameMismatch), br#"{"reason":"proxy_server_name_mismatch"}"#);
        assert_eq!(failure_notice_bytes(ProxyFailure::Limit), br#"{"reason":"proxy_limit"}"#);
        let dir = std::env::temp_dir().join(format!("delivery-failure-{}-{}", std::process::id(), rand::random::<u64>()));
        write_failure_notice(&dir, ProxyFailure::Limit).unwrap();
        let p = dir.join(FAILURE_FILE);
        assert_eq!(fs::read(&p).unwrap(), br#"{"reason":"proxy_limit"}"#);
        assert!(fs::read(&p).unwrap().len() <= 256);
        assert!(write_failure_notice(&dir, ProxyFailure::DialFailed).is_err(), "overwrote an existing notice");
        assert_eq!(fs::read(&p).unwrap(), br#"{"reason":"proxy_limit"}"#);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn proxy_exit_message_prints_only_fixed_words_for_the_relay_stage() {
        let f: anyhow::Error = ProxyFailure::ServerNameMismatch.into();
        assert_eq!(proxy_exit_message(&f.context(ProxySessionStage)), "verifier-serve (proxy): proxy_server_name_mismatch");
        let t = anyhow!(SESSION_TIMEOUT_MSG).context(ProxySessionStage);
        assert_eq!(proxy_exit_message(&t), "verifier-serve (proxy): session timeout");
        let upstream = anyhow!("tls parse failed: record 16 03 03 00 ff ...").context("proxy traffic forwarding failed").context(ProxySessionStage);
        let m = proxy_exit_message(&upstream);
        assert_eq!(m, "verifier-serve (proxy): session failed (upstream details suppressed in proxy mode)");
        assert!(!m.contains("16 03"));
        // before the session: the lab's own message, as it is
        assert_eq!(proxy_exit_message(&anyhow!("--provider-addr must be a literal ip:port")), "verifier-serve (proxy): --provider-addr must be a literal ip:port");
    }

    #[test]
    fn a_latched_proxy_failure_survives_the_deadline_and_nothing_else_changes() {
        let timeout = || -> Result<Result<u8>> { Err(anyhow!(SESSION_TIMEOUT_MSG)) };
        let e = settle_session(timeout(), Some(ProxyFailure::DialFailed)).unwrap_err();
        assert_eq!(e.downcast_ref::<ProxyFailure>(), Some(&ProxyFailure::DialFailed));
        assert_eq!(settle_session(timeout(), None).unwrap_err().to_string(), SESSION_TIMEOUT_MSG);
        assert_eq!(settle_session::<u8>(Ok(Ok(7)), None).unwrap(), 7);
        let inner = settle_session::<u8>(Ok(Err(anyhow!("inner"))), None).unwrap_err();
        assert_eq!(inner.to_string(), "inner");
        let inner_failure = settle_session::<u8>(Ok(Err(ProxyFailure::Limit.into())), Some(ProxyFailure::Limit)).unwrap_err();
        assert_eq!(inner_failure.downcast_ref::<ProxyFailure>(), Some(&ProxyFailure::Limit));
    }

    #[test]
    fn addr_file_may_not_be_a_reserved_output_even_through_an_alias() {
        let dir = std::env::temp_dir().join(format!("delivery-addr-{}-{}", std::process::id(), rand::random::<u64>()));
        fs::create_dir_all(dir.join("sub")).unwrap();
        let alias = dir.join("alias");
        std::os::unix::fs::symlink(&dir, &alias).unwrap();
        assert!(check_addr_file_not_reserved(&dir, &dir.join("verifier.addr")).is_ok());
        assert!(check_addr_file_not_reserved(&dir, &dir.join("sub/record.json")).is_ok(), "other directories are not reserved");
        for bad in ["record.json", "failure.json", "verifier.lock", "failure", "record", "verifier.json"] {
            // "failure" / "record" stage as failure.tmp / record.tmp (fine), but "verifier.json" stages as verifier.tmp (fine);
            // only names that ARE reserved (directly or via .tmp) must fail
            let r = check_addr_file_not_reserved(&dir, &dir.join(bad));
            let reserved = ["record.json", "failure.json", "verifier.lock"].contains(&bad);
            assert_eq!(r.is_err(), reserved, "{bad}");
            assert_eq!(check_addr_file_not_reserved(&dir, &alias.join(bad)).is_err(), reserved, "alias/{bad}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn executor_session_proxy_refuses_connect() {
        let a = args("executor-session", &[("tls-mode", "proxy"), ("connect", "127.0.0.1:1")]);
        assert_eq!(tls_mode_of(&a).unwrap(), TlsMode::Proxy);
        assert!(a.opt("connect").is_some()); // the refusal itself lives in executor_session (before any file is created)
        assert_eq!(tls_mode_of(&args("executor-session", &[])).unwrap(), TlsMode::Mpc);
    }
}
