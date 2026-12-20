//! The private worker pipe is the only ingress. HTTP, pairing and both
//! WebSocket transports share a single replay window for each certificate.
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::{digest, signature};
use serde::Deserialize;
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashMap, HashSet},
    time::{SystemTime, UNIX_EPOCH},
};
use x509_parser::{parse_x509_certificate, pem::parse_x509_pem};

const SKEW_MS: u64 = 120_000;
const MAX_LIVE_PROOFS: usize = 65536;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Request {
    pub(super) proof_id: u64,
    certificate: String,
    method: String,
    target: String,
    time: String,
    nonce: String,
    signature: String,
}

struct Key {
    verifier: signature::UnparsedPublicKey<Vec<u8>>,
    fingerprint: [u8; 32],
    from: i64,
    to: i64,
}
impl Key {
    fn parse(encoded: &str) -> Option<Self> {
        if encoded.len() > 12000 {
            return None;
        }
        let mut der = STANDARD.decode(encoded).ok()?;
        if der.starts_with(b"-----BEGIN CERTIFICATE-----") {
            let (rest, pem) = parse_x509_pem(&der).ok()?;
            if pem.label != "CERTIFICATE" || !rest.iter().all(u8::is_ascii_whitespace) {
                return None;
            }
            der = pem.contents;
        }
        let (rest, cert) = parse_x509_certificate(&der).ok()?;
        if !rest.is_empty() {
            return None;
        }
        let key = cert.public_key();
        let algorithm: &'static dyn signature::VerificationAlgorithm =
            match key.algorithm.algorithm.to_id_string().as_str() {
                "1.2.840.113549.1.1.1" => &signature::RSA_PKCS1_2048_8192_SHA256,
                "1.2.840.10045.2.1" => match key
                    .algorithm
                    .parameters
                    .as_ref()?
                    .as_oid()
                    .ok()?
                    .to_id_string()
                    .as_str()
                {
                    "1.2.840.10045.3.1.7" => &signature::ECDSA_P256_SHA256_ASN1,
                    "1.3.132.0.34" => &signature::ECDSA_P384_SHA256_ASN1,
                    _ => return None,
                },
                _ => return None,
            };
        Some(Self {
            verifier: signature::UnparsedPublicKey::new(
                algorithm,
                key.subject_public_key.data.to_vec(),
            ),
            fingerprint: digest::digest(&digest::SHA256, &der)
                .as_ref()
                .try_into()
                .ok()?,
            from: cert.validity().not_before.timestamp().checked_mul(1000)?,
            to: cert.validity().not_after.timestamp().checked_mul(1000)?,
        })
    }
}

#[derive(Default)]
pub(super) struct Verifier {
    keys: HashMap<String, Key>,
    seen: HashSet<[u8; 32]>,
    expires: BinaryHeap<Reverse<(u64, [u8; 32])>>,
}
impl Verifier {
    pub(super) fn verify(&mut self, req: Request) -> Option<()> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_millis() as u64;
        let time = req.time.parse::<u64>().ok()?;
        if time.abs_diff(now) > SKEW_MS
            || !(12..=80).contains(&req.nonce.len())
            || !req
                .nonce
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
            || req.signature.len() > 1500
            || req.target.contains(['\r', '\n'])
            || req.method.contains(['\r', '\n'])
        {
            return None;
        }
        let signature = STANDARD.decode(&req.signature).ok()?;
        if !self.keys.contains_key(&req.certificate) {
            let key = Key::parse(&req.certificate)?;
            if self.keys.len() >= 64 {
                if let Some(old) = self.keys.keys().next().cloned() {
                    self.keys.remove(&old);
                }
            }
            self.keys.insert(req.certificate.clone(), key);
        }
        let key = self.keys.get(&req.certificate)?;
        if !(key.from..=key.to).contains(&(now as i64)) {
            return None;
        }
        let mut h = digest::Context::new(&digest::SHA256);
        h.update(&key.fingerprint);
        h.update(req.nonce.as_bytes());
        let id: [u8; 32] = h.finish().as_ref().try_into().ok()?;
        while let Some(&Reverse((until, old))) = self.expires.peek() {
            if until >= now {
                break;
            }
            self.expires.pop();
            self.seen.remove(&old);
        }
        if self.seen.len() >= MAX_LIVE_PROOFS || self.seen.contains(&id) {
            return None;
        }
        let message = format!(
            "{}\n{}\n{}\n{}",
            req.method.to_ascii_uppercase(),
            req.target,
            time,
            req.nonce
        );
        key.verifier.verify(message.as_bytes(), &signature).ok()?;
        // The signed timestamp may be ahead of us. No live nonce is ever
        // evicted to accommodate new traffic, including at the skew boundary.
        self.seen.insert(id);
        self.expires.push(Reverse((time + SKEW_MS, id)));
        Some(())
    }
}
