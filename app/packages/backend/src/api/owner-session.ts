/**
 * owner 控制台的真实 Session（Task 11：替换前端硬编码的伪 session `owner-console`）。
 *
 * 背景：owner 工作台此前用 `session_id: 'owner-console'` 调 `/api/tools/invoke`，
 * 该 session 从未存在 → 3 处写操作 404 `E_SESSION_NOT_FOUND`，且即使放行也无法把 trace
 * 归属到一条真实会话（重启后无从追溯）。
 *
 * 语义：
 * - 每租户一条 owner 控制台会话，键 `owner_console_session_id` 持久化在 `settings` 表；
 * - 记录存在且 session 仍属于该租户则复用，不新建；
 * - 记录缺失/失效则该租户新建一条 business session 并写回（同一租户不会漂移成多条）；
 * - 整个函数是同步的（better-sqlite3 同步 API），在 Node 单线程内不会与并发请求交错，
 *   因此“读→建→写回”天然原子，不需要额外锁；
 * - 身份不来自请求：只能由本机 owner 入口（回环/控制令牌）在通过 tenant_id 正则校验后调用。
 */
import { createSession, getSession } from '../session/session.js';
import { getDb } from '../data/db.js';

/** settings 表里保存 owner 控制台 session 的键；租户隔离由 settings 主键 (tenant_id, key) 保证。 */
export const OWNER_CONSOLE_SETTING_KEY = 'owner_console_session_id';

/** 前端仍可传的别名；入口层把它解析成真实 session。 */
export const OWNER_CONSOLE_SESSION_ALIAS = 'owner-console';

const TENANT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

interface SettingRow { value: string }

/**
 * 返回该租户 owner 控制台的真实 session_id（必要时创建并持久化）。
 * 只接受合法 tenant_id：非法租户在接触数据库前就拒绝，避免把伪租户写进 settings。
 */
export function ensureOwnerConsoleSession(tenantId: string): string {
  if (!TENANT_ID_PATTERN.test(tenantId)) {
    throw new Error('E_TENANT_ID_INVALID: tenant_id 必填且只能含字母数字 _-');
  }
  const sqlite = getDb().sqlite;
  const row = sqlite.prepare(
    'SELECT value FROM settings WHERE tenant_id = ? AND key = ?',
  ).get(tenantId, OWNER_CONSOLE_SETTING_KEY) as SettingRow | undefined;

  const recorded = row ? String(row.value ?? '') : '';
  // 记录存在但 session 已被删除/不属于该租户（旧库、手工清理）：重建并覆盖记录，不留悬空 id。
  if (recorded && getSession(recorded, tenantId)) return recorded;

  const session = createSession(tenantId);
  const at = new Date().toISOString();
  sqlite.prepare(`
    INSERT INTO settings (tenant_id, key, value, updated_at, updated_by)
    VALUES (?, ?, ?, ?, 'owner')
    ON CONFLICT(tenant_id, key) DO UPDATE SET
      value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by
  `).run(tenantId, OWNER_CONSOLE_SETTING_KEY, session.session_id, at);
  return session.session_id;
}
