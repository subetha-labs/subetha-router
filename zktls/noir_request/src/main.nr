// Phase 3: private POST request binding (bounded lab circuit).
//
// Statement proven (public: tls_body_hash, tls_cred_hash, payer_commitment, body_len, cred_len):
//
//   1. tls_body_hash    == SHA256(body[0..body_len] || body_blinder)
//      = the TLSNotary SENT-direction `Hash{SHA256}` commitment over the hidden request body range
//      (`hash_plaintext`: H(msg || blinder), blinder = 16 bytes chosen in the MPC VM).
//   2. payer_commitment == SHA256(body[0..body_len] || payer_salt)
//      = the payer's randomized commitment to the approved body, published in the order BEFORE execution.
//   3. tls_cred_hash    == SHA256(cred[0..cred_len] || cred_blinder)
//      = the TLSN sent commitment over the executor-owned credential header value (permitted addition).
//   4. every cred byte is VCHAR (0x21..=0x7e): the hidden hole cannot contain CR/LF/SP/CTL, so it cannot add a
//      header line, a request line or a second request; it can only be the value of the one permitted header.
//   5. 1 <= body_len <= MAX_BODY, 1 <= cred_len <= MAX_CRED, padding tails are zero (no free witness).
//
// Request framing outside the two hidden ranges (method, path, host, headers, Content-Length, CRLFCRLF) is
// revealed to the verifier and checked byte-for-byte against the order outside the circuit.
// Not audited. Same pinned noir-lang/sha256 v0.3.0 as the delivery circuit.
mod tests;

pub global MAX_BODY: u32 = 512;
pub global MAX_CRED: u32 = 64;
pub global BLINDER_LEN: u32 = 16;
global BODY_PRE: u32 = 528; // MAX_BODY + BLINDER_LEN
global CRED_PRE: u32 = 80; // MAX_CRED + BLINDER_LEN

fn main(
    // ---- public ----
    tls_body_hash: pub [u8; 32],
    tls_cred_hash: pub [u8; 32],
    payer_commitment: pub [u8; 32],
    body_len: pub u32,
    cred_len: pub u32,
    // ---- private ----
    body: [u8; MAX_BODY],
    body_blinder: [u8; BLINDER_LEN],
    payer_salt: [u8; BLINDER_LEN],
    cred: [u8; MAX_CRED],
    cred_blinder: [u8; BLINDER_LEN],
) {
    assert((body_len > 0) & (body_len <= MAX_BODY), "body_len out of range");
    assert((cred_len > 0) & (cred_len <= MAX_CRED), "cred_len out of range");

    for i in 0..MAX_BODY {
        if i >= body_len {
            assert(body[i] == 0, "body tail must be zero");
        }
    }
    for i in 0..MAX_CRED {
        if i < cred_len {
            assert((cred[i] >= 0x21) & (cred[i] <= 0x7e), "credential byte not VCHAR");
        } else {
            assert(cred[i] == 0, "credential tail must be zero");
        }
    }

    let h_tls = sha256::sha256_var(append::<MAX_BODY, BODY_PRE>(body, body_len, body_blinder), body_len + BLINDER_LEN);
    assert(h_tls == tls_body_hash, "tls body commitment mismatch");

    let h_payer = sha256::sha256_var(append::<MAX_BODY, BODY_PRE>(body, body_len, payer_salt), body_len + BLINDER_LEN);
    assert(h_payer == payer_commitment, "payer commitment mismatch");

    let h_cred = sha256::sha256_var(append::<MAX_CRED, CRED_PRE>(cred, cred_len, cred_blinder), cred_len + BLINDER_LEN);
    assert(h_cred == tls_cred_hash, "tls credential commitment mismatch");
}

/// data[0..len] || suffix (16 bytes), zero-padded to M = N + 16. Same construction as the delivery circuit.
fn append<let N: u32, let M: u32>(data: [u8; N], len: u32, suffix: [u8; BLINDER_LEN]) -> [u8; M] {
    let mut out: [u8; M] = [0; M];
    for i in 0..M {
        let mut v: u8 = 0;
        if i < N {
            v = data[i];
        }
        for j in 0..BLINDER_LEN {
            if i == len + j {
                v = suffix[j];
            }
        }
        out[i] = v;
    }
    out
}
