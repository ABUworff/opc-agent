/**
 * 前端数据根目录与旧 portable 数据迁移决策。
 *
 * 这里不依赖 Electron，便于在 Node 中测试路径规则。路径实现按目标平台选择，
 * 这样在 Windows 上也能确定性地测试 Linux/macOS 分支。
 *
 * 优先级：
 *   1. 非空 OPC_DATA_DIR（相对路径按 cwd resolve；空字符串/纯空白忽略）
 *   2. 源码/未打包目录：沿用 app/data 或 release 运行根/data
 *   3. 打包且 OPC_PORTABLE=1：沿用旧版 dirname(execPath)/../data
 *   4. Windows 安装版：%LOCALAPPDATA%/opc-agent/data
 *   5. 其他平台：app.getPath('userData')/data（仅有安全的兜底默认值）
 *
 * 迁移安全边界：本模块只检查并报告，不复制数据库、WAL、SHM 或租户文件。
 * 后端可能已先于 Electron 启动并以 WAL 模式打开旧库；在没有 SQLite 一致性
 * 快照、也无法确认旧进程全部退出时，复制 db/WAL/SHM 可能得到损坏或分裂的
 * 数据。需要继续使用旧数据时，可设置 OPC_DATA_DIR 指向旧 data 根目录；或在
 * 完全退出旧应用和后端后，由用户手动完整复制旧 data 目录。旧目录永不删除。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type DataRootMode = 'env' | 'source' | 'portable' | 'installed' | 'userData';

export interface ResolveDataRootOptions {
  isPackaged: boolean;
  execPath: string;
  appPath: string;
  platform?: string;
  env?: Record<string, string | undefined>;
  cwd?: string;
  homeDir?: string;
  /** Electron app.getPath('userData')；仅非 Windows 打包分支使用。 */
  userDataPath?: string;
}

export interface DataRootResolution {
  dataRoot: string;
  mode: DataRootMode;
  platform: string;
  /** 旧版打包形态的程序目录上一级 data；仅在需要检查/提示时非 null。 */
  legacyDataRoot: string | null;
  /** 只有首次采用新的每用户默认目录时才检查旧 portable 数据。 */
  checkLegacyMigration: boolean;
}

export type LegacyMigrationStatus =
  | 'not-applicable'
  | 'target-exists'
  | 'no-legacy-db'
  | 'needs-migration';

export interface LegacyMigrationFacts {
  checkLegacyMigration: boolean;
  targetDbExists: boolean;
  legacyDbExists: boolean;
  legacyWalPresent?: boolean;
  legacyWalNonEmpty?: boolean;
  legacyShmPresent?: boolean;
}

export interface LegacyMigrationDecision {
  status: LegacyMigrationStatus;
  needsMigration: boolean;
  /** 当前实现从不自动复制；显式字段防止调用方误以为已经迁移。 */
  copyPerformed: false;
}

export interface LegacyMigrationInfo extends LegacyMigrationDecision {
  checked: boolean;
  targetDbPath: string;
  legacyDataRoot: string | null;
  legacyDbPath: string | null;
  legacyWalPath: string | null;
  legacyShmPath: string | null;
  legacyWalPresent: boolean;
  legacyWalNonEmpty: boolean;
  legacyShmPresent: boolean;
  message: string | null;
}

export interface DataRootInfo extends DataRootResolution {
  portable: boolean;
  envOverride: boolean;
  migration: LegacyMigrationInfo;
}

function enabled(value: string | undefined): boolean {
  if (value === undefined) return false;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function nonEmpty(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

function pathImpl(platform: string): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

function sourceDataRoot(appPath: string, cwd: string, p: typeof path.win32 | typeof path.posix): string {
  const resolvedAppPath = p.resolve(cwd, appPath);
  const parent = p.dirname(resolvedAppPath);
  // 源码：app/packages/frontend -> 上两级到 app。
  // 未打包的 release 目录：opc-agent/frontend -> 上一级到运行根。
  const projectRoot = p.basename(parent) === 'packages'
    ? p.resolve(resolvedAppPath, '..', '..')
    : p.resolve(resolvedAppPath, '..');
  return p.join(projectRoot, 'data');
}

function oldProgramDataRoot(execPath: string, cwd: string, p: typeof path.win32 | typeof path.posix): string {
  // 与旧 defaultDataRoot 完全一致：Squirrel app-<version>/..；
  // release 的 electron/.. 或旧 portable 布局也因此继续指向原数据根。
  return p.resolve(cwd, p.dirname(execPath), '..', 'data');
}

/** 只做路径解析，不创建目录、不读取或迁移数据库。 */
export function resolveDataRoot(options: ResolveDataRootOptions): DataRootResolution {
  const platform = options.platform ?? process.platform;
  const p = pathImpl(platform);
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? os.homedir();

  const configured = env.OPC_DATA_DIR;
  if (nonEmpty(configured)) {
    return {
      // 只用 trim 判断是否为空白；非空路径原样保留（首尾空格在文件系统中合法）。
      dataRoot: p.resolve(cwd, configured),
      mode: 'env',
      platform,
      legacyDataRoot: null,
      checkLegacyMigration: false,
    };
  }

  if (!options.isPackaged) {
    return {
      dataRoot: sourceDataRoot(options.appPath, cwd, p),
      mode: 'source',
      platform,
      legacyDataRoot: null,
      checkLegacyMigration: false,
    };
  }

  const programDataRoot = oldProgramDataRoot(options.execPath, cwd, p);
  if (enabled(env.OPC_PORTABLE)) {
    return {
      dataRoot: programDataRoot,
      mode: 'portable',
      platform,
      legacyDataRoot: programDataRoot,
      checkLegacyMigration: false,
    };
  }

  if (platform === 'win32') {
    const localAppData = nonEmpty(env.LOCALAPPDATA)
      ? env.LOCALAPPDATA
      : p.join(homeDir, 'AppData', 'Local');
    return {
      dataRoot: p.resolve(cwd, localAppData, 'opc-agent', 'data'),
      mode: 'installed',
      platform,
      legacyDataRoot: programDataRoot,
      checkLegacyMigration: true,
    };
  }

  const fallbackUserData = platform === 'darwin'
    ? p.join(homeDir, 'Library', 'Application Support', 'opc-agent')
    : p.join(homeDir, '.config', 'opc-agent');
  const userData = nonEmpty(options.userDataPath) ? options.userDataPath : fallbackUserData;
  return {
    dataRoot: p.resolve(cwd, userData, 'data'),
    mode: 'userData',
    platform,
    legacyDataRoot: programDataRoot,
    checkLegacyMigration: true,
  };
}

/** 纯迁移决策：任何情况下都不允许由本模块自动复制。 */
export function decideLegacyMigration(facts: LegacyMigrationFacts): LegacyMigrationDecision {
  if (!facts.checkLegacyMigration) {
    return { status: 'not-applicable', needsMigration: false, copyPerformed: false };
  }
  if (facts.targetDbExists) {
    return { status: 'target-exists', needsMigration: false, copyPerformed: false };
  }
  if (!facts.legacyDbExists) {
    return { status: 'no-legacy-db', needsMigration: false, copyPerformed: false };
  }
  return { status: 'needs-migration', needsMigration: true, copyPerformed: false };
}

function pathExists(file: string): boolean {
  try {
    return fs.existsSync(file);
  } catch {
    return false;
  }
}

function fileSize(file: string): number | null {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

/** 只读检查目标库与旧库/WAL/SHM；不会 mkdir、复制、删除或改写任何文件。 */
export function inspectLegacyMigration(resolution: DataRootResolution): LegacyMigrationInfo {
  const p = pathImpl(resolution.platform);
  const targetDbPath = p.join(resolution.dataRoot, 'opc-agent.db');
  const legacyDataRoot = resolution.legacyDataRoot;
  const legacyDbPath = legacyDataRoot ? p.join(legacyDataRoot, 'opc-agent.db') : null;
  const legacyWalPath = legacyDataRoot ? `${legacyDbPath}-wal` : null;
  const legacyShmPath = legacyDataRoot ? `${legacyDbPath}-shm` : null;

  // 显式覆盖/源码/portable 不参与迁移，也不做额外文件系统探测。
  const shouldCheck = resolution.checkLegacyMigration;
  const targetDbExists = shouldCheck && pathExists(targetDbPath);
  const legacyDbExists = shouldCheck && legacyDbPath ? pathExists(legacyDbPath) : false;
  const legacyWalPresent = shouldCheck && legacyWalPath ? pathExists(legacyWalPath) : false;
  const legacyShmPresent = shouldCheck && legacyShmPath ? pathExists(legacyShmPath) : false;
  const walSize = legacyWalPresent && legacyWalPath ? fileSize(legacyWalPath) : null;

  const decision = decideLegacyMigration({
    checkLegacyMigration: resolution.checkLegacyMigration,
    targetDbExists,
    legacyDbExists,
    legacyWalPresent,
    legacyWalNonEmpty: (walSize ?? 0) > 0,
    legacyShmPresent,
  });

  let message: string | null = null;
  if (decision.status === 'needs-migration' && legacyDataRoot && legacyDbPath) {
    const walWarning = legacyWalPresent
      ? ' 检测到旧库 WAL/SHM 文件，可能存在尚未合并的事务或仍在运行的后端；严禁只复制 opc-agent.db。'
      : '';
    message = [
      `检测到旧版数据目录：${legacyDataRoot}。`,
      `目标 ${targetDbPath} 尚无数据库；未自动复制任何文件，旧目录保持不变。`,
      `${walWarning}`,
      '请完全退出旧应用和后端后，手动将整个旧 data 目录复制到目标位置，',
      `或设置 OPC_DATA_DIR="${legacyDataRoot}" 后重启，继续直接使用旧数据。`,
    ].join('');
  }

  return {
    ...decision,
    checked: resolution.checkLegacyMigration,
    targetDbPath,
    legacyDataRoot,
    legacyDbPath,
    legacyWalPath,
    legacyShmPath,
    legacyWalPresent,
    legacyWalNonEmpty: (walSize ?? 0) > 0,
    legacyShmPresent,
    message,
  };
}

/** 主进程使用的完整只读快照；不要把整个 process.env 放进返回值。 */
export function getDataRootInfo(options: ResolveDataRootOptions): DataRootInfo {
  const resolution = resolveDataRoot(options);
  return {
    ...resolution,
    portable: resolution.mode === 'portable',
    envOverride: resolution.mode === 'env',
    migration: inspectLegacyMigration(resolution),
  };
}
