# 工具层合规与成本实测

## 当前公开工具面

- canonical 公开入口：**57**。
- 第一层常驻：`look / read / write / tools.search`，不多不少。
- 旧名兼容：18 个旧入口只存在决策 resolver 输入层，不进入公开 catalog、BM25、registry、设置或 MCP 工具目录。
- `doc.export(format)` 统一保留 DOCX / XLSX / PPTX 导出；旧 `xlsx.export` / `pptx.export` 经 resolver 映射。

## 合规套件

```bash
npm run conformance
```

当前 **11/11**：

| # | 检查 | 结果 |
|---|---|---|
| 1 | 注册表覆盖全部工具 | 57/57 |
| 2 | manifest 字段完整 | 通过 |
| 3 | 七方法齐全 | 通过 |
| 4 | schema 可序列化 | 通过 |
| 5 | describe 有用人话 | 通过 |
| 6 | limits 有界 | 通过 |
| 7 | capabilities 非空 | 通过 |
| 8 | 名称唯一且可寻址 | 通过 |
| 9 | 公开目录恰好 57 且无旧名 | 57/57 |
| 10 | 第一层只广播四入口 | 通过 |
| 11 | 18 个旧名全部经 resolver 保留 | 通过 |

## 行为回归

- TypeScript node / web：0 错误。
- selftest：**67/67**。新增覆盖公开数量、18 个旧名、Word 旧名不递归、真实模型常见 `body` 参数写入正文。
- 完整 smoke（旧 fake-LLM 决策经 resolver）：**verdict 7/7**。
- 真实 Agent：隔离 Relay 使用且仅使用 `deepseek-flash`；第二轮账本 19 次 `llm.call` 的 model 全为 `deepseek-flash`。最终 source 卡标题 `real-flash-body`、正文 `canonical-body-ok` 均已从 `canvas.json` 读回确认。

## 实测中发现并修复

1. 旧 `doc.append/replace/insert` → `write(office)` → 旧 doc 回调曾形成递归并导致 smoke 栈溢出。现 Office 内部直接调用 `docWrite`，新增回归和完整 smoke 均通过。
2. 真实 flash 首次用 `body` 写字段，旧实现静默产空正文。现兼容 `body → content`，并在 `write` schema 明确 `add.label/content`；真实复测落盘正确。

证据：`_work/relay-completion/evidence/01-tools/`。密钥不进入本文、源码或证据。
