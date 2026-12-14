//! Bearer token checks for MCP requests that arrive through the Cloud proxy:
//! protected resource metadata, a remote JWKS cached like jose's
//! `createRemoteJWKSet`, and `jwtVerify` with issuer and audience checks.
//! EdDSA (Ed25519), ES256, ES384 and ML-DSA-65 signatures are supported.

use std::time::{Duration, Instant};

use aws_lc_rs::signature::{
    ECDSA_P384_SHA384_FIXED, ML_DSA_65, ML_DSA_65_SIGNING, UnparsedPublicKey,
};
use axum::http::HeaderMap;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Map, Value};

use super::http;

const JWKS_TIMEOUT: Duration = Duration::from_secs(5);
const JWKS_COOLDOWN: Duration = Duration::from_secs(30);
const JWKS_MAX_AGE: Duration = Duration::from_secs(600);

pub struct ProtectedResource {
    pub issuer: String,
    pub resource: String,
}

pub async fn load_protected_resource(
    metadata_url: &str,
    expected_resource: &str,
) -> Result<ProtectedResource, String> {
    let response = http::client()
        .get(metadata_url)
        .header("accept", "application/json")
        .send()
        .await
        .map_err(http::fetch_failed)?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "Protected resource metadata request failed ({})",
            status.as_u16()
        ));
    }
    let bytes = response.bytes().await.map_err(http::fetch_failed)?;
    let invalid = || "Protected resource metadata is invalid".to_string();
    let value: Value = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    let resource = value
        .get("resource")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let issuer = value
        .get("authorization_servers")
        .and_then(Value::as_array)
        .and_then(|servers| servers.first())
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    if resource != expected_resource {
        return Err("Protected resource metadata does not match enrollment".into());
    }
    Ok(ProtectedResource {
        issuer: issuer.into(),
        resource: resource.into(),
    })
}

#[derive(Default)]
struct JwksCache {
    keys: Vec<Map<String, Value>>,
    fetched_at: Option<Instant>,
}

pub struct Authenticator {
    issuer: String,
    audience: String,
    jwks_url: String,
    challenge: String,
    cache: tokio::sync::Mutex<JwksCache>,
}

struct Token<'a> {
    header: Map<String, Value>,
    payload: Map<String, Value>,
    input: &'a str,
    signature: Vec<u8>,
}

fn decode_part(part: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(part).ok()
}

fn parse_token(token: &str) -> Option<Token<'_>> {
    let mut parts = token.split('.');
    let (header, payload, signature) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let header: Map<String, Value> = serde_json::from_slice(&decode_part(header)?).ok()?;
    let payload: Map<String, Value> = serde_json::from_slice(&decode_part(payload)?).ok()?;
    let input = &token[..token.rfind('.')?];
    Some(Token {
        header,
        payload,
        input,
        signature: decode_part(signature)?,
    })
}

fn verify_signature(alg: &str, jwk: &Map<String, Value>, input: &[u8], signature: &[u8]) -> bool {
    let field = |name: &str| {
        jwk.get(name)
            .and_then(Value::as_str)
            .and_then(|value| URL_SAFE_NO_PAD.decode(value).ok())
    };
    match alg {
        "EdDSA" | "Ed25519" => {
            use ed25519_dalek::Verifier;
            let (Some(x), Ok(signature)) =
                (field("x"), ed25519_dalek::Signature::from_slice(signature))
            else {
                return false;
            };
            let Ok(x) = <[u8; 32]>::try_from(x.as_slice()) else {
                return false;
            };
            ed25519_dalek::VerifyingKey::from_bytes(&x)
                .is_ok_and(|key| key.verify(input, &signature).is_ok())
        }
        "ES256" => {
            use p256::ecdsa::signature::Verifier;
            let (Some(x), Some(y)) = (field("x"), field("y")) else {
                return false;
            };
            if x.len() != 32 || y.len() != 32 {
                return false;
            }
            let mut point = vec![4u8];
            point.extend_from_slice(&x);
            point.extend_from_slice(&y);
            let (Ok(key), Ok(signature)) = (
                p256::ecdsa::VerifyingKey::from_sec1_bytes(&point),
                p256::ecdsa::Signature::from_slice(signature),
            ) else {
                return false;
            };
            key.verify(input, &signature).is_ok()
        }
        "ES384" => {
            let (Some(x), Some(y)) = (field("x"), field("y")) else {
                return false;
            };
            if x.len() != 48 || y.len() != 48 {
                return false;
            }
            let mut point = vec![4u8];
            point.extend_from_slice(&x);
            point.extend_from_slice(&y);
            UnparsedPublicKey::new(&ECDSA_P384_SHA384_FIXED, point)
                .verify(input, signature)
                .is_ok()
        }
        // AKP keys carry the raw FIPS 204 public key; aws-lc-rs would also
        // accept an SPKI encoding, which the JOSE AKP format does not allow.
        "ML-DSA-65" => field("pub")
            .filter(|key| key.len() == ML_DSA_65_SIGNING.public_key_len())
            .is_some_and(|key| {
                UnparsedPublicKey::new(&ML_DSA_65, key)
                    .verify(input, signature)
                    .is_ok()
            }),
        _ => false,
    }
}

/// jose's JWKS key selection for a JWS header.
fn candidate(jwk: &Map<String, Value>, alg: &str, kid: Option<&str>) -> bool {
    let text = |name: &str| jwk.get(name).and_then(Value::as_str);
    let family = match alg {
        "EdDSA" => text("kty") == Some("OKP") && text("crv") == Some("Ed25519"),
        "Ed25519" => text("kty") == Some("OKP") && text("crv") == Some("Ed25519"),
        "ES256" => text("kty") == Some("EC") && text("crv") == Some("P-256"),
        "ES384" => text("kty") == Some("EC") && text("crv") == Some("P-384"),
        // AKP keys must name their algorithm.
        "ML-DSA-65" => text("kty") == Some("AKP") && text("alg") == Some(alg),
        _ => false,
    };
    family
        && kid.is_none_or(|kid| text("kid") == Some(kid))
        && text("alg").is_none_or(|key_alg| key_alg == alg)
        && text("use").is_none_or(|key_use| key_use == "sig")
        && jwk.get("key_ops").is_none_or(|ops| {
            ops.as_array()
                .is_some_and(|ops| ops.iter().any(|op| op.as_str() == Some("verify")))
        })
}

impl Authenticator {
    pub fn new(
        issuer: String,
        audience: String,
        jwks_url: String,
        protected_resource_metadata_url: &str,
    ) -> Self {
        Self {
            issuer,
            audience,
            jwks_url,
            challenge: format!(
                "Bearer resource_metadata=\"{protected_resource_metadata_url}\", scope=\"mcp:use\""
            ),
            cache: tokio::sync::Mutex::new(JwksCache::default()),
        }
    }

    pub fn challenge(&self) -> &str {
        &self.challenge
    }

    #[cfg(test)]
    pub(super) async fn test_authenticator() -> Self {
        let auth = Self::new(
            "issuer".into(),
            "audience".into(),
            "http://127.0.0.1:9".into(),
            "metadata",
        );
        let key = ed25519_dalek::SigningKey::from_bytes(&[3; 32]);
        let jwk = serde_json::json!({ "kty": "OKP", "crv": "Ed25519", "alg": "EdDSA", "x": URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes()) });
        {
            let mut cache = auth.cache.lock().await;
            cache.keys = vec![jwk.as_object().unwrap().clone()];
            cache.fetched_at = Some(Instant::now());
        }
        auth
    }

    #[cfg(test)]
    pub(super) fn test_token(scope: &str, principal: &str) -> String {
        use ed25519_dalek::Signer;
        let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"EdDSA"}"#);
        let claims = serde_json::json!({"iss": "issuer", "aud": "audience", "exp": crate::time::now_ms()/1000+60, "scope": scope, "client_id": principal});
        let input = format!("{header}.{}", URL_SAFE_NO_PAD.encode(claims.to_string()));
        format!(
            "{input}.{}",
            URL_SAFE_NO_PAD.encode(
                ed25519_dalek::SigningKey::from_bytes(&[3; 32])
                    .sign(input.as_bytes())
                    .to_bytes()
            )
        )
    }

    async fn fetch_jwks(&self) -> Option<Vec<Map<String, Value>>> {
        let response = http::manual_redirect_client()
            .get(&self.jwks_url)
            .header("accept", "application/json")
            .timeout(JWKS_TIMEOUT)
            .send()
            .await
            .ok()?;
        if response.status() != 200 {
            return None;
        }
        let value: Value = serde_json::from_slice(&response.bytes().await.ok()?).ok()?;
        Some(
            value
                .get("keys")?
                .as_array()?
                .iter()
                .filter_map(|key| key.as_object().cloned())
                .collect(),
        )
    }

    async fn keys(&self, alg: &str, kid: Option<&str>) -> Vec<Map<String, Value>> {
        let mut cache = self.cache.lock().await;
        let stale = cache
            .fetched_at
            .is_none_or(|fetched| fetched.elapsed() >= JWKS_MAX_AGE);
        let select = |cache: &JwksCache| -> Vec<Map<String, Value>> {
            cache
                .keys
                .iter()
                .filter(|jwk| candidate(jwk, alg, kid))
                .cloned()
                .collect()
        };
        if !stale {
            let found = select(&cache);
            let cooling = cache
                .fetched_at
                .is_some_and(|fetched| fetched.elapsed() < JWKS_COOLDOWN);
            if !found.is_empty() || cooling {
                return found;
            }
        }
        // Like jose, a failed refresh fails closed instead of reusing old keys,
        // and only a successful one starts the cooldown.
        let Some(keys) = self.fetch_jwks().await else {
            return Vec::new();
        };
        cache.keys = keys;
        cache.fetched_at = Some(Instant::now());
        select(&cache)
    }

    /// Returns the `client_id` of a valid MCP access token.
    pub async fn authenticate(&self, headers: &HeaderMap) -> Option<String> {
        self.authenticate_scope(headers, "mcp:use").await
    }

    pub async fn authenticate_inspector(&self, headers: &HeaderMap) -> Option<String> {
        self.authenticate_scope(headers, "machine:inspect").await
    }

    async fn authenticate_scope(&self, headers: &HeaderMap, scope: &str) -> Option<String> {
        let authorization = headers.get("authorization")?.to_str().ok()?;
        let (scheme, token) = authorization.split_at_checked(6)?;
        if !scheme.eq_ignore_ascii_case("bearer")
            || !token.starts_with(char::is_whitespace)
            || token.trim().is_empty()
        {
            return None;
        }
        let token = token.trim_start();
        let parsed = parse_token(token)?;
        let alg = parsed.header.get("alg")?.as_str()?;
        if parsed.header.contains_key("crit")
            || parsed.header.get("b64") == Some(&Value::Bool(false))
        {
            return None;
        }
        let kid = match parsed.header.get("kid") {
            None => None,
            Some(Value::String(kid)) => Some(kid.as_str()),
            Some(_) => return None,
        };
        let keys = self.keys(alg, kid).await;
        if !keys
            .iter()
            .any(|jwk| verify_signature(alg, jwk, parsed.input.as_bytes(), &parsed.signature))
        {
            return None;
        }
        self.validate_claims(&parsed.payload, scope)
    }

    fn validate_claims(
        &self,
        payload: &Map<String, Value>,
        required_scope: &str,
    ) -> Option<String> {
        let now = (crate::time::now_ms().div_euclid(1000)) as f64;
        if payload.get("iss").and_then(Value::as_str) != Some(self.issuer.as_str()) {
            return None;
        }
        let audience_ok = match payload.get("aud") {
            Some(Value::String(audience)) => audience == &self.audience,
            Some(Value::Array(audiences)) => audiences
                .iter()
                .any(|audience| audience.as_str() == Some(self.audience.as_str())),
            _ => false,
        };
        if !audience_ok {
            return None;
        }
        if required_scope == "machine:inspect" && !payload.contains_key("exp") {
            return None;
        }
        for (claim, check) in [
            (
                "exp",
                (|value: f64, now: f64| value > now) as fn(f64, f64) -> bool,
            ),
            ("nbf", |value, now| value <= now),
            ("iat", |_, _| true),
        ] {
            match payload.get(claim) {
                None => {}
                Some(Value::Number(number)) => {
                    if !check(number.as_f64()?, now) {
                        return None;
                    }
                }
                Some(_) => return None,
            }
        }
        let scope_ok = match payload.get("scope") {
            Some(Value::String(scope)) => scope
                .split_whitespace()
                .any(|scope| scope == required_scope),
            Some(Value::Array(scopes)) => scopes
                .iter()
                .any(|scope| scope.as_str() == Some(required_scope)),
            _ => false,
        };
        if !scope_ok {
            return None;
        }
        if required_scope == "machine:inspect"
            && let Some(sub) = payload
                .get("sub")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
        {
            return Some(sub.to_owned());
        }
        match payload.get("client_id") {
            Some(Value::String(client_id)) if !client_id.trim().is_empty() => {
                Some(client_id.clone())
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::Signer;
    use serde_json::json;

    #[tokio::test]
    async fn inspector_verifies_signature_claims_and_identity() {
        let auth = Authenticator::test_authenticator().await;
        let key = ed25519_dalek::SigningKey::from_bytes(&[3; 32]);
        let now = crate::time::now_ms() / 1000;
        let claims = json!({"iss":"issuer", "aud":"audience", "exp":now+60, "nbf":now, "scope":"machine:inspect", "sub":"human"});
        let headers = |key: &ed25519_dalek::SigningKey, claims: Value| {
            let mut headers = HeaderMap::new();
            headers.insert(
                "authorization",
                format!("Bearer {}", sign(key, json!({"alg":"EdDSA"}), claims))
                    .parse()
                    .unwrap(),
            );
            headers
        };
        assert_eq!(
            auth.authenticate_inspector(&headers(&key, claims.clone()))
                .await
                .as_deref(),
            Some("human")
        );
        assert!(
            auth.authenticate(&headers(&key, claims.clone()))
                .await
                .is_none()
        );
        for (field, value) in [
            ("iss", json!("wrong")),
            ("aud", json!("wrong")),
            ("exp", json!(now)),
            ("nbf", json!(now + 60)),
            ("scope", json!("mcp:use")),
            ("sub", json!("")),
        ] {
            let mut invalid = claims.clone();
            invalid[field] = value;
            assert!(
                auth.authenticate_inspector(&headers(&key, invalid))
                    .await
                    .is_none(),
                "{field}"
            );
        }
        let mut missing_exp = claims.clone();
        missing_exp.as_object_mut().unwrap().remove("exp");
        assert!(
            auth.authenticate_inspector(&headers(&key, missing_exp))
                .await
                .is_none()
        );
        assert!(
            auth.authenticate_inspector(&headers(
                &ed25519_dalek::SigningKey::from_bytes(&[4; 32]),
                claims
            ))
            .await
            .is_none()
        );
        let mut fallback = HeaderMap::new();
        fallback.insert(
            "authorization",
            format!(
                "Bearer {}",
                Authenticator::test_token("machine:inspect", "client")
            )
            .parse()
            .unwrap(),
        );
        assert_eq!(
            auth.authenticate_inspector(&fallback).await.as_deref(),
            Some("client")
        );
    }

    fn sign(key: &ed25519_dalek::SigningKey, header: Value, payload: Value) -> String {
        let input = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(header.to_string()),
            URL_SAFE_NO_PAD.encode(payload.to_string())
        );
        let signature = key.sign(input.as_bytes());
        format!("{input}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes()))
    }

    #[tokio::test]
    async fn verifies_tokens_like_jose() {
        let key = ed25519_dalek::SigningKey::from_bytes(&[3; 32]);
        let jwk = json!({
            "kty": "OKP", "crv": "Ed25519", "kid": "k1", "alg": "EdDSA",
            "x": URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes()),
        });
        let authenticator = Authenticator::new(
            "https://cloud.example/api/auth".into(),
            "https://cloud.example/machines/m/mcp".into(),
            "http://127.0.0.1:9/jwks".into(),
            "https://cloud.example/prm",
        );
        {
            let mut cache = authenticator.cache.lock().await;
            cache.keys = vec![jwk.as_object().unwrap().clone()];
            cache.fetched_at = Some(Instant::now());
        }
        let now = crate::time::now_ms() / 1000;
        let claims = json!({
            "iss": "https://cloud.example/api/auth",
            "aud": ["https://cloud.example/machines/m/mcp"],
            "exp": now + 60, "iat": now, "scope": "openid mcp:use", "client_id": "agent-1",
        });
        let header = json!({ "alg": "EdDSA", "kid": "k1" });
        let headers = |token: &str| {
            let mut headers = HeaderMap::new();
            headers.insert("authorization", format!("bearer  {token}").parse().unwrap());
            headers
        };
        let token = sign(&key, header.clone(), claims.clone());
        assert_eq!(
            authenticator
                .authenticate(&headers(&token))
                .await
                .as_deref(),
            Some("agent-1")
        );

        for (field, value) in [
            ("exp", json!(now)),
            ("nbf", json!(now + 60)),
            ("scope", json!("openid")),
            ("client_id", json!(" ")),
            ("aud", json!("https://other.example")),
            ("iss", json!("https://other.example")),
        ] {
            let mut claims = claims.clone();
            claims[field] = value;
            let token = sign(&key, header.clone(), claims);
            assert_eq!(
                authenticator.authenticate(&headers(&token)).await,
                None,
                "{field}"
            );
        }
        let other = ed25519_dalek::SigningKey::from_bytes(&[4; 32]);
        let forged = sign(&other, header, claims);
        assert_eq!(authenticator.authenticate(&headers(&forged)).await, None);
        assert_eq!(authenticator.authenticate(&HeaderMap::new()).await, None);

        // The JWKS endpoint is unreachable, so expired keys must not be reused.
        authenticator.cache.lock().await.fetched_at =
            Instant::now().checked_sub(JWKS_MAX_AGE + Duration::from_secs(1));
        assert_eq!(authenticator.authenticate(&headers(&token)).await, None);
    }

    fn sign_with(header: &Value, payload: &Value, sign: impl Fn(&[u8]) -> Vec<u8>) -> String {
        let input = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(header.to_string()),
            URL_SAFE_NO_PAD.encode(payload.to_string())
        );
        let signature = sign(input.as_bytes());
        format!("{input}.{}", URL_SAFE_NO_PAD.encode(signature))
    }

    fn ml_dsa_signer(key: &aws_lc_rs::signature::PqdsaKeyPair) -> impl Fn(&[u8]) -> Vec<u8> + '_ {
        move |message| {
            let mut signature = vec![0; ML_DSA_65_SIGNING.signature_len()];
            let len = key.sign(message, &mut signature).unwrap();
            signature.truncate(len);
            signature
        }
    }

    fn es384_signer(key: &aws_lc_rs::signature::EcdsaKeyPair) -> impl Fn(&[u8]) -> Vec<u8> + '_ {
        move |message| {
            key.sign(&aws_lc_rs::rand::SystemRandom::new(), message)
                .unwrap()
                .as_ref()
                .to_vec()
        }
    }

    fn ml_dsa_jwk(key: &aws_lc_rs::signature::PqdsaKeyPair, kid: &str) -> Value {
        use aws_lc_rs::signature::KeyPair;
        json!({
            "kty": "AKP", "alg": "ML-DSA-65", "kid": kid,
            "pub": URL_SAFE_NO_PAD.encode(key.public_key().as_ref()),
        })
    }

    fn es384_jwk(key: &aws_lc_rs::signature::EcdsaKeyPair, kid: &str) -> Value {
        use aws_lc_rs::signature::KeyPair;
        let point = key.public_key().as_ref();
        assert_eq!(point.len(), 97);
        json!({
            "kty": "EC", "crv": "P-384", "alg": "ES384", "kid": kid,
            "x": URL_SAFE_NO_PAD.encode(&point[1..49]),
            "y": URL_SAFE_NO_PAD.encode(&point[49..]),
        })
    }

    #[tokio::test]
    async fn verifies_ml_dsa_65_and_es384_tokens() {
        use aws_lc_rs::encoding::AsDer;
        use aws_lc_rs::signature::{
            ECDSA_P384_SHA384_FIXED_SIGNING, EcdsaKeyPair, KeyPair, PqdsaKeyPair,
        };

        let ml_dsa = PqdsaKeyPair::generate(&ML_DSA_65_SIGNING).unwrap();
        let es384 = EcdsaKeyPair::generate(&ECDSA_P384_SHA384_FIXED_SIGNING).unwrap();
        let ed25519 = ed25519_dalek::SigningKey::from_bytes(&[3; 32]);
        let mut spki_ml_dsa = ml_dsa_jwk(&ml_dsa, "spki");
        spki_ml_dsa["pub"] =
            json!(URL_SAFE_NO_PAD.encode(ml_dsa.public_key().as_der().unwrap().as_ref()));
        let mut unnamed_ml_dsa = ml_dsa_jwk(&ml_dsa, "unnamed");
        unnamed_ml_dsa.as_object_mut().unwrap().remove("alg");
        let mut ml_dsa_44 = ml_dsa_jwk(&ml_dsa, "ml-dsa-44");
        ml_dsa_44["alg"] = json!("ML-DSA-44");
        let jwks = [
            ml_dsa_jwk(&ml_dsa, "pq"),
            es384_jwk(&es384, "p384"),
            json!({
                "kty": "OKP", "crv": "Ed25519", "kid": "ed", "alg": "EdDSA",
                "x": URL_SAFE_NO_PAD.encode(ed25519.verifying_key().as_bytes()),
            }),
            spki_ml_dsa,
            unnamed_ml_dsa,
            ml_dsa_44,
        ];

        let authenticator = Authenticator::new(
            "https://cloud.example/api/auth".into(),
            "https://cloud.example/machines/m/mcp".into(),
            "http://127.0.0.1:9/jwks".into(),
            "https://cloud.example/prm",
        );
        {
            let mut cache = authenticator.cache.lock().await;
            cache.keys = jwks
                .iter()
                .map(|jwk| jwk.as_object().unwrap().clone())
                .collect();
            cache.fetched_at = Some(Instant::now());
        }
        let now = crate::time::now_ms() / 1000;
        let claims = json!({
            "iss": "https://cloud.example/api/auth",
            "aud": "https://cloud.example/machines/m/mcp",
            "exp": now + 60, "iat": now, "scope": "mcp:use", "client_id": "agent-1",
        });
        let authenticate = async |token: String| {
            let mut headers = HeaderMap::new();
            headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
            authenticator.authenticate(&headers).await
        };

        for (header, signer) in [
            (
                json!({ "alg": "ML-DSA-65", "kid": "pq" }),
                Box::new(ml_dsa_signer(&ml_dsa)) as Box<dyn Fn(&[u8]) -> Vec<u8> + '_>,
            ),
            (
                json!({ "alg": "ML-DSA-65" }),
                Box::new(ml_dsa_signer(&ml_dsa)),
            ),
            (
                json!({ "alg": "ES384", "kid": "p384" }),
                Box::new(es384_signer(&es384)),
            ),
            (json!({ "alg": "ES384" }), Box::new(es384_signer(&es384))),
        ] {
            assert_eq!(
                authenticate(sign_with(&header, &claims, signer))
                    .await
                    .as_deref(),
                Some("agent-1"),
                "{header}"
            );
        }

        let other_ml_dsa = PqdsaKeyPair::generate(&ML_DSA_65_SIGNING).unwrap();
        let other_es384 = EcdsaKeyPair::generate(&ECDSA_P384_SHA384_FIXED_SIGNING).unwrap();
        for (header, signer, reason) in [
            (
                json!({ "alg": "ML-DSA-65", "kid": "pq" }),
                Box::new(ml_dsa_signer(&other_ml_dsa)) as Box<dyn Fn(&[u8]) -> Vec<u8> + '_>,
                "forged ML-DSA-65 signature",
            ),
            (
                json!({ "alg": "ES384", "kid": "p384" }),
                Box::new(es384_signer(&other_es384)),
                "forged ES384 signature",
            ),
            (
                json!({ "alg": "ES384", "kid": "pq" }),
                Box::new(ml_dsa_signer(&ml_dsa)),
                "ML-DSA signature under an ES384 header",
            ),
            (
                json!({ "alg": "ML-DSA-65", "kid": "p384" }),
                Box::new(es384_signer(&es384)),
                "ES384 signature under an ML-DSA-65 header",
            ),
            (
                json!({ "alg": "ML-DSA-65", "kid": "spki" }),
                Box::new(ml_dsa_signer(&ml_dsa)),
                "AKP key with an SPKI-encoded pub",
            ),
            (
                json!({ "alg": "ML-DSA-65", "kid": "unnamed" }),
                Box::new(ml_dsa_signer(&ml_dsa)),
                "AKP key without alg",
            ),
            (
                json!({ "alg": "ML-DSA-44", "kid": "ml-dsa-44" }),
                Box::new(ml_dsa_signer(&ml_dsa)),
                "unsupported ML-DSA-44",
            ),
        ] {
            assert_eq!(
                authenticate(sign_with(&header, &claims, signer)).await,
                None,
                "{reason}"
            );
        }

        let mut expired = claims.clone();
        expired["exp"] = json!(now);
        assert_eq!(
            authenticate(sign_with(
                &json!({ "alg": "ML-DSA-65" }),
                &expired,
                ml_dsa_signer(&ml_dsa)
            ))
            .await,
            None
        );
    }

    /// Keys and tokens from jose 6 on Node 24, as Cloud issues them. The
    /// tokens omit `exp` so the fixture does not expire.
    #[tokio::test]
    async fn verifies_jose_ml_dsa_65_and_es384_tokens() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/jose-jwks.json")).unwrap();
        let authenticator = Authenticator::new(
            "https://cloud.example/api/auth".into(),
            "https://cloud.example/machines/m/mcp".into(),
            "http://127.0.0.1:9/jwks".into(),
            "https://cloud.example/prm",
        );
        {
            let mut cache = authenticator.cache.lock().await;
            cache.keys = fixture["keys"]
                .as_array()
                .unwrap()
                .iter()
                .map(|jwk| jwk.as_object().unwrap().clone())
                .collect();
            cache.fetched_at = Some(Instant::now());
        }
        for alg in ["ML-DSA-65", "ES384"] {
            let token = fixture["tokens"][alg].as_str().unwrap();
            let mut headers = HeaderMap::new();
            headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
            assert_eq!(
                authenticator.authenticate(&headers).await.as_deref(),
                Some("agent-jose"),
                "{alg}"
            );

            let (input, signature) = token.rsplit_once('.').unwrap();
            let mut signature = URL_SAFE_NO_PAD.decode(signature).unwrap();
            signature[0] ^= 1;
            let tampered = format!("{input}.{}", URL_SAFE_NO_PAD.encode(signature));
            headers.insert(
                "authorization",
                format!("Bearer {tampered}").parse().unwrap(),
            );
            assert_eq!(authenticator.authenticate(&headers).await, None, "{alg}");
        }
    }

    #[test]
    fn selects_es384_and_akp_keys_by_family() {
        let p256 = json!({ "kty": "EC", "crv": "P-256", "x": "", "y": "" });
        let p384 = json!({ "kty": "EC", "crv": "P-384", "x": "", "y": "" });
        let akp = json!({ "kty": "AKP", "alg": "ML-DSA-65", "pub": "" });
        let akp_44 = json!({ "kty": "AKP", "alg": "ML-DSA-44", "pub": "" });
        let akp_no_alg = json!({ "kty": "AKP", "pub": "" });
        let pick = |jwk: &Value, alg| candidate(jwk.as_object().unwrap(), alg, None);
        assert!(pick(&p384, "ES384"));
        assert!(!pick(&p256, "ES384"));
        assert!(!pick(&p384, "ES256"));
        assert!(pick(&akp, "ML-DSA-65"));
        assert!(!pick(&akp_44, "ML-DSA-65"));
        assert!(!pick(&akp_no_alg, "ML-DSA-65"));
        assert!(!pick(&akp, "EdDSA"));
    }
}
