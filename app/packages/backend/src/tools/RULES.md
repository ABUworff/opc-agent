# 工具使用规则（ruler）

> 依据：工具规范 v1.0 §6。agent 每次调工具前读本文件。

## 1. 选择规则
1. 先找细致工具（tier=specific）精确处理当前任务。
2. 细致失败或不适用 → 切通用兜底（tier=general）。
3. 通用也失败 → 报错 + 写 trace + 人工介入；写类工具不重试。

## 2. 调用顺序
来客(trigger) → 营销(marketing) → 秘书(secretary) → 开发(dev) → 校验(audit) → 写产物(write_artifact)。
不跳步、不倒序。

## 3. 前置条件
- `write_artifact` 前必须有 `audit_check` 通过结论（T5 实现）。
- 所有写类工具必须带 session_id + tenant_id。
- 跨分片只走消息总线 / 工具调用，禁止直接改别片内部状态。

## 4. 禁止事项
- 禁止绕过 trace 直接调工具（统一走 traced() 包装）。
- 禁止写类工具无幂等判重（session_id + 目标路径）。
- 禁止敏感信息进工具入参或产物。
- 禁止跨租户读取：所有查询强制带 tenant_id。
- 禁止命令执行 shell:true（pwsh 用 execa args 数组，T4 实现）。

## 5. 契约校验
所有入参出参必须符合 draft-07 schema（Ajv 编译校验），additionalProperties:false。
不符合即拒绝，返回归类错误码，不抛原生异常。
