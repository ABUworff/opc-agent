//! 工具注册表：把本地 primitive 与三条 MCP 链路的工具描述合并成一份模型可见的工具表。
//!
//! 每个工具都带真正的执行入口（`Invoker`），注册表既能给模型生成 `tools` 参数，
//! 也能直接执行 `tool_call`——不存在「只有描述、调用就假装成功」的壳。

use crate::mcp_client::{McpClient, McpError};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;

/// 工具来源：本地 primitive / 某个 MCP 服务。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolSource {
    Builtin,
    Mcp,
}

impl ToolSource {
    pub fn as_str(self) -> &'static str {
        match self {
            ToolSource::Builtin => "builtin",
            ToolSource::Mcp => "mcp",
        }
    }
}

pub type LocalHandler = Arc<dyn Fn(&Value) -> Result<Value, String> + Send + Sync>;

#[derive(Clone)]
enum Invoker {
    Local(LocalHandler),
    Mcp { client: Arc<McpClient>, tool: String },
}

/// 一个可执行工具：描述（给模型）+ 入口（给循环）。
#[derive(Clone)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub source: ToolSource,
    invoker: Invoker,
}

impl std::fmt::Debug for ToolSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ToolSpec")
            .field("name", &self.name)
            .field("source", &self.source)
            .field("schema", &self.input_schema)
            .finish()
    }
}

impl ToolSpec {
    /// 本地工具（doc/export primitive、测试替身等）。
    pub fn local(
        name: impl Into<String>,
        description: impl Into<String>,
        input_schema: Value,
        handler: impl Fn(&Value) -> Result<Value, String> + Send + Sync + 'static,
    ) -> Self {
        Self {
            name: name.into(),
            description: description.into(),
            input_schema,
            source: ToolSource::Builtin,
            invoker: Invoker::Local(Arc::new(handler)),
        }
    }

    /// 把 MCP `tools/list` 返回的一条描述绑定到 spawn 出来的子进程上。
    pub fn from_mcp(client: Arc<McpClient>, descriptor: &Value) -> Result<Self, McpError> {
        let name = descriptor
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| McpError::Protocol("tools/list 返回项缺少 name".into()))?
            .to_string();
        let description = descriptor
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let input_schema = descriptor
            .get("inputSchema")
            .cloned()
            .unwrap_or_else(|| json!({ "type": "object" }));
        Ok(Self {
            name: name.clone(),
            description,
            input_schema,
            source: ToolSource::Mcp,
            invoker: Invoker::Mcp { client, tool: name },
        })
    }

    /// 模型侧工具描述（Anthropic / OpenAI 共用的三字段形状）。
    pub fn descriptor(&self) -> Value {
        json!({
            "name": self.name,
            "description": self.description,
            "inputSchema": self.input_schema,
        })
    }

    pub fn call(&self, args: &Value) -> Result<Value, String> {
        match &self.invoker {
            Invoker::Local(handler) => handler(args),
            Invoker::Mcp { client, tool } => client
                .tools_call(tool, args.clone())
                .map_err(|err| err.to_string()),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ToolError {
    #[error("未知工具：{0}")]
    Unknown(String),
    #[error("工具 {name} 执行失败：{message}")]
    Failed { name: String, message: String },
}

/// 有序工具表；同名注册以新描述为准（方便后面 merge 覆盖）。
#[derive(Default, Debug, Clone)]
pub struct ToolRegistry {
    tools: BTreeMap<String, ToolSpec>,
}

impl ToolRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&mut self, spec: ToolSpec) -> &mut Self {
        self.tools.insert(spec.name.clone(), spec);
        self
    }

    pub fn len(&self) -> usize {
        self.tools.len()
    }

    pub fn is_empty(&self) -> bool {
        self.tools.is_empty()
    }

    pub fn names(&self) -> Vec<&str> {
        self.tools.keys().map(String::as_str).collect()
    }

    pub fn get(&self, name: &str) -> Option<&ToolSpec> {
        self.tools.get(name)
    }

    pub fn descriptors(&self) -> Vec<Value> {
        self.tools.values().map(ToolSpec::descriptor).collect()
    }

    /// 模型给出的 tool_call 落地点；未知工具和工具内部错误都变成可回灌的错误文本。
    pub fn call(&self, name: &str, args: &Value) -> Result<Value, ToolError> {
        let Some(spec) = self.tools.get(name) else {
            return Err(ToolError::Unknown(name.to_string()));
        };
        spec.call(args).map_err(|message| ToolError::Failed {
            name: name.to_string(),
            message,
        })
    }

    /// 合并一个 MCP 服务的全部工具（先 initialize，再 tools/list）。
    pub fn merge_mcp(&mut self, client: Arc<McpClient>) -> Result<usize, McpError> {
        client.initialize()?;
        let tools = client.tools_list()?;
        let mut count = 0;
        for descriptor in tools {
            self.register(ToolSpec::from_mcp(Arc::clone(&client), &descriptor)?);
            count += 1;
        }
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry() -> ToolRegistry {
        let mut reg = ToolRegistry::new();
        reg.register(ToolSpec::local(
            "doc.read",
            "读文件",
            json!({ "type": "object", "properties": { "path": { "type": "string" } } }),
            |args| {
                let path = args.get("path").and_then(Value::as_str).unwrap_or("");
                if path.is_empty() {
                    return Err("缺少 path".into());
                }
                Ok(json!({ "path": path, "text": "hello" }))
            },
        ));
        reg
    }

    #[test]
    fn descriptor_keeps_model_shape() {
        let reg = registry();
        let descriptors = reg.descriptors();
        assert_eq!(descriptors.len(), 1);
        assert_eq!(descriptors[0]["name"], "doc.read");
        assert_eq!(descriptors[0]["inputSchema"]["type"], "object");
    }

    #[test]
    fn call_routes_to_handler_and_reports_errors() {
        let reg = registry();
        let ok = reg.call("doc.read", &json!({ "path": "a.txt" })).unwrap();
        assert_eq!(ok["text"], "hello");
        let missing = reg.call("doc.read", &json!({})).unwrap_err();
        assert!(missing.to_string().contains("缺少 path"));
        let unknown = reg.call("nope", &json!({})).unwrap_err();
        assert!(matches!(unknown, ToolError::Unknown(_)));
    }

    #[test]
    fn same_name_replaces_description() {
        let mut reg = registry();
        reg.register(ToolSpec::local("doc.read", "新描述", json!({}), |_| Ok(json!({}))));
        assert_eq!(reg.len(), 1);
        assert_eq!(reg.get("doc.read").unwrap().description, "新描述");
    }
}
