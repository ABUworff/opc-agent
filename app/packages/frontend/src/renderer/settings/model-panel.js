/* 设置窗口 · 模型服务商页的「真实配置」面板
   职责：只负责把后端 /api/model/* 的真实状态与动作画出来，不做任何业务判断。
   边界：
   - 一切请求都经 window.opcSettings（主进程代发、附带本机一次性令牌），渲染层拿不到后端地址与令牌；
   - 密钥永不回显：只显示「已保存 / 未配置」，输入框留空表示不改动；
   - 原型数据（data.js 的 providers）不删，但真实状态优先，并在下方明确标注原型区域；
   - 后端返回什么就显示什么：错误码、降级原因、warnings 原样呈现，不美化、不吞掉。 */
(function () {
  "use strict";

  /* 跨 renderPage() 保留：最近一次状态、表单草稿、最近一次反馈 */
  var STATE = { status: null, draft: null, feedback: null, busy: false, loaded: false };

  function h(tag, cls, txt) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt !== undefined && txt !== null) e.textContent = txt;
    return e;
  }
  function bridge() {
    return window.opcSettings || null;
  }
  function hasBridge(name) {
    var b = bridge();
    return !!(b && typeof b[name] === "function");
  }
  function fmtTime(iso) {
    if (!iso) return "—";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    function p2(n) { return n < 10 ? "0" + n : "" + n; }
    return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + " " + p2(d.getHours()) + ":" + p2(d.getMinutes());
  }
  function fmtMoney(v) {
    return typeof v === "number" && isFinite(v) ? v.toFixed(2) + " 元" : "—";
  }
  function fmtTokens(v) {
    return typeof v === "number" && isFinite(v) ? String(v) + " tokens" : "—";
  }
  function draftFrom(status) {
    return {
      provider: status.provider || "openai-compatible",
      baseUrl: status.baseUrl || "",
      model: status.model || "",
      apiKey: "",
      price: status.pricePer1kTokensCny === null || status.pricePer1kTokensCny === undefined ? "" : String(status.pricePer1kTokensCny),
      budgetLimit: status.budgetLimitCny === null || status.budgetLimitCny === undefined ? "" : String(status.budgetLimitCny),
      egressAck: status.egressAck === true,
      // 高级参数：从状态回填，避免保存时把已存的超时/输出上限/温度重置成默认值。
      timeoutMs: status.timeoutMs || 60000,
      maxOutputTokens: status.maxOutputTokens || 1500,
      temperature: status.temperature === null || status.temperature === undefined ? 0 : status.temperature,
    };
  }

  function applyStatus(status) {
    STATE.status = status;
    STATE.draft = draftFrom(status);
    STATE.loaded = true;
  }

  /** 拉一次真实状态；失败也把原因留在 feedback 里，不假装成功。 */
  function loadStatus(ctx, onDone) {
    if (!hasBridge("getModelConfig")) {
      STATE.feedback = { kind: "error", text: "未连到主进程桥接（window.opcSettings.getModelConfig 不存在）：无法读取真实模型状态" };
      if (onDone) onDone();
      return;
    }
    STATE.busy = true;
    bridge().getModelConfig().then(function (res) {
      STATE.busy = false;
      if (res && res.ok && res.body) {
        // 表单里正在编辑时不要覆盖用户输入：只有首次加载或用户主动刷新才回填。
        var keepDraft = STATE.loaded && STATE.draft && STATE.dirty;
        var draft = STATE.draft;
        applyStatus(res.body);
        if (keepDraft && draft) STATE.draft = draft;
        STATE.feedback = null;
      } else {
        STATE.feedback = { kind: "error", text: describeFailure(res) };
      }
      if (onDone) onDone();
    }).catch(function (err) {
      STATE.busy = false;
      STATE.feedback = { kind: "error", text: "读取模型状态失败：" + (err && err.message ? err.message : String(err)) };
      if (onDone) onDone();
    });
  }

  /** 后端错误信封 → 一句可读的中文；网络层失败用 error 字段。 */
  function describeFailure(res) {
    if (!res) return "没有收到后端响应";
    if (res.error) return res.error;
    var body = res.body || {};
    var err = body.error || body;
    var code = err && err.code ? String(err.code) : "E_UNKNOWN";
    var msg = err && err.message ? String(err.message) : JSON.stringify(body).slice(0, 300);
    return "HTTP " + (res.status || 0) + " · " + code + " · " + msg;
  }

  function render(ctx) {
    var sec = h("div", "sec");
    var title = h("div", "sec-title");
    title.appendChild(h("span", null, "真实模型配置（后端）"));
    var hint = h("span", "muted", "以下状态与动作直接来自本机后端");
    title.appendChild(hint);
    sec.appendChild(title);

    var panel = h("div", "panel");
    var status = STATE.status;

    /* ── 状态摘要 ── */
    var head = h("div", "row");
    var headMain = h("div", "row-main");
    var headLab = h("div", "row-label");
    headLab.appendChild(h("span", "row-title", "当前模型状态"));
    headLab.appendChild(h("span", "row-desc", status ? "每次打开都会重新向后端确认" : "尚未读取"));
    headMain.appendChild(headLab);
    var headCtl = h("div", "row-ctl");
    headCtl.style.display = "flex";
    headCtl.style.flexWrap = "wrap";
    headCtl.style.gap = "6px";
    headCtl.style.justifyContent = "flex-end";
    if (!status) {
      headCtl.appendChild(h("span", "pill", STATE.busy ? "读取中…" : "未读取"));
    } else {
      headCtl.appendChild(h("span", "pill " + (status.realModel ? "ok" : "warn"), status.realModel ? "真实模型" : "fake · 已降级"));
      headCtl.appendChild(h("span", "pill " + (status.semanticJudgement ? "ok" : "warn"),
        status.semanticJudgement ? "语义判断：有" : "语义判断：无"));
      headCtl.appendChild(h("span", "pill", "密钥：" + (status.hasKey ? "已保存" : "未配置")));
      headCtl.appendChild(h("span", "pill", "存储：" + (status.keystoreKind || "—")));
      if (status.budgetBlocked) headCtl.appendChild(h("span", "pill danger", "预算已阻断"));
    }
    headMain.appendChild(headCtl);
    head.appendChild(headMain);
    panel.appendChild(head);

    if (status) {
      var facts = [
        ["端点主机", status.endpointHost || "—"],
        ["模型名", status.model || "—"],
        ["最近调用", fmtTime(status.lastCallAt)],
        ["预算", "当日 " + fmtTokens(status.budgetUsedTokens)
          + (status.budgetUsedCny === null || status.budgetUsedCny === undefined ? "（未设置单价，仅 token）" : " · " + fmtMoney(status.budgetUsedCny))
          + (status.budgetLimitCny === null || status.budgetLimitCny === undefined ? "" : " / 上限 " + fmtMoney(status.budgetLimitCny))],
      ];
      facts.forEach(function (pair) {
        var r = h("div", "row");
        var m = h("div", "row-main");
        var lab = h("div", "row-label");
        lab.appendChild(h("span", "row-title", pair[0]));
        m.appendChild(lab);
        var c = h("div", "row-ctl");
        var v = h("span", "mono", pair[1]);
        v.style.color = "var(--ink-2)";
        v.style.fontSize = "12px";
        c.appendChild(v);
        m.appendChild(c);
        r.appendChild(m);
        panel.appendChild(r);
      });
      if (status.budgetNote) {
        var nb = h("div", "row-note");
        nb.textContent = status.budgetNote;
        panel.appendChild(nb);
      }
      if (status.budgetBlocked) {
        var bn = h("div", "row-note error");
        // 阻断期只放行“测试连接”这一个排障口子：提示要同时说清“别的内容调用被拦”和“还能怎么排障”。
        bn.textContent = "预算已用尽，内容调用被阻断（E_BUDGET_EXHAUSTED）—— " + (status.budgetNote || "")
          + " 「测试连接」仍可用于排障：只发固定短文本 ping、输出 ≤16 tokens、超时 ≤15s，且会留审计。";
        panel.appendChild(bn);
      }
      if (status.degradeReason) {
        var dn = h("div", "row-note warn");
        dn.textContent = "降级原因：" + status.degradeReason;
        panel.appendChild(dn);
      }
      if (status.keystoreDegradeReason) {
        var kn = h("div", "row-note warn");
        kn.textContent = "密钥存储：" + status.keystoreDegradeReason;
        panel.appendChild(kn);
      }
      if (status.configFileError) {
        var cn = h("div", "row-note error");
        cn.textContent = status.configFileError;
        panel.appendChild(cn);
      }
    }

    /* ── 表单：真正的保存入口 ── */
    var form = h("div", "row col");
    var formMain = h("div", "row-main");
    var formLab = h("div", "row-label");
    formLab.appendChild(h("span", "row-title", "编辑并保存"));
    formLab.appendChild(h("span", "row-desc", "保存后立即生效；API Key 留空表示不改动已保存的密钥"));
    formMain.appendChild(formLab);
    form.appendChild(formMain);

    var grid = h("div");
    grid.style.display = "grid";
    grid.style.gridTemplateColumns = "repeat(2, minmax(180px, 1fr))";
    grid.style.gap = "8px 12px";
    grid.style.marginTop = "8px";
    form.appendChild(grid);

    var draft = STATE.draft || { provider: "openai-compatible", baseUrl: "", model: "", apiKey: "", price: "", budgetLimit: "", egressAck: false, timeoutMs: 60000, maxOutputTokens: 1500, temperature: 0 };

    function field(label, key, opts) {
      opts = opts || {};
      var box = h("label");
      box.style.display = "flex";
      box.style.flexDirection = "column";
      box.style.gap = "4px";
      box.style.fontSize = "11.5px";
      box.style.color = "var(--ink-3)";
      box.appendChild(h("span", null, label));
      var inp = h("input");
      inp.type = opts.type || "text";
      inp.value = draft[key] === undefined || draft[key] === null ? "" : String(draft[key]);
      inp.placeholder = opts.placeholder || "";
      inp.autocomplete = "off";
      inp.spellcheck = false;
      inp.style.width = "100%";
      if (opts.type === "number") { inp.min = opts.min === undefined ? "0" : String(opts.min); inp.max = opts.max === undefined ? "" : String(opts.max); inp.step = opts.step || "any"; }
      inp.addEventListener("input", function () {
        draft[key] = inp.value;
        STATE.draft = draft;
        STATE.dirty = true;
      });
      box.appendChild(inp);
      if (opts.hint) {
        var hintEl = h("span", null, opts.hint);
        hintEl.style.color = "var(--ink-3)";
        hintEl.style.fontSize = "11px";
        box.appendChild(hintEl);
      }
      grid.appendChild(box);
      return inp;
    }

    field("供应商标识", "provider", { placeholder: "openai-compatible" });
    field("Base URL", "baseUrl", { placeholder: "https://api.example.com/v1" });
    field("模型名", "model", { placeholder: "deepseek-chat" });
    field("API Key", "apiKey", {
      type: "password",
      placeholder: status && status.hasKey ? "已保存（留空表示不改动）" : "粘贴密钥后保存",
      hint: "只进后端 Authorization 头；保存后仅显示「已保存」",
    });
    field("单价（元 / 1k tokens）", "price", { type: "number", min: 0, max: 1000, hint: "留空 = 不折算人民币，只显示 token 用量" });
    field("预算上限（元）", "budgetLimit", { type: "number", min: 0, hint: "留空 = 不设上限" });

    var egressWrap = h("label");
    egressWrap.style.display = "flex";
    egressWrap.style.alignItems = "center";
    egressWrap.style.gap = "6px";
    egressWrap.style.fontSize = "12px";
    egressWrap.style.color = "var(--ink-2)";
    var egress = h("input");
    egress.type = "checkbox";
    egress.checked = draft.egressAck === true;
    egress.addEventListener("change", function () {
      draft.egressAck = egress.checked;
      STATE.draft = draft;
      STATE.dirty = true;
    });
    egressWrap.appendChild(egress);
    egressWrap.appendChild(h("span", null, "允许内容外发（保存不等于确认外发）"));
    form.appendChild(egressWrap);

    var actions = h("div");
    actions.style.display = "flex";
    actions.style.gap = "8px";
    actions.style.marginTop = "10px";
    actions.style.flexWrap = "wrap";
    form.appendChild(actions);

    function btn(label, cls, onClick) {
      var b = h("button", "btn" + (cls ? " " + cls : ""), label);
      b.type = "button";
      b.addEventListener("click", onClick);
      return b;
    }

    function buildInput() {
      function num(v, fallback) {
        var n = parseFloat(v);
        return isFinite(n) ? n : fallback;
      }
      var input = {
        provider: String(draft.provider || "").trim() || "openai-compatible",
        baseUrl: String(draft.baseUrl || "").trim(),
        model: String(draft.model || "").trim(),
        egressAck: draft.egressAck === true,
        timeoutMs: num(draft.timeoutMs, 60000),
        maxOutputTokens: num(draft.maxOutputTokens, 1500),
        temperature: num(draft.temperature, 0),
        budgetLimitCny: String(draft.budgetLimit || "").trim() === "" ? null : num(draft.budgetLimit, null),
        pricePer1kTokensCny: String(draft.price || "").trim() === "" ? null : num(draft.price, null),
      };
      // 密钥留空 = 不改动：不传字段，避免空串被当成“换成空密钥”。
      if (String(draft.apiKey || "").trim()) input.apiKey = String(draft.apiKey).trim();
      return input;
    }

    function busy(label) {
      STATE.busy = true;
      actions.querySelectorAll("button").forEach(function (b) { b.disabled = true; });
      STATE.feedback = { kind: "info", text: label + "…" };
      ctx.rerender();
    }
    function idle() {
      STATE.busy = false;
      ctx.rerender();
    }

    actions.appendChild(btn("保存配置", " btn-primary", function () {
      if (!hasBridge("saveModelConfig")) {
        STATE.feedback = { kind: "error", text: "未连到主进程桥接：无法保存" };
        ctx.rerender();
        return;
      }
      var input = buildInput();
      if (!input.baseUrl || !input.model) {
        STATE.feedback = { kind: "error", text: "Base URL 与模型名都必填" };
        ctx.rerender();
        return;
      }
      busy("保存中");
      bridge().saveModelConfig(input).then(function (res) {
        if (res && res.ok && res.body) {
          applyStatus(res.body.status);
          STATE.dirty = false;
          var warns = (res.body.warnings || []).join("；");
          STATE.feedback = {
            kind: "ok",
            text: "已保存（" + (res.body.apply === "immediate" ? "立即生效" : "重启后生效") + "）"
              + (res.body.keyStored ? " · 密钥已写入" : " · 未改动密钥")
              + (warns ? " · " + warns : ""),
          };
          ctx.toast(res.body.status && res.body.status.budgetBlocked ? "已保存，但预算已用尽：模型调用会被阻断" : "模型配置已保存", "ok");
          ctx.setStatus("saved");
        } else {
          STATE.feedback = { kind: "error", text: describeFailure(res) };
          ctx.setStatus("error");
        }
        STATE.busy = false;
        ctx.rerender();
      }).catch(function (err) {
        STATE.busy = false;
        STATE.feedback = { kind: "error", text: "保存失败：" + (err && err.message ? err.message : String(err)) };
        ctx.rerender();
      });
    }));

    actions.appendChild(btn("测试连接", " btn-s", function () {
      if (!hasBridge("testModelConnection")) {
        STATE.feedback = { kind: "error", text: "未连到主进程桥接：无法测试" };
        ctx.rerender();
        return;
      }
      busy("测试中（只发送固定短文本 ping）");
      bridge().testModelConnection({}).then(function (res) {
        if (res && res.ok && res.body) {
          var t = res.body;
          if (t.ok) {
            STATE.feedback = { kind: "ok", text: "测试通过 · " + (t.latencyMs || 0) + "ms · HTTP " + (t.httpStatus === null ? "—" : t.httpStatus) };
            ctx.toast("测试连接通过", "ok");
            ctx.setStatus("saved");
          } else if (t.errorCode === "E_BUDGET_EXHAUSTED") {
            STATE.feedback = {
              kind: "error",
              text: "预算已用尽，模型调用被阻断 · " + (t.errorMessage || "")
                + " 解除方式：调高或清空预算上限，或清空单价。",
            };
            ctx.setStatus("error");
          } else {
            STATE.feedback = {
              kind: "error",
              text: "测试失败 · " + (t.errorCode || "E_UNKNOWN")
                + (typeof t.latencyMs === "number" ? " · " + t.latencyMs + "ms" : "")
                + (t.httpStatus === null || t.httpStatus === undefined ? "" : " · HTTP " + t.httpStatus)
                + (t.errorMessage ? " · " + t.errorMessage : ""),
            };
            ctx.setStatus("error");
          }
        } else {
          STATE.feedback = { kind: "error", text: describeFailure(res) };
          ctx.setStatus("error");
        }
        STATE.busy = false;
        ctx.rerender();
      }).catch(function (err) {
        STATE.busy = false;
        STATE.feedback = { kind: "error", text: "测试失败：" + (err && err.message ? err.message : String(err)) };
        ctx.rerender();
      });
    }));

    actions.appendChild(btn("清除密钥", " btn-danger", function () {
      if (!hasBridge("clearModelKey")) {
        STATE.feedback = { kind: "error", text: "未连到主进程桥接：无法清除" };
        ctx.rerender();
        return;
      }
      ctx.confirm("清除 API Key", "清除后模型立即回退 fake，语义/风格判断不再执行（需要重新填写才能恢复）。这一步不能撤销。", "确认清除", function () {
        busy("清除中");
        bridge().clearModelKey().then(function (res) {
          if (res && res.ok && res.body) {
            applyStatus(res.body.status);
            STATE.dirty = false;
            STATE.feedback = {
              kind: res.body.status && res.body.status.realModel ? "warn" : "ok",
              text: "密钥已清除" + (res.body.status && res.body.status.realModel
                ? "（环境变量里仍有密钥，模型仍在用环境变量）"
                : " · 已回退 fake，语义判断未执行"),
            };
            ctx.toast("密钥已清除", "ok");
            ctx.setStatus("saved");
          } else {
            STATE.feedback = { kind: "error", text: describeFailure(res) };
            ctx.setStatus("error");
          }
          STATE.busy = false;
          ctx.rerender();
        }).catch(function (err) {
          STATE.busy = false;
          STATE.feedback = { kind: "error", text: "清除失败：" + (err && err.message ? err.message : String(err)) };
          ctx.rerender();
        });
      });
    }));

    actions.appendChild(btn("重新读取", " btn-s", function () {
      STATE.dirty = false;
      STATE.feedback = null;
      busy("读取中");
      loadStatus(ctx, function () {
        STATE.busy = false;
        ctx.rerender();
      });
    }));

    if (STATE.feedback) {
      var fb = h("div", "row-note " + (STATE.feedback.kind === "error" ? "error" : STATE.feedback.kind === "warn" ? "warn" : STATE.feedback.kind === "ok" ? "ok" : ""));
      fb.style.fontSize = "12px";
      fb.textContent = STATE.feedback.text;
      form.appendChild(fb);
    }
    panel.appendChild(form);

    var foot = h("div", "row-note");
    foot.textContent = "写接口只在主进程发起并附带本机一次性令牌（前端拿不到令牌与后端地址）；密钥由 DPAPI 加密后落 "
      + "keys/model-key.bin，不写进 model-config.json。";
    panel.appendChild(foot);

    /* ── 原型区域分隔（下面的服务商列表仍是界面原型） ── */
    var protoNote = h("div", "row-note");
    protoNote.style.marginTop = "4px";
    protoNote.textContent = "以下服务商列表仍为界面原型示例（不写入后端）；真实配置请用上面的「编辑并保存」。";
    panel.appendChild(protoNote);

    sec.appendChild(panel);
    return sec;
  }

  /** 首次进入时拉一次；之后由用户点「重新读取」或保存/清除后刷新。 */
  function ensureLoaded(ctx) {
    if (STATE.loaded || STATE.busy) return;
    loadStatus(ctx, function () { ctx.rerender(); });
  }

  window.OPC_MODEL_PANEL = {
    render: render,
    ensureLoaded: ensureLoaded,
    /** 只读快照，供渲染层其它位置（如状态胶囊）参考。 */
    snapshot: function () { return STATE.status; },
    /** 测试用：重置内存态（不触网）。 */
    __reset: function () { STATE.status = null; STATE.draft = null; STATE.feedback = null; STATE.loaded = false; STATE.busy = false; STATE.dirty = false; },
  };
})();
