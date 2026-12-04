//! Phase 3: exact private-POST serialization and the verifier's sent-transcript layout check (pure, unit-tested).
//!
//! Sent transcript = P || cred || "\r\n\r\n" || body, where P (method, path?order_id, Host, Content-Type,
//! Content-Length, Connection, the permitted executor header NAME) is revealed and must equal the order
//! byte-for-byte, `cred` and `body` are hidden behind exactly two TLSN SHA-256 sent commitments, and the
//! CRLFCRLF separator is revealed. See DESIGN.md §2.

use std::ops::Range;

use anyhow::{Result, anyhow, bail};

use crate::types::{PaymentHeader, RequestSpec, Target};

pub const METHOD: &str = "POST";
pub const CONTENT_TYPE: &str = "application/json";
pub const EXECUTOR_HEADER: &str = "X-Lab-Credential";
pub const FRAMING: &str = "phase3-post-json-v1";
pub const MAX_BODY: usize = 512;
pub const MAX_CRED: usize = 64;
pub const SEP: &[u8] = b"\r\n\r\n";

/// Prefix of every verifier-side request-binding rejection (classification of live negatives).
pub const REJECT: &str = "request_binding_reject:";

/// Positions of the four regions of the sent transcript.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SentLayout {
    pub prefix: Range<usize>,
    pub cred: Range<usize>,
    pub sep: Range<usize>,
    pub body: Range<usize>,
}

/// Phase 5: native payment header names accepted in the revealed prefix (x402 v2 HTTP / MPP Payment auth).
pub const PAYMENT_HEADER_NAMES: [&str; 2] = ["PAYMENT-SIGNATURE", "Authorization"];
/// Private POST profiles: the header shares the 4096 B sent budget with the 512 B body and the hole.
pub const MAX_PAYMENT_VALUE: usize = 2048;
/// Public GET profile (phase 5 testnet): no body, so a longer native credential fits (a Tempo MPP pull credential carries
/// a whole signed transaction, ~1.7-2.2 KB). The GET request itself is re-checked against MAX_SENT_BYTES.
pub const MAX_PAYMENT_VALUE_GET: usize = 3072;
/// MPC-TLS sent budget (tls::MAX_SENT_DATA); every accepted request must fit (checked by `serialize`).
pub const MAX_SENT_BYTES: usize = 1 << 12;

/// Revealed prefix P, determined by the order alone. With a payment header, its line sits between
/// `Connection: close` and the executor header name; without one P is exactly the phase-3 prefix.
pub fn public_prefix(target: &Target, order_id_hex: &str, spec: &RequestSpec) -> Vec<u8> {
    let payment = spec.payment_header.as_ref().map(|h| format!("{}: {}\r\n", h.name, h.value)).unwrap_or_default();
    // canonical profile: the exact path, no query; legacy profile: path?order_id=<id> (unchanged)
    let request_target = if spec.framing == FRAMING_CANONICAL { target.path.clone() } else { target.request_target(order_id_hex) };
    format!(
        "{} {} HTTP/1.1\r\nHost: {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n{payment}{}: ",
        spec.method,
        request_target,
        target.host,
        spec.content_type,
        spec.body_len,
        spec.executor_header
    )
    .into_bytes()
}

/// One header line, no injection: allowlisted exact name; value 1..=MAX_PAYMENT_VALUE bytes of VCHAR / SP, no leading,
/// trailing or doubled SP (so no CR/LF/HTAB/CTL/obs-text). `Authorization` must carry the `Payment` scheme.
pub fn validate_payment_header(h: &PaymentHeader) -> Result<()> {
    validate_payment_header_max(h, MAX_PAYMENT_VALUE)
}

/// Same rules with the profile's length cap (GET: MAX_PAYMENT_VALUE_GET).
pub fn validate_payment_header_max(h: &PaymentHeader, max: usize) -> Result<()> {
    if !PAYMENT_HEADER_NAMES.contains(&h.name.as_str()) {
        bail!("payment header name {:?} not allowed", h.name);
    }
    let v = h.value.as_bytes();
    if v.is_empty() || v.len() > max {
        bail!("payment header value length {} outside 1..={max}", v.len());
    }
    if !v.iter().all(|b| (0x20..=0x7e).contains(b)) || v[0] == b' ' || v[v.len() - 1] == b' ' || h.value.contains("  ") {
        bail!("payment header value must be VCHAR/SP only (no CR/LF/CTL, no leading/trailing/double SP)");
    }
    if h.name == "Authorization" && !(h.value.starts_with("Payment ") && h.value.len() > "Payment ".len()) {
        bail!("Authorization payment header must use the `Payment` scheme");
    }
    Ok(())
}

/// Phase 5 GET-local: public paid GET. No body, no query, no hidden hole; the whole sent transcript is revealed and
/// bound byte-for-byte by the verifier (no request proof exists in this mode). See phase5/GET-LOCAL.md.
pub const FRAMING_GET: &str = "phase5-get-public-v1";
pub const METHOD_GET: &str = "GET";

pub fn is_get(spec: &RequestSpec) -> bool {
    spec.framing == FRAMING_GET
}

/// Phase 5 canonical private POST: identical to FRAMING except the request line carries the exact path with NO query
/// (no `?order_id=`). Same hidden holes, same request + delivery proofs. See phase5/CANONICAL-POST.md.
pub const FRAMING_CANONICAL: &str = "phase5-post-json-canonical-v1";

/// Both private POST profiles (request proof REQUIRED).
pub fn is_private_post(spec: &RequestSpec) -> bool {
    spec.framing == FRAMING || spec.framing == FRAMING_CANONICAL
}

/// The request shapes this lab accepts, dispatched on the order's framing (unknown framing fails closed).
pub fn validate_spec(spec: &RequestSpec) -> Result<()> {
    match spec.framing.as_str() {
        FRAMING | FRAMING_CANONICAL => validate_post_spec(spec),
        FRAMING_GET => validate_get_spec(spec),
        other => bail!("unsupported request framing {other:?}"),
    }
}

fn validate_get_fields(spec: &RequestSpec) -> Result<()> {
    if spec.method != METHOD_GET || !spec.content_type.is_empty() || spec.body_len != 0 || !spec.body_commitment_hex.is_empty()
        || !spec.executor_header.is_empty() || spec.max_executor_value_len != 0
    {
        bail!("GET spec must be method GET with no body, content type, body commitment or executor header");
    }
    Ok(())
}

fn validate_get_spec(spec: &RequestSpec) -> Result<()> {
    validate_get_fields(spec)?;
    let h = spec.payment_header.as_ref().ok_or_else(|| anyhow!("GET spec requires a payment header"))?;
    validate_payment_header_max(h, MAX_PAYMENT_VALUE_GET)
}

/// Phase 5 testnet intent: the header-free GET SKELETON order the Payer precommits BEFORE the Router releases a credential
/// (phase5/TESTNET-DESIGN.md §3). It is never sent: `validate_spec` / `get_request` keep refusing a GET without a header, so
/// only the final order (skeleton + released header) can enter a session.
pub fn validate_get_skeleton(spec: &RequestSpec) -> Result<()> {
    if !is_get(spec) {
        bail!("not a GET-mode spec");
    }
    validate_get_fields(spec)?;
    if spec.payment_header.is_some() {
        bail!("GET skeleton must not carry a payment header");
    }
    Ok(())
}

/// Exact GET bytes the Payer-owned client writes (origin-form path, no query).
pub fn get_request(target: &Target, spec: &RequestSpec) -> Result<Vec<u8>> {
    if !is_get(spec) {
        bail!("not a GET-mode spec");
    }
    validate_get_spec(spec)?;
    let h = spec.payment_header.as_ref().expect("validated");
    let b = format!("GET {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n{}: {}\r\n\r\n", target.path, target.host, h.name, h.value).into_bytes();
    if b.len() > MAX_SENT_BYTES {
        bail!("GET request of {} bytes exceeds the MPC-TLS sent budget {MAX_SENT_BYTES}", b.len());
    }
    Ok(b)
}

/// Verifier-side GET check: the entire sent transcript is authenticated (revealed), equals the order's exact GET bytes,
/// and carries NO sent commitment (nothing hidden that a missing request proof could leave unchecked).
pub fn check_sent_get(expected: &[u8], len_sent: usize, authed: &[Range<usize>], view: &[u8], n_sent_commitments: usize) -> Result<()> {
    if view.len() != len_sent {
        return Err(reject("GET: sent view length != len_sent"));
    }
    if normalize(authed) != vec![0..len_sent] {
        return Err(reject(format!("GET: revealed sent ranges {authed:?} != the whole transcript [0, {len_sent})")));
    }
    if n_sent_commitments != 0 {
        return Err(reject(format!("GET: {n_sent_commitments} sent commitments present (public GET has none)")));
    }
    if view != expected {
        return Err(reject("GET: revealed request != order's exact GET bytes (method/path/query/headers/payment header)"));
    }
    Ok(())
}

fn validate_post_spec(spec: &RequestSpec) -> Result<()> {
    if !is_private_post(spec) || spec.method != METHOD || spec.content_type != CONTENT_TYPE || spec.executor_header != EXECUTOR_HEADER {
        bail!("unsupported request spec (framing/method/content-type/executor header)");
    }
    if spec.max_executor_value_len != MAX_CRED {
        bail!("max_executor_value_len must be {MAX_CRED}");
    }
    if spec.body_len == 0 || spec.body_len > MAX_BODY {
        bail!("body_len {} outside 1..={MAX_BODY}", spec.body_len);
    }
    let c = hex::decode(&spec.body_commitment_hex)?;
    if c.len() != 32 {
        bail!("body commitment must be 32 bytes");
    }
    if let Some(h) = &spec.payment_header {
        validate_payment_header(h)?;
    }
    Ok(())
}

/// Exact request bytes the executor writes on the TLS connection.
pub fn serialize(target: &Target, order_id_hex: &str, spec: &RequestSpec, body: &[u8], cred: &[u8]) -> Result<(Vec<u8>, SentLayout)> {
    validate_post_spec(spec)?;
    if body.len() != spec.body_len {
        bail!("body length {} != approved body_len {}", body.len(), spec.body_len);
    }
    validate_cred(cred)?;
    let mut sent = public_prefix(target, order_id_hex, spec);
    let p = sent.len();
    sent.extend_from_slice(cred);
    sent.extend_from_slice(SEP);
    sent.extend_from_slice(body);
    let l = layout(p, cred.len(), body.len());
    debug_assert_eq!(l.body.end, sent.len());
    if sent.len() > MAX_SENT_BYTES {
        bail!("request of {} bytes exceeds the MPC-TLS sent budget {MAX_SENT_BYTES}", sent.len());
    }
    Ok((sent, l))
}

fn layout(p: usize, c: usize, n: usize) -> SentLayout {
    SentLayout { prefix: 0..p, cred: p..p + c, sep: p + c..p + c + SEP.len(), body: p + c + SEP.len()..p + c + SEP.len() + n }
}

/// Executor-owned credential value: 1..=MAX_CRED VCHAR bytes (mirrors circuit constraint 4).
pub fn validate_cred(cred: &[u8]) -> Result<()> {
    if cred.is_empty() || cred.len() > MAX_CRED {
        bail!("credential length {} outside 1..={MAX_CRED}", cred.len());
    }
    if !cred.iter().all(|b| (0x21..=0x7e).contains(b)) {
        bail!("credential must be VCHAR only (no CR/LF/SP/CTL)");
    }
    Ok(())
}

/// Normalize a list of ranges: drop empties, sort, merge adjacent/overlapping.
fn normalize(rs: &[Range<usize>]) -> Vec<Range<usize>> {
    let mut v: Vec<Range<usize>> = rs.iter().filter(|r| r.start < r.end).cloned().collect();
    v.sort_by_key(|r| r.start);
    let mut out: Vec<Range<usize>> = vec![];
    for r in v {
        match out.last_mut() {
            Some(last) if r.start <= last.end => last.end = last.end.max(r.end),
            _ => out.push(r),
        }
    }
    out
}

/// Verifier-side check of the sent transcript of THIS MPC-TLS session.
///   `authed`: authenticated (revealed) sent ranges, `view`: len_sent bytes (unauthenticated positions arbitrary),
///   `commits`: index sets of every SENT hash commitment.
/// Returns the layout; every failure starts with `request_binding_reject:`.
pub fn check_sent(prefix: &[u8], body_len: usize, len_sent: usize, authed: &[Range<usize>], view: &[u8], commits: &[Vec<Range<usize>>]) -> Result<SentLayout> {
    if view.len() != len_sent {
        return Err(reject("sent view length != len_sent"));
    }
    let p = prefix.len();
    let fixed = p + SEP.len() + body_len;
    if len_sent < fixed + 1 || len_sent > fixed + MAX_CRED {
        return Err(reject(format!("implied credential length outside 1..={MAX_CRED} (len_sent {len_sent}, fixed {fixed})")));
    }
    let l = layout(p, len_sent - fixed, body_len);
    if normalize(authed) != vec![l.prefix.clone(), l.sep.clone()] {
        return Err(reject(format!("revealed sent ranges {authed:?} != exactly prefix {:?} + separator {:?}", l.prefix, l.sep)));
    }
    if &view[l.prefix.clone()] != prefix {
        return Err(reject("revealed request prefix != order (method/path/order_id/host/headers/Content-Length)"));
    }
    if &view[l.sep.clone()] != SEP {
        return Err(reject("revealed header/body separator is not CRLFCRLF"));
    }
    if commits.len() != 2 {
        return Err(reject(format!("expected exactly 2 sent hash commitments, got {}", commits.len())));
    }
    let mut got: Vec<Range<usize>> = vec![];
    for c in commits {
        let n = normalize(c);
        if n.len() != 1 || c.iter().filter(|r| r.start < r.end).count() != 1 {
            return Err(reject("sent commitment is not one contiguous range"));
        }
        got.push(n[0].clone());
    }
    got.sort_by_key(|r| r.start);
    if got != vec![l.cred.clone(), l.body.clone()] {
        return Err(reject(format!("sent commitments {got:?} != credential {:?} + body {:?}", l.cred, l.body)));
    }
    Ok(l)
}

fn reject(msg: impl std::fmt::Display) -> anyhow::Error {
    anyhow!("{REJECT} {msg}")
}

#[cfg(test)]
mod tests {
    use super::*;

    const OID: &str = "00000000000000000000000000000000000000000000000000000000000000c1";
    const BODY: &[u8] = br#"{"model":"lab-echo","prompt":"hello"}"#;
    const CRED: &[u8] = b"lab-dummy-not-a-secret";

    fn t() -> Target {
        Target { host: "httpbin.org".into(), port: 443, path: "/post".into() }
    }
    fn spec() -> RequestSpec {
        RequestSpec {
            framing: FRAMING.into(),
            method: METHOD.into(),
            content_type: CONTENT_TYPE.into(),
            body_len: BODY.len(),
            body_commitment_hex: "00".repeat(32),
            executor_header: EXECUTOR_HEADER.into(),
            max_executor_value_len: MAX_CRED,
            payment_header: None,
        }
    }
    /// The verifier's view of an honest transcript: unrevealed bytes zeroed.
    fn honest() -> (Vec<u8>, SentLayout, Vec<Range<usize>>, Vec<u8>, Vec<Vec<Range<usize>>>) {
        let (sent, l) = serialize(&t(), OID, &spec(), BODY, CRED).unwrap();
        let authed = vec![l.prefix.clone(), l.sep.clone()];
        let mut view = vec![0u8; sent.len()];
        for r in &authed {
            view[r.clone()].copy_from_slice(&sent[r.clone()]);
        }
        let commits = vec![vec![l.cred.clone()], vec![l.body.clone()]];
        (sent, l, authed, view, commits)
    }
    fn check(view: &[u8], authed: &[Range<usize>], commits: &[Vec<Range<usize>>]) -> Result<SentLayout> {
        check_sent(&public_prefix(&t(), OID, &spec()), BODY.len(), view.len(), authed, view, commits)
    }
    fn err(r: Result<SentLayout>) -> String {
        let e = r.unwrap_err().to_string();
        assert!(e.starts_with(REJECT), "missing reject prefix: {e}");
        e
    }

    #[test]
    fn exact_serialization_golden_bytes() {
        let (sent, l) = serialize(&t(), OID, &spec(), BODY, CRED).unwrap();
        let expect = format!(
            "POST /post?order_id={OID} HTTP/1.1\r\nHost: httpbin.org\r\nContent-Type: application/json\r\nContent-Length: 37\r\nConnection: close\r\nX-Lab-Credential: lab-dummy-not-a-secret\r\n\r\n{}",
            std::str::from_utf8(BODY).unwrap()
        );
        assert_eq!(sent, expect.as_bytes());
        let p = public_prefix(&t(), OID, &spec());
        assert!(p.ends_with(b"\r\nX-Lab-Credential: "));
        assert_eq!(l.prefix, 0..p.len());
        assert_eq!(l.cred, p.len()..p.len() + CRED.len());
        assert_eq!(&sent[l.sep.clone()], SEP);
        assert_eq!(&sent[l.body.clone()], BODY);
        assert_eq!(l.body.end, sent.len());
    }

    #[test]
    fn serialize_rejects_wrong_body_len_and_bad_cred() {
        assert!(serialize(&t(), OID, &spec(), b"{}", CRED).is_err());
        assert!(serialize(&t(), OID, &spec(), BODY, b"a\r\nX-Evil: 1").is_err());
        assert!(serialize(&t(), OID, &spec(), BODY, b"").is_err());
        assert!(serialize(&t(), OID, &spec(), BODY, &[b'a'; MAX_CRED + 1]).is_err());
        assert!(validate_cred(b"has space").is_err());
        assert!(validate_cred(CRED).is_ok());
    }

    #[test]
    fn honest_transcript_accepted() {
        let (_, l, authed, view, commits) = honest();
        assert_eq!(check(&view, &authed, &commits).unwrap(), l);
    }

    #[test]
    fn changed_path_or_extra_header_rejected() {
        let other = Target { path: "/anything".into(), ..t() };
        let (sent, l) = serialize(&other, OID, &spec(), BODY, CRED).unwrap();
        let mut view = vec![0u8; sent.len()];
        view[l.prefix.clone()].copy_from_slice(&sent[l.prefix.clone()]);
        view[l.sep.clone()].copy_from_slice(SEP);
        let e = err(check(&view, &[l.prefix.clone(), l.sep.clone()], &[vec![l.cred.clone()], vec![l.body.clone()]]));
        assert!(e.contains("revealed"), "{e}");
        // behaviour-changing header added in the revealed region: same length budget taken from the cred hole
        let (_, l, authed, mut view, commits) = honest();
        let p = public_prefix(&t(), OID, &spec());
        let evil = String::from_utf8(p.clone()).unwrap().replace("Connection: close\r\n", "Connection: close\r\nX-HTTP-Method-Override: DELETE\r\n");
        let shift = evil.len() - p.len();
        assert!(shift < l.cred.len() + 100);
        view[..p.len()].copy_from_slice(&evil.as_bytes()[..p.len()]);
        err(check(&view, &authed, &commits));
    }

    #[test]
    fn reveal_and_commit_ranges_must_be_exact() {
        let (_, l, _, view, commits) = honest();
        // revealing the credential (more than agreed) is rejected
        err(check(&view, &[0..l.sep.end], &commits));
        // leaving a byte neither revealed nor committed is rejected
        err(check(&view, &[0..l.prefix.end - 1, l.sep.clone()], &commits));
        // missing / extra / shifted / split commitments
        let authed = vec![l.prefix.clone(), l.sep.clone()];
        err(check(&view, &authed, &[vec![l.body.clone()]]));
        err(check(&view, &authed, &[vec![l.cred.clone()], vec![l.body.clone()], vec![l.body.clone()]]));
        err(check(&view, &authed, &[vec![l.cred.clone()], vec![l.body.start + 1..l.body.end]]));
        err(check(&view, &authed, &[vec![l.cred.clone(), l.body.clone()]]));
        err(check(&view, &authed, &[vec![l.cred.start..l.cred.start + 2, l.cred.start + 3..l.cred.end], vec![l.body.clone()]]));
    }

    #[test]
    fn separator_and_length_bounds() {
        let (_, l, authed, mut view, commits) = honest();
        view[l.sep.start] = b'X';
        assert!(err(check(&view, &authed, &commits)).contains("separator"));
        // len_sent implying an empty credential, or one longer than MAX_CRED
        let p = public_prefix(&t(), OID, &spec());
        let short = p.len() + SEP.len() + BODY.len();
        let e = check_sent(&p, BODY.len(), short, &[0..p.len(), p.len()..short - BODY.len()], &vec![0u8; short], &[]).unwrap_err().to_string();
        assert!(e.starts_with(REJECT) && e.contains("credential length"), "{e}");
        let long = short + MAX_CRED + 1;
        let e = check_sent(&p, BODY.len(), long, &[], &vec![0u8; long], &[]).unwrap_err().to_string();
        assert!(e.starts_with(REJECT) && e.contains("credential length"), "{e}");
        let e = check_sent(&p, BODY.len(), 10, &[], &[0u8; 10], &[]).unwrap_err().to_string();
        assert!(e.starts_with(REJECT), "{e}");
    }

    // ---- phase 5: optional native payment header inside the revealed prefix
    fn paid_spec(name: &str, value: &str) -> RequestSpec {
        RequestSpec { payment_header: Some(PaymentHeader { name: name.into(), value: value.into() }), ..spec() }
    }
    fn view_of(sent: &[u8], l: &SentLayout) -> Vec<u8> {
        let mut view = vec![0u8; sent.len()];
        view[l.prefix.clone()].copy_from_slice(&sent[l.prefix.clone()]);
        view[l.sep.clone()].copy_from_slice(SEP);
        view
    }

    #[test]
    fn legacy_spec_without_payment_header_serializes_exactly_as_phase3() {
        let s = spec();
        let j = serde_json::to_string(&s).unwrap();
        assert!(!j.contains("payment_header"), "{j}");
        let legacy = r#"{"framing":"phase3-post-json-v1","method":"POST","content_type":"application/json","body_len":37,"body_commitment_hex":"0000000000000000000000000000000000000000000000000000000000000000","executor_header":"X-Lab-Credential","max_executor_value_len":64}"#;
        assert_eq!(j, legacy);
        let back: RequestSpec = serde_json::from_str(legacy).unwrap();
        assert_eq!(back, s);
        assert!(back.payment_header.is_none());
    }

    #[test]
    fn payment_header_is_one_revealed_prefix_line_before_the_hidden_hole() {
        for (n, v) in [("PAYMENT-SIGNATURE", "eyJ4NDAyVmVyc2lvbiI6Mn0+/=="), ("Authorization", "Payment eyJjaGFsbGVuZ2UiOnt9fQ")] {
            let s = paid_spec(n, v);
            validate_spec(&s).unwrap();
            let p = String::from_utf8(public_prefix(&t(), OID, &s)).unwrap();
            assert!(p.ends_with(&format!("\r\nConnection: close\r\n{n}: {v}\r\nX-Lab-Credential: ")), "{p:?}");
            assert_eq!(p.replace(&format!("{n}: {v}\r\n"), ""), String::from_utf8(public_prefix(&t(), OID, &spec())).unwrap());
            let (sent, l) = serialize(&t(), OID, &s, BODY, CRED).unwrap();
            assert_eq!(&sent[l.prefix.clone()], p.as_bytes());
            let authed = vec![l.prefix.clone(), l.sep.clone()];
            let got = check_sent(p.as_bytes(), BODY.len(), sent.len(), &authed, &view_of(&sent, &l), &[vec![l.cred.clone()], vec![l.body.clone()]]).unwrap();
            assert_eq!(got, l);
        }
    }

    #[test]
    fn payment_header_injection_names_and_bounds_rejected() {
        let long = "a".repeat(MAX_PAYMENT_VALUE + 1);
        for (n, v) in [
            ("X-Other", "v"),
            ("payment-signature", "v"),
            ("Authorization ", "Payment v"),
            ("PAYMENT-SIGNATURE", ""),
            ("PAYMENT-SIGNATURE", "a\r\nX-HTTP-Method-Override: DELETE"),
            ("PAYMENT-SIGNATURE", "a\nb"),
            ("PAYMENT-SIGNATURE", "a\rb"),
            ("PAYMENT-SIGNATURE", "a\tb"),
            ("PAYMENT-SIGNATURE", " lead"),
            ("PAYMENT-SIGNATURE", "trail "),
            ("PAYMENT-SIGNATURE", "nul\0"),
            ("PAYMENT-SIGNATURE", "caf\u{e9}"),
            ("PAYMENT-SIGNATURE", long.as_str()),
            ("Authorization", "Bearer abc"),
            ("Authorization", "Payment"),
            ("Authorization", "Payment  double"),
        ] {
            let s = paid_spec(n, v);
            assert!(validate_spec(&s).is_err(), "{n:?} {v:?} accepted");
            assert!(serialize(&t(), OID, &s, BODY, CRED).is_err(), "{n:?} {v:?} serialized");
        }
        assert!(validate_spec(&paid_spec("PAYMENT-SIGNATURE", &"a".repeat(MAX_PAYMENT_VALUE))).is_ok());
    }

    #[test]
    fn worst_case_paid_request_fits_the_mpc_tls_sent_budget() {
        let host = format!("{}.example", "a".repeat(200));
        let tt = Target { host, port: 443, path: format!("/{}", "p".repeat(255)) };
        let body = vec![b'x'; MAX_BODY];
        let s = RequestSpec { body_len: MAX_BODY, ..paid_spec("PAYMENT-SIGNATURE", &"a".repeat(MAX_PAYMENT_VALUE)) };
        let (sent, _) = serialize(&tt, OID, &s, &body, &[b'c'; MAX_CRED]).unwrap();
        assert!(sent.len() <= MAX_SENT_BYTES, "{} > {MAX_SENT_BYTES}", sent.len());
        assert_eq!(MAX_SENT_BYTES, crate::tls::MAX_SENT_DATA);
    }

    #[test]
    fn verifier_rejects_paid_transcript_against_other_or_missing_payment_header() {
        let v1 = "eyJ4NDAyVmVyc2lvbiI6Mn0AAAA";
        let v2 = "eyJ4NDAyVmVyc2lvbiI6Mn0AAAB"; // one byte differs (credential swap / tamper)
        let (sent, l) = serialize(&t(), OID, &paid_spec("PAYMENT-SIGNATURE", v1), BODY, CRED).unwrap();
        let view = view_of(&sent, &l);
        let authed = vec![l.prefix.clone(), l.sep.clone()];
        let commits = vec![vec![l.cred.clone()], vec![l.body.clone()]];
        let e = err(check_sent(&public_prefix(&t(), OID, &paid_spec("PAYMENT-SIGNATURE", v2)), BODY.len(), sent.len(), &authed, &view, &commits));
        assert!(e.contains("revealed request prefix"), "{e}");
        // a legacy (unpaid) order cannot be satisfied by a paid transcript, nor the reverse
        err(check_sent(&public_prefix(&t(), OID, &spec()), BODY.len(), sent.len(), &authed, &view, &commits));
        let (sent0, l0) = serialize(&t(), OID, &spec(), BODY, CRED).unwrap();
        err(check_sent(&public_prefix(&t(), OID, &paid_spec("PAYMENT-SIGNATURE", v1)), BODY.len(), sent0.len(), &[l0.prefix.clone(), l0.sep.clone()],
                       &view_of(&sent0, &l0), &[vec![l0.cred.clone()], vec![l0.body.clone()]]));
    }

    // ---- phase 5 GET-local: public paid GET, whole transcript revealed, no sent commitments
    const GET_V: &str = "eyJ4NDAyVmVyc2lvbiI6Mn0+/==";
    fn gt() -> Target {
        Target { host: "test-server.io".into(), port: 443, path: "/v1/paid-snapshot".into() }
    }
    fn get_spec() -> RequestSpec {
        RequestSpec {
            framing: FRAMING_GET.into(),
            method: METHOD_GET.into(),
            content_type: String::new(),
            body_len: 0,
            body_commitment_hex: String::new(),
            executor_header: String::new(),
            max_executor_value_len: 0,
            payment_header: Some(PaymentHeader { name: "PAYMENT-SIGNATURE".into(), value: GET_V.into() }),
        }
    }

    #[test]
    fn get_exact_bytes_no_query_no_body_no_hole() {
        let s = get_spec();
        validate_spec(&s).unwrap();
        assert!(is_get(&s) && !is_get(&spec()));
        let b = get_request(&gt(), &s).unwrap();
        assert_eq!(b, format!("GET /v1/paid-snapshot HTTP/1.1\r\nHost: test-server.io\r\nConnection: close\r\nPAYMENT-SIGNATURE: {GET_V}\r\n\r\n").as_bytes());
        let mpp = RequestSpec { payment_header: Some(PaymentHeader { name: "Authorization".into(), value: "Payment eyJ9".into() }), ..get_spec() };
        assert!(String::from_utf8(get_request(&gt(), &mpp).unwrap()).unwrap().ends_with("\r\nAuthorization: Payment eyJ9\r\n\r\n"));
        // POST helpers refuse a GET spec and vice versa (no accidental cross-mode serialization)
        assert!(serialize(&gt(), OID, &s, b"", b"x").is_err());
        assert!(get_request(&t(), &spec()).is_err());
    }

    #[test]
    fn get_spec_rules_fail_closed() {
        let bad: Vec<Box<dyn Fn(&mut RequestSpec)>> = vec![
            Box::new(|s| s.payment_header = None),
            Box::new(|s| s.method = "POST".into()),
            Box::new(|s| s.method = "HEAD".into()),
            Box::new(|s| s.body_len = 1),
            Box::new(|s| s.content_type = "application/json".into()),
            Box::new(|s| s.body_commitment_hex = "00".repeat(32)),
            Box::new(|s| s.executor_header = EXECUTOR_HEADER.into()),
            Box::new(|s| s.max_executor_value_len = MAX_CRED),
            Box::new(|s| s.payment_header.as_mut().unwrap().value = "a\r\nX-Evil: 1".into()),
            Box::new(|s| s.framing = "phase5-get-public-v2".into()),
        ];
        for (i, f) in bad.iter().enumerate() {
            let mut s = get_spec();
            f(&mut s);
            assert!(validate_spec(&s).is_err(), "case {i} accepted");
            assert!(get_request(&gt(), &s).is_err(), "case {i} serialized");
        }
        // a GET-framed order cannot carry a POST body commitment, and a POST order cannot use the GET method
        let mut p = spec();
        p.method = "GET".into();
        assert!(validate_spec(&p).is_err());
    }

    #[test]
    fn get_skeleton_is_header_free_and_never_serializable() {
        let mut sk = get_spec();
        sk.payment_header = None;
        validate_get_skeleton(&sk).unwrap();
        // the skeleton is not a sendable spec (no header): validate_spec and get_request still refuse it
        assert!(validate_spec(&sk).is_err());
        assert!(get_request(&gt(), &sk).is_err());
        // a skeleton with a header, a POST spec, or any GET field violation is refused
        assert!(validate_get_skeleton(&get_spec()).is_err());
        assert!(validate_get_skeleton(&spec()).is_err());
        let mut bad = sk.clone();
        bad.body_len = 1;
        assert!(validate_get_skeleton(&bad).is_err());
        let mut bad = sk.clone();
        bad.body_commitment_hex = "00".repeat(32);
        assert!(validate_get_skeleton(&bad).is_err());
        let mut bad = sk.clone();
        bad.method = "POST".into();
        assert!(validate_get_skeleton(&bad).is_err());
        // skeleton + header == the sendable GET spec
        let mut fin = sk.clone();
        fin.payment_header = get_spec().payment_header.clone();
        assert_eq!(fin, get_spec());
        validate_spec(&fin).unwrap();
    }

    #[test]
    fn get_payment_header_cap_is_3072_and_post_stays_2048() {
        let long_get = "a".repeat(MAX_PAYMENT_VALUE_GET);
        let s = RequestSpec { payment_header: Some(PaymentHeader { name: "Authorization".into(), value: format!("Payment {}", &long_get[8..]) }), ..get_spec() };
        validate_spec(&s).unwrap();
        let b = get_request(&gt(), &s).unwrap();
        assert!(b.len() <= MAX_SENT_BYTES);
        let too_long = RequestSpec { payment_header: Some(PaymentHeader { name: "PAYMENT-SIGNATURE".into(), value: "a".repeat(MAX_PAYMENT_VALUE_GET + 1) }), ..get_spec() };
        assert!(validate_spec(&too_long).is_err());
        // a POST (private body shares the budget) keeps the 2048 cap
        let post = paid_spec("PAYMENT-SIGNATURE", &"a".repeat(MAX_PAYMENT_VALUE + 1));
        assert!(validate_spec(&post).is_err());
        assert!(validate_spec(&paid_spec("PAYMENT-SIGNATURE", &"a".repeat(MAX_PAYMENT_VALUE))).is_ok());
    }

    #[test]
    fn get_verifier_requires_whole_transcript_revealed_and_exact() {
        let s = get_spec();
        let exp = get_request(&gt(), &s).unwrap();
        let n = exp.len();
        check_sent_get(&exp, n, &[0..n], &exp, 0).unwrap();
        let e = |r: Result<()>| {
            let m = r.unwrap_err().to_string();
            assert!(m.starts_with(REJECT), "{m}");
            m
        };
        // partial reveal / hidden bytes / any sent commitment
        e(check_sent_get(&exp, n, &[0..n - 1], &exp, 0));
        e(check_sent_get(&exp, n, &[0..10, 11..n], &exp, 0));
        e(check_sent_get(&exp, n, &[0..n], &exp, 1));
        e(check_sent_get(&exp, n + 5, &[0..n + 5], &[exp.clone(), b"extra".to_vec()].concat(), 0));
        // method / path / query / extra header / other credential, all with full reveal
        let s2 = |x: &str| x.as_bytes().to_vec();
        let txt = String::from_utf8(exp.clone()).unwrap();
        for evil in [
            txt.replacen("GET ", "POST ", 1),
            txt.replacen("/v1/paid-snapshot", "/v1/paid-snapshop", 1),
            txt.replacen("/v1/paid-snapshot", "/v1/paid-snapshot?x=1", 1),
            txt.replacen("Connection: close\r\n", "Connection: close\r\nX-HTTP-Method-Override: DELETE\r\n", 1),
            txt.replacen(GET_V, &GET_V.replace('2', "3"), 1),
        ] {
            let v = s2(&evil);
            assert!(e(check_sent_get(&exp, v.len(), &[0..v.len()], &v, 0)).contains("GET"));
        }
    }

    // ---- phase 5 canonical POST: exact path, no query; everything else identical to the private POST
    fn ct() -> Target {
        Target { host: "test-server.io".into(), port: 443, path: "/select".into() }
    }
    fn canon_spec() -> RequestSpec {
        RequestSpec { framing: FRAMING_CANONICAL.into(), payment_header: Some(PaymentHeader { name: "PAYMENT-SIGNATURE".into(), value: GET_V.into() }), ..spec() }
    }

    #[test]
    fn canonical_post_exact_path_no_query_same_holes() {
        let s = canon_spec();
        validate_spec(&s).unwrap();
        assert!(is_private_post(&s) && is_private_post(&spec()) && !is_private_post(&get_spec()));
        let p = String::from_utf8(public_prefix(&ct(), OID, &s)).unwrap();
        assert_eq!(p, format!("POST /select HTTP/1.1\r\nHost: test-server.io\r\nContent-Type: application/json\r\nContent-Length: 37\r\nConnection: close\r\nPAYMENT-SIGNATURE: {GET_V}\r\nX-Lab-Credential: "));
        assert!(!p.contains('?') && !p.contains(OID));
        let (sent, l) = serialize(&ct(), OID, &s, BODY, CRED).unwrap();
        assert_eq!(&sent[l.prefix.clone()], p.as_bytes());
        assert_eq!(&sent[l.body.clone()], BODY);
        let authed = vec![l.prefix.clone(), l.sep.clone()];
        let commits = vec![vec![l.cred.clone()], vec![l.body.clone()]];
        assert_eq!(check_sent(p.as_bytes(), BODY.len(), sent.len(), &authed, &view_of(&sent, &l), &commits).unwrap(), l);
        // the legacy profile keeps the per-order query (serialization unchanged)
        let legacy = RequestSpec { payment_header: s.payment_header.clone(), ..spec() };
        assert!(String::from_utf8(public_prefix(&ct(), OID, &legacy)).unwrap().starts_with(&format!("POST /select?order_id={OID} HTTP/1.1\r\n")));
    }

    #[test]
    fn canonical_post_rejects_query_profile_and_path_confusion() {
        let s = canon_spec();
        let legacy = RequestSpec { payment_header: s.payment_header.clone(), ..spec() };
        // a canonical transcript cannot satisfy a legacy order, nor the reverse (no query tampering either way)
        for (sent_spec, order_spec) in [(&s, &legacy), (&legacy, &s)] {
            let (sent, l) = serialize(&ct(), OID, sent_spec, BODY, CRED).unwrap();
            let e = err(check_sent(&public_prefix(&ct(), OID, order_spec), BODY.len(), sent.len(), &[l.prefix.clone(), l.sep.clone()], &view_of(&sent, &l),
                                   &[vec![l.cred.clone()], vec![l.body.clone()]]));
            assert!(e.contains("revealed") || e.contains("credential length"), "{e}");
        }
        // query or other path on the wire vs the canonical order
        let (sent, l) = serialize(&ct(), OID, &s, BODY, CRED).unwrap();
        for evil in ["POST /select?x=1 HTTP/1.1", "POST /selects HTTP/1.1", "POST /select/ HTTP/1.1"] {
            let txt = String::from_utf8(sent.clone()).unwrap().replacen("POST /select HTTP/1.1", evil, 1);
            let shift = txt.len() - sent.len();
            let v = txt.into_bytes();
            let (pp, sp) = (l.prefix.end + shift, l.sep.start + shift);
            let mut view = vec![0u8; v.len()];
            view[..pp].copy_from_slice(&v[..pp]);
            view[sp..sp + 4].copy_from_slice(SEP);
            let r = check_sent(&public_prefix(&ct(), OID, &s), BODY.len(), v.len(), &[0..pp, sp..sp + 4], &view,
                               &[vec![l.cred.start + shift..l.cred.end + shift], vec![l.body.start + shift..l.body.end + shift]]);
            err(r);
        }
        // canonical still enforces every private-POST rule (body, commitment, hole, method) and the header allowlist
        for f in [
            Box::new(|x: &mut RequestSpec| x.method = "GET".into()) as Box<dyn Fn(&mut RequestSpec)>,
            Box::new(|x: &mut RequestSpec| x.body_len = 0),
            Box::new(|x: &mut RequestSpec| x.body_commitment_hex = String::new()),
            Box::new(|x: &mut RequestSpec| x.executor_header = String::new()),
            Box::new(|x: &mut RequestSpec| x.payment_header.as_mut().unwrap().value = "a\r\nX: 1".into()),
            Box::new(|x: &mut RequestSpec| x.framing = "phase5-post-json-canonical-v2".into()),
        ] {
            let mut x = canon_spec();
            f(&mut x);
            assert!(validate_spec(&x).is_err());
            assert!(serialize(&ct(), OID, &x, BODY, CRED).is_err());
        }
        // a canonical POST spec is never serialized as a GET
        assert!(get_request(&ct(), &s).is_err());
    }

    #[test]
    fn prefix_is_bound_to_order_fields() {
        let base = public_prefix(&t(), OID, &spec());
        let mut s2 = spec();
        s2.body_len += 1;
        assert_ne!(public_prefix(&t(), OID, &s2), base);
        assert_ne!(public_prefix(&t(), &OID.replace("c1", "c2"), &spec()), base);
        assert_ne!(public_prefix(&Target { host: "example.org".into(), ..t() }, OID, &spec()), base);
        let s = String::from_utf8(base).unwrap();
        assert!(s.starts_with(&format!("POST /post?order_id={OID} HTTP/1.1\r\nHost: httpbin.org\r\n")));
        assert!(s.contains("\r\nContent-Length: 37\r\n"));
    }
}
