/* opc-agent 设置窗口原型 · 交互层
   核心约定（需求 §5）：没有保存按钮；开关/下拉即时生效；文本 400ms 后生效；
   乐观更新 → 请求后端 → 失败自动回滚并显示原因。 */
(function () {
  "use strict";

  var D = window.OPC;
  var REG = {};            // path -> row 定义（用于回滚时还原控件）
  var DEFAULTS = {};       // path -> 默认值
  var NOTE = {};           // path -> { text, cls }
  var REAL_DATA_ROOT = "";
  var S = {
    page: "general",
    tab: null,
    q: "",
    status: "idle",
    mode: "normal",
    demoFail: false,
    prov: "p1",
    drawer: null
  };

  /* ── 小工具 ── */
  function h(tag, cls, txt) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt !== undefined && txt !== null) e.textContent = txt;
    return e;
  }
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function on(node, ev, fn) { node.addEventListener(ev, fn); }

  var ICONS = {
    gear: "<circle cx='8' cy='8' r='2.3'/><path d='M8 1.6v2M8 12.4v2M1.6 8h2M12.4 8h2M3.5 3.5l1.4 1.4M11.1 11.1l1.4 1.4M3.5 12.5l1.4-1.4M11.1 4.9l1.4-1.4'/>",
    palette: "<circle cx='8' cy='8' r='5.4'/><circle cx='6' cy='6' r='1' fill='currentColor' stroke='none'/><circle cx='10' cy='7' r='1' fill='currentColor' stroke='none'/><circle cx='6.5' cy='10.2' r='1' fill='currentColor' stroke='none'/>",
    keyboard: "<rect x='1.8' y='4' width='12.4' height='8' rx='1.6'/><path d='M4.4 6.8h.01M7 6.8h.01M9.6 6.8h.01M12 6.8h.01M4.4 9.4h6.4M12.2 9.4h.01'/>",
    bell: "<path d='M4 6.8a4 4 0 018 0v2.6l1.2 1.8H2.8L4 9.4z'/><path d='M6.4 13a1.7 1.7 0 003.2 0'/>",
    users: "<circle cx='6' cy='5.6' r='2.2'/><path d='M2.4 13.2c0-2 1.6-3.4 3.6-3.4s3.6 1.4 3.6 3.4'/><path d='M10.6 3.7a2.2 2.2 0 010 4.3M11.4 9.9c1.3.4 2.2 1.5 2.2 3.3'/>",
    target: "<circle cx='8' cy='8' r='5.6'/><circle cx='8' cy='8' r='2.6'/><path d='M8 1v2M8 13v2M1 8h2M13 8h2'/>",
    server: "<rect x='2.2' y='2.6' width='11.6' height='4' rx='1.2'/><rect x='2.2' y='9.4' width='11.6' height='4' rx='1.2'/><path d='M4.6 4.6h.01M4.6 11.4h.01'/>",
    shield: "<path d='M8 1.8l5 1.8v4.1c0 3-2.1 5.2-5 6.4-2.9-1.2-5-3.4-5-6.4V3.6z'/><path d='M5.9 8.1l1.5 1.5 2.8-2.8'/>",
    sparkle: "<path d='M8 1.8l1.5 3.7 3.7 1.5-3.7 1.5L8 12.2 6.5 8.5 2.8 7l3.7-1.5z'/><path d='M12.6 11.4l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z'/>",
    book: "<path d='M3 2.6h4.2c1 0 1.8.8 1.8 1.8v9c0-.9-.8-1.6-1.8-1.6H3z'/><path d='M13 2.6H8.8c-1 0-1.8.8-1.8 1.8v9c0-.9.8-1.6 1.8-1.6H13z'/>",
    globe: "<circle cx='8' cy='8' r='5.6'/><path d='M2.6 8h10.8M8 2.4c1.5 1.7 2.3 3.6 2.3 5.6S9.5 12.3 8 13.6c-1.5-1.3-2.3-3.6-2.3-5.6S6.5 4.1 8 2.4z'/>",
    history: "<path d='M2.9 8a5.1 5.1 0 105.1-5.1 5 5 0 00-3.9 1.9'/><path d='M2.6 3v3h3'/><path d='M8 5.4V8l1.9 1.4'/>",
    database: "<ellipse cx='8' cy='4' rx='5.2' ry='2'/><path d='M2.8 4v8c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2V4'/><path d='M2.8 8c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2'/>",
    info: "<circle cx='8' cy='8' r='5.6'/><path d='M8 7.4v3.2'/><path d='M8 5.2h.01'/>",
    search: "<circle cx='7' cy='7' r='4.2'/><path d='M10.2 10.2L14 14'/>",
    empty: "<rect x='2.6' y='3.6' width='10.8' height='8.8' rx='1.6'/><path d='M2.6 10.4l3-2.6 2.4 2 2.4-2.6 3 2.8'/>",
    lock: "<rect x='3.4' y='7' width='9.2' height='6.4' rx='1.4'/><path d='M5.6 7V5.4a2.4 2.4 0 014.8 0V7'/>",
    warn: "<path d='M8 2.6l5.6 9.8H2.4z'/><path d='M8 6.6v3'/><path d='M8 11.6h.01'/>",
    plus: "<path d='M8 3.4v9.2M3.4 8h9.2'/>",
    trash: "<path d='M3.6 4.6h8.8M6.4 4.6V3.4h3.2v1.2M5 4.6l.6 8h4.8l.6-8'/>"
  };
  /* 哥特图标：统一走 icons.js 的 sprite；未收录的名字退回原型图标 */
  var ICON_ALIAS = { plus: "attach" };
  function icon(name, size) {
    var s = size || 16;
    var key = ICON_ALIAS[name] || name;
    if (window.OPC_ICONS && window.OPC_ICONS.names.indexOf(key) >= 0) return window.OPC_ICONS.svg(key, s);
    var d = ICONS[name] || ICONS.info;
    return "<svg viewBox='0 0 16 16' width='" + s + "' height='" + s + "' fill='none' stroke='currentColor' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'>" + d + "</svg>";
  }

  function pageById(id) {
    for (var i = 0; i < D.pages.length; i++) if (D.pages[i].id === id) return D.pages[i];
    return null;
  }
  function tabSections(p) {
    var tab = S.tab;
    return p.sections.filter(function (s) {
      if (!p.tabs) return true;
      return s.tab === tab;
    });
  }

  /* ── 值存取 ── */
  function regPath(pageId, rowId) { return pageId + "." + rowId; }
  function getVal(path) {
    var row = REG[path];
    if (!row) return undefined;
    if (path in S.vals) return S.vals[path];
    return row.v;
  }
  S.vals = {};
  function setVal(path, v) { S.vals[path] = v; }

  /* ── 状态指示 ── */
  var statusEl, statusText;
  function setStatus(kind, text) {
    statusEl.dataset.state = kind;
    /* 这些控制项目前只在本机生效，尚未接后端持久化 —— 状态胶囊如实写明；
       改动之后也停在这句话上，不假装已保存到服务端 */
    statusText.textContent = text || (kind === "saving" ? "保存中…" : kind === "error" ? "保存失败，已回滚" : "本机偏好 · 未接后端");
  }
  function toast(msg, kind) {
    var t = $("#toast");
    t.className = "toast on" + (kind ? " " + kind : "");
    t.textContent = msg;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.className = "toast"; }, 2600);
  }

  /* ── 行内提示（错误 / 需重启 / 测试结果） ── */
  function showNote(path, text, cls) {
    NOTE[path] = { text: text, cls: cls || "" };
    paintNote(path);
  }
  function clearNote(path) {
    if (NOTE[path]) { delete NOTE[path]; paintNote(path); }
  }
  function paintNote(path) {
    var rowEl = $('.row[data-path="' + path + '"]');
    if (!rowEl) return;
    var host = rowEl.querySelector(".row-note");
    if (!host) {
      host = h("div", "row-note");
      rowEl.appendChild(host);
    }
    var n = NOTE[path];
    if (!n) { host.hidden = true; host.textContent = ""; rowEl.classList.remove("is-error"); return; }
    host.hidden = false;
    host.className = "row-note " + (n.cls || "");
    host.textContent = n.text;
    rowEl.classList.toggle("is-error", n.cls === "error");
  }

  /* ── 实时生效：乐观更新 → 后端 → 失败回滚 ── */
  var timers = {};
  function applyChange(path, value, opts) {
    opts = opts || {};
    var row = REG[path];
    var prev = getVal(path);
    setVal(path, value);
    setStatus("saving");
    clearNote(path);
    if (opts.apply) applySideEffect(path, opts.apply, value);
    var delay = 360 + Math.floor(Math.random() * 260);
    setTimeout(function () {
      if (S.demoFail && !opts.noFail) {
        setVal(path, prev);
        syncControl(path, prev);
        showNote(path, "保存失败，已回滚到上一个值（演示：后端拒绝了这次修改）", "error");
        setStatus("error");
      } else {
        if (opts.restart) showNote(path, opts.restart, "warn");
        afterApply(path, value);
        setStatus("saved");
      }
    }, delay);
  }
  function afterApply(path, value) {
    if (/\.egress$/.test(path)) {
      if (!value) showNote(path, "未允许内容外发：真实请求会被拦截，语义判断不会执行（已回退 fake）", "warn");
      else clearNote(path);
    }
  }
  function applySideEffect(path, apply, value) {
    if (apply === "theme") {
      if (value === "跟随系统") {
        var dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
        document.documentElement.dataset.theme = dark ? "dark" : "light";
      } else {
        document.documentElement.dataset.theme = value === "浅色" ? "light" : "dark";
      }
      /* 主窗口同步：主题是全局外观，不能只改设置窗口 */
      if (window.opcSettings && window.opcSettings.setTheme) window.opcSettings.setTheme(document.documentElement.dataset.theme);
    }
    if (apply === "zoom") {
      var z = parseFloat(value) / 100;
      document.documentElement.style.setProperty("--zoom", String(z));
      if (window.opcSettings && window.opcSettings.setZoom) window.opcSettings.setZoom(z);
    }
    if (apply === "density") {
      var py = value === "紧凑" ? "7px" : value === "宽松" ? "15px" : "11px";
      document.documentElement.style.setProperty("--row-py", py);
    }
  }
  function syncControl(path, value) {
    var rowEl = $('.row[data-path="' + path + '"]');
    if (!rowEl) return;
    var ctl = rowEl.querySelector(".row-ctl");
    if (!ctl) return;
    var row = REG[path];
    var el = buildControl(row, path, value);
    ctl.innerHTML = "";
    ctl.appendChild(el);
    if (!isWired(path)) markAriaDisabled(ctl);
  }


  /* ── 自定义下拉（替掉原生 select，Windows 系统菜单无法美化） ── */
  var openSel = null;
  function closeSel() {
    if (!openSel) return;
    if (openSel.menu.hidePopover) { try { openSel.menu.hidePopover(); } catch (e) {} }
    if (openSel.menu.parentNode) openSel.menu.parentNode.removeChild(openSel.menu);
    openSel.btn.setAttribute("aria-expanded", "false");
    openSel = null;
  }
  function chevronSvg() {
    return "<svg viewBox='0 0 16 16' width='12' height='12' fill='none' stroke='currentColor' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round' class='sel-chev'><path d='M4.5 6.5L8 10l3.5-3.5'/></svg>";
  }
  function tickSvg() {
    return "<svg viewBox='0 0 16 16' width='12' height='12' fill='none' stroke='currentColor' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round' class='tick'><path d='M3.5 8.4l3 3 6-6.8'/></svg>";
  }
  function buildSelect(options, value, label, onPick, disabled) {
    var wrap = h("div", "sel-wrap");
    var btn = h("button", "sel-btn");
    btn.type = "button";
    btn.setAttribute("aria-haspopup", "listbox");
    btn.setAttribute("aria-expanded", "false");
    if (label) btn.setAttribute("aria-label", label);
    var val = h("span", "sel-val", value);
    btn.appendChild(val);
    btn.insertAdjacentHTML("beforeend", chevronSvg());
    var menu = h("div", "sel-menu");
    menu.setAttribute("popover", "manual");
    menu.setAttribute("role", "listbox");
    options.forEach(function (opt) {
      var it = h("button", "sel-opt");
      it.type = "button";
      it.setAttribute("role", "option");
      if (opt === value) it.setAttribute("aria-selected", "true");
      it.appendChild(h("span", null, opt));
      it.insertAdjacentHTML("beforeend", tickSvg());
      it.addEventListener("click", function () {
        val.textContent = opt;
        closeSel();
        onPick(opt);
      });
      menu.appendChild(it);
    });
    menu.addEventListener("keydown", function (e) {
      var items = $$(".sel-opt", menu);
      var idx = items.indexOf(document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        var next = e.key === "ArrowDown" ? Math.min(items.length - 1, idx + 1) : Math.max(0, idx - 1);
        if (items[next]) items[next].focus();
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (items[idx]) items[idx].click();
      } else if (e.key === "Escape") {
        e.preventDefault();
        closeSel();
        btn.focus();
      }
    });
    btn.addEventListener("click", function () {
      if (btn.disabled) return;
      if (openSel && openSel.btn === btn) { closeSel(); return; }
      closeSel();
      openSel = { btn: btn, menu: menu };
      document.body.appendChild(menu);
      menu.showPopover();
      var r = btn.getBoundingClientRect();
      var mh = menu.getBoundingClientRect().height;
      var top = r.bottom + 6;
      if (top + mh > window.innerHeight - 10) top = Math.max(10, r.top - mh - 6);
      menu.style.left = Math.round(r.left) + "px";
      menu.style.top = Math.round(top) + "px";
      menu.style.minWidth = Math.round(r.width) + "px";
      var z = getComputedStyle(document.documentElement).getPropertyValue("--zoom");
      if (z && parseFloat(z) !== 1) menu.style.zoom = z;
      btn.setAttribute("aria-expanded", "true");
      var cur = $('.sel-opt[aria-selected="true"]', menu) || $('.sel-opt', menu);
      if (cur) cur.focus();
    });
    if (disabled) { btn.disabled = true; btn.style.opacity = ".55"; btn.style.cursor = "not-allowed"; }
    wrap.appendChild(btn);
    return wrap;
  }
  /* ── 控件构建 ── */
  function buildControl(row, path, value) {
    var wrap = h("div", "ctl-holder");
    wrap.style.display = "contents";
    var v = value === undefined ? getVal(path) : value;
    switch (row.t) {
      case "switch": {
        var b = h("button", "sw");
        b.type = "button";
        b.setAttribute("role", "switch");
        b.setAttribute("aria-checked", v ? "true" : "false");
        b.setAttribute("aria-label", row.label);
        b.appendChild(h("i"));
        b.addEventListener("click", function () {
          var next = b.getAttribute("aria-checked") !== "true";
          b.setAttribute("aria-checked", next ? "true" : "false");
          applyChange(path, next);
        });
        wrap.appendChild(b);
        break;
      }
      case "select":
        wrap.appendChild(buildSelect(row.options, v, row.label, function (opt) { applyChange(path, opt); }, row.disabled));
        break;
      case "seg": {
        var seg = h("div", "seg");
        seg.setAttribute("role", "group");
        seg.setAttribute("aria-label", row.label);
        row.options.forEach(function (opt) {
          var b2 = h("button", opt === v ? "on" : "", opt);
          b2.type = "button";
          b2.addEventListener("click", function () {
            $$("button", seg).forEach(function (x) { x.classList.remove("on"); });
            b2.classList.add("on");
            applyChange(path, opt, { apply: row.apply });
          });
          seg.appendChild(b2);
        });
        wrap.appendChild(seg);
        break;
      }
      case "text": {
        var inp = h("input", "txt" + (row.mono ? " mono" : ""));
        if (row.wide) inp.style.maxWidth = "100%";
        inp.type = "text";
        inp.value = v === undefined ? "" : v;
        inp.setAttribute("aria-label", row.label);
        if (row.placeholder) inp.placeholder = row.placeholder;
        if (row.disabled) inp.disabled = true;
        inp.addEventListener("input", function () {
          clearTimeout(timers[path]);
          timers[path] = setTimeout(function () { applyChange(path, inp.value); }, 400);
        });
        inp.addEventListener("blur", function () {
          clearTimeout(timers[path]);
          applyChange(path, inp.value);
        });
        wrap.appendChild(inp);
        break;
      }
      case "num": {
        var box = h("span", "numwrap");
        var n2 = h("input", "txt");
        n2.type = "number";
        n2.min = "0";
        n2.value = v;
        n2.style.width = "84px";
        n2.setAttribute("aria-label", row.label);
        n2.addEventListener("input", function () {
          clearTimeout(timers[path]);
          timers[path] = setTimeout(function () { applyChange(path, Number(n2.value)); }, 400);
        });
        n2.addEventListener("blur", function () { clearTimeout(timers[path]); applyChange(path, Number(n2.value)); });
        box.appendChild(n2);
        if (row.unit) box.appendChild(h("span", "unit", row.unit));
        wrap.appendChild(box);
        break;
      }
      case "time": {
        var t2 = h("input", "txt");
        t2.type = "time";
        t2.value = v;
        t2.style.width = "112px";
        t2.setAttribute("aria-label", row.label);
        t2.addEventListener("change", function () { applyChange(path, t2.value); });
        wrap.appendChild(t2);
        break;
      }
      case "slider": {
        var rg = h("input", "rng");
        rg.type = "range";
        rg.min = "0";
        rg.max = "100";
        rg.value = v;
        rg.setAttribute("aria-label", row.label);
        var out = h("span", "unit", v + "%");
        rg.addEventListener("input", function () { out.textContent = rg.value + "%"; });
        rg.addEventListener("change", function () { applyChange(path, Number(rg.value)); });
        wrap.appendChild(rg);
        wrap.appendChild(out);
        break;
      }
      case "checks": {
        var box2 = h("div", "checks");
        row.options.forEach(function (opt) {
          var id = opt[0], text = opt[1];
          var lab = h("label", "ck");
          var cb = h("input");
          cb.type = "checkbox";
          cb.checked = (v || []).indexOf(id) >= 0;
          cb.addEventListener("change", function () {
            var cur = (getVal(path) || []).slice();
            var i = cur.indexOf(id);
            if (cb.checked && i < 0) cur.push(id);
            if (!cb.checked && i >= 0) cur.splice(i, 1);
            applyChange(path, cur);
          });
          lab.appendChild(cb);
          lab.appendChild(h("span", null, text));
          box2.appendChild(lab);
        });
        wrap.appendChild(box2);
        break;
      }
      case "secret": {
        var sec = h("span", "secret");
        sec.textContent = row.mask || "••••••••";
        wrap.appendChild(sec);
        var rep = h("button", "btn btn-s", "替换");
        rep.type = "button";
        rep.addEventListener("click", function () { openSecretModal(row, path); });
        wrap.appendChild(rep);
        break;
      }
      case "keycap": {
        var kc = h("span", "keycap" + (row.conflict ? " conflict" : ""));
        kc.innerHTML = icon("keyboard", 14);
        var txt = h("span", null, v);
        kc.appendChild(txt);
        kc.addEventListener("click", function () { recordKey(row, path, kc, txt); });
        wrap.appendChild(kc);
        var edit = h("button", "btn btn-s", "录制");
        edit.type = "button";
        edit.addEventListener("click", function () { recordKey(row, path, kc, txt); });
        wrap.appendChild(edit);
        break;
      }
      case "swatch": {
        var sw = h("div", "swatches");
        ["#6C8CE0", "#4BA584", "#C28B45", "#B57BA8", "#5C9BD6"].forEach(function (c) {
          var d = h("button", "sw-dot" + (c === v ? " on" : ""));
          d.type = "button";
          d.style.setProperty("--c", c);
          d.title = c;
          d.addEventListener("click", function () {
            $$(".sw-dot", sw).forEach(function (x) { x.classList.remove("on"); });
            d.classList.add("on");
            applyChange(path, c);
          });
          sw.appendChild(d);
        });
        wrap.appendChild(sw);
        break;
      }
      case "action": {
        var a = h("button", "btn" + (row.kind === "danger" ? " btn-danger" : ""), row.btn);
        a.type = "button";
        a.addEventListener("click", function () { doAction(row, path); });
        wrap.appendChild(a);
        break;
      }
      case "info": {
        var val = h("span", "mono", v);
        val.style.color = "var(--ink-2)";
        wrap.appendChild(val);
        break;
      }
      case "path": {
        var realPath = REAL_DATA_ROOT || v;
        var pcode = h("code", "mono", realPath);
        pcode.style.color = "var(--ink-2)";
        wrap.appendChild(pcode);
        (row.actions || []).forEach(function (label) {
          var ab = h("button", "btn btn-s", label);
          ab.type = "button";
          ab.addEventListener("click", function () {
            if (label === "更改目录") {
              confirmModal("更改数据目录", "新目录会在下次启动时生效：" + realPath + "。当前运行中的任务仍使用旧目录。", "更改", function () {
                showNote(path, "已提交更改 · 需要重启后完全生效", "warn");
                setStatus("saved");
                toast("数据目录已标记为「需要重启」");
              });
            } else if (window.opcSettings && window.opcSettings.openPath) {
              window.opcSettings.openPath(realPath);
            } else {
              toast("在系统文件管理器中打开 " + realPath);
            }
          });
          wrap.appendChild(ab);
        });
        break;
      }
      default:
        wrap.appendChild(h("span", "muted", "—"));
    }
    return wrap.firstChild && wrap.childNodes.length === 1 ? wrap.firstChild : wrap;
  }

  /* ── 未接后端标注 ──
     只有白名单里的设置行真的接到了后端：主题、缩放走 opcSettings，
     数据目录显示后端 health() 返回的真实落盘位置。其余都是原型示例数据。 */
  var WIRED_PATHS = { "ui.theme": 1, "ui.zoom": 1, "general.dataDir": 1 };
  var UNWIRED_TIP = "这一项还没接后端：现在显示的是原型示例数据，改动只在本机生效，不会保存到服务端。";
  /* 看起来像「已验证结论」的示例数据：tooltip 里单独点名，避免被当成真实状态 */
  var FACT_TIP = {
    "security.keyStatus": "密钥存储方案尚未确定，此处为原型示例。",
    "security.egressWho": "外发端点尚未确认，此处为原型示例。",
    "skills.sbNet": "沙箱域名白名单未接后端，此处为原型示例。",
    "security.loopback": "接口安全状态未接后端，此处为原型示例。",
    "security.origin": "接口安全状态未接后端，此处为原型示例。",
    "security.tokenState": "接口安全状态未接后端，此处为原型示例。"
  };
  function isWired(path) { return WIRED_PATHS[path] === 1; }
  function factTip(path) {
    if (FACT_TIP[path]) return FACT_TIP[path];
    if (/\.store$/.test(path)) return "密钥存储方案尚未确定，此处为原型示例。";
    return "";
  }
  function tipFor(path) { return UNWIRED_TIP + (factTip(path) || ""); }
  /* 胶囊：文字「未接后端」必须可见，颜色只做辅助 */
  function unwiredPill(path) {
    var p = h("span", "pill warn unwired-pill", "未接后端");
    p.setAttribute("data-tip", path ? tipFor(path) : UNWIRED_TIP);
    p.title = path ? tipFor(path) : UNWIRED_TIP;
    p.addEventListener("click", function (e) { e.stopPropagation(); });
    return p;
  }
  /* 断言安全事实的假数据：在胶囊旁补一句「示例数据，非真实状态」 */
  function factNote(path) {
    var f = factTip(path);
    if (!f) return null;
    var n = h("span", "unwired-fact", "示例数据，非真实状态");
    n.setAttribute("data-tip", tipFor(path));
    n.title = tipFor(path);
    n.addEventListener("click", function (e) { e.stopPropagation(); });
    return n;
  }
  /* 原型要继续可操作、键盘要继续可达：只声明 aria-disabled，不加 disabled */
  function markAriaDisabled(scope) {
    scope.setAttribute("aria-disabled", "true");
    $$("button,input,select,textarea,[role='switch']", scope).forEach(function (el) {
      el.setAttribute("aria-disabled", "true");
    });
  }

  /* ── 行渲染 ── */
  function renderRow(row, page) {
    var path = regPath(page.id, row.id);
    REG[path] = row;
    if (!(path in DEFAULTS)) DEFAULTS[path] = row.v;
    var unwired = !isWired(path);
    var r = h("div", "row" + (unwired ? " is-unwired" : ""));
    r.dataset.row = row.id;
    r.dataset.path = path;
    var main = h("div", "row-main");
    var label = h("div", "row-label");
    var title = h("span", "row-title", row.label);
    label.appendChild(title);
    if (unwired) {
      label.appendChild(unwiredPill(path));
      var fnote = factNote(path);
      if (fnote) label.appendChild(fnote);
    }
    if (row.desc) label.appendChild(h("span", "row-desc", row.desc));
    main.appendChild(label);
    var ctl = h("div", "row-ctl");
    var ctrl = buildControl(row, path);
    ctl.appendChild(ctrl);
    if (unwired) markAriaDisabled(ctl);
    main.appendChild(ctl);
    r.appendChild(main);
    if (row.t === "switch") {
      // 鼠标可整行点击；键盘用户用右侧开关本身（原生 button，空格 / 回车即可），不额外占一个 Tab 停靠点
      label.classList.add("clickable");
      label.addEventListener("click", function () {
        var sw = r.querySelector(".row-ctl .sw");
        if (sw) sw.click();
      });
    }
    if (row.warn) {
      var wn = h("div", "row-note warn");
      wn.innerHTML = icon("warn", 13);
      wn.appendChild(h("span", null, row.warn));
      r.appendChild(wn);
    }
    if (NOTE[path]) paintNote(path);
    return r;
  }

  /* ── 导航 ── */
  function renderNav() {
    var host = $("#navList");
    host.innerHTML = "";
    var q = S.q.trim().toLowerCase();
    var hit = 0;
    D.navGroups.forEach(function (g) {
      var pages = D.pages.filter(function (p) { return p.group === g.id; });
      var visible = pages.filter(function (p) {
        if (!q) return true;
        return matchPage(p, q).length > 0;
      });
      if (!visible.length) return;
      var box = h("div", "nav-group");
      box.appendChild(h("div", "nav-group-title", g.name));
      visible.forEach(function (p) {
        hit++;
        var item = h("button", "nav-item" + (p.id === S.page ? " on" : ""));
        item.type = "button";
        item.innerHTML = icon(p.icon, 15);
        item.appendChild(h("span", "ni-txt", p.name));
        // 激活项继承所属分组的专属 view transition name：
        // 同组切换时 name 不变 → 名称形态补间；跨组时 name 改变 → 淡入淡出
        if (p.id === S.page) item.style.viewTransitionName = "nav-" + g.id;
        item.addEventListener("click", function () { go(p.id); });
        box.appendChild(item);
      });
      host.appendChild(box);
    });
    if (!hit) host.appendChild(h("div", "nav-empty", "没有匹配的设置项"));
    updateNavIndicator();
  }

  /* 高亮块：独立具名元素，靠 View Transition 在新旧位置之间补间 → 滑动 */
  function updateNavIndicator() {
    var list = $("#navList");
    if (!list) return;
    var old = list.querySelector(".nav-ind");
    if (old) old.remove();
    var on = list.querySelector(".nav-item.on");
    if (!on) return;
    var ind = h("i", "nav-ind");
    ind.style.top = on.offsetTop + "px";
    ind.style.height = on.offsetHeight + "px";
    // 指示块继承所属分组的专属 name：同组切换 → name 相同 → 位置补间（滑动）；
    // 跨组切换 → name 不同 → 旧块淡出、新块淡入，不再滑动
    ind.style.viewTransitionName = "nav-ind-" + groupOf(S.page);
    list.appendChild(ind);
  }
  function groupOf(pageId) {
    for (var i = 0; i < D.pages.length; i++) if (D.pages[i].id === pageId) return D.pages[i].group;
    return "basic";
  }

  /* 按分组生成 View Transition 规则：
     同组切换 → 指示块新旧同名 → 浏览器对同一元素做位置补间（平滑滑动）
     跨组切换 → 新旧异名 → 旧块淡出、新块淡入（不做滑动） */
  function injectGroupTransitionCSS() {
    var rules = D.navGroups.map(function (g) {
      var n = "nav-ind-" + g.id;
      return "::view-transition-group(" + n + "){animation-duration:.24s;animation-timing-function:cubic-bezier(.2,.8,.2,1)}" +
        "::view-transition-old(" + n + "),::view-transition-new(" + n + "){height:100%;width:100%;object-fit:fill;overflow:hidden}";
    }).join("\n");
    var st = document.createElement("style");
    st.id = "vt-group-rules";
    st.textContent = rules;
    document.head.appendChild(st);
  }

  /* 页头高度随标题/描述长度变化，Tabs 的吸顶位置要跟着走 */
  function syncHeadHeight() {
    var head = $("#pageHead");
    if (!head) return;
    document.documentElement.style.setProperty("--head-h", head.offsetHeight + "px");
  }

  function reduceMotion() {
    return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function withTransition(fn) {
    if (window.__opc && window.__opc.instant) { fn(); return; }
    if (document.startViewTransition && !reduceMotion()) {
      var t = document.startViewTransition(fn);
      // 连续切换时浏览器会 Abort 掉上一段过渡，属正常行为，静默吞掉避免污染控制台
      if (t && t.ready && t.ready.catch) t.ready.catch(function () {});
      if (t && t.finished && t.finished.catch) t.finished.catch(function () {});
    } else fn();
  }
  function matchPage(p, q) {
    var out = [];
    if (p.name.toLowerCase().indexOf(q) >= 0 || (p.desc || "").toLowerCase().indexOf(q) >= 0) out.push({ kind: "page", p: p });
    (p.tabs || []).forEach(function (t) {
      if (t.name.toLowerCase().indexOf(q) >= 0) out.push({ kind: "tab", p: p, tab: t });
    });
    p.sections.forEach(function (sec) {
      (sec.rows || []).forEach(function (row) {
        if (!row.label) return;
        var hay = (row.label + " " + (row.desc || "")).toLowerCase();
        if (hay.indexOf(q) >= 0) out.push({ kind: "row", p: p, tab: sec.tab, sec: sec, row: row });
      });
    });
    return out;
  }

  /* ── 页面 ── */
  /* 当前 tab 里没有任何白名单行 → 整页都是原型示例数据 */
  function tabHasWiredRow(p) {
    return tabSections(p).some(function (sec) {
      return (sec.rows || []).some(function (row) {
        return !!(row.id && isWired(regPath(p.id, row.id)));
      });
    });
  }
  /* 这个 tab 顶部有真实模型面板（model-panel.js）：横幅不能再说「整页都是原型」 */
  function tabHasRealPanel(p) {
    if (!window.OPC_MODEL_PANEL) return false;
    return tabSections(p).some(function (sec) {
      return (sec.rows || []).some(function (row) {
        return row.t === "custom" && row.kind === "providers";
      });
    });
  }
  function pageBanner() {
    var b = h("div", "page-banner");
    b.appendChild(unwiredPill(null));
    var txt = h("div", "pb-txt");
    txt.appendChild(h("span", null, UNWIRED_TIP));
    txt.appendChild(h("span", "pb-sub", "原型示例数据，改动只在本机生效"));
    b.appendChild(txt);
    return b;
  }
  function renderPage() {
    var p = pageById(S.page);
    if (!p) return;
    if (p.tabs && !S.tab) S.tab = p.tabs[0].id;
    $("#phIcon").innerHTML = icon(p.icon, 16);
    $("#phTitle").textContent = p.name;
    $("#phDesc").textContent = p.desc || "";
    $("#crumb").textContent = p.name;
    var tabsEl = $("#tabs");
    tabsEl.innerHTML = "";
    if (p.tabs) {
      tabsEl.hidden = false;
      p.tabs.forEach(function (t) {
        var b = h("button", "tab" + (t.id === S.tab ? " on" : ""), t.name);
        b.type = "button";
        b.addEventListener("click", function () { withTransition(function () { S.tab = t.id; renderPage(); }); });
        tabsEl.appendChild(b);
      });
    } else {
      tabsEl.hidden = true;
    }
    var body = $("#pageBody");
    body.innerHTML = "";
    if (!tabHasWiredRow(p) && !tabHasRealPanel(p)) body.appendChild(pageBanner());
    tabSections(p).forEach(function (sec) {
      var s = h("div", "sec");
      if (sec.t) {
        var st = h("div", "sec-title");
        st.appendChild(h("span", null, sec.t));
        if (sec.desc) st.appendChild(h("span", "muted", sec.desc));
        var ra = h("button", "sec-act", "恢复默认");
        ra.type = "button";
        ra.addEventListener("click", function () { resetSection(p, sec); });
        st.appendChild(ra);
        s.appendChild(st);
      }
      var panel = null;
      (sec.rows || []).forEach(function (row) {
        if (row.t === "custom") {
          panel = null;
          var custom = renderCustom(row.kind, p);
          if (custom) s.appendChild(custom);
        } else {
          if (!panel) { panel = h("div", "panel"); s.appendChild(panel); }
          panel.appendChild(renderRow(row, p));
        }
      });
      body.appendChild(s);
    });
    /* 含标注行的面板放开裁切，让纯 CSS tooltip 不被 overflow:hidden 吃掉 */
    $$(".panel", body).forEach(function (panel) {
      if (panel.querySelector(".is-unwired")) panel.classList.add("has-unwired");
    });
    Object.keys(NOTE).forEach(function (p) { paintNote(p); });
    syncHeadHeight();
    if (S.drawer) openDrawer(S.drawer, true);
  }
  function go(id) {
    if (id === S.page) return;
    withTransition(function () {
      S.page = id;
      S.tab = null;
      S.drawer = null;
      closeDrawer();
      renderNav();
      renderPage();
      $("#content").scrollTop = 0;
    });
  }
  function resetSection(p, sec) {
    (sec.rows || []).forEach(function (row) {
      if (!row.id) return;
      var path = regPath(p.id, row.id);
      if (path in DEFAULTS) setVal(path, DEFAULTS[path]);
    });
    renderPage();
    toast("该分组已恢复默认设置");
  }

  /* ── 动作 ── */
  function doAction(row, path) {
    if (row.kind === "danger") {
      confirmModal(row.label, row.danger || "此操作不可撤销。", "确认执行", function () {
        toast(row.label + "已执行（演示）", "ok");
        setStatus("saved");
      });
      return;
    }
    if (row.kind === "testProxy") {
      setStatus("saving");
      setTimeout(function () {
        if (S.demoFail) {
          showNote(path, "HTTP 502 · 网关错误：目标地址不可达", "error");
          setStatus("error");
        } else {
          showNote(path, "HTTP 200 · 延迟 46ms · 目标可达", "ok");
          setStatus("saved");
        }
      }, 700);
      return;
    }
    if (row.kind === "testModel") {
      var pid = row.id.split(".")[0];
      var prov = null;
      D.providers.forEach(function (p) { if (p.id === pid) prov = p; });
      var egress = getVal(regPath("providers", pid + ".egress"));
      setStatus("saving");
      setTimeout(function () {
        if (!egress) {
          showNote(path, "未允许内容外发，未发送真实请求 · 已回退 fake（语义判断未执行）", "error");
          setStatus("error");
        } else if (prov.state === "未测试") {
          showNote(path, "HTTP 401 · 密钥无效或未授权", "error");
          setStatus("error");
        } else {
          showNote(path, "HTTP 200 · 延迟 " + prov.latency + "ms · 返回摘要：pong", "ok");
          setStatus("saved");
        }
      }, 900);
      return;
    }
    if (row.kind === "checkUpdate") {
      setStatus("saving");
      setTimeout(function () {
        showNote(path, "已是最新版本（0.4.0 · 20261209-2045）", "ok");
        setStatus("saved");
      }, 800);
      return;
    }
    if (row.kind === "resetKeys") {
      var page = pageById(S.page);
      page.sections.forEach(function (sec) {
        (sec.rows || []).forEach(function (r) {
          if (r.t === "keycap") {
            var kp = regPath(page.id, r.id);
            if (kp in DEFAULTS) setVal(kp, DEFAULTS[kp]);
            r.conflict = false;
          }
        });
      });
      renderPage();
      toast("快捷键已恢复默认", "ok");
      return;
    }
    toast("演示：这里会执行「" + row.btn + "」", "ok");
  }

  /* ── 密钥替换 ── */
  function openSecretModal(row, path) {
    var body = h("div");
    body.innerHTML = "<p>输入新的 API Key。写入后只显示末四位，不提供回显完整 Key 的接口，也不会写入浏览器存储。</p>";
    var inp = h("input", "txt");
    inp.type = "password";
    inp.placeholder = "sk-...";
    inp.style.width = "100%";
    inp.setAttribute("aria-label", "新的 API Key");
    body.appendChild(inp);
    openModal("替换 API Key", body, ["取消", "保存"], function (btn) {
      if (btn === "保存") {
        var v = inp.value.trim();
        if (!v) { toast("未填写内容，已取消", "err"); return true; }
        var tail = v.slice(-4);
        row.mask = "••••••••" + tail;
        setVal(path, row.mask);
        clearNote(path);
        showNote(path, "已安全存储（Windows 凭据 · DPAPI）· 末四位 " + tail, "ok");
        setStatus("saved");
        toast("API Key 已保存 · 末四位 " + tail, "ok");
        renderPage();
      }
      return true;
    });
    setTimeout(function () { inp.focus(); }, 30);
  }

  /* ── 快捷键录制与冲突检测 ── */
  function recordKey(row, path, kc, txt) {
    txt.textContent = "按下组合键…";
    kc.classList.remove("conflict");
    function onKey(e) {
      e.preventDefault();
      if (e.key === "Escape") {
        document.removeEventListener("keydown", onKey, true);
        txt.textContent = getVal(path);
        return;
      }
      var parts = [];
      if (e.ctrlKey) parts.push("Ctrl");
      if (e.metaKey) parts.push("Cmd");
      if (e.altKey) parts.push("Alt");
      if (e.shiftKey) parts.push("Shift");
      var k = e.key.toUpperCase();
      if (["CONTROL", "META", "ALT", "SHIFT"].indexOf(k) >= 0) return;
      parts.push(k === " " ? "Space" : k);
      var combo = parts.join(" + ");
      document.removeEventListener("keydown", onKey, true);
      var clash = null;
      var page = pageById(S.page);
      page.sections.forEach(function (sec) {
        (sec.rows || []).forEach(function (r) {
          if (r.t !== "keycap" || r.id === row.id) return;
          if (getVal(regPath(page.id, r.id)) === combo) clash = r.label;
        });
      });
      if (clash) {
        txt.textContent = combo;
        kc.classList.add("conflict");
        showNote(path, "与「" + clash + "」冲突，不允许保存", "error");
        setStatus("error");
        return;
      }
      setVal(path, combo);
      txt.textContent = combo;
      showNote(path, "已生效", "ok");
      setStatus("saved");
    }
    document.addEventListener("keydown", onKey, true);
  }

  /* ── 弹窗 / 确认 ── */
  function openModal(title, bodyNode, buttons, onBtn) {
    var scrim = $("#scrim"), modal = $("#modal");
    modal.innerHTML = "";
    modal.appendChild(h("h3", null, title));
    var p = h("div");
    p.style.padding = "0 20px 16px";
    if (typeof bodyNode === "string") p.innerHTML = bodyNode;
    else p.appendChild(bodyNode);
    modal.appendChild(p);
    var foot = h("div", "m-foot");
    buttons.forEach(function (label) {
      var b = h("button", "btn" + (label === buttons[buttons.length - 1] ? " btn-primary" : ""), label);
      b.type = "button";
      b.addEventListener("click", function () {
        var keep = onBtn ? onBtn(label) : true;
        if (keep !== false) closeModal();
      });
      foot.appendChild(b);
    });
    modal.appendChild(foot);
    scrim.hidden = false;
    modal.hidden = false;
    scrim.onclick = closeModal;
  }
  function closeModal() {
    $("#scrim").hidden = true;
    $("#modal").hidden = true;
  }
  function confirmModal(title, text, okText, onOk) {
    openModal(title, "<p>" + text + "</p>", ["取消", okText], function (label) {
      if (label === okText) onOk();
      return true;
    });
  }

  /* ── 抽屉（员工详情） ── */
  function closeDrawer() {
    var d = $("#drawer");
    if (d) d.remove();
    S.drawer = null;
  }
  function openDrawer(empId, keepScroll) {
    closeDrawer();
    var emp = null;
    S.staff.forEach(function (e) { if (e.id === empId) emp = e; });
    if (!emp) return;
    S.drawer = empId;
    var d = h("aside", "drawer");
    d.id = "drawer";
    var head = h("div", "drawer-head");
    var av = h("span", "avatar g" + (S.staff.indexOf(emp) % 5), emp.name.slice(0, 1));
    head.appendChild(av);
    head.appendChild(h("h3", null, emp.name));
    head.appendChild(h("span", "pill ok", emp.state));
    var cl = h("button", "btn btn-s", "关闭");
    cl.type = "button";
    cl.style.marginLeft = "auto";
    cl.addEventListener("click", closeDrawer);
    head.appendChild(cl);
    d.appendChild(head);
    var body = h("div", "drawer-body");

    function sec(title, lines) {
      var s = h("div", "drawer-sec");
      s.appendChild(h("h5", null, title));
      var p = h("div", "panel");
      lines.forEach(function (ln) {
        var r = h("div", "row");
        var lab = h("div", "row-label");
        lab.appendChild(h("span", "row-title", ln[0]));
        if (ln[2]) lab.appendChild(h("span", "row-desc", ln[2]));
        r.appendChild(lab);
        var ctl = h("div", "row-ctl");
        if (ln[3] === "switch") {
          var sw = h("button", "sw");
          sw.type = "button";
          sw.setAttribute("role", "switch");
          sw.setAttribute("aria-checked", ln[1] ? "true" : "false");
          sw.addEventListener("click", function () {
            sw.setAttribute("aria-checked", sw.getAttribute("aria-checked") !== "true" ? "true" : "false");
            setStatus("saved");
          });
          sw.appendChild(h("i"));
          ctl.appendChild(sw);
        } else {
          ctl.appendChild(h("span", "mono", ln[1]));
        }
        r.appendChild(ctl);
        p.appendChild(r);
      });
      s.appendChild(p);
      body.appendChild(s);
    }

    sec("身份", [
      ["角色", emp.role, "在组织里承担的职责"],
      ["部门", emp.dept],
      ["上级", emp.boss],
      ["简介", "负责" + emp.role + "相关工作，主动推进到可交付状态"]
    ]);
    sec("能力", [
      ["默认模型", emp.model],
      ["可用工具", "read, write, browser"],
      ["技能", "内容日历、客户画像"],
      ["记忆范围", "员工"],
      ["浏览器 Profile", "独立 · 持久化登录"]
    ]);
    sec("组织", [
      ["所属部门", emp.dept],
      ["汇报线", emp.boss + " → 我"],
      ["所在群组", "增长小组、市场部群"]
    ]);
    sec("行为", [
      ["自主程度", "可自主推进"],
      ["允许主动发起消息", "是", "关闭后只能在被问到时回复", "switch"],
      ["心跳策略", "每 15 分钟 · 活跃时段 09:00-22:00"]
    ]);
    sec("限额", [
      ["每日预算", "20 元"],
      ["单次预算", "5 元"],
      ["最大轮次", "12 轮"],
      ["消息速率", "20 条/分钟"],
      ["并发任务数", "2 个"]
    ]);
    var dg = h("div", "drawer-sec");
    dg.appendChild(h("h5", null, "危险操作"));
    var dp = h("div", "panel");
    var dr = h("div", "row");
    var dl = h("div", "row-label");
    dl.appendChild(h("span", "row-title", "归档 / 删除员工"));
    dl.appendChild(h("span", "row-desc", "归档后停止接收任务但保留历史；删除不可恢复"));
    dr.appendChild(dl);
    var dctl = h("div", "row-ctl");
    var ar = h("button", "btn btn-s", "归档");
    ar.type = "button";
    ar.addEventListener("click", function () {
      emp.state = "已归档";
      closeDrawer();
      renderPage();
      toast("已归档 " + emp.name, "ok");
    });
    var del = h("button", "btn btn-s btn-danger", "删除");
    del.type = "button";
    del.addEventListener("click", function () { removeStaff(emp.id); });
    dctl.appendChild(ar);
    dctl.appendChild(del);
    dr.appendChild(dctl);
    dp.appendChild(dr);
    dg.appendChild(dp);
    body.appendChild(dg);
    d.appendChild(body);
    $("#content").appendChild(d);
  }

  /* ── 自定义区块 ── */
  function stateBlock(kind) {
    if (S.mode === "loading") {
      var wrap = h("div", "panel");
      for (var i = 0; i < 4; i++) {
        var sr = h("div", "sk-row");
        sr.appendChild(h("div", "sk a"));
        sr.appendChild(h("div", "sk"));
        sr.appendChild(h("div", "sk b"));
        wrap.appendChild(sr);
      }
      return wrap;
    }
    if (S.mode === "failed") {
      var f = h("div", "state danger");
      f.innerHTML = "<span class='st-ic'>" + icon("warn", 18) + "</span>";
      f.appendChild(h("b", null, "加载失败"));
      f.appendChild(h("p", null, "后端没有在 3 秒内返回数据（E_TIMEOUT）。可以重试，或稍后再试。"));
      var rb = h("button", "btn", "重试");
      rb.type = "button";
      rb.addEventListener("click", function () { S.mode = "normal"; renderPage(); toast("已重新加载"); });
      f.appendChild(rb);
      return f;
    }
    if (S.mode === "noperm") {
      var l = h("div", "state lock");
      l.innerHTML = "<span class='st-ic'>" + icon("lock", 18) + "</span>";
      l.appendChild(h("b", null, "没有访问权限"));
      l.appendChild(h("p", null, "当前 Windows 用户不在允许名单内。请在「数据、安全与审计 → 本地接口安全」中调整，或切换到有权限的账户。"));
      return l;
    }
    if (S.mode === "empty") {
      var e = h("div", "state");
      e.innerHTML = "<span class='st-ic'>" + icon("empty", 18) + "</span>";
      e.appendChild(h("b", null, "还没有内容"));
      e.appendChild(h("p", null, "创建第一个条目之后，这里会显示可操作的列表。"));
      var cb2 = h("button", "btn btn-primary", "新建");
      cb2.type = "button";
      cb2.addEventListener("click", function () { toast("演示：打开新建流程", "ok"); });
      e.appendChild(cb2);
      return e;
    }
    return null;
  }

  function renderCustom(kind, p) {
    var st = stateBlock(kind);
    if (st) return st;
    var fn = CUSTOM[kind];
    if (!fn) return h("div");
    var content = fn(p);
    /* providers 自己把「真实模型面板 / 原型区」分开，标注只包原型区（见 CUSTOM.providers） */
    if (kind === "providers") return content;
    /* 区块级标注：整块数据都是原型示例，顶部一行胶囊 + 说明 */
    var box = h("div", "block-unwired");
    var bar = h("div", "block-bar");
    bar.appendChild(unwiredPill(null));
    bar.appendChild(h("span", "bb-txt", UNWIRED_TIP));
    box.appendChild(bar);
    box.appendChild(content);
    return box;
  }

  var CUSTOM = {};

  /* ── 员工：可人工新增 / 删除 / 归档 ── */
  function openStaffForm(mode) {
    var body = h("div");
    var tplName = D.templates[0].name;
    if (mode === "tpl") {
      var r0 = h("div", "form-row");
      r0.appendChild(h("label", null, "模板"));
      r0.appendChild(buildSelect(D.templates.map(function (t) { return t.name; }), tplName, "模板", function (v) { tplName = v; }));
      body.appendChild(r0);
    }
    function field(label, placeholder, value) {
      var r = h("div", "form-row");
      r.appendChild(h("label", null, label));
      var i2 = h("input", "txt");
      i2.type = "text";
      i2.placeholder = placeholder;
      i2.value = value || "";
      r.appendChild(i2);
      body.appendChild(r);
      return i2;
    }
    var nameInp = field("名称", "例如：小周", "");
    var roleInp = field("角色", "例如：内容运营", mode === "tpl" ? D.templates[0].role : "");
    var deptVal = D.departments[0].name;
    var r1 = h("div", "form-row");
    r1.appendChild(h("label", null, "部门"));
    r1.appendChild(buildSelect(D.departments.map(function (d) { return d.name; }), deptVal, "部门", function (v) { deptVal = v; }));
    body.appendChild(r1);
    var bossVal = "我";
    var r2 = h("div", "form-row");
    r2.appendChild(h("label", null, "上级"));
    var bosses = ["我"].concat(S.staff.map(function (e) { return e.name; }));
    r2.appendChild(buildSelect(bosses, bossVal, "上级", function (v) { bossVal = v; }));
    body.appendChild(r2);
    var modelInp = field("模型", "例如：deepseek-chat", mode === "tpl" ? D.templates[0].model : "deepseek-chat");
    openModal(mode === "tpl" ? "从模板创建员工" : "新建员工", body, ["取消", "创建"], function (btn) {
      if (btn === "创建") {
        var nm = nameInp.value.trim();
        if (!nm) { toast("请先填写员工名称", "err"); return true; }
        var tpl = D.templates[0];
        D.templates.forEach(function (t) { if (t.name === tplName) tpl = t; });
        S.staff.push({
          id: "e" + Date.now(),
          name: nm,
          role: roleInp.value.trim() || tpl.role,
          dept: deptVal,
          boss: bossVal,
          model: modelInp.value.trim() || tpl.model,
          state: "在岗",
          active: "刚刚"
        });
        renderPage();
        toast("已创建员工 " + nm, "ok");
      }
      return true;
    });
    setTimeout(function () { nameInp.focus(); }, 30);
  }

  function removeStaff(id) {
    var emp = null;
    S.staff.forEach(function (e) { if (e.id === id) emp = e; });
    if (!emp) return;
    confirmModal("删除 " + emp.name, "删除后该员工的历史会话与产物将无法找回。", "删除", function () {
      S.staff = S.staff.filter(function (e) { return e.id !== id; });
      if (S.drawer === id) { closeDrawer(); }
      renderPage();
      toast("已删除 " + emp.name, "ok");
    });
  }

  CUSTOM.employees = function () {
    var panel = h("div", "panel");
    var tb = h("div", "toolbar");
    var add = h("button", "btn btn-primary btn-s", "新建员工");
    add.type = "button";
    add.addEventListener("click", function () { openStaffForm(null); });
    var tpl = h("button", "btn btn-s", "从模板创建");
    tpl.type = "button";
    tpl.addEventListener("click", function () { openStaffForm("tpl"); });
    var f = h("input", "txt");
    f.type = "search";
    f.placeholder = "搜索员工";
    f.style.marginLeft = "auto";
    f.setAttribute("aria-label", "搜索员工");
    tb.appendChild(add);
    tb.appendChild(tpl);
    tb.appendChild(f);
    panel.appendChild(tb);
    var listBox = h("div");
    panel.appendChild(listBox);
    function paintStaff() {
      listBox.innerHTML = "";
      var q = (f.value || "").trim().toLowerCase();
      var list = S.staff.filter(function (e) {
        if (!q) return true;
        return (e.name + e.role + e.dept).toLowerCase().indexOf(q) >= 0;
      });
      if (!list.length) {
        var none = h("div", "nav-empty", "没有匹配的员工");
        none.style.padding = "32px 16px";
        listBox.appendChild(none);
        return;
      }
      list.forEach(function (e, i) {
        var r = h("div", "emp");
        r.appendChild(h("span", "avatar g" + (i % 5), e.name.slice(0, 1)));
        var m = h("span", "emp-main");
        m.appendChild(h("b", null, e.name + " · " + e.role));
        m.appendChild(h("span", null, e.dept + " · 上级 " + e.boss));
        r.appendChild(m);
        r.appendChild(h("span", "pill " + (e.state === "在岗" ? "ok" : "warn"), e.state));
        r.appendChild(h("span", "emp-meta", e.model));
        r.appendChild(h("span", "emp-time", e.active));
        var del = h("button", "btn btn-s btn-danger", "删除");
        del.type = "button";
        del.addEventListener("click", function (ev) { ev.stopPropagation(); removeStaff(e.id); });
        r.appendChild(del);
        r.addEventListener("click", function () { openDrawer(e.id); });
        listBox.appendChild(r);
      });
    }
    f.addEventListener("input", paintStaff);
    paintStaff();
    return panel;
  };

  /* 通用：只填名称的快速新建弹窗 */
  function nameForm(title, label, onOk) {
    var body = h("div");
    var r = h("div", "form-row");
    r.appendChild(h("label", null, label));
    var inp = h("input", "txt");
    inp.type = "text";
    r.appendChild(inp);
    body.appendChild(r);
    openModal(title, body, ["取消", "创建"], function (btn) {
      if (btn === "创建") {
        var v = inp.value.trim();
        if (!v) { toast("请填写" + label, "err"); return true; }
        onOk(v);
      }
      return true;
    });
    setTimeout(function () { inp.focus(); }, 30);
  }

  function delBtn(label, onOk) {
    var b = h("button", "btn btn-s btn-danger", "删除");
    b.type = "button";
    b.addEventListener("click", function () {
      confirmModal("删除" + label, "删除后不可恢复。", "删除", onOk);
    });
    return b;
  }

  CUSTOM.departments = function () {
    var wrap = h("div", "panel");
    var bar = h("div", "toolbar");
    var add = h("button", "btn btn-primary btn-s", "新建部门");
    add.type = "button";
    add.addEventListener("click", function () {
      nameForm("新建部门", "部门名称", function (nm) {
        S.depts.push({ name: nm, lead: "待定", members: 0, parent: "总经办" });
        renderPage();
        toast("已创建部门 " + nm, "ok");
      });
    });
    bar.appendChild(add);
    wrap.appendChild(bar);
    var t = h("table", "tbl");
    t.innerHTML = "<thead><tr><th>部门</th><th>管理者</th><th>成员</th><th>上级部门</th><th></th></tr></thead>";
    var tb = h("tbody");
    S.depts.forEach(function (d) {
      var tr = h("tr");
      tr.appendChild(h("td", null, d.name));
      tr.appendChild(h("td", null, d.lead));
      tr.appendChild(h("td", null, String(d.members)));
      tr.appendChild(h("td", null, d.parent));
      var td = h("td", "right");
      td.appendChild(delBtn("部门 " + d.name, function () {
        S.depts = S.depts.filter(function (x) { return x !== d; });
        renderPage();
        toast("已删除 " + d.name, "ok");
      }));
      tr.appendChild(td);
      tb.appendChild(tr);
    });
    t.appendChild(tb);
    wrap.appendChild(t);
    return wrap;
  };

  CUSTOM.groups = function () {
    var wrap = h("div", "panel");
    var bar = h("div", "toolbar");
    var rows = h("div", "rows");
    var add = h("button", "btn btn-primary btn-s", "新建群组");
    add.type = "button";
    add.addEventListener("click", function () {
      nameForm("新建群组", "群组名称", function (nm) {
        S.groups.push({ name: nm, type: "任意组队", members: 1, rule: "无特殊群规", agentPull: true });
        renderPage();
        toast("已创建群组 " + nm, "ok");
      });
    });
    bar.appendChild(add);
    wrap.appendChild(bar);
    S.groups.forEach(function (g) {
      var r = h("div", "row");
      var lab = h("div", "row-label");
      lab.appendChild(h("span", "row-title", g.name));
      lab.appendChild(h("span", "row-desc", g.type + " · " + g.members + " 人 · " + g.rule));
      r.appendChild(lab);
      var ctl = h("div", "row-ctl");
      ctl.appendChild(h("span", "pill acc", "允许 Agent 主动拉人"));
      ctl.appendChild(delBtn("群组 " + g.name, function () {
        S.groups = S.groups.filter(function (x) { return x !== g; });
        renderPage();
        toast("已删除 " + g.name, "ok");
      }));
      r.appendChild(ctl);
      rows.appendChild(r);
    });
    wrap.appendChild(rows);
    return wrap;
  };

  CUSTOM.templates = function () {
    var wrap = h("div", "panel");
    var bar = h("div", "toolbar");
    var rows = h("div", "rows");
    var add = h("button", "btn btn-primary btn-s", "新建模板");
    add.type = "button";
    add.addEventListener("click", function () {
      nameForm("新建员工模板", "模板名称", function (nm) {
        S.tpls.push({ name: nm, role: "自定义", model: "deepseek-chat", tools: "read, write", limits: "20 元/天 · 12 轮" });
        renderPage();
        toast("已创建模板 " + nm, "ok");
      });
    });
    bar.appendChild(add);
    wrap.appendChild(bar);
    S.tpls.forEach(function (t) {
      var r = h("div", "row");
      var lab = h("div", "row-label");
      lab.appendChild(h("span", "row-title", t.name));
      lab.appendChild(h("span", "row-desc", t.role + " · " + t.model + " · 工具 " + t.tools));
      r.appendChild(lab);
      var ctl = h("div", "row-ctl");
      ctl.appendChild(h("span", "pill", t.limits));
      var b = h("button", "btn btn-s", "用此模板创建");
      b.type = "button";
      b.addEventListener("click", function () { openStaffForm("tpl"); });
      ctl.appendChild(b);
      ctl.appendChild(delBtn("模板 " + t.name, function () {
        S.tpls = S.tpls.filter(function (x) { return x !== t; });
        renderPage();
        toast("已删除 " + t.name, "ok");
      }));
      r.appendChild(ctl);
      rows.appendChild(r);
    });
    wrap.appendChild(rows);
    return wrap;
  };

  CUSTOM.goals = function () {
    var wrap = h("div", "panel");
    var bar = h("div", "toolbar");
    var rows = h("div", "rows");
    var add = h("button", "btn btn-primary btn-s", "新建目标");
    add.type = "button";
    add.addEventListener("click", function () {
      nameForm("新建目标", "目标标题", function (nm) {
        S.goals.push({ title: nm, criteria: "待补充验收标准", bound: "未绑定任务", progress: "0 / 1" });
        renderPage();
        toast("已创建目标 " + nm, "ok");
      });
    });
    bar.appendChild(add);
    wrap.appendChild(bar);
    S.goals.forEach(function (g) {
      var r = h("div", "row");
      var lab = h("div", "row-label");
      lab.appendChild(h("span", "row-title", g.title));
      lab.appendChild(h("span", "row-desc", "验收：" + g.criteria + " · 绑定：" + g.bound));
      r.appendChild(lab);
      var ctl = h("div", "row-ctl");
      ctl.appendChild(h("span", "pill acc", g.progress));
      var bar2 = h("div", "bar");
      bar2.style.width = "110px";
      bar2.style.marginTop = "0";
      var fill = h("i");
      fill.style.width = (parseInt(g.progress.split("/")[0], 10) / parseInt(g.progress.split("/")[1], 10) * 100) + "%";
      bar2.appendChild(fill);
      ctl.appendChild(bar2);
      r.appendChild(ctl);
      rows.appendChild(r);
    });
    wrap.appendChild(rows);
    return wrap;
  };

  /* ── 服务商：左列表 + 右详情（参考 Alma 提供商页） ── */
  function openProviderForm() {
    var body = h("div");
    function field(label, placeholder, value) {
      var r = h("div", "form-row");
      r.appendChild(h("label", null, label));
      var i2 = h("input", "txt");
      i2.type = "text";
      i2.placeholder = placeholder;
      i2.value = value || "";
      r.appendChild(i2);
      body.appendChild(r);
      return i2;
    }
    var nameInp = field("名称", "例如：OpenRouter", "");
    var urlInp = field("Base URL", "https://api.example.com/v1", "");
    var modelInp = field("模型名", "gpt-4o", "");
    var keyInp = field("API Key", "sk-…", "");
    openModal("添加自定义服务商", body, ["取消", "添加"], function (btn) {
      if (btn === "添加") {
        var nm = nameInp.value.trim();
        if (!nm) { toast("请填写服务商名称", "err"); return true; }
        var id = "p" + Date.now();
        S.provList.push({
          id: id, name: nm, type: "OpenAI 兼容", host: (urlInp.value || "").replace(/^https?:\/\//, "").split("/")[0],
          desc: "自定义服务商 · " + (modelInp.value || "未指定模型"), models: 1, enabled: false, state: "未启用",
          baseUrl: urlInp.value || "", model: modelInp.value || "",
          keyMask: keyInp.value ? "••••••••" + keyInp.value.slice(-4) : "", keyTail: "",
          egress: true, storage: keyInp.value ? "已安全存储（Windows 凭据 · DPAPI）" : "未配置密钥",
          budget: 0, calls: 0, latency: 0
        });
        S.prov = id;
        renderPage();
        toast("已添加 " + nm, "ok");
      }
      return true;
    });
    setTimeout(function () { nameInp.focus(); }, 30);
  }

  CUSTOM.providers = function () {
    var wrap = h("div", "prov-wrap");
    var left = h("div", "prov-left");
    var search = h("div", "prov-search");
    search.innerHTML = icon("search", 13);
    var qi = h("input");
    qi.type = "search";
    qi.placeholder = "搜索提供商…";
    qi.setAttribute("aria-label", "搜索提供商");
    search.appendChild(qi);
    left.appendChild(search);
    var addb = h("button", "prov-add");
    addb.type = "button";
    addb.innerHTML = icon("plus", 13) + "<span>添加自定义服务商</span>";
    addb.addEventListener("click", function () { openProviderForm(); });
    left.appendChild(addb);
    var listBox = h("div", "prov-list");
    left.appendChild(listBox);
    function paintProv() {
      listBox.innerHTML = "";
      var q = (qi.value || "").trim().toLowerCase();
      var items = S.provList.filter(function (pr) {
        if (!q) return true;
        return (pr.name + pr.host + pr.type).toLowerCase().indexOf(q) >= 0;
      });
      if (!items.length) {
        var none = h("div", "nav-empty", "没有匹配的提供商");
        none.style.padding = "24px 16px";
        listBox.appendChild(none);
        return;
      }
      items.forEach(function (pr, i) {
        var it = h("button", "prov-item" + (pr.id === S.prov ? " on" : ""));
        it.type = "button";
        it.appendChild(h("span", "prov-logo l" + ((i % 4) + 1), pr.name.slice(0, 1)));
        var nm = h("span", "prov-name");
        nm.appendChild(h("b", null, pr.name));
        nm.appendChild(h("span", null, pr.type + " · " + pr.host));
        it.appendChild(nm);
        it.appendChild(h("span", "prov-dot" + (pr.enabled ? " on" : "")));
        it.addEventListener("click", function () { S.prov = pr.id; renderPage(); });
        listBox.appendChild(it);
      });
    }
    qi.addEventListener("input", paintProv);
    paintProv();
    var note = h("div", "prov-note");
    note.innerHTML = icon("info", 13) + "<span>找不到需要的提供商？先在「技能与插件」里安装对应插件，再回到这里启用。</span>";
    left.appendChild(note);
    wrap.appendChild(left);

    var cur = null;
    S.provList.forEach(function (pr) { if (pr.id === S.prov) cur = pr; });
    if (!cur) cur = S.provList[0];
    var detail = h("div", "prov-detail");
    var head = h("div", "prov-dhead");
    var hl = h("div");
    var h3 = h("h3", null, cur.name);
    h3.appendChild(h("span", "pill " + (cur.enabled ? "ok" : ""), cur.enabled ? "已启用" : "未启用"));
    hl.appendChild(h3);
    hl.appendChild(h("p", null, cur.desc || cur.type));
    head.appendChild(hl);
    var cta = h("button", "btn btn-primary prov-cta", cur.enabled ? "停用服务" : "启用服务");
    cta.type = "button";
    cta.addEventListener("click", function () {
      cur.enabled = !cur.enabled;
      cur.state = cur.enabled ? "已启用" : "未启用";
      renderPage();
      toast(cur.name + (cur.enabled ? " 已启用" : " 已停用"), "ok");
    });
    head.appendChild(cta);
    detail.appendChild(head);

    var rows = [
      { t: "text", id: cur.id + ".baseUrl", label: "Base URL", desc: "OpenAI 兼容接口地址", v: cur.baseUrl, wide: true },
      { t: "text", id: cur.id + ".model", label: "模型名", desc: "该服务商下的默认模型", v: cur.model, wide: true },
      { t: "secret", id: cur.id + ".key", label: "API Key", desc: "只显示末四位，不可回显完整 Key", v: cur.keyMask, mask: cur.keyMask },
      { t: "action", id: cur.id + ".test", label: "测试连接", desc: "只发送固定短文本，不发送任何业务内容", btn: "测试连接", kind: "testModel" },
      { t: "switch", id: cur.id + ".egress", label: "允许内容外发", desc: "允许后员工可把内容发给该服务商", v: cur.egress },
      { t: "select", id: cur.id + ".fallback", label: "降级策略", desc: "调用失败后的回退方式", v: "回退 fake 模型", options: ["回退 fake 模型", "回退备用服务商", "直接报错"] },
      { t: "info", id: cur.id + ".store", label: "密钥存储状态", desc: "不显示明文", v: cur.storage }
    ];
    var sec = h("div", "sec");
    var st2 = h("div", "sec-title");
    st2.appendChild(h("span", null, "连接配置"));
    st2.appendChild(h("span", "muted", cur.host + " · " + cur.models + " 个模型"));
    sec.appendChild(st2);
    var panel = h("div", "panel");
    rows.forEach(function (row) {
      var path = regPath("providers", row.id);
      REG[path] = row;
      if (!(path in DEFAULTS)) DEFAULTS[path] = row.v;
      var rr = h("div", "row");
      rr.dataset.row = row.id;
      rr.dataset.path = path;
      var main = h("div", "row-main");
      var lab = h("div", "row-label");
      lab.appendChild(h("span", "row-title", row.label));
      if (/\.store$/.test(row.id)) {
        var storeNote = factNote(path);
        if (storeNote) lab.appendChild(storeNote);
      }
      if (row.desc) lab.appendChild(h("span", "row-desc", row.desc));
      main.appendChild(lab);
      var ctl = h("div", "row-ctl");
      if (row.wide) ctl.style.width = "62%";
      ctl.appendChild(buildControl(row, path));
      main.appendChild(ctl);
      rr.appendChild(main);
      panel.appendChild(rr);
    });
    sec.appendChild(panel);
    detail.appendChild(sec);
    wrap.appendChild(detail);
    var epath = regPath("providers", cur.id + ".egress");
    if (getVal(epath) === false) NOTE[epath] = { text: "未允许内容外发：真实请求会被拦截，语义判断不会执行（已回退 fake）", cls: "warn" };

    /* 真实模型配置面板（后端状态 + 保存/测试/清除）：真实值优先，放在原型区之上；
       标注只包原型区，真实面板不进 .block-unwired。 */
    var box = h("div");
    if (window.OPC_MODEL_PANEL) {
      var realCtx = {
        rerender: function () { renderPage(); },
        toast: toast,
        setStatus: setStatus,
        confirm: confirmModal,
      };
      var realHost = h("div");
      realHost.id = "modelRealPanel";
      realHost.appendChild(window.OPC_MODEL_PANEL.render(realCtx));
      box.appendChild(realHost);
      window.OPC_MODEL_PANEL.ensureLoaded(realCtx);
    }
    var proto = h("div", "block-unwired");
    var protoBar = h("div", "block-bar");
    protoBar.appendChild(unwiredPill());
    protoBar.appendChild(h("span", "bb-txt", UNWIRED_TIP));
    proto.appendChild(protoBar);
    proto.appendChild(wrap);
    box.appendChild(proto);
    return box;
  };

  CUSTOM.usage = function () {
    var wrap = h("div", "panel");
    D.usage.forEach(function (u) {
      var r = h("div", "row col");
      var main = h("div", "row-main");
      var lab = h("div", "row-label");
      lab.appendChild(h("span", "row-title", u.name));
      lab.appendChild(h("span", "row-desc", "今日 " + u.today + " 元 · 本月 " + u.month + " 元"));
      main.appendChild(lab);
      var ctl = h("div", "row-ctl");
      ctl.appendChild(h("span", "pill", u.pct + "% 预算"));
      main.appendChild(ctl);
      r.appendChild(main);
      var bar = h("div", "bar");
      var fill = h("i");
      fill.style.width = u.pct + "%";
      bar.appendChild(fill);
      r.appendChild(bar);
      wrap.appendChild(r);
    });
    return wrap;
  };

  CUSTOM.toolsTable = function () {
    var t = h("table", "tbl");
    t.innerHTML = "<thead><tr><th>工具</th><th>分片</th><th>类型</th><th>风险</th><th>对外暴露</th></tr></thead>";
    var tb = h("tbody");
    D.toolsTable.forEach(function (x) {
      var tr = h("tr");
      var td0 = h("td");
      td0.appendChild(h("b", null, x.name));
      tr.appendChild(td0);
      tr.appendChild(h("td", null, x.shard));
      tr.appendChild(h("td", null, x.type));
      var risk = h("td");
      risk.appendChild(h("span", "pill " + (x.risk === "高" ? "danger" : x.risk === "中" ? "warn" : "ok"), x.risk));
      tr.appendChild(risk);
      tr.appendChild(h("td", null, x.http ? "是" : "否"));
      tb.appendChild(tr);
    });
    t.appendChild(tb);
    var wrap = h("div", "panel");
    wrap.appendChild(t);
    return wrap;
  };

  CUSTOM.matrix = function () {
    var wrap = h("div", "matrix-wrap");
    var t = h("table", "matrix");
    var head = h("thead");
    var hr = h("tr");
    hr.appendChild(h("th", null, "员工 \ 工具"));
    D.matrix.tools.forEach(function (tname) { hr.appendChild(h("th", null, tname)); });
    head.appendChild(hr);
    t.appendChild(head);
    var tb = h("tbody");
    D.matrix.agents.forEach(function (a) {
      var tr = h("tr");
      tr.appendChild(h("td", null, a.name));
      a.cells.forEach(function (c) {
        var td = h("td");
        var cell = h("span", "mcell " + c);
        cell.textContent = c === "allow" ? "✓" : "—";
        cell.title = c === "allow" ? "允许" : "禁止";
        td.appendChild(cell);
        tr.appendChild(td);
      });
      tb.appendChild(tr);
    });
    t.appendChild(tb);
    wrap.appendChild(t);
    var legend = h("div", "matrix-legend");
    legend.appendChild(h("span", "muted", "✓ 允许　— 禁止（默认最小权限；工具请求自动执行）"));
    var copy = h("button", "btn btn-s", "复制其他员工的权限");
    copy.type = "button";
    copy.addEventListener("click", function () { toast("演示：复制权限矩阵", "ok"); });
    legend.appendChild(copy);
    var box = h("div", "matrix-box");
    box.appendChild(wrap);
    box.appendChild(legend);
    return box;
  };

  CUSTOM.mcp = function () {
    var wrap = h("div", "panel");
    D.mcp.forEach(function (m) {
      var r = h("div", "row");
      var lab = h("div", "row-label");
      lab.appendChild(h("span", "row-title", m.name));
      lab.appendChild(h("span", "row-desc", m.perms + " · " + m.tools));
      r.appendChild(lab);
      var ctl = h("div", "row-ctl");
      ctl.appendChild(h("span", "pill " + (m.state === "已连接" ? "ok" : "warn"), m.state));
      var sw = h("button", "sw");
      sw.type = "button";
      sw.setAttribute("role", "switch");
      sw.setAttribute("aria-checked", m.state === "已连接" ? "true" : "false");
      sw.addEventListener("click", function () {
        sw.setAttribute("aria-checked", sw.getAttribute("aria-checked") !== "true" ? "true" : "false");
        setStatus("saved");
      });
      sw.appendChild(h("i"));
      ctl.appendChild(sw);
      r.appendChild(ctl);
      wrap.appendChild(r);
    });
    return wrap;
  };

  CUSTOM.skills = function () {
    var wrap = h("div", "panel");
    D.skills.forEach(function (s) {
      var r = h("div", "row");
      var lab = h("div", "row-label");
      lab.appendChild(h("span", "row-title", s.name + "  " + s.ver));
      lab.appendChild(h("span", "row-desc", "作用域：" + s.scope));
      r.appendChild(lab);
      var ctl = h("div", "row-ctl");
      var sw = h("button", "sw");
      sw.type = "button";
      sw.setAttribute("role", "switch");
      sw.setAttribute("aria-checked", s.on ? "true" : "false");
      sw.addEventListener("click", function () {
        sw.setAttribute("aria-checked", sw.getAttribute("aria-checked") !== "true" ? "true" : "false");
        setStatus("saved");
      });
      sw.appendChild(h("i"));
      ctl.appendChild(sw);
      r.appendChild(ctl);
      wrap.appendChild(r);
    });
    return wrap;
  };

  CUSTOM.plugins = function () {
    var wrap = h("div", "prov-list");
    D.plugins.forEach(function (p, i) {
      var it = h("div", "prov-item");
      it.appendChild(h("span", "prov-logo l" + ((i % 4) + 1), p.name.slice(0, 1)));
      var nm = h("span", "prov-name");
      nm.appendChild(h("b", null, p.name + "  " + p.ver));
      nm.appendChild(h("span", null, p.author + " · 来源：" + p.src));
      it.appendChild(nm);
      it.appendChild(h("span", "pill " + (p.trust === "已签名" ? "ok" : "warn"), p.trust));
      var sw = h("button", "sw");
      sw.type = "button";
      sw.setAttribute("role", "switch");
      sw.setAttribute("aria-checked", p.on ? "true" : "false");
      sw.addEventListener("click", function () {
        sw.setAttribute("aria-checked", sw.getAttribute("aria-checked") !== "true" ? "true" : "false");
        setStatus("saved");
      });
      sw.appendChild(h("i"));
      it.appendChild(sw);
      var perm = h("button", "btn btn-s", "权限与沙箱");
      perm.type = "button";
      perm.addEventListener("click", function () { toast("演示：查看插件权限", "ok"); });
      it.appendChild(perm);
      wrap.appendChild(it);
    });
    return wrap;
  };

  CUSTOM.memoryList = function () {
    var wrap = h("div", "panel");
    var tb = h("div", "toolbar");
    var rows = h("div", "rows");
    tb.appendChild(buildSelect(["全部类别", "偏好", "事实", "进展", "决策"], "全部类别", "记忆类别", function () {}));
    var exp = h("button", "btn btn-s", "导出 JSON");
    exp.type = "button";
    exp.addEventListener("click", function () { toast("演示：导出记忆", "ok"); });
    tb.appendChild(exp);
    wrap.appendChild(tb);
    D.memories.forEach(function (m) {
      var r = h("div", "mem");
      var main = h("div", "mem-main");
      main.appendChild(h("b", null, m.key));
      main.appendChild(h("span", null, "类别 " + m.cat + " · 写入者 " + m.by + " · " + m.at));
      r.appendChild(main);
      r.appendChild(h("span", "pill", m.cat));
      var del = h("button", "btn btn-s", "删除");
      del.type = "button";
      del.addEventListener("click", function () { toast("演示：删除这条记忆", "ok"); });
      r.appendChild(del);
      rows.appendChild(r);
    });
    wrap.appendChild(rows);
    return wrap;
  };

  CUSTOM.egressLog = function () {
    var wrap = h("div", "panel");
    D.egressLog.forEach(function (e) {
      var r = h("div", "emp");
      var main = h("span", "emp-main");
      main.appendChild(h("b", null, e.target));
      main.appendChild(h("span", null, e.kind + " · " + e.note));
      r.appendChild(main);
      r.appendChild(h("span", "emp-time", e.at));
      wrap.appendChild(r);
    });
    return wrap;
  };

  /* ── 搜索 ── */
  var searchPop;
  function renderSearch(q) {
    q = q.trim();
    if (!q) { searchPop.hidden = true; return; }
    var lq = q.toLowerCase();
    var results = [];
    D.pages.forEach(function (p) {
      matchPage(p, lq).forEach(function (m) { results.push(m); });
    });
    searchPop.innerHTML = "";
    if (!results.length) {
      searchPop.appendChild(h("div", "nav-empty", "没有匹配的设置"));
    } else {
      var lastKind = "";
      results.slice(0, 24).forEach(function (m) {
        if (m.kind !== lastKind) {
          lastKind = m.kind;
          var g = h("div", "sp-group", m.kind === "page" ? "一级项" : m.kind === "tab" ? "二级 Tab" : "设置行");
          searchPop.appendChild(g);
        }
        var b = h("button", "sp-item");
        b.type = "button";
        if (m.kind === "row") {
          b.appendChild(h("b", null, m.row.label));
          b.appendChild(h("span", "sp-path", m.p.name + (m.sec && m.sec.t ? " · " + m.sec.t : "")));
          b.addEventListener("click", function () {
            S.page = m.p.id;
            S.tab = m.tab || null;
            searchPop.hidden = true;
            renderNav();
            renderPage();
            setTimeout(function () {
              var target = $('.row[data-row="' + m.row.id + '"]');
              if (target) { target.scrollIntoView({ block: "center" }); target.classList.add("flash"); }
            }, 40);
          });
        } else {
          b.appendChild(h("b", null, m.p.name + (m.tab ? " · " + m.tab.name : "")));
          b.addEventListener("click", function () {
            S.page = m.p.id;
            S.tab = m.tab ? m.tab.id : null;
            searchPop.hidden = true;
            renderNav();
            renderPage();
          });
        }
        searchPop.appendChild(b);
      });
    }
    searchPop.hidden = false;
  }

  /* ── 初始化 ── */
  function init() {
    statusEl = $("#status");
    statusText = $("#statusText");
    setStatus("idle");
    searchPop = $("#searchPop");
    $("#tbMark").innerHTML = '<img src="../assets/brand/opc-agent-mark-bar.svg" width="18" height="18" alt="">';
    var q = $("#q");
    q.addEventListener("input", function () {
      S.q = q.value;
      $("#qClear").hidden = !q.value;
      renderNav();
      renderSearch(q.value);
    });
    $("#qClear").addEventListener("click", function () {
      q.value = "";
      S.q = "";
      $("#qClear").hidden = true;
      renderNav();
      searchPop.hidden = true;
    });
    document.addEventListener("click", function (e) {
      if (!e.target.closest(".nav-search") && !e.target.closest(".search-pop")) searchPop.hidden = true;
      if (openSel && !e.target.closest(".sel-menu") && !e.target.closest(".sel-btn")) closeSel();
    });
    $("#btnResetAll").addEventListener("click", function () {
      confirmModal("恢复默认设置", "所有分组会回到出厂默认值，包括模型服务商、预算与权限。这一步不能撤销。", "恢复默认", function () {
        Object.keys(DEFAULTS).forEach(function (k) { S.vals[k] = DEFAULTS[k]; });
        Object.keys(NOTE).forEach(function (k) { delete NOTE[k]; });
        renderPage();
        toast("已恢复默认设置", "ok");
      });
    });
    $$(".tb-ic").forEach(function (b) {
      b.addEventListener("click", function () {
        if (window.opcSettings) window.opcSettings.win(b.dataset.w);
      });
    });
    var content = $("#content");
    content.addEventListener("scroll", function () {
      $("#pageHead").classList.toggle("scrolled", content.scrollTop > 4);
    }, { passive: true });
    window.addEventListener("resize", syncHeadHeight);
    document.addEventListener("keydown", function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === ",") {
        e.preventDefault();
        openWindow();
      }
      if (e.key === "Escape") {
        if (openSel) { closeSel(); return; }
        if (!$("#modal").hidden) { closeModal(); return; }
        if (S.drawer) { closeDrawer(); renderPage(); return; }
        if (!searchPop.hidden) { searchPop.hidden = true; return; }
        closeWindow();
      }
    });
    S.staff = D.employees.map(function (e) { var c = {}; for (var k in e) c[k] = e[k]; return c; });
    S.provList = D.providers.map(function (p) { var c = {}; for (var k in p) c[k] = p[k]; return c; });
    S.depts = D.departments.map(function (d) { var c = {}; for (var k in d) c[k] = d[k]; return c; });
    S.groups = D.chatGroups.map(function (g) { var c = {}; for (var k in g) c[k] = g[k]; return c; });
    S.tpls = D.templates.map(function (t) { var c = {}; for (var k in t) c[k] = t[k]; return c; });
    S.goals = D.goals.map(function (g) { var c = {}; for (var k in g) c[k] = g[k]; return c; });
    syncRealInfo();
    injectGroupTransitionCSS();
    renderNav();
    renderPage();
    window.__opc = { go: go, state: S, setMode: function (m) { S.mode = m; renderPage(); } };
  }
  function closeWindow() {
    if (window.opcSettings) window.opcSettings.win("close");
  }
  function openWindow() {
    if (window.opcSettings) window.opcSettings.open();
  }

  /* 真实信息：后端连接状态与版本号。
     模型服务商页的「真实模型配置」已接后端（见 model-panel.js）；
     其余控制项目前只在本机生效，尚未接后端持久化 —— 界面如实标注，不假装已保存到服务端。 */
  function syncRealInfo() {
    if (!window.opcSettings) return;
    if (typeof window.opcSettings.getTheme === "function") {
      window.opcSettings.getTheme().then(function (t) {
        if (t) document.documentElement.dataset.theme = t;
      });
    }
    if (typeof window.opcSettings.health !== "function") return;
    window.opcSettings.health().then(function (info) {
      var ver = $("#navVer"), conn = $("#navConn");
      if (ver && info && info.version) ver.textContent = "OWNER " + info.version;
      if (conn) { conn.innerHTML = "<i></i>后端已连接"; conn.classList.remove("bad"); }
      /* 数据目录显示后端真实的落盘位置，不是原型示例值 */
      if (info && info.dataRoot) {
        REAL_DATA_ROOT = info.dataRoot;
        var dirRow = $$(".row").filter(function (r) {
          var t = r.querySelector(".t");
          return t && t.textContent.indexOf("数据目录") >= 0;
        })[0];
        if (dirRow) {
          var code = dirRow.querySelector("code");
          if (code) code.textContent = info.dataRoot;
        }
      }
    }).catch(function () {
      var conn = $("#navConn");
      if (conn) { conn.innerHTML = "<i></i>后端未连接"; conn.classList.add("bad"); }
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();