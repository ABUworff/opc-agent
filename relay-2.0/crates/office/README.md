# 人类用在线编辑器 — 成熟方案、实现与合并指南

> 本轮交付：可编译可测试的 **WOPI 网关 Rust crate**（`relay-office`），让浏览器里像 Google Docs 一样编辑 Word/Excel/PPT。
> 配套上下文引擎 `relay-context`。两份代码都在 `/workspace`，明日合并即可。

---

## 0. 一句话结论

**选 ONLYOFFICE Document Server（自托管）+ 自研 Rust WOPI 网关**。ONLYOFFICE 是 OOXML（.docx/.xlsx/.pptx）保真度最高、最成熟的开源在线编辑器（7.1k star、AGPL-3.0、9.4 版取消并发限制），通过标准 WOPI 协议接入，把编辑器当独立服务部署，文件与业务逻辑完全掌握在自己手里。

---

## 1. 为什么是 ONLYOFFICE（不是 Collabora / LibreOffice / 纯前端编辑器）

| 方案 | OOXML 保真 | 形态 | 接入成本 | 结论 |
|---|---|---|---|---|
| **ONLYOFFICE Docs** | ⭐ 最高（原生 OOXML，无转换损耗） | 独立 Docker 服务 + WOPI/API | 低（WOPI 标准协议） | **首选** |
| Collabora Online | 高（LibreOffice 引擎，ODF 更强） | 独立服务 + WOPI | 中高（WOPI 门槛高、复杂文档隔离更好） | 备选：ODF 为主/重安全渲染 |
| LibreOffice 桌面 | 高 | 桌面 App | 需远程桌面，无原生 Web 协作 | 不适合跨设备浏览器访问 |
| 纯前端编辑器（Tiptap/SheetJS 等） | 低（复杂格式/公式/PPT 难） | 纯 JS | 看似低，做全三种格式其实极高 | 不现实 |

**关键事实**（已联网核实）：
- ONLYOFFICE 9.4 社区版取消了老的 20 并发连接限制，单进程架构、去掉 RabbitMQ/DB 依赖。
- 支持实时协作、光标、批注、修订、宏、PDF 表单；MIT 类能力用起来就是完整编辑器。
- 7.1k star、2026-11 仍在活跃更新。AGPL-3.0（社区版）。

> 注意：AGPL-3.0 若对外提供网络服务需开源整体；内部使用不受影响。若介意可评估商业授权。

---

## 2. 架构

```
┌─────────────────────────────────────────────────────────┐
│  浏览器（任意设备：手机/平板/桌面）                        │
│  Relay React 画布 + OfficeEditor.tsx (iframe/docs-api.js)│
└──────────────────────┬──────────────────────────────────┘
                       │ HTTPS
┌──────────────────────▼──────────────────────────────────┐
│  relay-office WOPI 网关 (Rust, tiny_http)                │
│  • CheckFileInfo/GetFile/PutFile/Lock/Unlock             │
│  • Proof key(JWT) 校验  • 文件锁 + 版本  • 编辑回调       │
│  • 四类能力：读取提取 / 生成 / 模板填充 / 表格公式        │
│  • 文件落盘 + .meta.json 元数据（重启恢复）              │
└──────────────────────┬──────────────────────────────────┘
                       │ WOPI 协议
┌──────────────────────▼──────────────────────────────────┐
│  ONLYOFFICE Document Server (Docker, :9980)              │
│  • 编辑器 UI（Writer/Spreadsheet/Presentation）          │
│  • 实时协作引擎  • 文档转换                              │
└─────────────────────────────────────────────────────────┘
```

**为什么网关不用 axum**：WOPI 是低频回调（每文件几个请求），tiny_http 单二进制、依赖少、编译快，挂机环境友好；项目零外部数据库。

---

## 3. 交付物清单

| 文件 | 作用 |
|---|---|
| `/workspace/relay-office/Cargo.toml` | crate 定义 + 依赖 |
| `src/lib.rs` | 公共 API |
| `src/proof.rs` | WOPI proof key（HS256）校验 + 密钥轮换 + 过期检测 |
| `src/wopi.rs` | CheckFileInfo / EditCallback / CallbackStatus 数据模型 |
| `src/engine.rs` | 网关核心：文件存储、锁、版本、四类能力、重启恢复 |
| `src/doc.rs` | docx/xlsx/pptx 文本提取 + 生成 + 模板填充 + 公式（纯 zip+OOXML，零重依赖） |
| `src/error.rs` | 错误 → WOPI HTTP 状态码映射 |
| `src/bin/gateway.rs` | HTTP 服务（WOPI 端点路由） |
| `tests/e2e.rs` | 端到端 HTTP 测试 |
| `deploy/docker-compose.yml` | ONLYOFFICE + 网关一键部署 |
| `deploy/Dockerfile.gateway` | 网关镜像 |
| `deploy/OfficeEditor.tsx` | React 前端接入示例 |
| `deploy/README.md` | 部署说明 |

---

## 4. 测试状态（全部通过）

```
cargo test -p relay-office        # 38 passed / 0 failed
  单元测试 21 项    ✅  proof 校验/过期/轮换、锁冲突、版本递增、回调保存、
                         重启恢复、四类能力、access_token 绑定文件、http_get
  二进制测试 3 项   ✅  percent_decode / fetch_url 拒绝非 http 与参数注入 / 真实 HTTP 下载
  端到端 HTTP 3 项  ✅  真实进程 → CheckFileInfo → GetFile → PutFile → Lock → 回调 → Unlock，
                         以及错文件 token / 坏 proof / 过期时间戳 / 缺 proof 头 / insecure 模式
  MCP 工具 3 项     ✅  11 个工具清单 + create_docx→read→put→lock→unlock 全链路 + xlsx/公式/模板
  回归证据 8 项     ✅  HANDOFF §3.3 的 1–6、10 条已修 bug 各一条测试
```

端到端测试不依赖 /tmp、curl 或固定端口：用 `tempfile` 建临时目录、进程内自写的最小 HTTP
客户端直连 `127.0.0.1:<OS 分配的端口>`，Windows 上无需任何外部命令即可真跑。

---

## 5. 编译 & 运行

```bash
cd /workspace/relay-office
cargo test -p relay-office      # 38 项测试

# 本地跑网关
export WOPI_PROOF_KEY=$(openssl rand -base64 32)
WOPI_PORT=8080 WOPI_ROOT=./docs cargo run --bin wopi-gateway

# 一键部署（含 ONLYOFFICE）
cd deploy && docker compose up -d
```

镜像已配置国内源（`~/.cargo/config.toml` → USTC），`cargo fetch` 可正常拉取。

---

## 6. 与那边的合并指南

**合并方需要知道的**：

1. **依赖边界**：`relay-office` 是独立 crate，只依赖 `tiny_http/serde/serde_json/sha2/hmac/base64/zip/chrono`，与 Rust 后端主工程通过 `use relay_office::Gateway` 进程内调用，或经 HTTP/MCP 调用。
2. **接入方式二选一**：
   - 进程内：Rust 后端直接 `Gateway::new(cfg)`，调 `capability_extract/generate_docx/...`（零 HTTP）。
   - 服务化：启动 `wopi-gateway` 二进制，前端 iframe 走 WOPI（本方案默认）。
3. **密钥共享**：`WOPI_PROOF_KEY` 网关与 ONLYOFFICE 必须一致；`JWT_SECRET` 是 ONLYOFFICE 自己的。生产都从环境变量注入，别硬编码。
4. **安全**：proof 校验默认开启，生产不要设 `WOPI_ALLOW_INSECURE`（只有显式设 1 才关闭，且启动会 warn）；再配 `IP_FILTER_RULES` 只放行你的 WOPI host。access_token 由 `Gateway::issue_token` 按 file id 签名、24h 过期，换文件即失效。
5. **AGPL 注意**：ONLYOFFICE 社区版 AGPL-3.0，对外网络服务需评估开源义务；内部使用无碍。

---

## 7. 与上下文引擎的关系

两个 crate 都放 `/workspace`，职责分离、互不依赖：

| crate | 解决什么 | 形态 |
|---|---|---|
| `relay-context` | Agent 多轮执行不重复 read、上下文持续写入 | 库 + MCP server（15 工具） |
| `relay-office` | 人类在浏览器编辑 Office + 四类文档能力 | 库 + WOPI HTTP 网关 |

合并后可统一挂到同一 Rust 后端：context 管 Agent 的"脑"，office 管文档的"手"。

---

## 8. 已知边界

- 文本提取用自研 OOXML 解析（zip+XML），覆盖常见场景；极复杂排版（文本框嵌套、图表）建议接 `office_oxide`（5-10x 快、97.3% 打开率）做增强，但那是可选升级。
- 生成能力产出的是**结构正确的最小 OOXML**，适合报表/合同/表格；复杂样式模板建议用现成 .docx 模板 + `fill_template`。
- 实时协作依赖 ONLYOFFICE 服务本身，网关只管文件持久化。
- `fetch_url` 走自写 `http_get`（只允许 http(s)，无 curl 子进程，url 不会拼进命令行，杜绝参数注入）。
