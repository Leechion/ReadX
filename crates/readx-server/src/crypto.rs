//! 共享 AES-256-GCM 加解密原语（供邮件凭据、ResearchBot 密钥库、MCP 环境变量/请求头、Z-Library 凭据复用）。
//!
//! 密文格式固定为 `enc:v1:<base64(12B_nonce || ciphertext || 16B_tag)>`，与历史 Go/Rust 落盘数据 100% 兼容。

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::rand::{SecureRandom, SystemRandom};

pub const CIPHER_PREFIX: &str = "enc:v1:";

/// 使用 32 字节密钥与可选 AAD 对明文做 AES-256-GCM 加密，返回 `enc:v1:<base64>`。
pub fn seal_aes_gcm(key: &[u8; 32], aad: &[u8], plain: &str) -> Result<String, String> {
    let unbound = UnboundKey::new(&AES_256_GCM, key).map_err(|_| "初始化 AES-256-GCM 失败".to_string())?;
    let aead = LessSafeKey::new(unbound);
    let rng = SystemRandom::new();
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rng.fill(&mut nonce_bytes).map_err(|_| "生成随机 Nonce 失败".to_string())?;
    let mut in_out = plain.as_bytes().to_vec();
    aead.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce_bytes),
        Aad::from(aad),
        &mut in_out,
    )
    .map_err(|_| "密钥加密失败".to_string())?;
    let mut blob = Vec::with_capacity(NONCE_LEN + in_out.len());
    blob.extend_from_slice(&nonce_bytes);
    blob.extend_from_slice(&in_out);
    Ok(format!("{CIPHER_PREFIX}{}", B64.encode(blob)))
}

/// 解密 `enc:v1:<base64>` 密文；若无 `enc:v1:` 前缀则兼容历史明文直接返回。
pub fn open_aes_gcm(key: &[u8; 32], aad: &[u8], stored: &str) -> Result<String, String> {
    let Some(b64) = stored.strip_prefix(CIPHER_PREFIX) else {
        return Ok(stored.to_string());
    };
    let mut raw = B64
        .decode(b64.trim())
        .map_err(|_| "密文 Base64 解码失败".to_string())?;
    if raw.len() < NONCE_LEN + 16 {
        return Err("密文长度无效".into());
    }
    let mut nonce_bytes = [0u8; NONCE_LEN];
    nonce_bytes.copy_from_slice(&raw[..NONCE_LEN]);
    let ct = &mut raw[NONCE_LEN..];
    let unbound = UnboundKey::new(&AES_256_GCM, key).map_err(|_| "初始化 AES-256-GCM 失败".to_string())?;
    let aead = LessSafeKey::new(unbound);
    let plain = aead
        .open_in_place(
            Nonce::assume_unique_for_key(nonce_bytes),
            Aad::from(aad),
            ct,
        )
        .map_err(|_| "密文解密失败（主密钥不匹配或密文被篡改）".to_string())?;
    String::from_utf8(plain.to_vec()).map_err(|_| "解密结果非有效 UTF-8".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seal_and_open_roundtrip_with_aad_and_empty_aad() {
        let key = [0x42u8; 32];
        let c1 = seal_aes_gcm(&key, b"ZLIB_PASS", "top-secret").unwrap();
        assert!(c1.starts_with(CIPHER_PREFIX));
        assert_eq!(open_aes_gcm(&key, b"ZLIB_PASS", &c1).unwrap(), "top-secret");
        assert!(open_aes_gcm(&key, b"OTHER_AAD", &c1).is_err());

        let c2 = seal_aes_gcm(&key, b"", "mail-auth-code").unwrap();
        assert_eq!(open_aes_gcm(&key, b"", &c2).unwrap(), "mail-auth-code");
    }

    #[test]
    fn open_preserves_legacy_plaintext_and_rejects_tampered() {
        let key = [0x11u8; 32];
        assert_eq!(open_aes_gcm(&key, b"", "legacy-plain").unwrap(), "legacy-plain");
        assert!(open_aes_gcm(&key, b"", "enc:v1:not-valid-base64!!!").is_err());
        assert!(open_aes_gcm(&key, b"", "enc:v1:AAAA").is_err());
    }
}
