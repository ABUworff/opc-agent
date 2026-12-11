/* OWNER 哥特图标集：尖拱 / 菱形 / 八角 / 四叶饰，一条统一的雕刻感语言。
   用法：<svg class="ic"><use href="#ic-xxx"></use></svg>
   所有图标 16×16 视图框、描边 1.7、尖角（miter）连接，圆形一律改成八角或菱形。
   注入为同文档 sprite，跨窗口复用同一份 icons.js。 */
(function () {
  var SPRITE = [
    '<symbol id="ic-min" viewBox="0 0 16 16"><path d="M3.5 8h9"/></symbol>',
    '<symbol id="ic-max" viewBox="0 0 16 16"><path d="M9.5 3.5H12.5V6.5"/><path d="M12.5 3.5 8.5 7.5"/><path d="M11 9.5V12.5H4.5V6H7.5"/></symbol>',
    '<symbol id="ic-close" viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></symbol>',
    '<symbol id="ic-chat" viewBox="0 0 16 16"><path d="M2.6 4.4h10.8v5.8H8.2L5.4 13.2v-3H2.6z"/></symbol>',
    '<symbol id="ic-grid" viewBox="0 0 16 16"><path d="M4.6 2.2 7 4.6 4.6 7 2.2 4.6z"/><path d="M11.4 2.2 13.8 4.6 11.4 7 9 4.6z"/><path d="M4.6 9 7 11.4 4.6 13.8 2.2 11.4z"/><path d="M11.4 9 13.8 11.4 11.4 13.8 9 11.4z"/></symbol>',
    '<symbol id="ic-panel" viewBox="0 0 16 16"><path d="M2.6 3.4h10.8v9.2H2.6z"/><path d="M10 3.4v9.2"/></symbol>',
    '<symbol id="ic-board" viewBox="0 0 16 16"><path d="M3.2 13.4V6.6L8 3.2l4.8 3.4v6.8H3.2z"/><path d="M8 3.2v10.2"/><path d="M3.2 8.2h9.6"/></symbol>',
    '<symbol id="ic-castle" viewBox="0 0 16 16"><path d="M2.4 13.6V7.2L4.6 4.6v2.4h6.8V4.6l2.4 2.6v6.4H2.4z"/><path d="M6.8 13.6v-3.4h2.4v3.4"/></symbol>',
    '<symbol id="ic-star" viewBox="0 0 16 16"><path d="M8 1.6 9.3 5.3 13 6.6 9.3 7.9 8 11.6 6.7 7.9 3 6.6 6.7 5.3z"/></symbol>',
    '<symbol id="ic-contrast" viewBox="0 0 16 16"><path d="M6.4 1.8h3.2l3.4 3.4v5.6L9.6 14.2H6.4L3 10.8V5.2z"/><path d="M8 1.8v12.4" fill="none"/><path d="M8 1.8 12.8 5.2v5.6L8 14.2z" fill="currentColor" stroke="none"/></symbol>',
    '<symbol id="ic-search" viewBox="0 0 16 16"><path d="M6.8 1.9 11.7 6.8 6.8 11.7 1.9 6.8z"/><path d="M10.4 10.4 14 14"/></symbol>',
    '<symbol id="ic-attach" viewBox="0 0 16 16"><path d="M8 2.6v10.8M2.6 8h10.8"/></symbol>',
    '<symbol id="ic-seal" viewBox="0 0 16 16"><path d="M8 1.6 13.2 3.4v4.4c0 3.2-2.1 5.6-5.2 6.8-3.1-1.2-5.2-3.6-5.2-6.8V3.4z"/></symbol>',
    '<symbol id="ic-send" viewBox="0 0 16 16"><path d="M8 13.4V4.4"/><path d="M3.6 8.6 8 3.4l4.4 5.2"/></symbol>',
    '<symbol id="ic-chev-down" viewBox="0 0 16 16"><path d="M4 6.2 8 10.2l4-4"/></symbol>',
    '<symbol id="ic-chev-right" viewBox="0 0 16 16"><path d="M6.2 3.6 10.2 8l-4 4.4"/></symbol>',
    '<symbol id="ic-chev-left" viewBox="0 0 16 16"><path d="M9.8 3.6 5.8 8l4 4.4"/></symbol>',
    '<symbol id="ic-user" viewBox="0 0 16 16"><path d="M8 2.4 10.4 5 8 7.6 5.6 5z"/><path d="M3.6 13.6c.5-2.6 2.2-4 4.4-4s3.9 1.4 4.4 4"/></symbol>',
    '<symbol id="ic-users" viewBox="0 0 16 16"><path d="M5.8 3 7.8 5.2 5.8 7.4 3.8 5.2z"/><path d="M1.8 12.8c.4-2.2 1.9-3.4 4-3.4"/><path d="M11.4 3.6 13.2 5.6 11.4 7.6 9.6 5.6z"/><path d="M9.6 9.4c2.1 0 3.6 1.2 4 3.4"/></symbol>',
    '<symbol id="ic-bell" viewBox="0 0 16 16"><path d="M8 3.2v1.2"/><path d="M4.2 11.4h7.6l-1-1.6V7.2a2.8 2.8 0 0 0-5.6 0v2.6z"/><path d="M6.9 13.1a1.2 1.2 0 0 0 2.2 0"/></symbol>',
    '<symbol id="ic-gear" viewBox="0 0 16 16"><path d="M6.4 1.8h3.2l3.4 3.4v5.6L9.6 14.2H6.4L3 10.8V5.2z"/><circle cx="8" cy="8" r="2.2"/></symbol>',
    '<symbol id="ic-palette" viewBox="0 0 16 16"><path d="M6.4 1.8h3.2l3.4 3.4v5.6L9.6 14.2H6.4L3 10.8V5.2z"/><path d="M6 5.6 7 6.8 6 8 5 6.8z"/><path d="M10 5.6 11 6.8 10 8 9 6.8z"/><path d="M8 9.4 9 10.6 8 11.8 7 10.6z"/></symbol>',
    '<symbol id="ic-keyboard" viewBox="0 0 16 16"><path d="M1.8 4.4h12.4v7.2H1.8z"/><path d="M4.4 7.1h1.2M6.9 7.1h1.2M9.4 7.1h1.2M4.4 9.5h7.2"/></symbol>',
    '<symbol id="ic-target" viewBox="0 0 16 16"><path d="M8 1.8 14.2 8 8 14.2 1.8 8z"/><path d="M8 5.2 10.8 8 8 10.8 5.2 8z"/></symbol>',
    '<symbol id="ic-server" viewBox="0 0 16 16"><path d="M3.2 4.6h9.6v2.6H3.2z"/><path d="M3.2 8.8h9.6v2.6H3.2z"/><path d="M8 1.5 9.5 3.2H6.5z"/></symbol>',
    '<symbol id="ic-shield" viewBox="0 0 16 16"><path d="M8 1.6 13.2 3.4v4.4c0 3.2-2.1 5.6-5.2 6.8-3.1-1.2-5.2-3.6-5.2-6.8V3.4z"/><path d="M8 5.4 10.2 7.6 8 9.8 5.8 7.6z"/></symbol>',
    '<symbol id="ic-sparkle" viewBox="0 0 16 16"><path d="M8 1.6c.9 2.5 1.6 3.2 4.1 4.1-2.5.9-3.2 1.6-4.1 4.1-.9-2.5-1.6-3.2-4.1-4.1 2.5-.9 3.2-1.6 4.1-4.1z"/></symbol>',
    '<symbol id="ic-book" viewBox="0 0 16 16"><path d="M8 4.4C6.6 3.1 4.8 2.7 2.6 2.7v9c2.2 0 4 .4 5.4 1.7 1.4-1.3 3.2-1.7 5.4-1.7v-9c-2.2 0-4 .4-5.4 1.7z"/><path d="M8 4.4v9"/></symbol>',
    '<symbol id="ic-globe" viewBox="0 0 16 16"><path d="M6 1.8h4l3.2 3.2v6L10 14.2H6L2.8 11V5z"/><path d="M8 1.8v12.4M2.8 8h10.4"/></symbol>',
    '<symbol id="ic-history" viewBox="0 0 16 16"><path d="M6 1.8h4l3.2 3.2v6L10 14.2H6L2.8 11V5z"/><path d="M8 4.8V8l2.4 1.6"/></symbol>',
    '<symbol id="ic-database" viewBox="0 0 16 16"><path d="M2.8 5.2 8 2.4l5.2 2.8v5.6L8 13.6l-5.2-2.8z"/><path d="M2.8 5.2 8 8l5.2-2.8M8 8v5.6"/></symbol>',
    '<symbol id="ic-info" viewBox="0 0 16 16"><path d="M8 1.8 14.2 8 8 14.2 1.8 8z"/><path d="M8 7.2v3.8M8 4.8v.8"/></symbol>',
    '<symbol id="ic-reset" viewBox="0 0 16 16"><path d="M13.2 8a5.2 5.2 0 1 1-1.7-3.9"/><path d="M13.4 2.6v3.4h-3.4"/></symbol>',
    '<symbol id="ic-empty" viewBox="0 0 16 16"><path d="M2.6 3.6h10.8v8.8H2.6z"/><path d="M2.6 10.4 5.6 7.8 8 9.8l2.4-2.4 3 2.8"/></symbol>',
    '<symbol id="ic-lock" viewBox="0 0 16 16"><path d="M3.4 7.4h9.2v6H3.4z"/><path d="M5.6 7.4V5.8a2.4 2.4 0 0 1 4.8 0v1.6"/></symbol>',
    '<symbol id="ic-warn" viewBox="0 0 16 16"><path d="M8 2.6 13.6 12.4H2.4z"/><path d="M8 6.6v3.2M8 11.2v.8"/></symbol>',
    '<symbol id="ic-trash" viewBox="0 0 16 16"><path d="M3.6 4.6h8.8M6.4 4.6V3.4h3.2v1.2M5 4.6l.6 8h4.8l.6-8"/></symbol>'
  ].join('');
  var host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
  host.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg">' + SPRITE + '</svg>';
  document.addEventListener('DOMContentLoaded', function () {
    document.body.insertBefore(host, document.body.firstChild);
  });
  window.OPC_ICONS = {
    names: [
      'min', 'max', 'close', 'chat', 'grid', 'panel', 'board', 'castle', 'star', 'contrast',
      'search', 'attach', 'seal', 'send', 'chev-down', 'chev-right', 'chev-left', 'user',
      'users', 'bell', 'gear', 'palette', 'keyboard', 'target', 'server', 'shield',
      'sparkle', 'book', 'globe', 'history', 'database', 'info', 'reset',
      'empty', 'lock', 'warn', 'trash'
    ],
    /* 生成一段 <svg> 标记；size 默认 16 */
    svg: function (name, size, cls) {
      var s = size || 16;
      return '<svg class="ic ' + (cls || '') + '" width="' + s + '" height="' + s + '" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-' + name + '"></use></svg>';
    }
  };
})();
