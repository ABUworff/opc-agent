/* opc-agent 设置窗口原型 · 页面结构与示例数据
   结构依据需求 §3（14 个一级项）与 §4（每页内容与控件）。 */
window.OPC = {
  navGroups: [
    { id: "basic", name: "基础" },
    { id: "agent", name: "智能体" },
    { id: "ability", name: "能力" },
    { id: "data", name: "数据" }
  ],

  pages: [
    /* ───────── 1 通用 ───────── */
    {
      id: "general", name: "通用", group: "basic", icon: "gear",
      desc: "启动、窗口、语言、数据目录、代理与更新",
      sections: [
        { t: "启动与窗口", rows: [
          { t: "switch", id: "autoLaunch", label: "开机自启", desc: "开机后自动启动 Owner 工作台", v: true, note: "立即生效" },
          { t: "switch", id: "startMinimized", label: "启动时最小化", desc: "启动后直接进托盘，不弹主窗口", v: false },
          { t: "switch", id: "singleInstance", label: "单实例运行", desc: "再次启动时聚焦已有窗口", v: true },
          { t: "select", id: "onClose", label: "关闭主窗口时", desc: "决定主窗口关闭后的行为", v: "驻留托盘", options: ["退出应用", "驻留托盘", "隐藏到托盘"] }
        ] },
        { t: "语言与地区", rows: [
          { t: "select", id: "lang", label: "界面语言", desc: "界面文案与系统提示语言", v: "简体中文", options: ["简体中文", "繁體中文", "English"] },
          { t: "select", id: "tz", label: "时区", desc: "影响每日汇总与心跳时间", v: "(GMT+8) 北京", options: ["(GMT+8) 北京", "(GMT+0) 协调世界时", "(GMT-5) 纽约"] },
          { t: "select", id: "dateFmt", label: "日期格式", desc: "列表与报告中的日期显示方式", v: "2026-12-09", options: ["2026-12-09", "2026/12/09", "09/12/2026"] }
        ] },
        { t: "数据目录", rows: [
          { t: "path", id: "dataDir", label: "数据目录", desc: "员工产物、会话、记忆与数据库的落盘位置", v: "%LOCALAPPDATA%/opc-agent/data", actions: ["打开目录", "更改目录"], restart: "更改后需要重启才能完全生效" }
        ] },
        { t: "网络", rows: [
          { t: "select", id: "proxyMode", label: "代理模式", desc: "决定所有出网请求的路由方式", v: "跟随系统", options: ["跟随系统", "直连", "自定义"] },
          { t: "text", id: "proxyAddr", label: "代理地址", desc: "仅在代理模式为「自定义」时生效", v: "http://127.0.0.1:7890", disabled: true },
          { t: "action", id: "testProxy", label: "测试连接", desc: "向目标地址发一次 HEAD 请求，不带任何业务内容", btn: "测试连接", kind: "testProxy" }
        ] },
        { t: "本机账户", rows: [
          { t: "info", id: "account", label: "当前 Windows 用户", desc: "当前为单机单用户，暂不支持多账户", v: "WIN10-PROD\\owner" }
        ] },
        { t: "更新", rows: [
          { t: "switch", id: "autoCheck", label: "自动检查更新", desc: "每日一次，命中时静默下载安装包", v: true },
          { t: "select", id: "channel", label: "更新通道", desc: "预览通道可能不稳定", v: "稳定", options: ["稳定", "预览"] },
          { t: "action", id: "checkNow", label: "立即检查更新", desc: "手动触发一次版本检查", btn: "立即检查", kind: "checkUpdate" }
        ] }
      ]
    },

    /* ───────── 2 用户界面 ───────── */
    {
      id: "ui", name: "用户界面", group: "basic", icon: "palette",
      desc: "主题、缩放、密度、字体、动效与无障碍",
      sections: [
        { t: "外观", rows: [
          { t: "seg", id: "theme", label: "主题", desc: "深色、浅色或跟随系统；主窗口立即同步", v: "深色", options: ["深色", "浅色", "跟随系统"], apply: "theme" },
          { t: "swatch", id: "accent", label: "强调色", desc: "开关、选中态与链接使用它", v: "#6C8CE0" },
          { t: "select", id: "bgStyle", label: "背景风格", desc: "工作区与设置窗口的底纹", v: "毛玻璃", options: ["纯色", "毛玻璃", "用户壁纸"] }
        ] },
        { t: "布局", rows: [
          { t: "seg", id: "zoom", label: "界面缩放", desc: "产品默认 75%（与主窗口一致）；原型用 100% 便于评审", v: "100%", options: ["75%", "90%", "100%", "125%"], apply: "zoom" },
          { t: "select", id: "density", label: "密度", desc: "设置行的高度与留白", v: "标准", options: ["紧凑", "标准", "宽松"], apply: "density" }
        ] },
        { t: "字体", rows: [
          { t: "select", id: "fontFamily", label: "字体", desc: "中文优先使用系统字体", v: "系统字体", options: ["系统字体", "自定义字体"] },
          { t: "text", id: "fontSize", label: "自定义字号", desc: "例如 13.5px；仅「自定义字体」时生效", v: "13.5px", disabled: true }
        ] },
        { t: "动效", rows: [
          { t: "select", id: "motion", label: "动效", desc: "跟随系统「减少动态效果」时自动降级", v: "完整", options: ["完整", "减弱", "关闭"] }
        ] },
        { t: "辅助", rows: [
          { t: "switch", id: "grid", label: "网格参考线", desc: "显示 12 列栅格，用于对齐检查", v: false },
          { t: "switch", id: "hc", label: "高对比", desc: "提高正文与边框对比度", v: false },
          { t: "switch", id: "focusRing", label: "焦点描边", desc: "键盘操作时显示明显焦点", v: true },
          { t: "switch", id: "kbHints", label: "键盘导航提示", desc: "在控件下方显示快捷键说明", v: false }
        ] }
      ]
    },

    /* ───────── 3 快捷键 ───────── */
    {
      id: "keys", name: "快捷键", group: "basic", icon: "keyboard",
      desc: "全局快捷键、冲突检测与恢复默认",
      sections: [
        { t: "全局快捷键", desc: "点击键位可录制新键；与系统或其他快捷键冲突时不允许保存", rows: [
          { t: "keycap", id: "kSettings", label: "打开设置", desc: "打开独立设置窗口", v: "Ctrl + ," },
          { t: "keycap", id: "kPalette", label: "打开命令面板", desc: "在主窗口快速执行命令", v: "Ctrl + Shift + P" },
          { t: "keycap", id: "kAgent", label: "新建员工", desc: "创建一个 AI 员工", v: "Ctrl + N" },
          { t: "keycap", id: "kGroup", label: "新建群组", desc: "组建新的沟通群组", v: "Ctrl + G" },
          { t: "keycap", id: "kTask", label: "新建任务", desc: "派发一个新任务", v: "Ctrl + Shift + T" },
          { t: "keycap", id: "kSearch", label: "全局搜索", desc: "搜索会话、产物与记忆", v: "Ctrl + K" },
          { t: "keycap", id: "kHide", label: "隐藏主窗口", desc: "收起工作台到托盘", v: "Ctrl + H", conflict: "与系统快捷键「隐藏窗口」冲突" }
        ] },
        { t: "", rows: [
          { t: "action", id: "resetKeys", label: "恢复默认键位", desc: "把所有快捷键恢复为出厂设置", btn: "恢复默认", kind: "resetKeys" }
        ] }
      ]
    },

    /* ───────── 4 通知与调度 ───────── */
    {
      id: "notify", name: "通知与调度", group: "basic", icon: "bell",
      desc: "桌面通知、声音、免打扰、每日汇总、心跳与后台",
      sections: [
        { t: "通知", rows: [
          { t: "switch", id: "desktopNotify", label: "桌面通知", desc: "任务完成、有异常要报时弹系统通知", v: true },
          { t: "switch", id: "sound", label: "通知声音", desc: "通知到达时播放提示音", v: true },
          { t: "slider", id: "volume", label: "通知音量", desc: "不影响系统其他音源", v: 60 },
          { t: "select", id: "tone", label: "提示音", desc: "系统内置提示音", v: "轻点", options: ["轻点", "提示", "钟声", "无声"] }
        ] },
        { t: "免打扰", rows: [
          { t: "switch", id: "dnd", label: "免打扰时段", desc: "时段内的普通通知只进日志", v: true },
          { t: "time", id: "dndStart", label: "开始时间", desc: "免打扰开始", v: "22:00" },
          { t: "time", id: "dndEnd", label: "结束时间", desc: "免打扰结束", v: "07:00" },
          { t: "checks", id: "dndExcept", label: "免打扰例外", desc: "例外项始终通知", v: ["boss", "fail"], options: [["boss", "老板直接消息"], ["fail", "任务失败"], ["blocked", "被阻塞的任务"]] }
        ] },
        { t: "每日汇总", rows: [
          { t: "time", id: "summaryTime", label: "汇总时间", desc: "每天定时给我一份简报", v: "09:00" },
          { t: "select", id: "summaryScope", label: "汇总内容", desc: "决定简报里写什么", v: "只报异常与阻塞", options: ["只报异常与阻塞", "全部进展", "仅异常"] }
        ] },
        { t: "心跳", desc: "定时唤醒员工检查未完成任务", rows: [
          { t: "switch", id: "heartbeat", label: "启用心跳", desc: "按间隔唤醒员工自主推进", v: true },
          { t: "select", id: "hbInterval", label: "心跳间隔", desc: "间隔越短越耗电", v: "15 分钟", options: ["5 分钟", "15 分钟", "30 分钟", "60 分钟"] },
          { t: "text", id: "hbWindow", label: "活跃时段", desc: "只在时段内唤醒", v: "09:00-22:00" },
          { t: "switch", id: "hbIdle", label: "空闲时也唤醒", desc: "电脑空闲时仍允许 Agent 推进", v: false }
        ] },
        { t: "后台", rows: [
          { t: "switch", id: "tray", label: "最小化到托盘", desc: "关闭窗口后保留进程", v: true },
          { t: "switch", id: "keepAwake", label: "保持电脑唤醒", desc: "仅在 Agent 正在工作时保持", v: false },
          { t: "switch", id: "stopOnExit", label: "退出时停止 Agent", desc: "关闭应用后不再继续跑任务", v: true }
        ] }
      ]
    },

    /* ───────── 5 智能体与组织 ───────── */
    {
      id: "org", name: "智能体与组织", group: "agent", icon: "users",
      desc: "员工、部门、上下级、群组、通信规则与模板",
      tabs: [
        { id: "staff", name: "员工" },
        { id: "dept", name: "部门" },
        { id: "group", name: "群组" },
        { id: "comm", name: "通信规则" },
        { id: "tpl", name: "模板" }
      ],
      sections: [
        { t: "", tab: "staff", rows: [
          { t: "custom", kind: "employees" }
        ] },
        { t: "", tab: "dept", rows: [
          { t: "custom", kind: "departments" }
        ] },
        { t: "", tab: "group", rows: [
          { t: "custom", kind: "groups" }
        ] },
        { t: "通信规则", tab: "comm", rows: [
          { t: "select", id: "commPeer", label: "同级之间", desc: "同部门同级员工的私聊权限", v: "可私聊", options: ["可私聊", "禁止"] },
          { t: "select", id: "commUp", label: "上下级之间", desc: "员工向直属上级汇报的权限", v: "可私聊", options: ["可私聊", "禁止"] },
          { t: "select", id: "commCross", label: "跨部门", desc: "不同部门之间的协作方式", v: "可私聊", options: ["可私聊", "禁止"] },
          { t: "num", id: "commRate", label: "消息速率限制", desc: "单个员工每分钟最多发出的消息数", v: 20, unit: "条/分钟" },
          { t: "switch", id: "commVisible", label: "沟通对老板可见", desc: "所有员工之间的消息都进入我的会话", v: true }
        ] },
        { t: "", tab: "tpl", rows: [
          { t: "custom", kind: "templates" }
        ] }
      ]
    },

    /* ───────── 6 任务与目标 ───────── */
    {
      id: "tasks", name: "任务与目标", group: "agent", icon: "target",
      desc: "任务默认、依赖、目标、触发器、计划与 AgentSwarm",
      tabs: [
        { id: "def", name: "任务默认" },
        { id: "goal", name: "目标" },
        { id: "trig", name: "触发器" },
        { id: "plan", name: "计划" }
      ],
      sections: [
        { t: "任务默认", tab: "def", rows: [
          { t: "num", id: "concurrency", label: "默认并发任务数", desc: "同时最多跑几个任务", v: 3, unit: "个" },
          { t: "num", id: "timeout", label: "默认超时", desc: "超过时间判定为失败并回滚", v: 30, unit: "分钟" },
          { t: "num", id: "retry", label: "重试次数", desc: "失败后自动重试的次数", v: 2, unit: "次" },
          { t: "select", id: "failPolicy", label: "失败策略", desc: "重试用尽之后怎么办", v: "停下并汇报", options: ["停下并汇报", "自动降级重试", "交给上级 Agent"] },
          { t: "select", id: "priority", label: "默认优先级", desc: "新任务的初始优先级", v: "普通", options: ["普通", "高", "紧急"] }
        ] },
        { t: "依赖", tab: "def", rows: [
          { t: "switch", id: "allowDeps", label: "允许任务依赖", desc: "任务之间可以设定先后顺序", v: true },
          { t: "num", id: "maxDepth", label: "最大依赖深度", desc: "防止依赖链过长难以排查", v: 3, unit: "层" }
        ] },
        { t: "", tab: "goal", rows: [
          { t: "custom", kind: "goals" }
        ] },
        { t: "触发器", tab: "trig", rows: [
          { t: "switch", id: "trgManual", label: "手动触发", desc: "由我发起任务", v: true },
          { t: "switch", id: "trgEvent", label: "事件触发", desc: "来客、回复等业务事件触发", v: true },
          { t: "switch", id: "trgHeartbeat", label: "心跳触发", desc: "心跳唤醒时推进任务", v: true },
          { t: "switch", id: "trgWebhook", label: "Webhook 触发", desc: "外部系统通过 Webhook 派活", v: false },
          { t: "text", id: "webhookUrl", label: "Webhook 地址", desc: "仅在 Webhook 触发开启时可用", v: "http://127.0.0.1:4317/api/hooks/task", disabled: true }
        ] },
        { t: "计划", tab: "plan", rows: [
          { t: "switch", id: "allowPlan", label: "允许 Agent 生成计划", desc: "先出计划再执行", v: true },
          { t: "num", id: "maxSteps", label: "最大步骤数", desc: "单个任务的步骤上限", v: 12, unit: "步" }
        ] },
        { t: "AgentSwarm", tab: "plan", rows: [
          { t: "num", id: "maxAgents", label: "最大并行 Agent 数", desc: "一个任务最多拆给几个员工", v: 3, unit: "个" },
          { t: "select", id: "swarmPolicy", label: "汇总策略", desc: "多个 Agent 的结果怎么合并，全程自动", v: "合并去重后自动推进", options: ["合并去重后自动推进", "汇总后择优推进"] },
          { t: "select", id: "conflict", label: "冲突处理", desc: "结果互相矛盾时怎么办，不打断你", v: "取置信度更高", options: ["取置信度更高", "排队串行"] }
        ] }
      ]
    },

    /* ───────── 7 模型服务商 ───────── */
    {
      id: "providers", name: "模型服务商", group: "agent", icon: "server",
      desc: "服务商、模型、密钥、测试、路由、降级与预算",
      tabs: [
        { id: "prov", name: "服务商" },
        { id: "budget", name: "预算" },
        { id: "usage", name: "用量" }
      ],
      sections: [
        { t: "", tab: "prov", rows: [
          { t: "custom", kind: "providers" }
        ] },
        { t: "预算", tab: "budget", rows: [
          { t: "num", id: "dailyBudget", label: "每日预算", desc: "所有服务商合计", v: 20, unit: "元" },
          { t: "num", id: "monthlyBudget", label: "每月预算", desc: "超过后按「达到上限」策略处理", v: 300, unit: "元" },
          { t: "num", id: "alertThreshold", label: "告警阈值", desc: "用量达到该比例时提醒我", v: 80, unit: "%" },
          { t: "select", id: "onLimit", label: "达到上限后", desc: "预算耗尽时的行为", v: "停手并汇报", options: ["停手并汇报", "降级到更便宜的模型", "继续执行不打断"] }
        ] },
        { t: "", tab: "usage", rows: [
          { t: "custom", kind: "usage" }
        ] }
      ]
    },

    /* ───────── 8 工具与权限 ───────── */
    {
      id: "tools", name: "工具与权限", group: "agent", icon: "shield",
      desc: "工具清单、按 Agent 授权、文件与命令权限、MCP",
      tabs: [
        { id: "list", name: "工具清单" },
        { id: "auth", name: "授权矩阵" },
        { id: "exec", name: "执行策略" },
        { id: "mcp", name: "MCP" }
      ],
      sections: [
        { t: "", tab: "list", rows: [
          { t: "custom", kind: "toolsTable" }
        ] },
        { t: "", tab: "auth", rows: [
          { t: "custom", kind: "matrix" }
        ] },
        { t: "文件权限", tab: "exec", rows: [
          { t: "path", id: "fileRoot", label: "允许的文件根目录", desc: "所有读写都被限制在这些目录下", v: "%LOCALAPPDATA%/opc-agent/data", actions: ["打开目录", "更改目录"] },
          { t: "switch", id: "writeProject", label: "允许写入项目目录", desc: "允许改动仓库源码", v: false },
          { t: "num", id: "maxFileSize", label: "最大文件大小", desc: "超过此大小的文件不允许写入", v: 20, unit: "MB" }
        ] },
        { t: "命令权限", tab: "exec", rows: [
          { t: "checks", id: "cmdAllow", label: "允许执行的命令", desc: "只有白名单里的命令能跑", v: ["pwsh"], options: [["pwsh", "pwsh"], ["git", "git"], ["node", "node"], ["npm", "npm"]] },
          { t: "switch", id: "allowScripts", label: "允许执行项目脚本", desc: "允许运行仓库内的脚本文件", v: true }
        ] },
        { t: "执行方式", tab: "exec", desc: "全自动办公：员工自行决定并执行，不占用你的时间", rows: [
          { t: "info", id: "autoApprove", label: "工具请求一律自动批准", desc: "写文件、执行命令、发消息、浏览器操作都不再等你确认", v: "全自动执行" }
        ] },
        { t: "", tab: "mcp", rows: [
          { t: "custom", kind: "mcp" }
        ] }
      ]
    },

    /* ───────── 9 技能与插件 ───────── */
    {
      id: "skills", name: "技能与插件", group: "agent", icon: "sparkle",
      desc: "技能库、插件市场、权限、沙箱与版本",
      tabs: [
        { id: "sk", name: "技能" },
        { id: "pl", name: "插件" },
        { id: "sb", name: "沙箱" }
      ],
      sections: [
        { t: "", tab: "sk", rows: [
          { t: "custom", kind: "skills" }
        ] },
        { t: "", tab: "pl", rows: [
          { t: "custom", kind: "plugins" }
        ] },
        { t: "权限与沙箱", tab: "sb", rows: [
          { t: "checks", id: "sbFs", label: "可访问的文件目录", desc: "插件能读写的路径", v: ["data"], options: [["data", "数据目录"], ["plugins", "插件目录"], ["project", "项目目录"]] },
          { t: "checks", id: "sbNet", label: "可访问的网络域名", desc: "插件可以发出的请求目标", v: ["api"], options: [["api", "api.deepseek.com"], ["doc", "文档站"], ["any", "任意域名"]] },
          { t: "switch", id: "sbCmd", label: "允许执行命令", desc: "默认关闭", v: false },
          { t: "info", id: "sbShow", label: "插件工具出现在工具清单", desc: "开启后插件提供的工具可被员工调用", v: "是" }
        ] }
      ]
    },

    /* ───────── 10 记忆系统 ───────── */
    {
      id: "memory", name: "记忆系统", group: "ability", icon: "book",
      desc: "范围、写入规则、敏感信息、保留期、清理与导出",
      tabs: [
        { id: "rule", name: "规则" },
        { id: "browse", name: "记忆浏览" },
        { id: "agent", name: "记忆 Agent" }
      ],
      sections: [
        { t: "范围", tab: "rule", rows: [
          { t: "select", id: "memScope", label: "记忆范围", desc: "记忆在多大范围内共享", v: "员工", options: ["全局", "租户", "员工", "会话"] }
        ] },
        { t: "写入规则", tab: "rule", rows: [
          { t: "switch", id: "memAuto", label: "自动写入", desc: "员工自行判断是否值得记住", v: true },
          { t: "checks", id: "memCats", label: "允许写入的类别", desc: "只有这些类别可以进记忆", v: ["偏好", "事实", "进展", "决策"], options: [["偏好", "偏好"], ["事实", "事实"], ["进展", "进展"], ["决策", "决策"], ["联系人", "联系人"]] }
        ] },
        { t: "敏感信息", tab: "rule", rows: [
          { t: "checks", id: "memBlock", label: "禁止写入的类别", desc: "命中即拦截", v: ["密码", "密钥", "联系方式"], options: [["密码", "密码"], ["密钥", "密钥 / Token"], ["联系方式", "联系方式"], ["财务账号", "财务账号"]] },
          { t: "select", id: "memBlockAct", label: "命中处理", desc: "命中敏感规则后的动作", v: "拦截并丢弃", options: ["拦截并丢弃", "脱敏后写入"] }
        ] },
        { t: "保留期", tab: "rule", rows: [
          { t: "select", id: "memRetention", label: "保留期", desc: "到期后由记忆 Agent 自动清理", v: "永久", options: ["永久", "30 天", "90 天", "自定义"] },
          { t: "action", id: "memClean", label: "立即清理过期", desc: "按当前保留期规则清理一遍", btn: "立即清理", kind: "noop" }
        ] },
        { t: "", tab: "browse", rows: [
          { t: "custom", kind: "memoryList" }
        ] },
        { t: "导出与清空", tab: "browse", rows: [
          { t: "action", id: "memExportJson", label: "导出 JSON", desc: "导出全部记忆为结构化数据", btn: "导出 JSON", kind: "noop" },
          { t: "action", id: "memExportMd", label: "导出 Markdown", desc: "导出为便于阅读的文本", btn: "导出 Markdown", kind: "noop" },
          { t: "action", id: "memClear", label: "清空记忆", desc: "删除全部记忆，不可撤销", btn: "清空记忆", kind: "danger", danger: "将永久删除所有员工的记忆，无法撤销" }
        ] },
        { t: "", tab: "agent", rows: [
          { t: "info", id: "memStatus", label: "记忆 Agent 状态", desc: "负责写入校验与到期清理", v: "运行中 · 最近写入 2 分钟前" },
          { t: "info", id: "memFailed", label: "最近写入失败", desc: "失败原因会保留在会话里", v: "3 条：命中敏感词「密码」" }
        ] }
      ]
    },

    /* ───────── 11 浏览器与网络 ───────── */
    {
      id: "browser", name: "浏览器与网络", group: "ability", icon: "globe",
      desc: "引擎、Profile、可见/无头、下载、域名、Cookie 与权限",
      tabs: [
        { id: "engine", name: "引擎" },
        { id: "site", name: "域名与存储" },
        { id: "perm", name: "权限" }
      ],
      sections: [
        { t: "引擎", tab: "engine", rows: [
          { t: "select", id: "browserEngine", label: "浏览器引擎", desc: "内置 Chromium 不依赖系统浏览器", v: "内置 Chromium", options: ["内置 Chromium", "系统浏览器", "外部浏览器"] },
          { t: "select", id: "browserMode", label: "运行方式", desc: "可见窗口可以随时接管", v: "可见窗口", options: ["可见窗口", "无头"] }
        ] },
        { t: "Profile", tab: "engine", rows: [
          { t: "switch", id: "ownProfile", label: "独立 Profile", desc: "不共用系统浏览器的登录态", v: true },
          { t: "switch", id: "persistLogin", label: "持久化登录", desc: "保留 Cookie，下次不用重复登录", v: true },
          { t: "switch", id: "perAgentProfile", label: "每个 Agent 独立 Profile", desc: "员工之间的登录态互不可见", v: true }
        ] },
        { t: "路径与文件", tab: "engine", rows: [
          { t: "path", id: "downloadDir", label: "下载目录", desc: "浏览器下载的默认落盘位置", v: "%LOCALAPPDATA%/opc-agent/data/downloads", actions: ["打开目录", "更改目录"] },
          { t: "path", id: "shotDir", label: "截图目录", desc: "网页截图保存位置", v: "%LOCALAPPDATA%/opc-agent/data/shots", actions: ["打开目录", "更改目录"] },
          { t: "switch", id: "upload", label: "允许文件上传", desc: "关闭后员工无法把本地文件传到网页", v: false }
        ] },
        { t: "域名", tab: "site", rows: [
          { t: "select", id: "domainPolicy", label: "域名策略", desc: "白名单之外的站点一律拒绝", v: "白名单", options: ["白名单", "黑名单", "允许任意网页"] },
          { t: "text", id: "allowlist", label: "允许的域名", desc: "每行一个域名，支持 *.example.com", v: "*.deepseek.com\napi.mycorp.com" }
        ] },
        { t: "Cookie 与存储", tab: "site", rows: [
          { t: "select", id: "cookiePolicy", label: "Cookie 保留", desc: "保留多久后清理", v: "保留至退出", options: ["保留至退出", "每次清理", "永久保留"] },
          { t: "select", id: "bProxy", label: "代理", desc: "浏览器是否走全局代理", v: "跟随全局", options: ["跟随全局", "直连", "自定义"] },
          { t: "action", id: "clearCookies", label: "立即清理 Cookie", desc: "清空浏览器的 Cookie 与本地存储", btn: "立即清理", kind: "danger", danger: "会退出所有已登录的网站" }
        ] },
        { t: "浏览器权限", tab: "perm", desc: "默认全部拒绝，按需单独开启", rows: [
          { t: "checks", id: "browserPerms", label: "授予的权限", desc: "未勾选的权限一律拒绝", v: [], options: [["cam", "摄像头"], ["mic", "麦克风"], ["clip", "剪贴板"], ["notify", "通知"], ["geo", "地理位置"]] }
        ] },
        { t: "每个 Agent 的限额", tab: "perm", rows: [
          { t: "num", id: "maxPages", label: "并发页面数", desc: "单个员工同时打开的标签页上限", v: 3, unit: "页" },
          { t: "num", id: "maxRun", label: "单次最长运行", desc: "超过时间强制结束浏览器会话", v: 15, unit: "分钟" }
        ] }
      ]
    },

    /* ───────── 12 会话与记录 ───────── */
    {
      id: "sessions", name: "会话与记录", group: "ability", icon: "history",
      desc: "保留期、归档、导出、清空与历史搜索",
      tabs: [
        { id: "keep", name: "保留与归档" },
        { id: "exp", name: "导出与清空" },
        { id: "search", name: "搜索" }
      ],
      sections: [
        { t: "默认", tab: "keep", rows: [
          { t: "text", id: "defaultTenant", label: "默认租户", desc: "打开工作台时默认进入的租户", v: "default" },
          { t: "text", id: "defaultSession", label: "默认会话", desc: "新建任务默认落入的会话", v: "sess-main" }
        ] },
        { t: "保留期", tab: "keep", rows: [
          { t: "select", id: "sessionRetention", label: "会话保留期", desc: "超期会话自动归档或删除", v: "永久", options: ["永久", "30 天", "90 天", "自定义"] },
          { t: "switch", id: "autoArchive", label: "自动归档", desc: "结束后自动收进归档区", v: true },
          { t: "switch", id: "archiveSearchable", label: "归档后仍可搜索", desc: "归档只是收起，不影响检索", v: true }
        ] },
        { t: "导出", tab: "exp", rows: [
          { t: "select", id: "exportFormat", label: "导出格式", desc: "单会话与全部会话通用", v: "Markdown", options: ["Markdown", "JSON"] },
          { t: "action", id: "exportOne", label: "导出当前会话", desc: "把当前会话导出到数据目录", btn: "导出当前会话", kind: "noop" },
          { t: "action", id: "exportAll", label: "导出全部会话", desc: "按保留期导出所有会话", btn: "导出全部", kind: "noop" }
        ] },
        { t: "清空", tab: "exp", desc: "危险操作：分别二次确认", rows: [
          { t: "action", id: "clearSessions", label: "清空会话记录", desc: "删除所有会话元数据", btn: "清空会话", kind: "danger", danger: "会删除全部会话记录，产物文件保留" },
          { t: "action", id: "clearMessages", label: "清空消息", desc: "删除会话内的消息体", btn: "清空消息", kind: "danger", danger: "会话会保留，但消息内容不可恢复" },
          { t: "action", id: "clearArtifacts", label: "清空产物", desc: "删除员工生成的草稿与文件", btn: "清空产物", kind: "danger", danger: "会删除所有已生成的交付物文件" }
        ] },
        { t: "搜索", tab: "search", rows: [
          { t: "switch", id: "fullIndex", label: "全文索引", desc: "建立全文索引，搜索更快但占用更多磁盘", v: true },
          { t: "select", id: "searchScope", label: "搜索范围", desc: "默认搜索哪些会话", v: "全部会话", options: ["全部会话", "当前租户", "指定群组"] },
          { t: "num", id: "msgLimit", label: "消息历史上限", desc: "每个会话最多保留多少条消息", v: 500, unit: "条" }
        ] }
      ]
    },

    /* ───────── 13 数据、安全与审计 ───────── */
    {
      id: "security", name: "数据、安全与审计", group: "data", icon: "database",
      desc: "密钥存储、备份恢复、清除数据、内容外发与 trace",
      tabs: [
        { id: "key", name: "密钥与备份" },
        { id: "wipe", name: "清除数据" },
        { id: "audit", name: "外发与审计" },
        { id: "api", name: "接口安全" }
      ],
      sections: [
        { t: "密钥存储", tab: "key", rows: [
          { t: "info", id: "keyStatus", label: "存储状态", desc: "密钥只保存在 Windows 用户级安全存储", v: "已安全存储（Windows 凭据 · DPAPI）· 最后更新 2 天前" },
          { t: "action", id: "rotateKey", label: "轮换主密钥", desc: "重新加密所有已保存的密钥", btn: "轮换", kind: "danger", danger: "轮换期间模型调用会短暂失败" }
        ] },
        { t: "备份", tab: "key", rows: [
          { t: "path", id: "backupDir", label: "备份目录", desc: "备份包落盘位置", v: "%LOCALAPPDATA%/opc-agent/backups", actions: ["打开目录", "更改目录"] },
          { t: "select", id: "autoBackup", label: "自动备份频率", desc: "按频率打包数据目录", v: "每日", options: ["每日", "每周", "手动"] },
          { t: "action", id: "backupNow", label: "立即备份", desc: "手动打一个备份包", btn: "立即备份", kind: "noop" },
          { t: "action", id: "restore", label: "从备份恢复", desc: "用备份覆盖当前数据", btn: "恢复", kind: "danger", danger: "当前数据会被备份覆盖，且不可撤销" }
        ] },
        { t: "清除数据", tab: "wipe", desc: "危险操作：单独分组，逐项二次确认", rows: [
          { t: "action", id: "wipeDemo", label: "清除演示数据", desc: "清掉安装时生成的示例员工与会话", btn: "清除演示数据", kind: "danger", danger: "只影响演示数据，不影响真实业务数据" },
          { t: "action", id: "wipeMem", label: "清除记忆", desc: "删除全部记忆数据", btn: "清除记忆", kind: "danger", danger: "所有员工的记忆会被删除" },
          { t: "action", id: "wipeAll", label: "清除全部本地数据", desc: "会话、记忆、产物、密钥全部删除", btn: "清除全部数据", kind: "danger", danger: "本机所有 opc-agent 数据都会被删除且不可恢复" }
        ] },
        { t: "内容外发", tab: "audit", rows: [
          { t: "info", id: "egressWho", label: "会收到内容的服务商", desc: "只有这里列出的端点会收到真实内容", v: "api.deepseek.com（已确认）· api.mycorp.com（待确认）" },
          { t: "switch", id: "egressLog", label: "记录外发日志", desc: "每次外发写入可审计的 trace", v: true },
          { t: "custom", kind: "egressLog" }
        ] },
        { t: "审计", tab: "audit", rows: [
          { t: "select", id: "traceRetention", label: "trace 保留期", desc: "工具调用轨迹的保存时长", v: "30 天", options: ["7 天", "30 天", "90 天", "永久"] },
          { t: "select", id: "auditRetention", label: "审计日志保留期", desc: "审核决定的保存时长", v: "90 天", options: ["30 天", "90 天", "永久"] },
          { t: "action", id: "exportAudit", label: "导出审计日志", desc: "导出为 JSON 便于归档", btn: "导出审计", kind: "noop" }
        ] },
        { t: "本地接口安全", tab: "api", rows: [
          { t: "info", id: "loopback", label: "监听范围", desc: "本地接口只对本机开放", v: "127.0.0.1:4317（仅回环）" },
          { t: "info", id: "origin", label: "Origin 校验", desc: "拒绝非本机页面的请求", v: "已启用" },
          { t: "info", id: "tokenState", label: "一次性 token", desc: "供前端窗口调用本地接口", v: "已签发 · 有效期 10 分钟" }
        ] }
      ]
    },

    /* ───────── 14 关于与更新 ───────── */
    {
      id: "about", name: "关于与更新", group: "data", icon: "info",
      desc: "版本、更新通道、许可证与诊断",
      sections: [
        { t: "版本", rows: [
          { t: "info", id: "version", label: "版本", desc: "当前安装的版本号", v: "0.4.0" },
          { t: "info", id: "build", label: "构建号", desc: "用于排查具体构建", v: "20261209-2045" },
          { t: "info", id: "runtime", label: "运行环境", desc: "Electron 与 Node 版本", v: "Electron 45.0.0 · Node 22.23.5" }
        ] },
        { t: "更新", rows: [
          { t: "select", id: "aboutChannel", label: "更新通道", desc: "预览通道版本更新更快", v: "稳定", options: ["稳定", "预览"] },
          { t: "action", id: "aboutCheck", label: "检查更新", desc: "立即检查是否有新版本", btn: "检查更新", kind: "checkUpdate" }
        ] },
        { t: "许可证", rows: [
          { t: "action", id: "licenses", label: "许可证与开源组件", desc: "查看本产品与依赖的开源许可", btn: "查看许可证", kind: "noop" }
        ] },
        { t: "诊断", rows: [
          { t: "action", id: "openLogs", label: "日志目录", desc: "打开运行时日志所在文件夹", btn: "打开日志目录", kind: "noop" },
          { t: "action", id: "exportDiag", label: "导出诊断包", desc: "打包日志与环境信息，便于反馈问题", btn: "导出诊断包", kind: "noop" },
          { t: "action", id: "copyEnv", label: "复制环境信息", desc: "复制版本、路径与连接状态", btn: "复制环境信息", kind: "noop" }
        ] }
      ]
    }
  ],

  /* ───────── 自定义区块数据 ───────── */
  employees: [
    { id: "e1", name: "老王", role: "营销负责人", dept: "市场部", boss: "我", model: "deepseek-chat", state: "在岗", active: "3 分钟前" },
    { id: "e2", name: "小陈", role: "开发工程师", dept: "技术部", boss: "老王", model: "deepseek-chat", state: "在岗", active: "12 分钟前" },
    { id: "e3", name: "秘书", role: "秘书 / 派活", dept: "总经办", boss: "我", model: "deepseek-chat", state: "在岗", active: "1 分钟前" },
    { id: "e4", name: "校验员", role: "四层校验", dept: "风控部", boss: "我", model: "gpt-4o-mini", state: "暂停", active: "2 天前" },
    { id: "e5", name: "小周", role: "内容运营", dept: "市场部", boss: "老王", model: "deepseek-chat", state: "在岗", active: "1 小时前" }
  ],
  departments: [
    { name: "总经办", lead: "秘书", members: 2, parent: "—" },
    { name: "市场部", lead: "老王", members: 3, parent: "总经办" },
    { name: "技术部", lead: "小陈", members: 1, parent: "总经办" },
    { name: "风控部", lead: "校验员", members: 1, parent: "总经办" }
  ],
  chatGroups: [
    { name: "增长小组", type: "任意组队", members: 4, rule: "对外发文前必须过老王", agentPull: true },
    { name: "市场部群", type: "部门群", members: 3, rule: "工作时段禁言", agentPull: true },
    { name: "技术支援", type: "任意组队", members: 2, rule: "可被 Agent 主动拉入", agentPull: true }
  ],
  templates: [
    { name: "营销专员", role: "营销", model: "deepseek-chat", tools: "read, write, browser", limits: "20 元/天 · 12 轮" },
    { name: "开发工程师", role: "开发", model: "deepseek-chat", tools: "read, write, pwsh", limits: "30 元/天 · 20 轮" },
    { name: "风控校验", role: "校验", model: "gpt-4o-mini", tools: "read, audit_check", limits: "10 元/天 · 8 轮" }
  ],
  goals: [
    { title: "本月签下 3 家餐饮客户", criteria: "合同已签 + 首单已付", bound: "老王 · 营销方案", progress: "2 / 3" },
    { title: "交付链路稳定运行", criteria: "连续 7 天无人工打回", bound: "秘书 · 派活", progress: "5 / 7" }
  ],
  providers: [
    { id: "p1", name: "DeepSeek", type: "DeepSeek", host: "api.deepseek.com", desc: "DeepSeek 官方 API · chat 与 reasoner 两档模型", models: 2, enabled: true, state: "已启用", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", keyMask: "••••••••8f3a", keyTail: "8f3a", egress: true, storage: "已安全存储（Windows 凭据 · DPAPI）", budget: 12.4, calls: 328, latency: 812 },
    { id: "p2", name: "自建中转", type: "OpenAI 兼容", host: "api.mycorp.com", desc: "自建中转网关 · 支持全部 OpenAI 兼容模型", models: 5, enabled: false, state: "未启用", baseUrl: "https://api.mycorp.com/v1", model: "gpt-4o-mini", keyMask: "••••••••2d77", keyTail: "2d77", egress: true, storage: "仅环境变量 OPC_MODEL_KEY", budget: 3.1, calls: 41, latency: 0 },
    { id: "p3", name: "备用 · 通义", type: "OpenAI 兼容", host: "dashscope.aliyuncs.com", desc: "备用通道 · 主通道故障时自动接管", models: 3, enabled: false, state: "未启用", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", keyMask: "••••••••91aa", keyTail: "91aa", egress: true, storage: "已安全存储（Windows 凭据 · DPAPI）", budget: 0.8, calls: 12, latency: 0 },
    { id: "p4", name: "OpenAI", type: "OpenAI 兼容", host: "api.openai.com", desc: "OpenAI 的 GPT 系列模型", models: 6, enabled: false, state: "未启用", baseUrl: "https://api.openai.com/v1", model: "gpt-4o", keyMask: "", keyTail: "", egress: true, storage: "未配置密钥", budget: 0, calls: 0, latency: 0 }
  ],
  usage: [
    { name: "DeepSeek 官方", today: 12.4, month: 186.2, pct: 62 },
    { name: "自建中转", today: 3.1, month: 41.8, pct: 14 },
    { name: "备用 · 通义", today: 0.8, month: 9.4, pct: 3 }
  ],
  toolsTable: [
    { name: "read", shard: "系统", type: "只读", risk: "低", http: true },
    { name: "write", shard: "系统", type: "写", risk: "中", http: true },
    { name: "glob", shard: "系统", type: "只读", risk: "低", http: true },
    { name: "grep", shard: "系统", type: "只读", risk: "低", http: true },
    { name: "pwsh", shard: "系统", type: "系统", risk: "高", http: true },
    { name: "cu", shard: "系统", type: "系统", risk: "高", http: true },
    { name: "memory_read", shard: "记忆", type: "只读", risk: "低", http: false },
    { name: "memory_write", shard: "记忆", type: "写", risk: "中", http: false },
    { name: "audit_check", shard: "审核", type: "只读", risk: "低", http: false },
    { name: "send_message", shard: "系统", type: "写", risk: "中", http: false }
  ],
  matrix: {
    tools: ["read", "write", "pwsh", "browser", "memory", "message"],
    agents: [
      { name: "老王", cells: ["allow", "allow", "allow", "allow", "allow", "allow"] },
      { name: "小陈", cells: ["allow", "allow", "allow", "deny", "allow", "allow"] },
      { name: "秘书", cells: ["allow", "deny", "deny", "deny", "allow", "allow"] },
      { name: "校验员", cells: ["allow", "deny", "deny", "deny", "allow", "deny"] }
    ]
  },
  mcp: [
    { name: "filesystem", state: "已连接", tools: "6 个工具", perms: "数据目录" },
    { name: "github", state: "未授权", tools: "—", perms: "需登录" },
    { name: "playwright", state: "已连接", tools: "11 个工具", perms: "白名单域名" }
  ],
  skills: [
    { name: "内容日历", ver: "1.4.0", scope: "全局", on: true },
    { name: "客户画像", ver: "0.9.2", scope: "员工 · 老王", on: true },
    { name: "合规自查", ver: "2.0.0", scope: "员工 · 校验员", on: false }
  ],
  plugins: [
    { name: "飞书", ver: "0.9.2", author: "官方", src: "插件市场", trust: "已签名", on: true },
    { name: "表格助手", ver: "0.3.1", author: "社区", src: "本地安装", trust: "未签名", on: false }
  ],
  memories: [
    { cat: "偏好", key: "老板偏好先给结论再给过程", by: "老王", at: "2 分钟前" },
    { cat: "事实", key: "目标客户集中在 20-80 人口的小餐饮", by: "小周", at: "18 分钟前" },
    { cat: "决策", key: "对外发文须避开绝对化表述，发布前自动查品牌词表", by: "秘书", at: "1 小时前" },
    { cat: "进展", key: "本周新增 2 条有效线索，均来自社群", by: "小周", at: "今天 09:12" }
  ],
  egressLog: [
    { at: "今天 10:24", target: "api.deepseek.com", kind: "模型调用", note: "营销文案草稿 · 1.2 KB" },
    { at: "今天 09:41", target: "api.deepseek.com", kind: "模型调用", note: "派活摘要 · 0.4 KB" }
  ]
};