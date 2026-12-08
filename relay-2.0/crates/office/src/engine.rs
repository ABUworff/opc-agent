//! WOPI host 网关核心：文件存储、锁、版本、四类操作。
//!
//! 线程安全用 Mutex 包裹内存索引；文件内容落盘到 `root` 目录。
//! 单实例足够 WOPI 的回调量；如需多实例可把 store 换成共享 DB。

use crate::doc::{DocumentKind, extract_text, fill_template, generate_docx, generate_xlsx, write_formula};
use crate::error::{GatewayError, Result};
use crate::proof::ProofKey;
use crate::wopi::{CallbackStatus, CheckFileInfo, EditCallback};
use chrono::{TimeZone, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// access_token 有效期（秒）：24 小时。过期 token 必须重新签发。
pub const TOKEN_TTL_SECS: u64 = 24 * 60 * 60;

/// 网关配置。
#[derive(Debug, Clone)]
pub struct GatewayConfig {
    /// 文档存储根目录。
    pub root: PathBuf,
    /// proof key（base64），用于校验 ONLYOFFICE 请求签名。
    pub proof_key_base64: String,
    /// 文件 id 的 URL 前缀，用于拼 callbackUrl。
    pub public_base_url: String,
    /// 是否要求 proof 校验（本地调试可关）。
    pub require_proof: bool,
}

impl GatewayConfig {
    pub fn new(root: impl Into<PathBuf>, proof_key_base64: impl Into<String>) -> Self {
        Self {
            root: root.into(),
            proof_key_base64: proof_key_base64.into(),
            public_base_url: "http://localhost:8080".into(),
            require_proof: true,
        }
    }
}

/// 单个文件的内存元数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredFile {
    pub id: String,
    pub name: String,
    pub version: String,
    pub size: i64,
    pub lock_id: Option<String>,
    pub locked_at: Option<u64>,
    pub updated_at: u64,
    pub owner_id: String,
    pub user_id: String,
}

/// 网关。
pub struct Gateway {
    config: GatewayConfig,
    proof: ProofKey,
    state: Mutex<HashMap<String, StoredFile>>,
}

impl Gateway {
    pub fn new(config: GatewayConfig) -> Result<Self> {
        let proof = ProofKey::from_base64(&config.proof_key_base64)?;
        Self::with_proof_key(config, proof)
    }

    /// 用给定 proof key 构造（前端需拿同一把 key 签名）。
    /// 启动时扫描磁盘 `.meta.json` 恢复文件索引，重启不丢文件。
    pub fn with_proof_key(config: GatewayConfig, proof: ProofKey) -> Result<Self> {
        fs::create_dir_all(&config.root)
            .map_err(|e| GatewayError::Io(format!("创建存储目录失败: {e}")))?;
        let mut state = HashMap::new();
        if let Ok(entries) = fs::read_dir(&config.root) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("json") {
                    continue;
                }
                if let Ok(raw) = fs::read_to_string(&path) {
                    if let Ok(meta) = serde_json::from_str::<StoredFile>(&raw) {
                        state.insert(meta.id.clone(), meta);
                    }
                }
            }
        }
        Ok(Self {
            config,
            proof,
            state: Mutex::new(state),
        })
    }

    pub fn proof_key(&self) -> &ProofKey {
        &self.proof
    }

    pub fn config(&self) -> &GatewayConfig {
        &self.config
    }

    fn file_path(&self, id: &str) -> PathBuf {
        // 防目录穿越：id 只允许 URL 安全字符。
        let safe: String = id
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        self.config.root.join(format!("{safe}.bin"))
    }

    fn meta_path(&self, id: &str) -> PathBuf {
        let safe: String = id
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        self.config.root.join(format!("{safe}.meta.json"))
    }

    fn persist_meta(&self, file: &StoredFile) -> Result<()> {
        let raw = serde_json::to_string_pretty(file)
            .map_err(|e| GatewayError::Io(e.to_string()))?;
        fs::write(self.meta_path(&file.id), raw).map_err(|e| GatewayError::Io(e.to_string()))
    }

    /// 给 MCP 工具生成锁 id 用的秒级时间戳。
    pub fn now_secs_public() -> u64 {
        Self::now_secs()
    }

    fn now_secs() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    }

    fn new_version() -> String {
        use sha2::{Digest, Sha256};
        let seed = format!("{}{}", Self::now_secs(), rand_u64());
        let digest = Sha256::digest(seed.as_bytes());
        base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, digest)
            .chars()
            .take(16)
            .collect()
    }

    /// WOPI 文件 id 只允许 URL 安全字符，避免 `a/b` 与 `a_b` 映射到同一个物理文件。
    fn validate_id(id: &str) -> Result<()> {
        if id.is_empty() {
            return Err(GatewayError::BadRequest("文件 id 不能为空".into()));
        }
        if !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(GatewayError::BadRequest(format!(
                "文件 id 只允许字母/数字/-/_：{id}"
            )));
        }
        Ok(())
    }

    /// 注册/创建一个文件（供前端在打开编辑器前调用）。
    pub fn create_file(&self, id: &str, name: &str, bytes: &[u8]) -> Result<StoredFile> {
        Self::validate_id(id)?;
        let path = self.file_path(id);
        fs::write(&path, bytes).map_err(|e| GatewayError::Io(e.to_string()))?;
        let file = StoredFile {
            id: id.to_string(),
            name: name.to_string(),
            version: Self::new_version(),
            size: bytes.len() as i64,
            lock_id: None,
            locked_at: None,
            updated_at: Self::now_secs(),
            owner_id: "owner".into(),
            user_id: "user".into(),
        };
        self.state
            .lock()
            .unwrap()
            .insert(id.to_string(), file.clone());
        self.persist_meta(&file)?;
        Ok(file)
    }

    /// 从四类能力生成文件并注册（生成 → 存盘一步完成）。
    pub fn create_generated(
        &self,
        id: &str,
        name: &str,
        bytes: &[u8],
    ) -> Result<StoredFile> {
        self.create_file(id, name, bytes)
    }

    /// 列出所有已登记文件（MCP / 前端文件面板用）。
    pub fn list_files(&self) -> Vec<StoredFile> {
        let mut files: Vec<StoredFile> = self.state.lock().unwrap().values().cloned().collect();
        files.sort_by(|a, b| a.id.cmp(&b.id));
        files
    }

    /// 读取文件字节。
    pub fn get_bytes(&self, id: &str) -> Result<Vec<u8>> {
        Self::validate_id(id)?;
        let exists = self.state.lock().unwrap().contains_key(id);
        if !exists {
            return Err(GatewayError::NotFound(format!("文件 {id} 不存在")));
        }
        fs::read(self.file_path(id)).map_err(|e| GatewayError::Io(e.to_string()))
    }

    /// WOPI CheckFileInfo。
    pub fn check_file_info(&self, id: &str) -> Result<CheckFileInfo> {
        Self::validate_id(id)?;
        let files = self.state.lock().unwrap();
        let file = files
            .get(id)
            .ok_or_else(|| GatewayError::NotFound(format!("文件 {id} 不存在")))?;
        let mut info = CheckFileInfo::editable(&file.name, file.size, &file.version);
        info.owner_id = file.owner_id.clone();
        info.user_id = file.user_id.clone();
        // WOPI 要求返回文件的真实修改时间，而不是每次请求的当前时间。
        info.last_modified_time = Utc
            .timestamp_opt(file.updated_at as i64, 0)
            .single()
            .map(|dt| dt.to_rfc3339());
        info.close_url = Some(format!(
            "{}/close?id={}",
            self.config.public_base_url,
            url_encode(id)
        ));
        Ok(info)
    }

    /// WOPI GetFile 的响应头信息（版本、内容类型）。
    pub fn get_file_meta(&self, id: &str) -> Result<(Vec<u8>, String)> {
        let bytes = self.get_bytes(id)?;
        let name = self
            .state
            .lock()
            .unwrap()
            .get(id)
            .map(|f| f.name.clone())
            .unwrap_or_default();
        let content_type = match DocumentKind::from_name(&name) {
            DocumentKind::Docx => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            DocumentKind::Xlsx => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            DocumentKind::Pptx => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            DocumentKind::Unknown => "application/octet-stream",
        };
        Ok((bytes, content_type.to_string()))
    }

    /// WOPI PutFile：写回新内容，升版本。若文件被锁，校验 lock_id 一致。
    pub fn put_file(&self, id: &str, bytes: &[u8], lock_id: Option<&str>) -> Result<StoredFile> {
        self.put_file_inner(id, bytes, lock_id, false)
    }

    /// 编辑回调写回：ONLYOFFICE 持有锁时不回传 X-WOPI-Lock，因此由系统调用跳过锁校验。
    fn put_file_inner(
        &self,
        id: &str,
        bytes: &[u8],
        lock_id: Option<&str>,
        ignore_lock: bool,
    ) -> Result<StoredFile> {
        Self::validate_id(id)?;
        let mut files = self.state.lock().unwrap();
        let file = files
            .get_mut(id)
            .ok_or_else(|| GatewayError::NotFound(format!("文件 {id} 不存在")))?;
        if !ignore_lock {
            if let Some(current_lock) = &file.lock_id {
                match lock_id {
                    Some(given) if given == current_lock => {}
                    _ => {
                        return Err(GatewayError::LockConflict(current_lock.clone()));
                    }
                }
            }
        }
        fs::write(self.file_path(id), bytes).map_err(|e| GatewayError::Io(e.to_string()))?;
        file.size = bytes.len() as i64;
        file.version = Self::new_version();
        file.updated_at = Self::now_secs();
        let clone = file.clone();
        drop(files);
        self.persist_meta(&clone)?;
        Ok(clone)
    }

    /// WOPI Lock。
    pub fn lock(&self, id: &str, lock_id: &str) -> Result<()> {
        Self::validate_id(id)?;
        let mut files = self.state.lock().unwrap();
        let file = files
            .get_mut(id)
            .ok_or_else(|| GatewayError::NotFound(format!("文件 {id} 不存在")))?;
        if let Some(current) = &file.lock_id {
            if current != lock_id {
                return Err(GatewayError::LockConflict(current.clone()));
            }
        }
        file.lock_id = Some(lock_id.to_string());
        file.locked_at = Some(Self::now_secs());
        let clone = file.clone();
        drop(files);
        self.persist_meta(&clone)?;
        Ok(())
    }

    /// WOPI RefreshLock。
    pub fn refresh_lock(&self, id: &str, lock_id: &str) -> Result<()> {
        self.lock(id, lock_id)
    }

    /// WOPI Unlock。
    pub fn unlock(&self, id: &str, lock_id: &str) -> Result<()> {
        Self::validate_id(id)?;
        let mut files = self.state.lock().unwrap();
        let file = files
            .get_mut(id)
            .ok_or_else(|| GatewayError::NotFound(format!("文件 {id} 不存在")))?;
        match &file.lock_id {
            Some(current) if current == lock_id => {
                file.lock_id = None;
                file.locked_at = None;
                let clone = file.clone();
                drop(files);
                self.persist_meta(&clone)?;
                Ok(())
            }
            Some(current) => Err(GatewayError::LockConflict(current.clone())),
            None => Ok(()),
        }
    }

    /// 编辑回调处理：status=Saved/Ready 时从 ONLYOFFICE 下载新文件并写回。
    /// `fetch` 由 HTTP 层注入（实际发起 GET url 的闭包）。
    pub fn handle_callback<F>(&self, id: &str, callback: &EditCallback, mut fetch: F) -> Result<()>
    where
        F: FnMut(&str) -> Result<Vec<u8>>,
    {
        let status = callback
            .status_enum()
            .ok_or_else(|| GatewayError::BadRequest(format!("未知回调 status: {}", callback.status)))?;
        // SaveError 必须先于 should_persist 判断，否则永远不可达（旧实现的 bug）。
        if status == CallbackStatus::SaveError {
            return Err(GatewayError::Document("ONLYOFFICE 保存失败".into()));
        }
        if !status.should_persist() {
            return Ok(());
        }
        if let Some(key) = callback.key.as_deref() {
            let current = self
                .state
                .lock()
                .unwrap()
                .get(id)
                .map(|f| f.version.clone())
                .ok_or_else(|| GatewayError::NotFound(format!("文件 {id} 不存在")))?;
            if key != current {
                return Err(GatewayError::BadRequest(format!(
                    "回调 key 已过期：{key} != {current}"
                )));
            }
        }
        let url = callback
            .url
            .as_deref()
            .ok_or_else(|| GatewayError::BadRequest("Saved 回调缺少 url".into()))?;
        let bytes = fetch(url)?;
        self.put_file_inner(id, &bytes, None, true)?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // 四类能力的高层封装（供前端/Agent 调用）
    // ------------------------------------------------------------------

    /// 能力1：读取提取 —— 把已存文档转成纯文本。
    pub fn capability_extract(&self, id: &str) -> Result<String> {
        let bytes = self.get_bytes(id)?;
        let name = self
            .state
            .lock()
            .unwrap()
            .get(id)
            .map(|f| f.name.clone())
            .unwrap_or_default();
        extract_text(&bytes, &name)
    }

    /// 能力2：生成 docx / xlsx 并注册为可编辑文件。
    pub fn capability_generate_docx(
        &self,
        id: &str,
        name: &str,
        title: &str,
        paragraphs: &[String],
    ) -> Result<StoredFile> {
        let bytes = generate_docx(title, paragraphs)?;
        self.create_generated(id, name, &bytes)
    }

    pub fn capability_generate_xlsx(
        &self,
        id: &str,
        name: &str,
        sheet: &str,
        headers: &[String],
        rows: &[Vec<String>],
    ) -> Result<StoredFile> {
        let bytes = generate_xlsx(sheet, headers, rows)?;
        self.create_generated(id, name, &bytes)
    }

    /// 能力3：模板填充。
    pub fn capability_fill_template(
        &self,
        id: &str,
        name: &str,
        values: &std::collections::BTreeMap<String, String>,
    ) -> Result<StoredFile> {
        let bytes = self.get_bytes(id)?;
        let filled = fill_template(&bytes, name, values)?;
        self.put_file(id, &filled, None)
    }

    /// 能力4：表格公式。
    pub fn capability_write_formula(
        &self,
        id: &str,
        cell_ref: &str,
        formula: &str,
    ) -> Result<StoredFile> {
        let bytes = self.get_bytes(id)?;
        let updated = write_formula(&bytes, cell_ref, formula)?;
        self.put_file(id, &updated, None)
    }

    /// 签发绑定到某个文件的 access_token：`{file_id}.{timestamp}.{hmac}`。
    ///
    /// 签名密钥就是 WOPI proof key；file id 参与签名，所以把 token 换到别的文件上
    /// 一定校验失败（旧实现里 token 只是 proof 的签名材料，可以随便换文件用）。
    pub fn issue_token(&self, file_id: &str, now_secs: u64) -> String {
        let sig = self
            .proof
            .sign_payload(&token_payload(file_id, now_secs));
        format!("{file_id}.{now_secs}.{sig}")
    }

    /// 校验 access_token：必须由本网关为该 file id 签发、签名正确、且在有效期内。
    pub fn verify_token(&self, file_id: &str, token: &str, now_secs: u64) -> Result<()> {
        Self::validate_id(file_id)
            .map_err(|_| GatewayError::Unauthorized("文件 id 非法".into()))?;
        let parts: Vec<&str> = token.split('.').collect();
        let [token_file, ts_raw, sig] = parts.as_slice() else {
            return Err(GatewayError::Unauthorized(
                "access_token 格式非法（应为 file_id.timestamp.signature）".into(),
            ));
        };
        if *token_file != file_id {
            return Err(GatewayError::Unauthorized(format!(
                "access_token 属于文件 {token_file}，与请求文件 {file_id} 不匹配"
            )));
        }
        let ts: u64 = ts_raw
            .parse()
            .map_err(|_| GatewayError::Unauthorized("access_token 时间戳非法".into()))?;
        if now_secs > ts.saturating_add(TOKEN_TTL_SECS) {
            return Err(GatewayError::Unauthorized(format!(
                "access_token 已过期（签发于 {ts}，有效期 {TOKEN_TTL_SECS}s）"
            )));
        }
        if ts > now_secs.saturating_add(60) {
            return Err(GatewayError::Unauthorized(
                "access_token 时间戳在未来".into(),
            ));
        }
        let expected = self
            .proof
            .sign_payload(&token_payload(file_id, ts));
        if !constant_time_eq(sig.as_bytes(), expected.as_bytes()) {
            return Err(GatewayError::Unauthorized("access_token 签名不匹配".into()));
        }
        Ok(())
    }

    /// 生成编辑器 action URL（前端 iframe 用）。token 按文件签发。
    pub fn editor_url(&self, docs_server: &str, id: &str) -> String {
        let token = self.issue_token(id, Self::now_secs());
        format!(
            "{}/wopi/files/{}?access_token={}",
            docs_server.trim_end_matches('/'),
            url_encode(id),
            url_encode(&token)
        )
    }
}

fn rand_u64() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    COUNTER.fetch_add(1, Ordering::Relaxed)
}

fn token_payload(file_id: &str, ts: u64) -> String {
    format!("relay-wopi-token:{file_id}:{ts}")
}

/// 定长比较，避免按第一个不同字节提前返回（签名比对用）。
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn url_encode(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' {
                (b as char).to_string()
            } else {
                format!("%{:02X}", b)
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gw(dir: &str) -> Gateway {
        let proof = ProofKey::generate();
        let b64 = proof.to_base64();
        Gateway::with_proof_key(GatewayConfig::new(dir, b64), proof).unwrap()
    }

    #[test]
    fn create_check_and_get() {
        let dir = std::env::temp_dir().join(format!("relay-office-{}", rand_u64()));
        let g = gw(dir.to_str().unwrap());
        let docx = generate_docx("标题", &["内容".into()]).unwrap();
        g.create_file("f1", "a.docx", &docx).unwrap();

        let info = g.check_file_info("f1").unwrap();
        assert_eq!(info.base_file_name, "a.docx");
        assert_eq!(info.size, docx.len() as i64);
        assert!(info.can_write);
        let (bytes, ctype) = g.get_file_meta("f1").unwrap();
        assert_eq!(bytes, docx);
        assert!(ctype.contains("wordprocessingml"));
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn put_file_bumps_version() {
        let dir = std::env::temp_dir().join(format!("relay-office-{}", rand_u64()));
        let g = gw(dir.to_str().unwrap());
        let docx = generate_docx("v1", &[]).unwrap();
        let f1 = g.create_file("f2", "a.docx", &docx).unwrap();
        let docx2 = generate_docx("v2", &[]).unwrap();
        let f2 = g.put_file("f2", &docx2, None).unwrap();
        assert_ne!(f1.version, f2.version);
        assert_eq!(g.capability_extract("f2").unwrap(), "v2");
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn lock_conflict_enforced() {
        let dir = std::env::temp_dir().join(format!("relay-office-{}", rand_u64()));
        let g = gw(dir.to_str().unwrap());
        let docx = generate_docx("x", &[]).unwrap();
        g.create_file("f3", "a.docx", &docx).unwrap();
        g.lock("f3", "lock-A").unwrap();
        assert!(matches!(
            g.put_file("f3", &docx, Some("lock-B")),
            Err(GatewayError::LockConflict(_))
        ));
        assert!(g.put_file("f3", &docx, Some("lock-A")).is_ok());
        g.unlock("f3", "lock-A").unwrap();
        assert!(g.put_file("f3", &docx, None).is_ok());
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn state_survives_gateway_restart() {
        let dir = std::env::temp_dir().join(format!("relay-office-restart-{}", rand_u64()));
        let proof = ProofKey::generate();
        let b64 = proof.to_base64();
        {
            let g = Gateway::with_proof_key(GatewayConfig::new(&dir, b64.clone()), proof.clone()).unwrap();
            let docx = generate_docx("重启可见", &[]).unwrap();
            g.create_file("persist1", "keep.docx", &docx).unwrap();
            g.lock("persist1", "lock-X").unwrap();
        } // 原 Gateway 释放
        // 用全新 Gateway 实例（模拟进程重启）加载同一目录
        let g2 = Gateway::with_proof_key(GatewayConfig::new(&dir, b64), proof).unwrap();
        let info = g2.check_file_info("persist1").unwrap();
        assert_eq!(info.base_file_name, "keep.docx");
        assert_eq!(g2.capability_extract("persist1").unwrap(), "重启可见");
        // 锁状态也恢复：错误 lock 应冲突
        let docx = generate_docx("x", &[]).unwrap();
        assert!(matches!(
            g2.put_file("persist1", &docx, Some("wrong-lock")),
            Err(GatewayError::LockConflict(_))
        ));
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn callback_saved_persists_fetched_bytes() {
        let dir = std::env::temp_dir().join(format!("relay-office-{}", rand_u64()));
        let g = gw(dir.to_str().unwrap());
        let docx = generate_docx("old", &[]).unwrap();
        g.create_file("f4", "a.docx", &docx).unwrap();
        let new_docx = generate_docx("new", &[]).unwrap();
        let cb = EditCallback {
            status: 2,
            url: Some("http://ds/cache/new.docx".into()),
            key: None,
            users: None,
            actions: None,
        };
        g.handle_callback("f4", &cb, |_url| Ok(new_docx.clone())).unwrap();
        assert_eq!(g.capability_extract("f4").unwrap(), "new");
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn capabilities_fill_and_formula() {
        let dir = std::env::temp_dir().join(format!("relay-office-{}", rand_u64()));
        let g = gw(dir.to_str().unwrap());
        let mut values = std::collections::BTreeMap::new();
        values.insert("name".into(), "Alice".into());
        g.capability_generate_xlsx(
            "f5",
            "t.xlsx",
            "表",
            &["姓名".into()],
            &[vec!["{{name}}".into()]],
        )
        .unwrap();
        g.capability_fill_template("f5", "t.xlsx", &values).unwrap();
        let text = g.capability_extract("f5").unwrap();
        assert!(text.contains("Alice"));
        g.capability_write_formula("f5", "B2", "SUM(A1:A1)").unwrap();
        fs::remove_dir_all(dir).ok();
    }
}
