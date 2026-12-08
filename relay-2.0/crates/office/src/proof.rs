//! WOPI Proof key 校验（ONLYOFFICE 的 JWT 式请求签名）。
//!
//! ONLYOFFICE 在每次 WOPI 请求带上：
//! - `X-WOPI-Proof`     ：base64(HMAC-SHA256(proofKey, accessToken + timestamp))
//! - `X-WOPI-ProofOld`  ：上一把 proof key 的签名（密钥轮换_window 用）
//! - `X-WOPI-TimeStamp` ：签名时刻（微秒时间戳）
//!
//! host 侧用同样的 proofKey 重算签名并比对，可确认请求确实来自 ONLYOFFICE
//! 而非伪造。时间戳超过 20 分钟视为过期。

use crate::error::{GatewayError, Result};
use base64::Engine;
use hmac::{Hmac, Mac};
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

/// proof key 有效期（秒）。ONLYOFFICE 官方默认 20 分钟。
pub const PROOF_TTL_SECS: u64 = 20 * 60;

/// 持有 proof key 与旧 proof key，支持密钥轮换。
#[derive(Debug, Clone)]
pub struct ProofKey {
    key: Vec<u8>,
    old_key: Option<Vec<u8>>,
}

impl ProofKey {
    /// 从 base64 字符串创建 proof key。
    pub fn from_base64(s: &str) -> Result<Self> {
        let key = base64::engine::general_purpose::STANDARD
            .decode(s)
            .map_err(|e| GatewayError::BadRequest(format!("proof key 非合法 base64: {e}")))?;
        Ok(Self { key, old_key: None })
    }

    /// 用 OS CSPRNG 生成一把新的 proof key（32 字节）。
    pub fn generate() -> Self {
        let mut key = vec![0u8; 32];
        getrandom::getrandom(&mut key).expect("操作系统随机源不可用");
        Self { key, old_key: None }
    }

    /// 设置旧 proof key（轮换期用）。
    pub fn with_old_key(mut self, old_base64: &str) -> Result<Self> {
        let old = base64::engine::general_purpose::STANDARD
            .decode(old_base64)
            .map_err(|e| GatewayError::BadRequest(format!("旧 proof key 非法: {e}")))?;
        self.old_key = Some(old);
        Ok(self)
    }

    /// 计算某 access token + 时间戳的签名（base64）。
    pub fn sign(&self, access_token: &str, timestamp_micros: &str) -> String {
        let payload = format!("{access_token}{timestamp_micros}");
        Self::hmac_b64(&self.key, &payload)
    }

    /// 对任意 payload 计算 HMAC（access_token 绑定 file id 的签名复用同一把密钥）。
    pub fn sign_payload(&self, payload: &str) -> String {
        Self::hmac_b64(&self.key, payload)
    }

    /// 校验请求签名。返回 Ok(()) 表示可信。
    ///
    /// `proof` / `proof_old` 为请求头 `X-WOPI-Proof` / `X-WOPI-ProofOld`，
    /// `timestamp_micros` 为 `X-WOPI-TimeStamp`。
    pub fn verify(
        &self,
        access_token: &str,
        timestamp_micros: &str,
        proof: Option<&str>,
        proof_old: Option<&str>,
        now_secs: u64,
    ) -> Result<()> {
        let ts = timestamp_micros
            .parse::<u128>()
            .map_err(|_| GatewayError::Unauthorized("时间戳格式非法".into()))?
            / 1_000_000;
        let ts = ts as u64;
        let delta = now_secs.abs_diff(ts);
        if delta > PROOF_TTL_SECS {
            return Err(GatewayError::Unauthorized(format!(
                "proof 已过期（相差 {delta}s，上限 {PROOF_TTL_SECS}s）"
            )));
        }

        let expected = self.sign(access_token, timestamp_micros);
        if proof == Some(expected.as_str()) {
            return Ok(());
        }
        // 兼容旧 key：轮换期内 ONLYOFFICE 可能仍用上一把 key 签名。
        if let Some(old_key) = &self.old_key {
            let payload = format!("{access_token}{timestamp_micros}");
            let expected_old = Self::hmac_b64(old_key, &payload);
            if proof_old == Some(expected_old.as_str()) || proof == Some(expected_old.as_str()) {
                return Ok(());
            }
        }

        Err(GatewayError::Unauthorized("proof 签名不匹配".into()))
    }

    /// 生成供前端写进编辑器的 proof key（base64 文本）。
    pub fn to_base64(&self) -> String {
        base64::engine::general_purpose::STANDARD.encode(&self.key)
    }

    fn hmac_b64(key: &[u8], payload: &str) -> String {
        let mut mac = HmacSha256::new_from_slice(key).expect("HMAC 接受任意长度密钥");
        mac.update(payload.as_bytes());
        let result = mac.finalize().into_bytes();
        base64::engine::general_purpose::STANDARD.encode(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn sign_and_verify_roundtrip() {
        let pk = ProofKey::generate();
        let token = "token-abc";
        let ts_micros = format!("{}000000", SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs());
        let proof = pk.sign(token, &ts_micros);
        assert!(pk
            .verify(token, &ts_micros, Some(&proof), None, ts_micros.parse::<u64>().unwrap() / 1_000_000)
            .is_ok());
    }

    #[test]
    fn tampered_proof_is_rejected() {
        let pk = ProofKey::generate();
        let ts_micros = format!("{}000000", SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs());
        let now = ts_micros.parse::<u64>().unwrap() / 1_000_000;
        let proof = pk.sign("token", &ts_micros);
        let bad = format!("{}x", proof.trim_end_matches('='));
        assert!(pk.verify("token", &ts_micros, Some(&bad), None, now).is_err());
    }

    #[test]
    fn expired_timestamp_is_rejected() {
        let pk = ProofKey::generate();
        let old = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() - 3600;
        let ts_micros = format!("{old}000000");
        let proof = pk.sign("token", &ts_micros);
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
        assert!(matches!(
            pk.verify("token", &ts_micros, Some(&proof), None, now),
            Err(GatewayError::Unauthorized(_))
        ));
    }

    #[test]
    fn old_key_during_rotation_is_accepted() {
        let old = ProofKey::generate();
        let old_b64 = old.to_base64();
        let new_key = ProofKey::generate().with_old_key(&old_b64).unwrap();
        let ts_micros = format!("{}000000", SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs());
        let now = ts_micros.parse::<u64>().unwrap() / 1_000_000;
        let proof_old = old.sign("token", &ts_micros);
        assert!(new_key
            .verify("token", &ts_micros, None, Some(&proof_old), now)
            .is_ok());
    }

    #[test]
    fn base64_roundtrip() {
        let pk = ProofKey::generate();
        let b64 = pk.to_base64();
        let restored = ProofKey::from_base64(&b64).unwrap();
        assert_eq!(pk.key, restored.key);
    }
}
