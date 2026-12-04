//! Witness construction, proving, public-input parsing and verification for the
//! `delivery` Noir circuit (spike/noir), via noir-rs + Barretenberg UltraHonk.

use std::time::Instant;

use anyhow::{Result, anyhow, bail};
use noir::{
    barretenberg::{
        prove::prove_ultra_honk, srs::setup_srs_from_bytecode,
        verify::{get_ultra_honk_verification_key, verify_ultra_honk},
    },
    witness::from_vec_str_to_witness_map,
};
use serde_json::Value;

use crate::crypto::{fq_from_bytes, fq_hex, sha256_hex};
use crate::types::{BLINDER_LEN, CT_LEN, MAX_PAYLOAD, NUM_PUBLIC_INPUTS, Point, PublicInputs};

/// Compiled circuit artifact, produced by `nargo compile` (nargo 1.0.0-beta.19) in spike/noir.
pub const CIRCUIT_JSON: &str = include_str!("../../noir/target/delivery.json");

pub fn circuit_bytecode() -> Result<String> {
    let json: Value = serde_json::from_str(CIRCUIT_JSON)?;
    let bc = json["bytecode"]
        .as_str()
        .ok_or_else(|| anyhow!("bytecode field missing in delivery.json"))?;
    Ok(bc.to_string())
}

pub fn circuit_sha256() -> String {
    sha256_hex(CIRCUIT_JSON.as_bytes())
}

/// Private witness part (prover only).
pub struct PrivateInputs<'a> {
    pub payload: &'a [u8],
    pub blinder: &'a [u8],
    pub eph_sk_hex: &'a str,
}

/// Flatten inputs in ABI order:
/// committed_hash[32], payer_pk_x, payer_pk_y, order_id, eph_pk_x, eph_pk_y, iv[16],
/// payload_len, ciphertext[720], payload[704], blinder[16], eph_sk
pub fn build_witness(public: &PublicInputs, private: &PrivateInputs) -> Result<Vec<String>> {
    let mut w: Vec<String> = Vec::with_capacity(1495);
    let ch = hex::decode(&public.committed_hash_hex)?;
    if ch.len() != 32 {
        bail!("committed_hash must be 32 bytes");
    }
    w.extend(ch.iter().map(|b| b.to_string()));
    w.push(format!("0x{}", public.payer_pk.x));
    w.push(format!("0x{}", public.payer_pk.y));
    w.push(format!("0x{}", public.order_id));
    w.push(format!("0x{}", public.eph_pk.x));
    w.push(format!("0x{}", public.eph_pk.y));
    let iv = hex::decode(&public.iv_hex)?;
    if iv.len() != 16 {
        bail!("iv must be 16 bytes");
    }
    w.extend(iv.iter().map(|b| b.to_string()));
    w.push(public.payload_len.to_string());
    let ct = hex::decode(&public.ciphertext_hex)?;
    if ct.len() != CT_LEN {
        bail!("ciphertext must be {CT_LEN} bytes");
    }
    w.extend(ct.iter().map(|b| b.to_string()));
    // private
    if private.payload.len() > MAX_PAYLOAD {
        bail!("payload too long");
    }
    let mut padded = vec![0u8; MAX_PAYLOAD];
    padded[..private.payload.len()].copy_from_slice(private.payload);
    w.extend(padded.iter().map(|b| b.to_string()));
    if private.blinder.len() != BLINDER_LEN {
        bail!("blinder must be 16 bytes");
    }
    w.extend(private.blinder.iter().map(|b| b.to_string()));
    w.push(format!("0x{}", private.eph_sk_hex));
    Ok(w)
}

pub struct ProveOutput {
    pub proof: Vec<u8>,
    pub vk: Vec<u8>,
    pub srs_setup_ms: u128,
    pub srs_points: u32,
    pub vk_ms: u128,
    pub prove_ms: u128,
}

/// SRS source: `DELIVERY_SRS_DAT=<path to bn254_g1.dat>` uses a local Aztec CRS file
/// (first N*64 bytes of https://crs.aztec.network/g1.dat); unset => noir-rs downloads it.
fn srs_path() -> Option<String> {
    std::env::var("DELIVERY_SRS_DAT").ok().filter(|s| !s.is_empty())
}

fn setup_srs(bytecode: &str) -> Result<u32> {
    let p = srs_path();
    setup_srs_from_bytecode(bytecode, p.as_deref(), false).map_err(|e| anyhow!("srs setup: {e}"))
}

pub fn prove(witness: Vec<String>) -> Result<ProveOutput> {
    let bytecode = circuit_bytecode()?;
    let refs: Vec<&str> = witness.iter().map(String::as_str).collect();
    let wm = from_vec_str_to_witness_map(refs).map_err(|e| anyhow!("witness map: {e}"))?;

    let t = Instant::now();
    let srs_points = setup_srs(&bytecode)?;
    let srs_setup_ms = t.elapsed().as_millis();

    let t = Instant::now();
    let vk = get_ultra_honk_verification_key(&bytecode, false).map_err(|e| anyhow!("vk: {e}"))?;
    let vk_ms = t.elapsed().as_millis();

    let t = Instant::now();
    let proof = prove_ultra_honk(&bytecode, wm, vk.clone(), false)
        .map_err(|e| anyhow!("prove_ultra_honk: {e}"))?;
    let prove_ms = t.elapsed().as_millis();
    Ok(ProveOutput { proof, vk, srs_setup_ms, srs_points, vk_ms, prove_ms })
}

/// Verifier-side VK derivation from the embedded circuit (never trusts a prover-supplied VK).
pub fn verifier_vk() -> Result<Vec<u8>> {
    let bytecode = circuit_bytecode()?;
    setup_srs(&bytecode)?;
    get_ultra_honk_verification_key(&bytecode, false).map_err(|e| anyhow!("vk: {e}"))
}

/// Parse the public inputs embedded in a noir-rs proof blob into structured form.
/// Fails closed on any length/encoding anomaly.
pub fn parse_public_inputs(proof: &[u8]) -> Result<PublicInputs> {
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
    let fields: Vec<&[u8]> = proof[4..4 + n * 32].chunks(32).collect();
    let byte_of = |f: &[u8]| -> Result<u8> {
        if f[..31].iter().any(|b| *b != 0) {
            bail!("public input byte field out of range");
        }
        Ok(f[31])
    };
    let mut i = 0;
    let mut committed_hash = Vec::with_capacity(32);
    for _ in 0..32 {
        committed_hash.push(byte_of(fields[i])?);
        i += 1;
    }
    let payer_pk_x = fq_from_bytes(fields[i])?;
    i += 1;
    let payer_pk_y = fq_from_bytes(fields[i])?;
    i += 1;
    let order_id = fq_from_bytes(fields[i])?;
    i += 1;
    let eph_pk_x = fq_from_bytes(fields[i])?;
    i += 1;
    let eph_pk_y = fq_from_bytes(fields[i])?;
    i += 1;
    let mut iv = Vec::with_capacity(16);
    for _ in 0..16 {
        iv.push(byte_of(fields[i])?);
        i += 1;
    }
    let lenf = fields[i];
    i += 1;
    if lenf[..28].iter().any(|b| *b != 0) {
        bail!("payload_len out of range");
    }
    let payload_len = u32::from_be_bytes(lenf[28..32].try_into()?) as usize;
    let mut ct = Vec::with_capacity(CT_LEN);
    for _ in 0..CT_LEN {
        ct.push(byte_of(fields[i])?);
        i += 1;
    }
    debug_assert_eq!(i, NUM_PUBLIC_INPUTS);
    Ok(PublicInputs {
        committed_hash_hex: hex::encode(committed_hash),
        payer_pk: Point { x: fq_hex(&payer_pk_x), y: fq_hex(&payer_pk_y) },
        order_id: fq_hex(&order_id),
        eph_pk: Point { x: fq_hex(&eph_pk_x), y: fq_hex(&eph_pk_y) },
        iv_hex: hex::encode(iv),
        payload_len,
        ciphertext_hex: hex::encode(ct),
    })
}

pub fn verify(proof: Vec<u8>, vk: Vec<u8>) -> Result<bool> {
    verify_ultra_honk(proof, vk).map_err(|e| anyhow!("verify_ultra_honk: {e}"))
}
