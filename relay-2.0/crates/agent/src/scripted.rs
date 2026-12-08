//! 测试用模型：按顺序吐出预先写好的响应，并记录收到的请求。

use crate::model::{ModelClient, ModelError, ModelFuture, ModelRequest, ModelResponse};
use std::sync::Mutex;

#[derive(Default)]
pub struct ScriptedModel {
    name: String,
    responses: Mutex<Vec<ModelResponse>>,
    requests: Mutex<Vec<ModelRequest>>,
}

impl ScriptedModel {
    pub fn new(responses: Vec<ModelResponse>) -> Self {
        Self {
            name: "scripted".into(),
            responses: Mutex::new(responses),
            requests: Mutex::new(Vec::new()),
        }
    }

    /// 只回一句最终文本（单轮、无工具调用）。
    pub fn single(content: impl Into<String>) -> Self {
        Self::new(vec![ModelResponse::text(content)])
    }

    pub fn push(&self, response: ModelResponse) {
        if let Ok(mut responses) = self.responses.lock() {
            responses.push(response);
        }
    }

    /// 已收到的请求快照（断言 system / messages / tools 用）。
    pub fn requests(&self) -> Vec<ModelRequest> {
        self.requests
            .lock()
            .map(|requests| requests.clone())
            .unwrap_or_default()
    }

    pub fn remaining(&self) -> usize {
        self.responses.lock().map(|r| r.len()).unwrap_or(0)
    }

    pub fn named(mut self, name: impl Into<String>) -> Self {
        self.name = name.into();
        self
    }
}

impl ModelClient for ScriptedModel {
    fn complete<'a>(&'a self, request: &'a ModelRequest) -> ModelFuture<'a> {
        Box::pin(async move {
            let count = {
                let mut requests = self
                    .requests
                    .lock()
                    .map_err(|_| ModelError::Protocol("ScriptedModel 请求锁中毒".into()))?;
                requests.push(request.clone());
                requests.len()
            };
            let mut responses = self
                .responses
                .lock()
                .map_err(|_| ModelError::Protocol("ScriptedModel 脚本锁中毒".into()))?;
            if responses.is_empty() {
                return Err(ModelError::ScriptExhausted(count));
            }
            Ok(responses.remove(0))
        })
    }

    fn name(&self) -> &str {
        &self.name
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::ChatMessage;

    #[tokio::test]
    async fn records_requests_and_errors_when_exhausted() {
        let model = ScriptedModel::single("done");
        let request = ModelRequest::new("sys", vec![ChatMessage::user("hi")]);
        let first = model.complete(&request).await.unwrap();
        assert_eq!(first.content.as_deref(), Some("done"));
        let second = model.complete(&request).await.unwrap_err();
        assert!(matches!(second, ModelError::ScriptExhausted(2)));
        assert_eq!(model.requests().len(), 2);
        assert_eq!(model.requests()[0].system, "sys");
    }
}
