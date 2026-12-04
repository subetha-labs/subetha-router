//! Phase 5 inbound binding (phase5/INBOUND-BINDING.md): the final, header-bearing order must DERIVE from the Payer's
//! precommitted intent, and its payment header must be the one the Router released for that intent.
//! Checked by the trusted verifier BEFORE it accepts the TLS session, and again by verify / payer-decrypt.

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::crypto::sha256_hex;
use crate::types::{IntentBinding, Order};

pub const INTENT_VERSION: &str = "phase5-intent-v1";
pub const RELEASE_VERSION: &str = "phase5-release-v1";
pub const REJECT: &str = "intent_binding_reject:";

#[derive(Deserialize)]
struct IntentFile {
    version: String,
    order: Order,
}

#[derive(Deserialize, Serialize)]
struct ReleaseFile {
    version: String,
    intent_sha256: String,
    order_id: String,
    header_name: String,
    header_sha256: String,
    inbound: ReleaseInbound,
}

#[derive(Deserialize, Serialize)]
struct ReleaseInbound {
    tx: String,
}

fn reject(m: impl std::fmt::Display) -> anyhow::Error {
    anyhow::anyhow!("{REJECT} {m}")
}

/// Intent order (no payment header) parsed from the exact intent bytes.
pub fn intent_order(intent_bytes: &[u8]) -> Result<Order> {
    let i: IntentFile = serde_json::from_slice(intent_bytes).map_err(|e| reject(format!("intent is not a phase5 intent: {e}")))?;
    if i.version != INTENT_VERSION {
        return Err(reject(format!("intent version {:?}", i.version)));
    }
    if i.order.request.payment_header.is_some() {
        return Err(reject("intent order must not carry a payment header"));
    }
    Ok(i.order)
}

/// The final order == intent order + exactly the released header; returns the binding the verifier records.
pub fn check_intent_binding(intent_bytes: &[u8], order: &Order, release_bytes: &[u8]) -> Result<IntentBinding> {
    let base = intent_order(intent_bytes)?;
    let intent_sha256 = sha256_hex(intent_bytes);
    let ph = order.request.payment_header.as_ref().ok_or_else(|| reject("final order has no payment header"))?;
    // final order minus its header must be EXACTLY the precommitted intent order (target, body commitment and length,
    // payer key, profile/framing, order id, hole) - compared as canonical serde values
    let mut stripped = order.clone();
    stripped.request.payment_header = None;
    if serde_json::to_value(&stripped)? != serde_json::to_value(&base)? {
        return Err(reject("final order does not derive from the intent (target/body/key/profile/order id differ)"));
    }
    let r: ReleaseFile = serde_json::from_slice(release_bytes).map_err(|e| reject(format!("release is not a phase5 release: {e}")))?;
    if r.version != RELEASE_VERSION {
        return Err(reject(format!("release version {:?}", r.version)));
    }
    if r.intent_sha256 != intent_sha256 {
        return Err(reject("release was issued for another intent"));
    }
    if r.order_id != order.order_id {
        return Err(reject("release order id != final order id"));
    }
    let header_sha256 = sha256_hex(ph.value.as_bytes());
    if r.header_name != ph.name || r.header_sha256 != header_sha256 {
        return Err(reject("final order payment header is not the one released for this intent"));
    }
    if r.inbound.tx.is_empty() {
        bail!("{REJECT} release lacks the inbound transaction");
    }
    Ok(IntentBinding { intent_sha256, release_sha256: sha256_hex(release_bytes), header_sha256, inbound_tx: r.inbound.tx })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{PaymentHeader, Point, RequestSpec, Target};

    fn skeleton() -> Order {
        Order {
            order_id: "00".repeat(16) + &"ab".repeat(16),
            payer_pk: Point { x: "01".repeat(32), y: "02".repeat(32) },
            curve: "grumpkin".into(),
            target: Target { host: "test-server.io".into(), port: 443, path: "/select".into() },
            request: RequestSpec {
                framing: crate::request::FRAMING_CANONICAL.into(),
                method: "POST".into(),
                content_type: "application/json".into(),
                body_len: 40,
                body_commitment_hex: "cd".repeat(32),
                executor_header: crate::request::EXECUTOR_HEADER.into(),
                max_executor_value_len: 64,
                payment_header: None,
            },
        }
    }
    fn intent_bytes(o: &Order) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({"version": INTENT_VERSION, "order": o, "outbound": {"protocol": "x402"}, "inbound": {"amount": "10000"}})).unwrap()
    }
    const HV: &str = "eyJ4NDAyVmVyc2lvbiI6Mn0=";
    fn finalized(o: &Order) -> Order {
        let mut f = o.clone();
        f.request.payment_header = Some(PaymentHeader { name: "PAYMENT-SIGNATURE".into(), value: HV.into() });
        f
    }
    fn release(intent: &[u8], o: &Order) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({"version": RELEASE_VERSION, "intent_sha256": sha256_hex(intent), "order_id": o.order_id,
            "header_name": "PAYMENT-SIGNATURE", "header_sha256": sha256_hex(HV.as_bytes()), "inbound": {"tx": "0x01"}, "outbound": {"nonce": "0x02"}})).unwrap()
    }
    fn rej(r: Result<IntentBinding>) -> String {
        let e = r.unwrap_err().to_string();
        assert!(e.starts_with(REJECT), "{e}");
        e
    }

    #[test]
    fn final_order_derived_from_intent_with_released_header_is_bound() {
        let o = skeleton();
        let i = intent_bytes(&o);
        let r = release(&i, &o);
        let b = check_intent_binding(&i, &finalized(&o), &r).unwrap();
        assert_eq!(b.intent_sha256, sha256_hex(&i));
        assert_eq!(b.release_sha256, sha256_hex(&r));
        assert_eq!(b.header_sha256, sha256_hex(HV.as_bytes()));
        assert_eq!(b.inbound_tx, "0x01");
    }

    #[test]
    fn substituted_target_body_key_profile_or_order_id_rejected() {
        let o = skeleton();
        let i = intent_bytes(&o);
        let r = release(&i, &o);
        let muts: Vec<Box<dyn Fn(&mut Order)>> = vec![
            Box::new(|f| f.target.path = "/select2".into()),
            Box::new(|f| f.target.host = "evil.example".into()),
            Box::new(|f| f.request.body_commitment_hex = "ce".repeat(32)),
            Box::new(|f| f.request.body_len += 1),
            Box::new(|f| f.payer_pk.x = "03".repeat(32)),
            Box::new(|f| f.request.framing = crate::request::FRAMING.into()),
            Box::new(|f| f.order_id = "00".repeat(16) + &"ac".repeat(16)),
        ];
        for (k, m) in muts.iter().enumerate() {
            let mut f = finalized(&o);
            m(&mut f);
            let e = rej(check_intent_binding(&i, &f, &r));
            assert!(e.contains("intent") || e.contains("order"), "case {k}: {e}");
        }
    }

    #[test]
    fn header_must_be_the_released_one_and_release_must_name_this_intent() {
        let o = skeleton();
        let i = intent_bytes(&o);
        let r = release(&i, &o);
        // other header value / name, or none at all
        let mut f = finalized(&o);
        f.request.payment_header.as_mut().unwrap().value = format!("{HV}A");
        rej(check_intent_binding(&i, &f, &r));
        let mut f = finalized(&o);
        f.request.payment_header.as_mut().unwrap().name = "Authorization".into();
        rej(check_intent_binding(&i, &f, &r));
        rej(check_intent_binding(&i, &o, &r));
        // a release for another intent (or another order id), or a malformed / wrong-version release
        let other = intent_bytes(&RequestSpecTweak::body(&o));
        rej(check_intent_binding(&i, &finalized(&o), &release(&other, &o)));
        let mut rv: serde_json::Value = serde_json::from_slice(&r).unwrap();
        rv["order_id"] = serde_json::json!("00".repeat(32));
        rej(check_intent_binding(&i, &finalized(&o), &serde_json::to_vec(&rv).unwrap()));
        rv = serde_json::from_slice(&r).unwrap();
        rv["version"] = serde_json::json!("phase5-release-v0");
        rej(check_intent_binding(&i, &finalized(&o), &serde_json::to_vec(&rv).unwrap()));
        rej(check_intent_binding(&i, &finalized(&o), b"{}"));
        // the intent bytes themselves: one byte changed, wrong version, header already inside the intent
        let mut i2 = i.clone();
        let pos = i2.len() - 3;
        i2[pos] = b' ';
        rej(check_intent_binding(&i2, &finalized(&o), &r));
        let bad = serde_json::to_vec(&serde_json::json!({"version": "phase5-intent-v0", "order": o})).unwrap();
        rej(check_intent_binding(&bad, &finalized(&o), &release(&bad, &o)));
        let pre = intent_bytes(&finalized(&o));
        rej(check_intent_binding(&pre, &finalized(&o), &release(&pre, &o)));
    }

    struct RequestSpecTweak;
    impl RequestSpecTweak {
        fn body(o: &Order) -> Order {
            let mut x = o.clone();
            x.request.body_commitment_hex = "ef".repeat(32);
            x
        }
    }
}
