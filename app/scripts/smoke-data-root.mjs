/**
 * 数据根路径与旧库迁移决策测试（不启动 Electron、不触碰 app/data）。
 * 运行：npm run smoke:data-root
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  decideLegacyMigration,
  getDataRootInfo,
  inspectLegacyMigration,
  resolveDataRoot,
} from '../packages/frontend/src/main/data-root.ts';

const WIN_EXE = 'C:/Users/tester/AppData/Local/opc-agent/app-fixture-v1/opc-agent-frontend.exe';
const WIN_APP = 'C:/Users/tester/AppData/Local/opc-agent/app-fixture-v1/resources/app.asar';

function winOptions(extra = {}) {
  return {
    isPackaged: true,
    execPath: WIN_EXE,
    appPath: WIN_APP,
    platform: 'win32',
    env: {},
    cwd: 'E:/work/app',
    homeDir: 'C:/Users/tester',
    ...extra,
  };
}

test('OPC_DATA_DIR 非空时最高优先级，相对路径按 cwd resolve', () => {
  const absolute = resolveDataRoot(winOptions({
    env: { OPC_DATA_DIR: 'D:/custom/data', OPC_PORTABLE: '1', LOCALAPPDATA: 'C:/should-not-use' },
  }));
  assert.equal(absolute.mode, 'env');
  assert.equal(absolute.dataRoot, path.win32.resolve('D:/custom/data'));
  assert.equal(absolute.checkLegacyMigration, false);

  const relative = resolveDataRoot(winOptions({ env: { OPC_DATA_DIR: 'relative-data/' } }));
  assert.equal(relative.dataRoot, 'E:\\work\\app\\relative-data');

  const spaces = resolveDataRoot(winOptions({ env: { OPC_DATA_DIR: 'D:/custom/data  ' } }));
  assert.equal(spaces.dataRoot, 'D:\\custom\\data  ', '仅纯空白判空，不得裁剪合法路径字符');
});

test('OPC_DATA_DIR 空字符串和纯空白均视为未设置', () => {
  for (const value of ['', '   ', '\t\r\n']) {
    const resolved = resolveDataRoot(winOptions({ env: { OPC_DATA_DIR: value } }));
    assert.equal(resolved.mode, 'installed');
    assert.equal(resolved.dataRoot, 'C:\\Users\\tester\\AppData\\Local\\opc-agent\\data');
  }
});

test('源码模式保持 app/data 与 release 运行根/data 两种旧布局', () => {
  const source = resolveDataRoot(winOptions({
    isPackaged: false,
    appPath: 'E:/work/opc-agent/app/packages/frontend',
  }));
  assert.equal(source.mode, 'source');
  assert.equal(source.dataRoot, 'E:\\work\\opc-agent\\app\\data');
  assert.equal(source.checkLegacyMigration, false);

  const release = resolveDataRoot(winOptions({
    isPackaged: false,
    appPath: 'E:/release/opc-agent/frontend',
  }));
  assert.equal(release.mode, 'source');
  assert.equal(release.dataRoot, 'E:\\release\\opc-agent\\data');
});

test('Windows 安装版默认 %LOCALAPPDATA%/opc-agent/data，不落在 Program Files', () => {
  const resolved = resolveDataRoot(winOptions({
    execPath: 'C:/Program Files/opc-agent/app-fixture-v1/opc-agent-frontend.exe',
    env: { LOCALAPPDATA: 'C:/Users/tester/AppData/Local' },
  }));
  assert.equal(resolved.mode, 'installed');
  assert.equal(resolved.dataRoot, 'C:\\Users\\tester\\AppData\\Local\\opc-agent\\data');
  assert.equal(resolved.dataRoot.startsWith('C:\\Program Files\\'), false);
  assert.equal(resolved.legacyDataRoot, 'C:\\Program Files\\opc-agent\\data');
  assert.equal(resolved.checkLegacyMigration, true);
});

test('缺少 LOCALAPPDATA 时 Windows 仍回退到用户目录，而非程序目录', () => {
  const resolved = resolveDataRoot(winOptions({ env: {} }));
  assert.equal(resolved.mode, 'installed');
  assert.equal(resolved.dataRoot, 'C:\\Users\\tester\\AppData\\Local\\opc-agent\\data');
});

test('OPC_PORTABLE=1 保留旧程序旁 data；其他布尔值不开启', () => {
  for (const value of ['1', 'true', 'TRUE', ' yes ', 'on']) {
    const resolved = resolveDataRoot(winOptions({
      execPath: 'E:/portable/opc-agent/electron/opc-agent-frontend.exe',
      env: { OPC_PORTABLE: value, LOCALAPPDATA: 'C:/Users/tester/AppData/Local' },
    }));
    assert.equal(resolved.mode, 'portable');
    assert.equal(resolved.dataRoot, 'E:\\portable\\opc-agent\\data');
    assert.equal(resolved.checkLegacyMigration, false);
  }
  for (const value of ['0', 'false', 'no', '']) {
    const resolved = resolveDataRoot(winOptions({
      env: { OPC_PORTABLE: value, LOCALAPPDATA: 'C:/Users/tester/AppData/Local' },
    }));
    assert.equal(resolved.mode, 'installed');
  }
});

test('非 Windows 打包形态使用 Electron userData/data，并保留平台合理兜底', () => {
  const linux = resolveDataRoot({
    ...winOptions(),
    platform: 'linux',
    execPath: '/opt/opc-agent/opc-agent-frontend',
    userDataPath: '/home/tester/.config/opc-agent-frontend',
  });
  assert.equal(linux.mode, 'userData');
  assert.equal(linux.dataRoot, '/home/tester/.config/opc-agent-frontend/data');
  assert.equal(linux.legacyDataRoot, '/opt/data');

  const linuxFallback = resolveDataRoot({
    ...winOptions(),
    platform: 'linux',
    execPath: '/opt/opc-agent/opc-agent-frontend',
    userDataPath: '',
    homeDir: '/home/tester',
  });
  assert.equal(linuxFallback.dataRoot, '/home/tester/.config/opc-agent/data');

  const mac = resolveDataRoot({
    ...winOptions(),
    platform: 'darwin',
    execPath: '/Applications/opc-agent.app/Contents/MacOS/opc-agent-frontend',
    userDataPath: '/Users/tester/Library/Application Support/opc-agent-frontend',
  });
  assert.equal(mac.dataRoot, '/Users/tester/Library/Application Support/opc-agent-frontend/data');
});

test('迁移决策：仅首次新默认目录且目标无库、旧库存在时提示', () => {
  assert.deepEqual(
    decideLegacyMigration({ checkLegacyMigration: false, targetDbExists: false, legacyDbExists: true }),
    { status: 'not-applicable', needsMigration: false, copyPerformed: false },
  );
  assert.equal(
    decideLegacyMigration({ checkLegacyMigration: true, targetDbExists: true, legacyDbExists: true }).status,
    'target-exists',
  );
  assert.equal(
    decideLegacyMigration({ checkLegacyMigration: true, targetDbExists: false, legacyDbExists: false }).status,
    'no-legacy-db',
  );
  const needed = decideLegacyMigration({
    checkLegacyMigration: true,
    targetDbExists: false,
    legacyDbExists: true,
    legacyWalPresent: true,
    legacyWalNonEmpty: true,
    legacyShmPresent: true,
  });
  assert.deepEqual(needed, { status: 'needs-migration', needsMigration: true, copyPerformed: false });
});

function makeTempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-data-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function packagedInfo(root, env = {}) {
  const programDir = path.join(root, 'program', 'app-fixture-v1');
  return getDataRootInfo({
    isPackaged: true,
    execPath: path.join(programDir, 'opc-agent-frontend.exe'),
    appPath: path.join(programDir, 'resources', 'app.asar'),
    env,
    cwd: root,
    homeDir: path.join(root, 'home'),
    userDataPath: path.join(root, 'user-data'),
  });
}

test('真实文件检查：发现旧 db/WAL/SHM 只提示，不建目标目录、不复制、不改旧文件', (t) => {
  const root = makeTempRoot(t);
  const initial = packagedInfo(root, process.platform === 'win32'
    ? { LOCALAPPDATA: path.join(root, 'local-app-data') }
    : {});
  const legacyRoot = initial.legacyDataRoot;
  assert.ok(legacyRoot);
  fs.mkdirSync(legacyRoot, { recursive: true });
  const db = path.join(legacyRoot, 'opc-agent.db');
  const wal = `${db}-wal`;
  const shm = `${db}-shm`;
  fs.writeFileSync(db, Buffer.from('legacy-db-bytes'));
  fs.writeFileSync(wal, Buffer.from('active-or-uncheckpointed-wal'));
  fs.writeFileSync(shm, Buffer.from('shm-index'));
  const before = new Map([db, wal, shm].map((file) => [file, fs.readFileSync(file)]));

  const info = packagedInfo(root, process.platform === 'win32'
    ? { LOCALAPPDATA: path.join(root, 'local-app-data') }
    : {});
  assert.equal(info.migration.status, 'needs-migration');
  assert.equal(info.migration.needsMigration, true);
  assert.equal(info.migration.copyPerformed, false);
  assert.equal(info.migration.legacyWalPresent, true);
  assert.equal(info.migration.legacyWalNonEmpty, true);
  assert.equal(info.migration.legacyShmPresent, true);
  assert.match(info.migration.message ?? '', /未自动复制/);
  assert.match(info.migration.message ?? '', /OPC_DATA_DIR/);
  assert.match(info.migration.message ?? '', /WAL\/SHM/);

  assert.equal(fs.existsSync(info.dataRoot), false, '只读检查不得创建新数据目录');
  assert.equal(fs.existsSync(info.migration.targetDbPath), false);
  for (const [file, bytes] of before) {
    assert.deepEqual(fs.readFileSync(file), bytes, `旧文件被改动：${file}`);
  }
  assert.deepEqual(fs.readdirSync(legacyRoot).sort(), ['opc-agent.db', 'opc-agent.db-shm', 'opc-agent.db-wal']);
});

test('目标已有数据库后不再提示迁移；旧库消失则归为 no-legacy-db', (t) => {
  const root = makeTempRoot(t);
  const env = process.platform === 'win32' ? { LOCALAPPDATA: path.join(root, 'local') } : {};
  const initial = packagedInfo(root, env);
  const legacyRoot = initial.legacyDataRoot;
  assert.ok(legacyRoot);
  fs.mkdirSync(legacyRoot, { recursive: true });
  fs.writeFileSync(path.join(legacyRoot, 'opc-agent.db'), 'legacy');

  fs.mkdirSync(initial.dataRoot, { recursive: true });
  fs.writeFileSync(path.join(initial.dataRoot, 'opc-agent.db'), 'target');
  const targetExists = inspectLegacyMigration(initial);
  assert.equal(targetExists.status, 'target-exists');
  assert.equal(targetExists.needsMigration, false);
  assert.equal(targetExists.message, null);

  fs.rmSync(path.join(initial.dataRoot, 'opc-agent.db'));
  fs.rmSync(path.join(legacyRoot, 'opc-agent.db'));
  fs.writeFileSync(`${path.join(legacyRoot, 'opc-agent.db')}-wal`, 'orphan-wal');
  const noDb = inspectLegacyMigration(initial);
  assert.equal(noDb.status, 'no-legacy-db');
  assert.equal(noDb.needsMigration, false);
});

test('显式 OPC_DATA_DIR、portable 和源码模式均不检查/提示旧库迁移', (t) => {
  const root = makeTempRoot(t);
  const explicitRoot = path.join(root, 'explicit');
  const explicit = getDataRootInfo({
    ...winOptions({ env: { OPC_DATA_DIR: explicitRoot } }),
  });
  assert.equal(explicit.envOverride, true);
  assert.equal(explicit.migration.status, 'not-applicable');
  assert.equal(explicit.migration.checked, false);

  const portable = getDataRootInfo(winOptions({ env: { OPC_PORTABLE: '1' } }));
  assert.equal(portable.portable, true);
  assert.equal(portable.migration.status, 'not-applicable');

  const source = getDataRootInfo(winOptions({ isPackaged: false }));
  assert.equal(source.migration.status, 'not-applicable');
  assert.equal(source.migration.copyPerformed, false);
});
