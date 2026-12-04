//! Out-of-circuit cryptography (independent implementations, used by prover/payer/oracle):
//! Grumpkin ECDH via arkworks, SHA-256 KDF via RustCrypto sha2, AES-128-CBC-PKCS7 via RustCrypto.

use anyhow::{Result, anyhow, bail};
use ark_ec::{AffineRepr, CurveGroup, PrimeGroup};
use ark_ff::{BigInteger, PrimeField, Zero};
use ark_grumpkin::{Affine as GAffine, Fq as GFq, Fr as GFr, Projective as GProjective};
use sha2::{Digest, Sha256};

use crate::types::{CT_LEN, MAX_PAYLOAD, Point};

// Grumpkin base field GFq == BN254 scalar field (Noir `Field`).
// Grumpkin scalar field GFr == BN254 base field.

pub fn fq_to_bytes(x: &GFq) -> [u8; 32] {
    let v = x.into_bigint().to_bytes_be();
    let mut out = [0u8; 32];
    out[32 - v.len()..].copy_from_slice(&v);
    out
}

/// Parse a canonical (< r) 32-byte BE field element. Non-canonical input is rejected.
pub fn fq_from_bytes(b: &[u8]) -> Result<GFq> {
    if b.len() != 32 {
        bail!("field element must be 32 bytes, got {}", b.len());
    }
    let x = GFq::from_be_bytes_mod_order(b);
    if fq_to_bytes(&x) != b {
        bail!("non-canonical field element (>= r)");
    }
    Ok(x)
}

pub fn fq_hex(x: &GFq) -> String {
    hex::encode(fq_to_bytes(x))
}

pub fn fq_from_hex(s: &str) -> Result<GFq> {
    fq_from_bytes(&hex::decode(s)?)
}

/// Interpret a BN254-Fr value (as integer) as a Grumpkin scalar. Since r < q this is injective.
pub fn scalar_from_fq(x: &GFq) -> GFr {
    GFr::from_be_bytes_mod_order(&fq_to_bytes(x))
}

pub fn point_to_json(p: &GAffine) -> Result<Point> {
    let (x, y) = p.xy().ok_or_else(|| anyhow!("point at infinity"))?;
    Ok(Point { x: fq_hex(&x), y: fq_hex(&y) })
}

/// Parse and validate a Grumpkin public key: canonical coords, on curve, not infinity.
/// (Grumpkin has prime order, so on-curve + non-infinity implies correct subgroup.)
pub fn point_from_json(p: &Point) -> Result<GAffine> {
    let x = fq_from_hex(&p.x)?;
    let y = fq_from_hex(&p.y)?;
    let a = GAffine::new_unchecked(x, y);
    if !a.is_on_curve() {
        bail!("public key not on Grumpkin curve");
    }
    if !a.is_in_correct_subgroup_assuming_on_curve() {
        bail!("public key not in prime-order subgroup");
    }
    if a.is_zero() {
        bail!("public key is point at infinity");
    }
    Ok(a)
}

pub fn generator() -> GAffine {
    GProjective::generator().into_affine()
}

pub fn keygen<R: rand::RngCore + rand::CryptoRng>(rng: &mut R) -> (GFq, GAffine) {
    loop {
        let mut b = [0u8; 32];
        rng.fill_bytes(&mut b);
        // uniform-ish in Fr via mod-order reduction (fine for a spike)
        let sk = GFq::from_be_bytes_mod_order(&b);
        if sk.is_zero() {
            continue;
        }
        let pk = (generator() * scalar_from_fq(&sk)).into_affine();
        return (sk, pk);
    }
}

pub fn ecdh(sk: &GFq, other_pk: &GAffine) -> Result<GAffine> {
    let s = (*other_pk * scalar_from_fq(sk)).into_affine();
    if s.is_zero() {
        bail!("ECDH result is point at infinity");
    }
    Ok(s)
}

/// key = SHA256(shared.x || eph_pk.x || payer_pk.x || order_id)[0..16]  (matches circuit)
pub fn derive_key(shared_x: &GFq, eph_x: &GFq, payer_x: &GFq, order_id: &GFq) -> [u8; 16] {
    let mut h = Sha256::new();
    h.update(fq_to_bytes(shared_x));
    h.update(fq_to_bytes(eph_x));
    h.update(fq_to_bytes(payer_x));
    h.update(fq_to_bytes(order_id));
    let d = h.finalize();
    let mut k = [0u8; 16];
    k.copy_from_slice(&d[..16]);
    k
}

/// AES-128-CBC-PKCS7 over the full MAX_PAYLOAD buffer (payload zero-padded to MAX_PAYLOAD).
pub fn aes_cbc_encrypt_padded(key: &[u8; 16], iv: &[u8; 16], payload: &[u8]) -> Result<Vec<u8>> {
    use aes::cipher::{BlockEncryptMut, KeyIvInit, block_padding::Pkcs7};
    if payload.is_empty() || payload.len() > MAX_PAYLOAD {
        bail!("payload length {} out of range (1..={MAX_PAYLOAD})", payload.len());
    }
    let mut buf = vec![0u8; MAX_PAYLOAD];
    buf[..payload.len()].copy_from_slice(payload);
    let enc = cbc::Encryptor::<aes::Aes128>::new(key.into(), iv.into());
    let ct = enc.encrypt_padded_vec_mut::<Pkcs7>(&buf);
    if ct.len() != CT_LEN {
        bail!("unexpected ciphertext length {}", ct.len());
    }
    Ok(ct)
}

pub fn aes_cbc_decrypt_padded(key: &[u8; 16], iv: &[u8; 16], ct: &[u8]) -> Result<Vec<u8>> {
    use aes::cipher::{BlockDecryptMut, KeyIvInit, block_padding::Pkcs7};
    if ct.len() != CT_LEN {
        bail!("ciphertext must be {CT_LEN} bytes, got {}", ct.len());
    }
    let dec = cbc::Decryptor::<aes::Aes128>::new(key.into(), iv.into());
    let pt = dec
        .decrypt_padded_vec_mut::<Pkcs7>(ct)
        .map_err(|e| anyhow!("PKCS7 unpad failed: {e}"))?;
    if pt.len() != MAX_PAYLOAD {
        bail!("unexpected plaintext length {}", pt.len());
    }
    Ok(pt)
}

/// TLSN SHA-256 plaintext hash commitment: SHA256(msg || blinder).
pub fn tlsn_commitment(msg: &[u8], blinder: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(msg);
    h.update(blinder);
    h.finalize().into()
}

pub fn sha256_hex(b: &[u8]) -> String {
    hex::encode(Sha256::digest(b))
}
