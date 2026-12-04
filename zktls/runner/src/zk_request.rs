//! Phase 3: witness, proving, public-input parsing and verification for the `request_binding` Noir circuit
//! (phase3/noir_request). The delivery circuit wrapper `zk.rs` is unchanged.

use std::time::Instant;

use anyhow::{Result, anyhow, bail};
use noir::{
    barretenberg::{
        prove::prove_ultra_honk,
        srs::setup_srs_from_bytecode,
        verify::{get_ultra_honk_verification_key, verify_ultra_honk},
    },
    witness::from_vec_str_to_witness_map,
};
use serde_json::Value;

use crate::crypto::sha256_hex;
use crate::request::{MAX_BODY, MAX_CRED};
use crate::types::{BLINDER_LEN, RequestPublicInputs};

/// Compiled by `nargo compile` (nargo 1.0.0-beta.19) in phase3/noir_request.
pub const CIRCUIT_JSON: &str = include_str!("../../noir_request/target/request_binding.json");
pub const NUM_PUBLIC_INPUTS: usize = 32 * 3 + 2; // 98

pub fn circuit_bytecode() -> Result<String> {
    let json: Value = serde_json::from_str(CIRCUIT_JSON)?;
    Ok(json["bytecode"].as_str().ok_or_else(|| anyhow!("bytecode missing in request_binding.json"))?.to_string())
}

pub fn circuit_sha256() -> String {
    sha256_hex(CIRCUIT_JSON.as_bytes())
}

/// Private witness (executor only).
pub struct PrivateInputs<'a> {
    pub body: &'a [u8],
    pub body_blinder: &'a [u8],
    pub payer_salt: &'a [u8],
    pub cred: &'a [u8],
    pub cred_blinder: &'a [u8],
}

/// ABI order: tls_body_hash[32], tls_cred_hash[32], payer_commitment[32], body_len, cred_len,
///            body[512], body_blinder[16], payer_salt[16], cred[64], cred_blinder[16]
pub fn build_witness(public: &RequestPublicInputs, private: &PrivateInputs) -> Result<Vec<String>> {
    let mut w: Vec<String> = Vec::with_capacity(NUM_PUBLIC_INPUTS + MAX_BODY + MAX_CRED + 3 * BLINDER_LEN);
    for h in [&public.tls_body_hash_hex, &public.tls_cred_hash_hex, &public.payer_commitment_hex] {
        let b = hex::decode(h)?;
        if b.len() != 32 {
            bail!("hash public input must be 32 bytes");
        }
        w.extend(b.iter().map(|x| x.to_string()));
    }
    w.push(public.body_len.to_string());
    w.push(public.cred_len.to_string());
    let pad = |v: &[u8], n: usize, what: &str| -> Result<Vec<String>> {
        if v.len() > n {
            bail!("{what} longer than {n}");
        }
        let mut p = vec![0u8; n];
        p[..v.len()].copy_from_slice(v);
        Ok(p.iter().map(|x| x.to_string()).collect())
    };
    w.extend(pad(private.body, MAX_BODY, "body")?);
    for (b, what) in [(private.body_blinder, "body blinder"), (private.payer_salt, "payer salt")] {
        if b.len() != BLINDER_LEN {
            bail!("{what} must be {BLINDER_LEN} bytes");
        }
        w.extend(b.iter().map(|x| x.to_string()));
    }
    w.extend(pad(private.cred, MAX_CRED, "credential")?);
    if private.cred_blinder.len() != BLINDER_LEN {
        bail!("credential blinder must be {BLINDER_LEN} bytes");
    }
    w.extend(private.cred_blinder.iter().map(|x| x.to_string()));
    Ok(w)
}

pub struct ProveOutput {
    pub proof: Vec<u8>,
    pub vk: Vec<u8>,
    pub srs_setup_ms: u128,
    pub vk_ms: u128,
    pub prove_ms: u128,
}

fn setup_srs(bytecode: &str) -> Result<u32> {
    let p = std::env::var("DELIVERY_SRS_DAT").ok().filter(|s| !s.is_empty());
    setup_srs_from_bytecode(bytecode, p.as_deref(), false).map_err(|e| anyhow!("srs setup: {e}"))
}

pub fn prove(witness: Vec<String>) -> Result<ProveOutput> {
    let bytecode = circuit_bytecode()?;
    let refs: Vec<&str> = witness.iter().map(String::as_str).collect();
    let wm = from_vec_str_to_witness_map(refs).map_err(|e| anyhow!("witness map: {e}"))?;
    let t = Instant::now();
    setup_srs(&bytecode)?;
    let srs_setup_ms = t.elapsed().as_millis();
    let t = Instant::now();
    let vk = get_ultra_honk_verification_key(&bytecode, false).map_err(|e| anyhow!("vk: {e}"))?;
    let vk_ms = t.elapsed().as_millis();
    let t = Instant::now();
    let proof = prove_ultra_honk(&bytecode, wm, vk.clone(), false).map_err(|e| anyhow!("prove_ultra_honk: {e}"))?;
    Ok(ProveOutput { proof, vk, srs_setup_ms, vk_ms, prove_ms: t.elapsed().as_millis() })
}

/// Verifier-side VK derivation from the embedded circuit (never trusts a prover-supplied VK).
pub fn verifier_vk() -> Result<Vec<u8>> {
    let bytecode = circuit_bytecode()?;
    setup_srs(&bytecode)?;
    get_ultra_honk_verification_key(&bytecode, false).map_err(|e| anyhow!("vk: {e}"))
}

/// Parse the public inputs embedded in a noir-rs proof blob ([u32 BE n][n * 32 bytes][proof]). Fails closed.
pub fn parse_public_inputs(proof: &[u8]) -> Result<RequestPublicInputs> {
    if proof.len() < 4 {
        bail!("proof too short");
    }
    let n = u32::from_be_bytes(proof[0..4].try_into()?) as usize;
    if n != NUM_PUBLIC_INPUTS {
        bail!("unexpected public input count {n}, expected {NUM_PUBLIC_INPUTS}");
    }
    if proof.len() < 4 + n * 32 {
        bail!("proof too short for {n} public inputs");
    }
    let f: Vec<&[u8]> = proof[4..4 + n * 32].chunks(32).collect();
    let byte_of = |x: &[u8]| -> Result<u8> {
        if x[..31].iter().any(|b| *b != 0) {
            bail!("public input byte field out of range");
        }
        Ok(x[31])
    };
    let hash_at = |i: usize| -> Result<String> { Ok(hex::encode(f[i..i + 32].iter().map(|x| byte_of(x)).collect::<Result<Vec<u8>>>()?)) };
    let u32_at = |x: &[u8]| -> Result<usize> {
        if x[..28].iter().any(|b| *b != 0) {
            bail!("length public input out of range");
        }
        Ok(u32::from_be_bytes(x[28..32].try_into()?) as usize)
    };
    Ok(RequestPublicInputs {
        tls_body_hash_hex: hash_at(0)?,
        tls_cred_hash_hex: hash_at(32)?,
        payer_commitment_hex: hash_at(64)?,
        body_len: u32_at(f[96])?,
        cred_len: u32_at(f[97])?,
    })
}

pub fn verify(proof: Vec<u8>, vk: Vec<u8>) -> Result<bool> {
    verify_ultra_honk(proof, vk).map_err(|e| anyhow!("verify_ultra_honk: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::tlsn_commitment;

    const BODY: &[u8] = br#"{"model":"lab-echo","prompt":"hello"}"#;
    const CRED: &[u8] = b"lab-dummy-not-a-secret";

    fn fixture() -> (RequestPublicInputs, [u8; 16], [u8; 16], [u8; 16]) {
        let (bb, salt, cb) = ([7u8; 16], [9u8; 16], [3u8; 16]);
        let public = RequestPublicInputs {
            tls_body_hash_hex: hex::encode(tlsn_commitment(BODY, &bb)),
            tls_cred_hash_hex: hex::encode(tlsn_commitment(CRED, &cb)),
            payer_commitment_hex: hex::encode(tlsn_commitment(BODY, &salt)),
            body_len: BODY.len(),
            cred_len: CRED.len(),
        };
        (public, bb, salt, cb)
    }

    /// One prove; then: verify ok, embedded public inputs round-trip, relabelled payer commitment -> false.
    #[test]
    fn request_proof_roundtrip_and_relabel_rejected() {
        let (public, bb, salt, cb) = fixture();
        let w = build_witness(&public, &PrivateInputs { body: BODY, body_blinder: &bb, payer_salt: &salt, cred: CRED, cred_blinder: &cb }).unwrap();
        let out = prove(w).unwrap();
        assert_eq!(parse_public_inputs(&out.proof).unwrap(), public);
        let vk = verifier_vk().unwrap();
        assert_eq!(vk, out.vk);
        assert!(verify(out.proof.clone(), vk.clone()).unwrap());
        // relabel: payer commitment field 64 (first byte of payer_commitment) flipped inside the proof blob
        let mut p = out.proof.clone();
        let off = 4 + 64 * 32 + 31;
        p[off] ^= 0x01;
        assert!(!verify(p, vk).unwrap());
    }

    #[test]
    fn witness_with_changed_body_is_unsatisfiable() {
        let (public, bb, salt, cb) = fixture();
        let other = br#"{"model":"lab-evil","prompt":"hello"}"#;
        let w = build_witness(&public, &PrivateInputs { body: other, body_blinder: &bb, payer_salt: &salt, cred: CRED, cred_blinder: &cb }).unwrap();
        let e = prove(w).err().expect("changed body must not prove").to_string();
        assert!(e.contains("Failed assertion") || e.contains("Cannot satisfy constraint"), "{e}");
    }

    #[test]
    fn parse_rejects_wrong_count_and_out_of_range_bytes() {
        assert!(parse_public_inputs(&[0, 0, 0, 5]).is_err());
        let mut blob = vec![0u8; 4 + NUM_PUBLIC_INPUTS * 32];
        blob[..4].copy_from_slice(&(NUM_PUBLIC_INPUTS as u32).to_be_bytes());
        assert!(parse_public_inputs(&blob).is_ok());
        blob[4] = 1; // high byte of a byte-valued field
        assert!(parse_public_inputs(&blob).is_err());
    }
}
