/**
 * 波波（Bobo）· Relay 吉祥物：一只像素水母。
 *
 * 设计原则：Agent 的每一种操作，都由触手的一个动作来表达。
 * 这里只做「给定操作 + 时间 -> 32x32 像素」的纯函数，不碰 DOM，
 * 因此同一份逻辑既能在 Electron 里跑，也能在 Node 里渲染核对帧。
 */

export const BOBO_RES = 32;

export const BOBO_COLORS = {
  body: '#1F8A66',
  rim: '#146E52',
  eye: '#0C2D24',
  glint: '#FFFFFF',
  plate: '#FFFFFF',
  plateEdge: '#E4E9E7'
} as const;

type Rgb = [number, number, number];

const RGB = {
  body: [31, 138, 102] as Rgb,
  rim: [20, 110, 82] as Rgb,
  eye: [12, 45, 36] as Rgb,
  glint: [255, 255, 255] as Rgb,
  plate: [255, 255, 255] as Rgb,
  plateEdge: [228, 233, 231] as Rgb
};

/* ---------------------------------------------------------------- 操作词表 */

export type BoboOp =
  | 'idle'
  | 'think'
  | 'look'
  | 'create'
  | 'manage'
  | 'generate'
  | 'operate'
  | 'wait'
  | 'done'
  | 'fail'
  | 'pause'
  | 'hold';

export type BoboOpMeta = {
  /** 中文动作名 */
  label: string;
  /** 触手在做什么（一句话，可直接当 tooltip） */
  tentacle: string;
  /** 对应 Agent 状态的默认文案 */
  hint: string;
};

export const BOBO_OPS: Record<BoboOp, BoboOpMeta> = {
  idle: { label: '待命', tentacle: '五根垂着，随伞盖一收一缩轻轻漂', hint: '等你开口' },
  think: { label: '思考', tentacle: '触手慢慢往里卷，卷一下松一下', hint: '正在想' },
  look: { label: '查看', tentacle: '触手伸直往前探，微微张开', hint: '正在看' },
  create: { label: '创建画布', tentacle: '触手从中间向外撑开成扇形', hint: '正在搭画布' },
  manage: { label: '管理画布', tentacle: '触手快速点动，像在敲格子', hint: '正在改画布' },
  generate: { label: '生成', tentacle: '触手打旋，一圈一圈转', hint: '正在生成' },
  operate: { label: '操作', tentacle: '左右两侧的触手交替摆', hint: '正在操作' },
  wait: { label: '等你确认', tentacle: '触手抬起来招手，不缩回去', hint: '等你确认' },
  done: { label: '完成', tentacle: '触手扬起向外张开', hint: '做完了' },
  fail: { label: '失败', tentacle: '触手下垂，末梢抖动', hint: '没做成' },
  pause: { label: '暂停', tentacle: '触手缩成一团，几乎不动', hint: '已暂停' },
  hold: { label: '你接管', tentacle: '触手半举停在原地', hint: '你拿着它' }
};

/* ------------------------------------------------------------------ 姿态表 */
/* 每个操作 = 一组触手参数。加动作只加一行，不用改渲染。 */

export type BoboPose = {
  /** 触手末端向外张开的像素数 */
  spread: number;
  /** 卷曲量 0..1：越大触手越短、越往内收 */
  curl: number;
  /** 行波幅度（像素） */
  wave: number;
  /** 频率（Hz） */
  freq: number;
  /** 每根触手之间的相位差（弧度） */
  stagger: number;
  /** 伞盖上下浮动（像素） */
  bob: number;
  bobFreq: number;
  /** 抖动（像素） */
  jitter: number;
  /** 整体横向偏移（像素），用来做「探身」 */
  lean?: number;
  eyes: 'open' | 'happy' | 'closed' | 'squint' | 'wide';
  mouth: 'smile' | 'flat' | 'open' | 'none';
};

export const BOBO_POSES: Record<BoboOp, BoboPose> = {
  idle: { spread: 0, curl: 0, wave: 0.9, freq: 0.32, stagger: 0.9, bob: 1, bobFreq: 0.24, jitter: 0, eyes: 'open', mouth: 'smile' },
  think: { spread: 0, curl: 0.45, wave: 1.1, freq: 0.75, stagger: 1.9, bob: 0.6, bobFreq: 0.4, jitter: 0, eyes: 'open', mouth: 'flat' },
  look: { spread: 2, curl: 0, wave: 0.4, freq: 0.45, stagger: 0.6, bob: 0.4, bobFreq: 0.3, jitter: 0, lean: 1, eyes: 'wide', mouth: 'smile' },
  create: { spread: 3, curl: 0, wave: 0.5, freq: 0.55, stagger: 0.35, bob: 0.5, bobFreq: 0.35, jitter: 0, eyes: 'happy', mouth: 'open' },
  manage: { spread: 0.4, curl: 0.1, wave: 0.7, freq: 2.2, stagger: 2.6, bob: 0.2, bobFreq: 2.2, jitter: 0.5, eyes: 'open', mouth: 'flat' },
  generate: { spread: 1, curl: 0.28, wave: 1.3, freq: 1.15, stagger: 2.4, bob: 0.7, bobFreq: 0.55, jitter: 0, eyes: 'happy', mouth: 'smile' },
  operate: { spread: 0.8, curl: 0.08, wave: 1.2, freq: 1.5, stagger: 3.14, bob: 0.3, bobFreq: 1.5, jitter: 0, eyes: 'open', mouth: 'smile' },
  wait: { spread: 0.9, curl: 0, wave: 1.2, freq: 0.6, stagger: 0, bob: 0.6, bobFreq: 0.6, jitter: 0, eyes: 'open', mouth: 'smile' },
  done: { spread: 3, curl: 0, wave: 0.55, freq: 0.4, stagger: 0.5, bob: 1, bobFreq: 0.42, jitter: 0, eyes: 'happy', mouth: 'open' },
  fail: { spread: 0.6, curl: 0.5, wave: 0.7, freq: 0.9, stagger: 1.4, bob: 0.2, bobFreq: 0.9, jitter: 0.8, eyes: 'squint', mouth: 'flat' },
  pause: { spread: 0, curl: 1, wave: 0.25, freq: 0.16, stagger: 0.4, bob: 0.25, bobFreq: 0.16, jitter: 0, eyes: 'closed', mouth: 'none' },
  hold: { spread: 1.6, curl: 0, wave: 0.35, freq: 0.28, stagger: 0.5, bob: 0.4, bobFreq: 0.28, jitter: 0, eyes: 'open', mouth: 'flat' }
};

/* -------------------------------------------------------------------- 画布 */

const BELL_ROWS: Array<[number, number, number]> = [
  [5, 13, 18],
  [6, 11, 20],
  [7, 10, 21],
  [8, 9, 22],
  [9, 9, 22],
  [10, 8, 23],
  [11, 8, 23],
  [12, 8, 23],
  [13, 8, 23],
  [14, 7, 24],
  [15, 6, 25]
];

const TENTACLE_X = [7, 11, 15, 19, 23];
const CENTER = 16;

function put(buf: Uint8Array, x: number, y: number, c: Rgb): void {
  if (x < 0 || y < 0 || x >= BOBO_RES || y >= BOBO_RES) return;
  const i = (y * BOBO_RES + x) * 4;
  buf[i] = c[0];
  buf[i + 1] = c[1];
  buf[i + 2] = c[2];
  buf[i + 3] = 255;
}

function rect(buf: Uint8Array, x: number, y: number, w: number, h: number, c: Rgb): void {
  for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) put(buf, x + dx, y + dy, c);
}

export type BoboDrawOptions = {
  /** 画白底圆角方（图标 / 关于页 / 空态用；贴 UI 时保持 false） */
  plate?: boolean;
  /** 关闭眨眼（截图用） */
  noBlink?: boolean;
  /** 静帧：触手取中立姿态，不带行波与尖端偏移。图标与关于页用这个 */
  still?: boolean;
};

function superellipse(x: number, y: number, r: number, n = 4): boolean {
  const u = (x + 0.5 - BOBO_RES / 2) / (BOBO_RES / 2);
  const v = (y + 0.5 - BOBO_RES / 2) / (BOBO_RES / 2);
  return Math.pow(Math.abs(u), n) + Math.pow(Math.abs(v), n) <= 1;
}

function drawPlate(buf: Uint8Array): void {
  for (let y = 0; y < BOBO_RES; y++) {
    for (let x = 0; x < BOBO_RES; x++) {
      if (!superellipse(x, y, 16)) continue;
      put(buf, x, y, RGB.plate);
      if (!superellipse(x + 1, y, 16) || !superellipse(x - 1, y, 16) || !superellipse(x, y + 1, 16) || !superellipse(x, y - 1, 16)) {
        put(buf, x, y, RGB.plateEdge);
      }
    }
  }
}

function drawEyes(buf: Uint8Array, kind: BoboPose['eyes'], dy: number, blink: boolean, t: number): void {
  if (blink && kind !== 'happy' && kind !== 'closed') kind = 'closed';
  for (const ex of [10, 19]) {
    const mirrored = ex > CENTER;
    if (kind === 'open') {
      rect(buf, ex, 10 + dy, 3, 3, RGB.eye);
      put(buf, ex, 10 + dy, RGB.glint);
    } else if (kind === 'wide') {
      rect(buf, ex, 9 + dy, 3, 4, RGB.eye);
      put(buf, ex, 9 + dy, RGB.glint);
    } else if (kind === 'closed') {
      rect(buf, ex, 12 + dy, 3, 1, RGB.eye);
    } else if (kind === 'happy') {
      put(buf, ex, 11 + dy, RGB.eye);
      put(buf, ex + 2, 11 + dy, RGB.eye);
      rect(buf, ex, 12 + dy, 3, 1, RGB.eye);
    } else if (kind === 'squint') {
      const top = mirrored ? ex + 2 : ex;
      const bottom = mirrored ? ex : ex + 2;
      put(buf, top, 10 + dy, RGB.eye);
      put(buf, ex + 1, 11 + dy, RGB.eye);
      put(buf, bottom, 12 + dy, RGB.eye);
    }
  }
  void t;
}

function drawMouth(buf: Uint8Array, kind: BoboPose['mouth'], dy: number): void {
  if (kind === 'none') return;
  if (kind === 'smile') {
    put(buf, 14, 13 + dy, RGB.eye);
    put(buf, 17, 13 + dy, RGB.eye);
    put(buf, 15, 14 + dy, RGB.eye);
    put(buf, 16, 14 + dy, RGB.eye);
  } else if (kind === 'flat') {
    rect(buf, 14, 13 + dy, 4, 1, RGB.eye);
  } else if (kind === 'open') {
    rect(buf, 15, 13 + dy, 2, 2, RGB.eye);
  }
}

function drawBell(buf: Uint8Array, dy: number): void {
  for (const [y, x0, x1] of BELL_ROWS) rect(buf, x0, y + dy, x1 - x0 + 1, 1, RGB.body);
  rect(buf, 6, 15 + dy, 20, 1, RGB.rim);
  for (let x = 6; x <= 25; x++) if ((x - 6) % 3 === 0) put(buf, x, 16 + dy, RGB.body);
  // 伞顶高光
  put(buf, 11, 7 + dy, RGB.glint);
  put(buf, 12, 6 + dy, RGB.glint);
  put(buf, 10, 8 + dy, RGB.glint);
  put(buf, 13, 6 + dy, RGB.glint);
}

function drawTentacles(buf: Uint8Array, pose: BoboPose, t: number, dy: number, still = false): void {
  const len = Math.max(2, 8 - Math.round(pose.curl * 5));
  for (let i = 0; i < TENTACLE_X.length; i++) {
    const baseX = TENTACLE_X[i];
    const dir = Math.sign(baseX + 0.5 - CENTER);
    let lastX = baseX;
    for (let j = 0; j < len; j++) {
      const p = len === 1 ? 0 : j / (len - 1);
      const wave = still ? 0 : Math.sin(2 * Math.PI * pose.freq * t - p * 3 + i * pose.stagger);
      let off = pose.wave * p * wave + dir * pose.spread * p - dir * pose.curl * 1.6 * p;
      if (pose.jitter && !still) off += Math.sin(t * 61 + i * 3.1 + j * 1.7) * pose.jitter;
      const x = baseX + Math.round(off);
      rect(buf, x, 17 + j + dy, 2, 1, RGB.body);
      lastX = x;
    }
    // 尖端收 1 px
    const tipOff = still ? 0 : Math.round(Math.sin(2 * Math.PI * pose.freq * t + i * pose.stagger) * 0.4);
    put(buf, lastX + tipOff, 17 + len + dy, RGB.body);
  }
}

/**
 * 把一帧画进 buf（32x32 RGBA，行优先，透明底）。
 * t 单位秒；同一 t 输出恒定，便于测试与截图。
 */
function drawBody(buf: Uint8Array, pose: BoboPose, t: number, opts: BoboDrawOptions): void {
  const still = opts.still ?? false;
  const bobPhase = Math.sin(2 * Math.PI * pose.bobFreq * t);
  const dy = still ? 0 : Math.round(pose.bob * bobPhase);
  drawTentacles(buf, pose, t, dy, still);
  drawBell(buf, dy);
  const blinkPhase = t % 3.6;
  const blink = !opts.noBlink && blinkPhase > 3.42 && blinkPhase < 3.56;
  drawEyes(buf, pose.eyes, dy, blink, t);
  drawMouth(buf, pose.mouth, dy);
}

/** 把 tmp 按 x 平移 dx 叠到 buf 上（透明像素跳过） */
function blit(buf: Uint8Array, tmp: Uint8Array, dx: number): void {
  for (let y = 0; y < BOBO_RES; y++) {
    for (let x = 0; x < BOBO_RES; x++) {
      const i = (y * BOBO_RES + x) * 4;
      if (!tmp[i + 3]) continue;
      put(buf, x + dx, y, [tmp[i], tmp[i + 1], tmp[i + 2]]);
    }
  }
}

export function drawBobo(buf: Uint8Array, op: BoboOp, t: number, opts: BoboDrawOptions = {}): void {
  buf.fill(0);
  if (opts.plate) drawPlate(buf);
  const pose = BOBO_POSES[op] ?? BOBO_POSES.idle;
  const lean = pose.lean ?? 0;
  if (!lean) {
    drawBody(buf, pose, t, opts);
    return;
  }
  // 探身：先画到临时层，再整体平移，避免每处绘制都带偏移
  const tmp = new Uint8Array(buf.length);
  drawBody(tmp, pose, t, opts);
  blit(buf, tmp, lean);
}

/* ---------------------------------------------------------- Agent 状态映射 */

type AgentLikeStatus = 'idle' | 'running' | 'suspended' | 'paused' | 'deferred' | 'waiting_user' | 'done' | 'failed' | 'cancelled';

const LOOK_TOOLS = new Set([
  'look',
  'read',
  'code.search',
  'lint',
  'typecheck',
  'test',
  'git.status',
  'gen.status',
  'session.list',
  'session.search',
  'session.recall',
  'memory.query',
  'skill.list',
  'skill.validate',
  'tools.describe',
  'context.read',
  'relay.status',
  'relay.context',
  'relay.office',
  'relay.cu',
  'template.list',
  'template.preview'
]);

/** 由 Agent 状态 + 当前工具名，决定波波做哪个动作 */
export function opForAgent(status?: AgentLikeStatus, tool?: string): BoboOp {
  if (status === 'waiting_user') return 'wait';
  if (status === 'done') return 'done';
  if (status === 'failed') return 'fail';
  if (status === 'cancelled' || status === 'paused' || status === 'deferred') return 'pause';
  if (status === 'suspended') return 'hold';
  if (status !== 'running') return 'idle';
  if (!tool) return 'think';
  if (tool === 'canvas.addNode' || tool === 'template.apply') return 'create';
  if (tool === 'write' || tool.startsWith('canvas.')) return 'manage';
  if (tool.startsWith('media.') || tool.startsWith('audio.') || tool.startsWith('design.generate') || tool === 'gen.status') return 'generate';
  if (LOOK_TOOLS.has(tool)) return 'look';
  return 'operate';
}
