//! 稳定内容哈希 + 启发式 token 估算。

use sha2::{Digest, Sha256};

/// 内容哈希（Sha256 低 64 位），跨进程稳定，用于字段级去重与 `seen` 集合。
pub fn hash_str(s: &str) -> u64 {
    let digest = Sha256::digest(s.as_bytes());
    u64::from_le_bytes([
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
    ])
}

/// 多段拼接哈希，段之间插入 NUL 分隔，避免边界碰撞。
pub fn hash_parts(parts: &[&str]) -> u64 {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part.as_bytes());
        hasher.update([0u8]);
    }
    let digest = hasher.finalize();
    u64::from_le_bytes([
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
    ])
}

/// 启发式 token 估算：CJK 约 1 token/字，ASCII 约 4 字符/token。
/// 用于预算裁剪；不追求精准，只求稳定且不超预算。
pub fn estimate_tokens(s: &str) -> usize {
    if s.is_empty() {
        return 0;
    }
    let cjk = s.chars().filter(|c| !c.is_ascii()).count();
    let ascii = s.chars().filter(|c| c.is_ascii()).count();
    cjk + ascii / 4 + 1
}

/// 按字符数截断并加省略号（按 char 而非 byte，避免切开 UTF-8）。
pub fn clip(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_is_stable_and_distinct() {
        assert_eq!(hash_str("hello"), hash_str("hello"));
        assert_ne!(hash_str("hello"), hash_str("hello "));
        assert_ne!(hash_parts(&["ab", "c"]), hash_parts(&["a", "bc"]));
    }

    #[test]
    fn token_estimate_handles_cjk_and_empty() {
        assert_eq!(estimate_tokens(""), 0);
        assert!(estimate_tokens("你好世界") >= 4);
        assert!(estimate_tokens("abcd") <= 3);
    }

    #[test]
    fn clip_keeps_utf8_intact() {
        assert_eq!(clip("你好世界", 3), "你好…");
        assert_eq!(clip("abc", 10), "abc");
    }
}
