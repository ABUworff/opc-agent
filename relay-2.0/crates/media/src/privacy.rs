//! 隐私确认：首次把内容外发给外部服务（TTS 等）前必须显式确认。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyAck {
    pub at: i64,
    pub version: String,
}

pub struct PrivacyStore {
    file: PathBuf,
    acks: BTreeMap<String, PrivacyAck>,
}

impl PrivacyStore {
    pub fn new(file: impl Into<PathBuf>) -> Self {
        let file = file.into();
        let acks = fs::read_to_string(&file)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        Self { file, acks }
    }

    pub fn get(&self, capability: &str, version: &str) -> Option<&PrivacyAck> {
        self.acks
            .get(capability)
            .filter(|ack| ack.version == version)
    }

    pub fn set(&mut self, capability: &str, version: &str) -> PrivacyAck {
        let ack = PrivacyAck {
            at: now_ms(),
            version: version.into(),
        };
        self.acks.insert(capability.to_string(), ack.clone());
        if let Some(dir) = Path::new(&self.file).parent() {
            let _ = fs::create_dir_all(dir);
        }
        let _ = fs::write(
            &self.file,
            serde_json::to_string_pretty(&self.acks).unwrap_or_default(),
        );
        ack
    }

    pub fn requires(&self, capability: &str, version: &str) -> bool {
        self.get(capability, version).is_none()
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
