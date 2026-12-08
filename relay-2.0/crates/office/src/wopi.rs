//! WOPI 协议数据模型：CheckFileInfo 响应、编辑回调等。

use serde::{Deserialize, Serialize};

/// WOPI CheckFileInfo 响应体。字段对齐 ONLYOFFICE/微软 WOPI 规范。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckFileInfo {
    pub base_file_name: String,
    pub size: i64,
    /// 版本字符串，文件变化时必须改变且不重复。
    pub version: String,
    pub owner_id: String,
    pub user_id: String,
    pub user_friendly_name: String,
    pub can_write: bool,
    pub can_read: bool,
    pub supports_update: bool,
    pub supports_locks: bool,
    pub supports_rename: bool,
    pub user_can_rename: bool,
    pub read_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_message_origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub close_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_extension: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_modified_time: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub breadcrumb_doc_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub breadcrumb_folder_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub breadcrumb_brand_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enable_insert_remote_image: Option<bool>,
}

impl CheckFileInfo {
    /// 构造一份可编辑文件的默认信息。
    pub fn editable(name: impl Into<String>, size: i64, version: impl Into<String>) -> Self {
        let name = name.into();
        let ext = std::path::Path::new(&name)
            .extension()
            .map(|e| format!(".{}", e.to_string_lossy()));
        Self {
            base_file_name: name.clone(),
            size,
            version: version.into(),
            owner_id: "owner".into(),
            user_id: "user".into(),
            user_friendly_name: "本地用户".into(),
            can_write: true,
            can_read: true,
            supports_update: true,
            supports_locks: true,
            supports_rename: true,
            user_can_rename: true,
            read_only: false,
            post_message_origin: None,
            close_url: None,
            file_extension: ext,
            last_modified_time: None,
            breadcrumb_doc_name: Some(name),
            breadcrumb_folder_name: Some("我的文档".into()),
            breadcrumb_brand_name: Some("Relay".into()),
            enable_insert_remote_image: Some(true),
        }
    }

    /// 只读预览版本。
    pub fn readonly(mut self) -> Self {
        self.can_write = false;
        self.read_only = true;
        self.supports_update = false;
        self.user_can_rename = false;
        self
    }
}

/// ONLYOFFICE 编辑回调 status。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CallbackStatus {
    /// 0：正在编辑（用户还在改）
    Editing = 0,
    /// 1：已就绪可保存
    ReadyForSaving = 1,
    /// 2：已完成编辑并保存
    Saved = 2,
    /// 3：保存错误
    SaveError = 3,
    /// 4：无变更
    NoChanges = 4,
}

impl CallbackStatus {
    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            0 => Some(Self::Editing),
            1 => Some(Self::ReadyForSaving),
            2 => Some(Self::Saved),
            3 => Some(Self::SaveError),
            4 => Some(Self::NoChanges),
            _ => None,
        }
    }

    /// 是否需要把 ONLYOFFICE 回传的文件写回 host。
    pub fn should_persist(&self) -> bool {
        matches!(self, Self::ReadyForSaving | Self::Saved)
    }
}

/// ONLYOFFICE POST 到 callbackUrl 的请求体。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EditCallback {
    pub status: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub users: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actions: Option<Vec<serde_json::Value>>,
}

impl EditCallback {
    pub fn status_enum(&self) -> Option<CallbackStatus> {
        CallbackStatus::from_i32(self.status)
    }
}

/// 网关返回给 ONLYOFFICE 的回调确认。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CallbackAck {
    pub error: i32,
}

impl CallbackAck {
    pub fn ok() -> Self {
        Self { error: 0 }
    }
}
