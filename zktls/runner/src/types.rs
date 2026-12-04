//! Machine-readable records exchanged between the SEPARATE role processes (phase 2 + phase 3 request binding).
//!   <payer>/request_private.json : PAYER -> EXECUTOR private hand-off (0600): approved body + commitment salt
//!
//! Visibility legend (who may read the file) and trust classification:
//!   <payer>/order.json           : PUBLIC, produced by payer; TRUSTED INPUT for verifier/payer (via controller copy)
//!   <payer>/secret.json          : PAYER ONLY (0600)
//!   <executor>/private/*         : EXECUTOR ONLY (0700/0600): response plaintext, blinder, oracle hash
//!   <executor>/session.json      : public metadata produced by executor (UNTRUSTED metadata: timings, labels)
//!   <executor>/server_chain.json : public server certificate chain as seen by the executor (UNTRUSTED metadata,
//!                                  used only for structural lab tests, never by verify/decrypt)
//!   <executor>/bundle.json       : PUBLIC (proof + public inputs + ciphertext). `public` + `proof_hex` are the
//!                                  verified inputs; all other fields are UNTRUSTED metadata.
//!   <verifier>/record.json       : verifier's own MPC-TLS output (no response-body plaintext). TRUSTED by the payer
//!                                  only because the lab controller hands it over; it is NOT a portable attestation.
//!   <verifier>/verify_result.json, <payer>/decrypt_result.json: results

use serde::{Deserialize, Serialize};

pub const MAX_PAYLOAD: usize = 704;
pub const CT_LEN: usize = 720;
pub const BLINDER_LEN: usize = 16;
pub const NUM_PUBLIC_INPUTS: usize = 32 + 2 + 1 + 2 + 16 + 1 + CT_LEN; // 774

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct Point {
    /// 32-byte big-endian BN254 Fr (Grumpkin base field), hex.
    pub x: String,
    pub y: String,
}

/// Exact HTTP target the payer orders. The verifier binds the revealed request line to it.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub host: String,
    pub port: u16,
    /// Absolute path, no query (the only query parameter is `order_id=<order_id>`).
    pub path: String,
}

impl Target {
    /// Origin-form request target: `<path>?order_id=<id>`.
    pub fn request_target(&self, order_id_hex: &str) -> String {
        format!("{}?order_id={order_id_hex}", self.path)
    }
}

/// Phase 3: payer-approved POST request (public part). The body itself is hidden; only its length and the
/// payer's randomized commitment SHA256(body || salt16) are public. See DESIGN.md §2-3.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct RequestSpec {
    pub framing: String, // "phase3-post-json-v1"
    pub method: String,  // "POST"
    pub content_type: String,
    pub body_len: usize,
    pub body_commitment_hex: String,
    /// The ONE executor-owned header permitted in addition to the approved request (value hidden, VCHAR only).
    pub executor_header: String,
    pub max_executor_value_len: usize,
    /// Phase 5 (optional): the native payment header line the Router issued for THIS order, revealed in the public
    /// prefix and fixed in the order before the session. Absent => byte-identical phase-3 serialization and digest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payment_header: Option<PaymentHeader>,
}

/// Native payment header (x402 `PAYMENT-SIGNATURE` or MPP `Authorization: Payment ...`), see request::validate_payment_header.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct PaymentHeader {
    pub name: String,
    pub value: String,
}

/// Pre-agreed order: payer public key + order id + exact target + approved request (public).
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Order {
    pub order_id: String, // 32-byte hex, interpreted as a field element (< r)
    pub payer_pk: Point,
    pub curve: String, // "grumpkin"
    pub target: Target,
    pub request: RequestSpec,
}

/// Payer -> executor PRIVATE hand-off (0600): approved body and the commitment salt. Never given to the verifier.
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct RequestPrivate {
    pub order_id: String,
    pub body_hex: String,
    pub salt_hex: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct PayerSecret {
    pub sk: String, // 32-byte hex, BN254 Fr value used as Grumpkin scalar
    pub pk: Point,
}

/// Executor-side secret output of the TLS session (EXECUTOR ONLY).
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ProverSecret {
    pub order_id: String,
    pub payload_hex: String, // exact authenticated response body bytes
    pub payload_len: usize,
    pub blinder_hex: String, // TLSN hash-commitment blinder (16 bytes)
    pub committed_hash_hex: String,
    pub committed_range: [usize; 2],
    /// Phase 3 request side (EXECUTOR ONLY): credential, TLSN sent-commitment blinders and hashes.
    pub request: ProverRequestSecret,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ProverRequestSecret {
    /// request body bytes ACTUALLY sent in this session (equal to the approved body unless tampered)
    pub sent_body_hex: String,
    pub cred_hex: String,
    pub cred_blinder_hex: String,
    pub cred_hash_hex: String,
    pub body_blinder_hex: String,
    pub body_hash_hex: String,
    pub cred_range: [usize; 2],
    pub body_range: [usize; 2],
    /// lab test hook used for this session ("none" for honest runs)
    pub lab_tamper: String,
}

/// Executor-side public metadata of the TLS session (no plaintext, no blinder).
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct SessionPublic {
    pub role: String,
    pub pid: u32,
    pub order_id: String,
    pub target: Target,
    pub connect_addr: String,
    pub verifier_addr: String,
    pub trust: String,
    pub server_name: String,
    pub tls_version: String,
    pub tls_time_unix: u64,
    pub committed_hash_hex: String,
    pub committed_range: [usize; 2],
    pub body_len: usize,
    pub len_sent: usize,
    pub len_received: usize,
    pub server_chain_sha256: String,
    pub session_wall_ms: u128,
}

/// Server certificate chain observed by the executor's TLS client (public data; lab-structural use only).
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ServerChain {
    pub server_name: String,
    pub tls_time_unix: u64,
    pub certs_der_hex: Vec<String>,
}

/// Verifier-side record of the MPC-TLS session. Contains no response-body plaintext.
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct VerifierRecord {
    pub role: String,
    pub pid: u32,
    pub listen_addr: String,
    pub peer_addr: String,
    pub order_id: String,
    pub target: Target,
    /// "mozilla-webpki-roots" (public web PKI) or "lab-fixture-ca" (local regression only).
    pub trust: String,
    /// True iff the verifier validated the server against the public web PKI (never for the fixture CA).
    pub external_gate: bool,
    pub server_name: String,
    pub committed_hash_hex: String,
    pub hash_alg: String,
    pub committed_range: [usize; 2],
    pub body_len: usize,
    pub len_sent: usize,
    pub len_received: usize,
    pub revealed_recv_headers: String,
    pub http_framing: String,
    pub content_length: usize,
    pub mpc_tls_ms: u128,
    pub session_wall_ms: u128,
    /// Phase 3: SHA-256 of the payer order the verifier loaded, and when (before accepting the executor connection).
    pub order_digest: String,
    pub order_fixed_unix_ms: u128,
    pub tls_accept_unix_ms: u128,
    /// Phase 3: request binding as checked by the verifier in THIS session (no body / credential plaintext).
    pub request: RequestRecord,
    /// Phase 5 inbound binding (only in the integrated inbound flow): the final order derived from this intent and
    /// carries the Router-released header; checked BEFORE the TLS session was accepted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent_binding: Option<IntentBinding>,
    /// Proxy-TLS mode only (`phase5/PROXY-DESIGN.md`, Router LX-3): `"proxy"`; absent in MPC records (unchanged bytes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tls_mode: Option<String>,
    /// Proxy-TLS mode only: the Provider address the verifier connected to (`ip:port`, the socket's peer address).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_addr: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct IntentBinding {
    pub intent_sha256: String,
    pub release_sha256: String,
    pub header_sha256: String,
    pub inbound_tx: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct RequestRecord {
    pub framing: String,
    /// The order's request spec the verifier held BEFORE the executor connected.
    pub spec: RequestSpec,
    /// Revealed, authenticated prefix (method, path?order_id, host, headers, Content-Length, executor header name).
    pub revealed_prefix: String,
    pub prefix_range: [usize; 2],
    pub cred_range: [usize; 2],
    pub sep_range: [usize; 2],
    pub body_range: [usize; 2],
    pub cred_len: usize,
    pub sent_cred_hash_hex: String,
    pub sent_body_hash_hex: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct PublicInputs {
    pub committed_hash_hex: String,
    pub payer_pk: Point,
    pub order_id: String,
    pub eph_pk: Point,
    pub iv_hex: String,
    pub payload_len: usize,
    pub ciphertext_hex: String,
}

/// Phase 3 request-binding proof public inputs (all bytes hex).
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct RequestPublicInputs {
    pub tls_body_hash_hex: String,
    pub tls_cred_hash_hex: String,
    pub payer_commitment_hex: String,
    pub body_len: usize,
    pub cred_len: usize,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct RequestBundle {
    pub public: RequestPublicInputs,
    pub proof_hex: String,
    pub proof_len: usize,
    /// Informational only (UNTRUSTED).
    pub prover_vk_sha256: String,
    pub circuit_sha256: String,
    pub prove_ms: u128,
    pub srs_setup_ms: u128,
    pub vk_ms: u128,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Bundle {
    /// Phase 3: proof that the authenticated sent bytes open the payer's request commitment. REQUIRED for the POST
    /// mode, ABSENT for the public GET mode (phase 5); the mode is selected by the order, never by this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<RequestBundle>,
    pub public: PublicInputs,
    /// noir-rs UltraHonk proof: [u32 BE num_pub][num_pub * 32 bytes][proof fields]
    pub proof_hex: String,
    pub proof_len: usize,
    /// Informational only (UNTRUSTED). The verifier recomputes the VK from the circuit it embeds.
    pub prover_vk_sha256: String,
    pub circuit_sha256: String,
    pub prove_ms: u128,
    pub srs_setup_ms: u128,
    pub srs_points: u32,
    pub vk_ms: u128,
}

impl Bundle {
    /// POST-mode request proof (callers have already dispatched on the order mode).
    pub fn req(&self) -> &RequestBundle {
        self.request.as_ref().expect("POST-mode bundle without request proof")
    }
    pub fn req_mut(&mut self) -> &mut RequestBundle {
        self.request.as_mut().expect("POST-mode bundle without request proof")
    }
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct VerifyResult {
    pub ok: bool,
    pub error: Option<String>,
    pub verify_ms: u128,
    pub num_public_inputs: usize,
    pub verifier_vk_sha256: String,
    pub checks: Vec<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct DecryptResult {
    /// Authenticated delivery succeeded: bundle verified against trusted record+order AND decrypted.
    pub ok: bool,
    /// Stage at which it failed, if any: "verify" (proof/bundle rejected before CBC) | "decrypt".
    pub failed_stage: Option<String>,
    pub error: Option<String>,
    /// True iff verify_bundle (proof + outer consistency) passed before any CBC decryption.
    pub verified_bundle_before_decrypt: bool,
    pub verify_ms: u128,
    pub decrypt_ms: u128,
    pub payload_len: usize,
    /// SHA-256 of the decrypted payload (for the controller's after-the-fact lab oracle).
    pub decrypted_sha256: String,
}

/// Rejection reason categories (recorded for every negative case):
///   outer_consistency  - verifier-side consistency check (record/order/bundle/public inputs/target) failed
///   decrypt_reject     - payer-side post-verification check failed (wrong payer key, padding/tail)
///   honk_reject        - UltraHonk returned an explicit `false`, or an OBSERVED malformed-proof backend diagnostic
///   input_validation   - Rust-side input validation (e.g. public key not on curve) before witness
///   circuit_constraint - Noir circuit assertion failed during witness execution (prove stage)
///   tls_identity       - web PKI / server-name rejection by the TLS certificate verifier (structural)
///   environment        - anything else: SRS/VK setup, unknown backend/IO/EOF/network errors (NOT a valid negative outcome)
///   none               - no error
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct NegativeCase {
    pub name: String,
    pub stage: String,           // "prove" | "verify" | "decrypt" | "tls_identity"
    pub kind: String,            // "structural" (offline, real artifacts) | "live" (recorded by the harness)
    pub expected: String,        // "pass" | "fail"
    pub expected_reason: String, // category expected when expected == "fail"
    pub outcome: String,         // "pass" | "fail" | "UNEXPECTED_PASS" | "UNEXPECTED_FAIL" | "WRONG_REASON"
    pub reason: String,          // observed category
    pub error: Option<String>,
    pub ms: u128,
}

#[cfg(test)]
mod record_golden_tests {
    use super::*;

    /// The same fixed record as `testdata/verifier_record_mpc.golden.json`, which was generated from the pre-proxy
    /// `types.rs` (git 206da19) with the same serde_json pretty printer.
    fn fixed_mpc_record() -> VerifierRecord {
        VerifierRecord {
            role: "verifier".into(), pid: 4242, listen_addr: "127.0.0.1:50001".into(), peer_addr: "127.0.0.1:50002".into(),
            order_id: "00".repeat(32), target: Target { host: "test-server.io".into(), port: 443, path: "/select".into() },
            trust: "lab-fixture-ca".into(), external_gate: false, server_name: "test-server.io".into(),
            committed_hash_hex: "ab".repeat(32), hash_alg: "SHA256".into(), committed_range: [120, 511], body_len: 391,
            len_sent: 300, len_received: 511, revealed_recv_headers: "HTTP/1.1 200 OK\r\nContent-Length: 391\r\n\r\n".into(),
            http_framing: "content-length-identity-single-response".into(), content_length: 391, mpc_tls_ms: 9876, session_wall_ms: 10001,
            order_digest: "cd".repeat(32), order_fixed_unix_ms: 1700000000000, tls_accept_unix_ms: 1700000001000,
            request: RequestRecord {
                framing: "phase5-post-json-canonical-v1".into(),
                spec: RequestSpec { framing: "phase5-post-json-canonical-v1".into(), method: "POST".into(), content_type: "application/json".into(), body_len: 88,
                                    body_commitment_hex: "ef".repeat(32), executor_header: "X-Lab-Credential".into(), max_executor_value_len: 64,
                                    payment_header: Some(PaymentHeader { name: "PAYMENT-SIGNATURE".into(), value: "abc".into() }) },
                revealed_prefix: "POST /select HTTP/1.1\r\nHost: test-server.io\r\n".into(), prefix_range: [0, 170], cred_range: [170, 209], sep_range: [209, 213],
                body_range: [213, 300], cred_len: 39, sent_cred_hash_hex: "12".repeat(32), sent_body_hash_hex: "34".repeat(32),
            },
            intent_binding: Some(IntentBinding { intent_sha256: "56".repeat(32), release_sha256: "78".repeat(32), header_sha256: "9a".repeat(32), inbound_tx: "0xbc".into() }),
            tls_mode: None,
            provider_addr: None,
        }
    }

    #[test]
    fn mpc_record_serialization_is_byte_identical_to_the_pre_proxy_golden() {
        let golden = include_str!("testdata/verifier_record_mpc.golden.json");
        assert_eq!(serde_json::to_string_pretty(&fixed_mpc_record()).unwrap(), golden);
        // and a pre-proxy record still parses, with the new fields absent
        let back: VerifierRecord = serde_json::from_str(golden).unwrap();
        assert_eq!(back.tls_mode, None);
        assert_eq!(back.provider_addr, None);
        assert_eq!(serde_json::to_string_pretty(&back).unwrap(), golden);
    }

    #[test]
    fn proxy_record_appends_only_the_two_fields() {
        let mut r = fixed_mpc_record();
        r.tls_mode = Some("proxy".into());
        r.provider_addr = Some("[2001:db8::1]:443".into());
        let golden = include_str!("testdata/verifier_record_mpc.golden.json");
        let s = serde_json::to_string_pretty(&r).unwrap();
        let expected = format!("{}{}", &golden[..golden.len() - 2], ",\n  \"tls_mode\": \"proxy\",\n  \"provider_addr\": \"[2001:db8::1]:443\"\n}");
        assert_eq!(s, expected);
        let back: VerifierRecord = serde_json::from_str(&s).unwrap();
        assert_eq!(back.provider_addr.as_deref(), Some("[2001:db8::1]:443"));
    }
}
