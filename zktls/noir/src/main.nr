// zkTLS authenticated response -> payer-decryptable ciphertext (bounded spike).
//
// Statement proven (all arithmetic over BN254 scalar field, embedded curve = Grumpkin):
//
//   1. committed_hash == SHA256(payload[0..payload_len] || blinder)
//      This is exactly the TLSNotary `TranscriptCommitmentKind::Hash { SHA256 }`
//      plaintext commitment (`hash_prefixed(msg, blinder)`, blinder = 16 random bytes),
//      which the MPC-TLS verifier obtains for a received-transcript byte range.
//   2. payer_pk is a valid, non-infinity point on Grumpkin (y^2 = x^3 - 17).
//   3. eph_pk == eph_sk * G                                   (ephemeral ECDH key)
//   4. shared == eph_sk * payer_pk                            (ECDH, Grumpkin)
//   5. key    == SHA256(shared.x || eph_pk.x || payer_pk.x || order_id)[0..16]   (KDF)
//   6. ciphertext == AES-128-CBC-PKCS7(key, iv, payload[0..MAX_PAYLOAD])
//      (ACIR `aes128_encrypt` black box, constrained by Barretenberg)
//   7. payload[i] == 0 for i >= payload_len (so the encrypted tail is fixed, not free witness)
//
// This is an ECIES-style construction (ECDH + hash KDF + block cipher) built only from
// Noir stdlib black boxes and the pinned noir-lang/sha256 library. It is NOT a
// production KEM/DEM (no MAC over the ciphertext; integrity comes from the ZK proof
// itself binding `ciphertext` as a public input). See README "Security notes".
//
// Public inputs (declared first, in this order => public-input order in the proof):
//   committed_hash[32], payer_pk_x, payer_pk_y, order_id, eph_pk_x, eph_pk_y,
//   iv[16], payload_len, ciphertext[CT_LEN]
// Private inputs: payload[MAX_PAYLOAD], blinder[16], eph_sk

use std::embedded_curve_ops::{
    EmbeddedCurvePoint, EmbeddedCurveScalar, fixed_base_scalar_mul, multi_scalar_mul,
};

pub global MAX_PAYLOAD: u32 = 704;
// AES-128-CBC with PKCS#7: output len = N + 16 - N % 16. MAX_PAYLOAD % 16 == 0 => +16.
pub global CT_LEN: u32 = 720;
// payload (<= MAX_PAYLOAD) || blinder (16)
pub global PREIMAGE_LEN: u32 = 720;
pub global BLINDER_LEN: u32 = 16;

fn main(
    // ---- public ----
    committed_hash: pub [u8; 32],
    payer_pk_x: pub Field,
    payer_pk_y: pub Field,
    order_id: pub Field,
    eph_pk_x: pub Field,
    eph_pk_y: pub Field,
    iv: pub [u8; 16],
    payload_len: pub u32,
    ciphertext: pub [u8; CT_LEN],
    // ---- private ----
    payload: [u8; MAX_PAYLOAD],
    blinder: [u8; BLINDER_LEN],
    eph_sk: Field,
) {
    assert(payload_len > 0, "payload_len must be > 0");
    assert(payload_len <= MAX_PAYLOAD, "payload_len exceeds MAX_PAYLOAD");

    // (7) tail must be zero
    for i in 0..MAX_PAYLOAD {
        if i >= payload_len {
            assert(payload[i] == 0, "payload tail must be zero");
        }
    }

    // (1) TLSN plaintext hash commitment: SHA256(payload[0..len] || blinder)
    let mut preimage: [u8; PREIMAGE_LEN] = [0; PREIMAGE_LEN];
    for i in 0..PREIMAGE_LEN {
        let mut v: u8 = 0;
        if i < MAX_PAYLOAD {
            v = payload[i];
        }
        for j in 0..BLINDER_LEN {
            if i == payload_len + j {
                v = blinder[j];
            }
        }
        preimage[i] = v;
    }
    let h = sha256::sha256_var(preimage, payload_len + BLINDER_LEN);
    assert(h == committed_hash, "committed_hash mismatch");

    // (2) payer public key validation (Grumpkin: y^2 = x^3 - 17, prime order => on-curve suffices)
    assert_on_grumpkin(payer_pk_x, payer_pk_y);
    let payer_pk = EmbeddedCurvePoint { x: payer_pk_x, y: payer_pk_y, is_infinite: false };

    // (3) ephemeral key
    assert(eph_sk != 0, "eph_sk must be nonzero");
    let r = EmbeddedCurveScalar::from_field(eph_sk);
    let eph_pk = fixed_base_scalar_mul(r);
    assert(!eph_pk.is_infinite, "eph_pk at infinity");
    assert(eph_pk.x == eph_pk_x, "eph_pk_x mismatch");
    assert(eph_pk.y == eph_pk_y, "eph_pk_y mismatch");

    // (4) ECDH shared point
    let shared = multi_scalar_mul([payer_pk], [r]);
    assert(!shared.is_infinite, "shared point at infinity");

    // (5) KDF
    let key = derive_key(shared.x, eph_pk.x, payer_pk_x, order_id);

    // (6) AES-128-CBC-PKCS7
    let ct = std::aes128::aes128_encrypt(payload, iv, key);
    assert(ct == ciphertext, "ciphertext mismatch");
}

fn assert_on_grumpkin(x: Field, y: Field) {
    let lhs = y * y;
    let rhs = x * x * x - 17;
    assert(lhs == rhs, "payer_pk not on Grumpkin");
}

fn derive_key(shared_x: Field, eph_x: Field, payer_x: Field, order_id: Field) -> [u8; 16] {
    let a: [u8; 32] = shared_x.to_be_bytes();
    let b: [u8; 32] = eph_x.to_be_bytes();
    let c: [u8; 32] = payer_x.to_be_bytes();
    let d: [u8; 32] = order_id.to_be_bytes();
    let mut input: [u8; 128] = [0; 128];
    for i in 0..32 {
        input[i] = a[i];
        input[32 + i] = b[i];
        input[64 + i] = c[i];
        input[96 + i] = d[i];
    }
    let k = sha256::sha256_var(input, 128 as u32);
    let mut key: [u8; 16] = [0; 16];
    for i in 0..16 {
        key[i] = k[i];
    }
    key
}
