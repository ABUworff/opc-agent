/**
 * P0 群聊 / 私聊服务（AC-4）。
 *
 * messages 是聊天记录；本文件严禁读写 agent_messages 执行队列。
 * 每次发送都重新校验 active Agent、群成员未移除、DM 双方同租户，并在写事务内做
 * 速率与连续往返检测。所有查询均带 tenant_id。
 */
import type { ToolContext } from '@opc-agent/shared';
import { HARD_LIMITS } from '@opc-agent/shared';
import { getDb } from '../data/db.js';
import { emitPlatformEvent, newId, nowIso, recordAudit } from '../data/platform-repository.js';
import { redactSensitiveText } from '../agents/audit/sensitive.js';
import {
  actorOf,
  assertNoSensitiveOrgInput,
  currentAgentId,
  fail,
  getActiveMembership,
  hasOrgManage,
  isPlatformManager,
  normalizeLimit,
  normalizeOffset,
  parseJsonObject,
  requireActiveAgent,
  requireGroup,
  type OrgContext,
  type SqlRow,
} from '../org/service.js';

export interface SendMessageInput {
  body: string;
  reply_to?: string;
  meta?: Record<string, unknown>;
  idempotency_key?: string;
}

export interface SendMessageResult {
  message_id: string;
  id: string;
  conversation_id: string | null;
  group_id: string | null;
  from_agent_id: string;
  to_agent_id: string | null;
  at: string;
  created_at: string;
  replayed: boolean;
}

export interface MessageView {
  message_id: string;
  id: string;
  conversation_id: string | null;
  group_id: string | null;
  from_agent_id: string | null;
  sender_agent_id: string | null;
  to_agent_id: string | null;
  body: string;
  meta: Record<string, unknown>;
  reply_to: string | null;
  at: string;
  created_at: string;
  read_at?: string | null;
}

const MAX_BODY = HARD_LIMITS.maxMessageBodyChars;
const MAX_META_BYTES = 32_000;
const LOOP_MESSAGES = HARD_LIMITS.maxConversationTurns * 2;

type MessageContext = OrgContext;

function messageContext(ctx: ToolContext): MessageContext {
  return {
    tenantId: ctx.tenantId,
    actor: ctx.actor,
    agentId: ctx.agentId,
    trustedInternal: ctx.trustedInternal,
  };
}

function requireSender(ctx: MessageContext): string {
  const agentId = currentAgentId(ctx);
  if (!agentId) {
    if (ctx.actor?.type === 'owner' || ctx.actor?.type === 'admin') return '';
    fail('E_AGENT_IDENTITY_REQUIRED', '发送者只能取已认证 Agent 或 owner/admin 身份');
  }
  requireActiveAgent(ctx.tenantId, agentId);
  return agentId;
}

function validateBody(body: unknown): string {
  if (typeof body !== 'string' || [...body].length < 1 || [...body].length > MAX_BODY) {
    fail('E_MESSAGE_BODY_INVALID', `消息正文长度必须为 1..${MAX_BODY} 字`);
  }
  return body;
}

function validateMeta(meta: unknown): Record<string, unknown> {
  if (meta === undefined) return {};
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) fail('E_INVALID_INPUT', 'meta 必须是对象');
  const value = meta as Record<string, unknown>;
  if (value.idempotency_key !== undefined) fail('E_INVALID_INPUT', '请使用顶层 idempotency_key，不要放在 meta 中');
  let json: string;
  try { json = JSON.stringify(value); } catch { fail('E_INVALID_INPUT', 'meta 必须可 JSON 序列化'); }
  if (json.length > MAX_META_BYTES) fail('E_INVALID_INPUT', 'meta 序列化后最长 32000 字符');
  return value;
}

function validateReplyTo(tenantId: string, replyTo: string | undefined, conversationId: string | null, groupId: string | null): void {
  if (!replyTo) return;
  const row = groupId
    ? getDb().sqlite.prepare(`
        SELECT id FROM messages
        WHERE id = ? AND tenant_id = ? AND kind = 'group' AND group_id = ? AND deleted_at IS NULL
      `).get(replyTo, tenantId, groupId)
    : getDb().sqlite.prepare(`
        SELECT id FROM messages
        WHERE id = ? AND tenant_id = ? AND kind = 'dm' AND conversation_id = ? AND deleted_at IS NULL
      `).get(replyTo, tenantId, conversationId);
  if (!row) fail('E_REPLY_TO_NOT_FOUND', '被回复消息不存在或不属于当前会话');
}

interface Destination {
  kind: 'group' | 'dm';
  groupId: string | null;
  conversationId: string | null;
  toAgentId: string | null;
}

/** 同发送者、同群或同 DM 会话的持久化分钟速率；授权层另有工具调用频率。 */
function assertDestinationRate(tenantId: string, fromAgentId: string, destination: Destination): void {
  if (!fromAgentId) return; // owner 控制台消息由 HTTP 本地边界与工具频率限制，不占用 Agent 循环配额。
  const since = new Date(Date.now() - 60_000).toISOString();
  const row = destination.kind === 'group'
    ? getDb().sqlite.prepare(`
        SELECT COUNT(*) AS n FROM messages
        WHERE tenant_id = ? AND from_agent_id = ? AND group_id = ? AND created_at >= ? AND deleted_at IS NULL
      `).get(tenantId, fromAgentId, destination.groupId, since)
    : getDb().sqlite.prepare(`
        SELECT COUNT(*) AS n FROM messages
        WHERE tenant_id = ? AND from_agent_id = ? AND conversation_id = ? AND created_at >= ? AND deleted_at IS NULL
      `).get(tenantId, fromAgentId, destination.conversationId, since);
  const count = Number((row as { n: number }).n);
  if (count >= HARD_LIMITS.maxAgentMessagesPerMinute) {
    fail('E_MESSAGE_RATE_LIMITED', `同一 Agent 在同一群/会话每分钟最多发送 ${HARD_LIMITS.maxAgentMessagesPerMinute} 条`);
  }
}

/**
 * 连续往返检测：最近消息只允许指定双方参与且严格交替；达到 20 轮（40 条）后，
 * 下一条会被拒绝。任一第三方发言都会打断连续序列。群聊与 DM 使用同一规则。
 */
function assertNoConversationLoop(tenantId: string, fromAgentId: string, destination: Destination): void {
  if (!fromAgentId) return;
  const rows = destination.kind === 'group'
    ? getDb().sqlite.prepare(`
        SELECT from_agent_id FROM messages
        WHERE tenant_id = ? AND group_id = ? AND deleted_at IS NULL
        ORDER BY rowid DESC LIMIT ?
      `).all(tenantId, destination.groupId, LOOP_MESSAGES) as Array<{ from_agent_id: string | null }>
    : getDb().sqlite.prepare(`
        SELECT from_agent_id FROM messages
        WHERE tenant_id = ? AND conversation_id = ? AND deleted_at IS NULL
        ORDER BY rowid DESC LIMIT ?
      `).all(tenantId, destination.conversationId, LOOP_MESSAGES) as Array<{ from_agent_id: string | null }>;
  if (rows.length < LOOP_MESSAGES) return;
  const senders = rows.map((row) => row.from_agent_id).reverse();
  const pair = new Set(senders);
  if (pair.size !== 2 || pair.has(null) || !pair.has(fromAgentId)) return;
  for (let i = 1; i < senders.length; i++) {
    if (senders[i] === senders[i - 1]) return;
  }
  // 当前发送者若与最后一条相同，这条消息会打断严格交替序列，不属于下一次往返。
  if (senders[senders.length - 1] === fromAgentId) return;
  fail('E_CONVERSATION_LOOP', `同一对 Agent 连续往返达到 ${HARD_LIMITS.maxConversationTurns} 轮，已暂停自动对话；第三方发言可打断`);
}

export function sendGroupMessage(ctx: ToolContext, groupId: string, input: SendMessageInput): SendMessageResult {
  const serviceCtx = messageContext(ctx);
  const from = requireSender(serviceCtx);
  requireGroup(serviceCtx.tenantId, groupId);
  const membership = from ? getActiveMembership(serviceCtx.tenantId, groupId, from) : null;
  if (from && !membership) fail('E_GROUP_MEMBER_REQUIRED', '发送者不是群成员或已被移出群');
  if (!from && !['owner', 'admin'].includes(serviceCtx.actor?.type ?? '')) {
    fail('E_GROUP_MEMBER_REQUIRED', '只有群成员或老板/管理员可以发言');
  }
  const body = validateBody(input.body);
  const meta = validateMeta(input.meta);
  assertNoSensitiveOrgInput({ body, meta });
  validateReplyTo(serviceCtx.tenantId, input.reply_to, null, groupId);
  const destination: Destination = { kind: 'group', groupId, conversationId: null, toAgentId: null };
  return persistMessage(serviceCtx, from, destination, body, meta, input.reply_to ?? null, null);
}

export const sendGroup = sendGroupMessage;

export function sendDmMessage(ctx: ToolContext, toAgentId: string, input: SendMessageInput): SendMessageResult {
  const serviceCtx = messageContext(ctx);
  const from = requireSender(serviceCtx);
  if (!toAgentId || typeof toAgentId !== 'string') fail('E_AGENT_IDENTITY_REQUIRED', 'to_agent_id 必填');
  // 双方分别按当前租户查询；跨租户目标与不存在不可区分。
  requireActiveAgent(serviceCtx.tenantId, toAgentId);
  const body = validateBody(input.body);
  const meta = validateMeta(input.meta);
  assertNoSensitiveOrgInput({ body, meta });
  const idempotencyKey = input.idempotency_key === undefined ? null : validateIdempotencyKey(input.idempotency_key);
  if (!from) fail('E_DM_OWNER_SESSION_UNSUPPORTED', '老板私聊请使用 owner 会话接口，当前可先在群内发言');
  const pair = canonicalPair(from, toAgentId);
  const db = getDb().sqlite;
  let conversationId = findConversation(serviceCtx.tenantId, pair.agentA, pair.agentB);
  if (!conversationId) {
    conversationId = newId('dm');
    const at = nowIso();
    try {
      db.prepare(`
        INSERT INTO dm_conversations (id, tenant_id, agent_a, agent_b, pair_key, created_at, last_message_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL)
      `).run(conversationId, serviceCtx.tenantId, pair.agentA, pair.agentB, pair.pairKey, at);
    } catch (err) {
      // 单写进程下仍兼容唯一索引竞争：重读已存在会话。
      const existing = findConversation(serviceCtx.tenantId, pair.agentA, pair.agentB);
      if (!existing) throw err;
      conversationId = existing;
    }
  }
  validateReplyTo(serviceCtx.tenantId, input.reply_to, conversationId, null);
  const destination: Destination = { kind: 'dm', groupId: null, conversationId, toAgentId };

  if (idempotencyKey) {
    const existing = findIdempotentMessage(serviceCtx.tenantId, from, conversationId, idempotencyKey);
    if (existing) {
      const existingBody = String(existing.body);
      if (existingBody !== body || String(existing.to_agent_id ?? '') !== toAgentId
        || String(existing.reply_to ?? '') !== (input.reply_to ?? '')) {
        fail('E_IDEMPOTENCY_CONFLICT', '同一 idempotency_key 不能用于不同消息');
      }
      return messageResult(existing, true);
    }
  }
  return persistMessage(serviceCtx, from, destination, body, meta, input.reply_to ?? null, idempotencyKey);
}

function persistMessage(
  ctx: MessageContext,
  from: string,
  destination: Destination,
  body: string,
  meta: Record<string, unknown>,
  replyTo: string | null,
  idempotencyKey: string | null,
): SendMessageResult {
  const db = getDb().sqlite;
  const id = newId('msg');
  const at = nowIso();
  const storedMeta = idempotencyKey ? { ...meta, idempotency_key: idempotencyKey } : meta;
  const actor = actorOf(ctx);
  db.transaction(() => {
    assertDestinationRate(ctx.tenantId, from, destination);
    assertNoConversationLoop(ctx.tenantId, from, destination);
    db.prepare(`
      INSERT INTO messages
        (id, tenant_id, kind, group_id, conversation_id, from_agent_id, from_user_id, to_agent_id,
         body, meta, reply_to, created_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      id, ctx.tenantId, destination.kind, destination.groupId, destination.conversationId,
      from || null, from ? null : (ctx.actor?.id ?? 'owner'), destination.toAgentId,
      body, JSON.stringify(storedMeta), replyTo, at,
    );
    if (destination.kind === 'dm') {
      db.prepare('UPDATE dm_conversations SET last_message_at = ? WHERE id = ? AND tenant_id = ?')
        .run(at, destination.conversationId, ctx.tenantId);
    }
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'message.sent', entityType: 'message', entityId: id,
      summary: destination.kind === 'group' ? '发送群聊消息' : '发送私聊消息',
      detail: {
        group_id: destination.groupId, conversation_id: destination.conversationId,
        from_agent_id: from, to_agent_id: destination.toAgentId,
      },
      risk: 'low',
    });
    emitPlatformEvent(ctx.tenantId, 'message.created', {
      message_id: id,
      group_id: destination.groupId,
      conversation_id: destination.conversationId,
      from_agent_id: from,
      to_agent_id: destination.toAgentId,
      at,
      // 事件只保留脱敏后的短预览；完整正文留在 messages，不进入事件负载。
      preview: redactSensitiveText(body.slice(0, 80)),
    });
  })();
  const row = db.prepare('SELECT * FROM messages WHERE id = ? AND tenant_id = ?').get(id, ctx.tenantId) as SqlRow;
  return messageResult(row, false);
}

function findIdempotentMessage(tenantId: string, from: string, conversationId: string, key: string): SqlRow | null {
  // SQLite JSON1 可跨完整历史定位；不能只查最近 N 条，否则重放可能产生重复消息。
  const row = getDb().sqlite.prepare(`
    SELECT * FROM messages
    WHERE tenant_id = ? AND from_agent_id = ? AND conversation_id = ? AND deleted_at IS NULL
      AND json_extract(meta, '$.idempotency_key') = ?
    ORDER BY rowid DESC LIMIT 1
  `).get(tenantId, from, conversationId, key) as SqlRow | undefined;
  return row ?? null;
}

function validateIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    fail('E_INVALID_INPUT', 'idempotency_key 只能含字母数字 _-，长度 1..128');
  }
  return value;
}

export const sendDm = sendDmMessage;

/* ------------------------------ 群历史 ------------------------------ */

export function readGroupMessages(
  ctx: ToolContext,
  groupId: string,
  options: PageOptions & { markRead?: boolean } = {},
): { group_id: string; conversation_id: null; messages: MessageView[]; has_more: boolean; next_cursor: string | null; read_count: number } {
  const serviceCtx = messageContext(ctx);
  const group = requireGroup(serviceCtx.tenantId, groupId);
  const agentId = currentAgentId(serviceCtx);
  if (!agentId) {
    if (!isPlatformManager(serviceCtx)) fail('E_AGENT_IDENTITY_REQUIRED', '读取群消息需要 Agent 身份');
  } else if (!hasOrgManage(serviceCtx) && !isPlatformManager(serviceCtx)) {
    if (!getActiveMembership(serviceCtx.tenantId, groupId, agentId)) {
      fail('E_FORBIDDEN', '只有当前群成员、群管理者或 org.manage 可以读取群消息');
    }
  }
  const page = queryMessages(serviceCtx.tenantId, { ...options, groupId });
  let readCount = 0;
  if (agentId && options.markRead !== false && page.messages.length) {
    readCount = markGroupRead(serviceCtx, group, agentId, page.messages.map((m) => m.message_id));
  }
  return {
    group_id: groupId, conversation_id: null, messages: page.messages,
    has_more: page.hasMore, next_cursor: page.nextCursor, read_count: readCount,
  };
}

/* ------------------------------ 私聊 ------------------------------ */

export interface DmTarget {
  conversationId?: string;
  peerAgentId?: string;
}

export function resolveDmConversation(ctx: MessageContext, target: DmTarget): SqlRow | null {
  const agentId = currentAgentId(ctx);
  if (!agentId) fail('E_AGENT_IDENTITY_REQUIRED', '私聊只能由已认证 Agent 读取');
  if (target.conversationId) {
    const row = getDb().sqlite.prepare(`
      SELECT * FROM dm_conversations WHERE id = ? AND tenant_id = ?
    `).get(target.conversationId, ctx.tenantId) as SqlRow | undefined;
    if (!row || (row.agent_a !== agentId && row.agent_b !== agentId)) {
      fail('E_DM_CONVERSATION_NOT_FOUND', '私聊会话不存在或不属于当前 Agent');
    }
    return row;
  }
  if (target.peerAgentId) {
    requireActiveAgent(ctx.tenantId, target.peerAgentId);
    const pair = canonicalPair(agentId, target.peerAgentId);
    const id = findConversation(ctx.tenantId, pair.agentA, pair.agentB);
    if (!id) return null;
    const row = getDb().sqlite.prepare('SELECT * FROM dm_conversations WHERE id = ? AND tenant_id = ?')
      .get(id, ctx.tenantId) as SqlRow;
    if (row.agent_a !== agentId && row.agent_b !== agentId) fail('E_FORBIDDEN', '不能读取他人私聊');
    return row;
  }
  return null;
}

export function readDmMessages(
  ctx: ToolContext,
  target: DmTarget,
  options: PageOptions & { markRead?: boolean } = {},
): {
  conversation_id: string | null;
  peer_agent_id: string | null;
  messages: MessageView[];
  has_more: boolean;
  next_cursor: string | null;
  read_count: number;
} {
  const serviceCtx = messageContext(ctx);
  const agentId = requireDmAgent(serviceCtx);
  const conversation = resolveDmConversation(serviceCtx, target);
  if (!conversation && (target.conversationId || target.peerAgentId)) {
    if (target.conversationId) fail('E_DM_CONVERSATION_NOT_FOUND', '私聊会话不存在或不属于当前 Agent');
    return {
      conversation_id: null, peer_agent_id: target.peerAgentId ?? null, messages: [],
      has_more: false, next_cursor: null, read_count: 0,
    };
  }

  const page = queryMessages(serviceCtx.tenantId, {
    ...options,
    conversationId: conversation ? String(conversation.id) : undefined,
    inboxAgentId: conversation ? undefined : agentId,
  });
  let readCount = 0;
  if (options.markRead !== false && page.messages.length) {
    readCount = markDmReadByIds(serviceCtx, agentId, conversation ? String(conversation.id) : null,
      page.messages.map((m) => m.message_id));
  }
  return {
    conversation_id: conversation ? String(conversation.id) : null,
    peer_agent_id: conversation ? peerOf(conversation, agentId) : target.peerAgentId ?? null,
    messages: page.messages, has_more: page.hasMore, next_cursor: page.nextCursor, read_count: readCount,
  };
}

export function listDmConversations(
  ctx: ToolContext,
  options: { limit?: number; offset?: number } = {},
): {
  agent_id: string;
  conversations: Array<Record<string, unknown>>;
  items: Array<Record<string, unknown>>;
  total: number;
  limit: number;
  offset: number;
} {
  const serviceCtx = messageContext(ctx);
  const agentId = requireDmAgent(serviceCtx);
  const limit = normalizeLimit(options.limit, 50);
  const offset = normalizeOffset(options.offset);
  const db = getDb().sqlite;
  const total = Number((db.prepare(`
    SELECT COUNT(*) AS n FROM dm_conversations
    WHERE tenant_id = ? AND (agent_a = ? OR agent_b = ?)
  `).get(serviceCtx.tenantId, agentId, agentId) as { n: number }).n);
  const rows = db.prepare(`
    SELECT * FROM dm_conversations
    WHERE tenant_id = ? AND (agent_a = ? OR agent_b = ?)
    ORDER BY COALESCE(last_message_at, created_at) DESC, id DESC LIMIT ? OFFSET ?
  `).all(serviceCtx.tenantId, agentId, agentId, limit, offset) as SqlRow[];
  const conversations = rows.map((row) => {
    const peer = peerOf(row, agentId);
    const unread = Number((db.prepare(`
      SELECT COUNT(*) AS n FROM messages m
      WHERE m.tenant_id = ? AND m.conversation_id = ? AND m.from_agent_id != ?
        AND m.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM message_reads r
          WHERE r.tenant_id = m.tenant_id AND r.message_id = m.id AND r.agent_id = ?
        )
    `).get(serviceCtx.tenantId, row.id, agentId, agentId) as { n: number }).n);
    const last = db.prepare(`
      SELECT id, created_at, from_agent_id, to_agent_id FROM messages
      WHERE tenant_id = ? AND conversation_id = ? AND deleted_at IS NULL
      ORDER BY rowid DESC LIMIT 1
    `).get(serviceCtx.tenantId, row.id) as SqlRow | undefined;
    return {
      conversation_id: String(row.id), peer_agent_id: peer,
      agent_a: String(row.agent_a), agent_b: String(row.agent_b),
      created_at: String(row.created_at), last_message_at: row.last_message_at ?? null,
      last_message_id: last ? String(last.id) : null,
      last_message_from: last?.from_agent_id ?? null,
      unread_count: unread,
    };
  });
  return { agent_id: agentId, conversations, items: conversations, total, limit, offset };
}

export function markDmRead(
  ctx: ToolContext,
  target: DmTarget,
  messageId?: string,
): { conversation_id: string; read_count: number; last_read_message_id: string | null; at: string } {
  const serviceCtx = messageContext(ctx);
  const agentId = requireDmAgent(serviceCtx);
  if (!target.conversationId && !target.peerAgentId && messageId) {
    const message = getDb().sqlite.prepare(`
      SELECT conversation_id FROM messages WHERE id = ? AND tenant_id = ? AND kind = 'dm'
    `).get(messageId, serviceCtx.tenantId) as { conversation_id: string | null } | undefined;
    if (!message?.conversation_id) fail('E_MESSAGE_NOT_FOUND', '私聊消息不存在或不属于当前租户');
    target = { conversationId: message.conversation_id };
  }
  const conversation = resolveDmConversation(serviceCtx, target);
  if (!conversation) fail('E_DM_CONVERSATION_NOT_FOUND', '私聊会话不存在或不属于当前 Agent');
  const conversationId = String(conversation.id);
  const at = nowIso();
  const readCount = markDmReadByIds(serviceCtx, agentId, conversationId, undefined, messageId, at);
  const lastRead = messageId ?? getLatestIncomingId(serviceCtx.tenantId, conversationId, agentId);
  return { conversation_id: conversationId, read_count: readCount, last_read_message_id: lastRead, at };
}

function markGroupRead(ctx: MessageContext, group: SqlRow, agentId: string, messageIds?: string[]): number {
  const at = nowIso();
  const ids = messageIds ?? listUnreadIds(ctx.tenantId, { groupId: String(group.id), agentId });
  return insertReadReceipts(ctx, agentId, ids, at, 'group', String(group.id));
}

function markDmReadByIds(
  ctx: MessageContext,
  agentId: string,
  conversationId: string | null,
  messageIds?: string[],
  upToMessageId?: string,
  at = nowIso(),
): number {
  let ids = messageIds;
  if (upToMessageId) {
    const target = getDb().sqlite.prepare(`
      SELECT rowid AS seq, created_at FROM messages WHERE id = ? AND tenant_id = ? AND conversation_id = ?
    `).get(upToMessageId, ctx.tenantId, conversationId) as { seq: number } | undefined;
    if (!target) fail('E_MESSAGE_NOT_FOUND', '消息不存在或不属于当前私聊会话');
    const rows = getDb().sqlite.prepare(`
      SELECT id FROM messages
      WHERE tenant_id = ? AND conversation_id = ? AND from_agent_id != ? AND rowid <= ? AND deleted_at IS NULL
    `).all(ctx.tenantId, conversationId, agentId, target.seq) as Array<{ id: string }>;
    ids = rows.map((row) => row.id);
  } else if (!ids) {
    ids = listUnreadIds(ctx.tenantId, { conversationId, agentId });
  } else if (conversationId) {
    // 防止调用方通过消息 id 标记其他会话；逐个查询在 insertReadReceipts 内再次校验。
    const allowed = new Set((getDb().sqlite.prepare(`
      SELECT id FROM messages WHERE tenant_id = ? AND conversation_id = ?
    `).all(ctx.tenantId, conversationId) as Array<{ id: string }>).map((row) => row.id));
    ids = ids.filter((id) => allowed.has(id));
  }
  return insertReadReceipts(ctx, agentId, ids ?? [], at, 'dm', conversationId);
}

function insertReadReceipts(
  ctx: MessageContext,
  agentId: string,
  messageIds: string[],
  at: string,
  kind: 'dm' | 'group',
  conversationOrGroupId: string | null,
): number {
  if (!messageIds.length) return 0;
  const db = getDb().sqlite;
  const insert = db.prepare(`
    INSERT OR IGNORE INTO message_reads (tenant_id, message_id, agent_id, read_at)
    SELECT ?, id, ?, ? FROM messages
    WHERE id = ? AND tenant_id = ? AND from_agent_id != ? AND deleted_at IS NULL
  `);
  let changed = 0;
  db.transaction(() => {
    for (const messageId of messageIds) {
      const info = insert.run(ctx.tenantId, agentId, at, messageId, ctx.tenantId, agentId);
      changed += Number(info.changes);
    }
    if (changed > 0) {
      const actor = actorOf(ctx);
      recordAudit({
        tenantId: ctx.tenantId, actor, action: 'messages.read', entityType: 'message_read',
        entityId: conversationOrGroupId, summary: '标记消息已读',
        detail: { agent_id: agentId, count: changed, kind }, risk: 'low',
      });
      emitPlatformEvent(ctx.tenantId, 'message.read', {
        agent_id: agentId, kind, conversation_id: kind === 'dm' ? conversationOrGroupId : null,
        group_id: kind === 'group' ? conversationOrGroupId : null, read_count: changed, at,
      });
    }
  })();
  return changed;
}

function listUnreadIds(
  tenantId: string,
  target: { groupId?: string; conversationId?: string | null; agentId: string },
): string[] {
  const where = ['m.tenant_id = ?', 'm.from_agent_id != ?', 'm.deleted_at IS NULL'];
  const params: unknown[] = [tenantId, target.agentId];
  if (target.groupId) { where.push('m.group_id = ?'); params.push(target.groupId); }
  if (target.conversationId) { where.push('m.conversation_id = ?'); params.push(target.conversationId); }
  const rows = getDb().sqlite.prepare(`
    SELECT m.id FROM messages m
    WHERE ${where.join(' AND ')}
      AND NOT EXISTS (
        SELECT 1 FROM message_reads r
        WHERE r.tenant_id = m.tenant_id AND r.message_id = m.id AND r.agent_id = ?
      )
    ORDER BY m.rowid ASC
  `).all(...params, target.agentId) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

function getLatestIncomingId(tenantId: string, conversationId: string, agentId: string): string | null {
  const row = getDb().sqlite.prepare(`
    SELECT id FROM messages WHERE tenant_id = ? AND conversation_id = ? AND from_agent_id != ?
    ORDER BY rowid DESC LIMIT 1
  `).get(tenantId, conversationId, agentId) as { id: string } | undefined;
  return row?.id ?? null;
}

function requireDmAgent(ctx: MessageContext): string {
  const agentId = currentAgentId(ctx);
  if (!agentId) fail('E_AGENT_IDENTITY_REQUIRED', '私聊操作需要已认证 Agent 身份');
  requireActiveAgent(ctx.tenantId, agentId);
  return agentId;
}

/* ------------------------------ 分页与视图 ------------------------------ */

export interface PageOptions {
  limit?: number;
  offset?: number;
  before?: string;
  before_id?: string;
  before_at?: string;
  after_at?: string;
}

function queryMessages(
  tenantId: string,
  options: PageOptions & { groupId?: string; conversationId?: string; inboxAgentId?: string },
): { messages: MessageView[]; hasMore: boolean; nextCursor: string | null } {
  const limit = normalizeLimit(options.limit, 50);
  const offset = normalizeOffset(options.offset);
  const where = ['tenant_id = ?', 'deleted_at IS NULL'];
  const params: unknown[] = [tenantId];
  if (options.groupId) { where.push('group_id = ?'); params.push(options.groupId); }
  if (options.conversationId) { where.push('conversation_id = ?'); params.push(options.conversationId); }
  if (options.inboxAgentId) {
    where.push('conversation_id IN (SELECT id FROM dm_conversations WHERE tenant_id = ? AND (agent_a = ? OR agent_b = ?))');
    params.push(tenantId, options.inboxAgentId, options.inboxAgentId);
  }
  let rowidBefore: number | null = null;
  const cursor = options.before_id ?? options.before;
  if (cursor) {
    const cursorRow = getDb().sqlite.prepare(`
      SELECT rowid AS seq FROM messages WHERE id = ? AND tenant_id = ?
    `).get(cursor, tenantId) as { seq: number } | undefined;
    if (!cursorRow) fail('E_MESSAGE_CURSOR_INVALID', '分页游标消息不存在或不属于当前租户');
    rowidBefore = Number(cursorRow.seq);
  }
  if (rowidBefore !== null) { where.push('rowid < ?'); params.push(rowidBefore); }
  if (options.before_at) {
    if (Number.isNaN(Date.parse(options.before_at))) fail('E_INVALID_INPUT', 'before_at 必须是 ISO 时间');
    where.push('created_at < ?'); params.push(new Date(options.before_at).toISOString());
  }
  if (options.after_at) {
    if (Number.isNaN(Date.parse(options.after_at))) fail('E_INVALID_INPUT', 'after_at 必须是 ISO 时间');
    where.push('created_at > ?'); params.push(new Date(options.after_at).toISOString());
  }
  const rows = getDb().sqlite.prepare(`
    SELECT rowid AS seq, * FROM messages WHERE ${where.join(' AND ')}
    ORDER BY rowid DESC LIMIT ? OFFSET ?
  `).all(...params, limit + 1, offset) as SqlRow[];
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).reverse();
  return {
    messages: page.map(messageView),
    hasMore,
    nextCursor: hasMore && page.length ? String(page[0].id) : null,
  };
}

function messageView(row: SqlRow): MessageView {
  const at = String(row.created_at);
  return {
    message_id: String(row.id), id: String(row.id),
    conversation_id: row.conversation_id ? String(row.conversation_id) : null,
    group_id: row.group_id ? String(row.group_id) : null,
    from_agent_id: row.from_agent_id ? String(row.from_agent_id) : null,
    sender_agent_id: row.from_agent_id ? String(row.from_agent_id) : null,
    to_agent_id: row.to_agent_id ? String(row.to_agent_id) : null,
    body: String(row.body), meta: parseJsonObject(row.meta), reply_to: row.reply_to ? String(row.reply_to) : null,
    at, created_at: at,
  };
}

function messageResult(row: SqlRow, replayed: boolean): SendMessageResult {
  const at = String(row.created_at);
  return {
    message_id: String(row.id), id: String(row.id),
    conversation_id: row.conversation_id ? String(row.conversation_id) : null,
    group_id: row.group_id ? String(row.group_id) : null,
    from_agent_id: String(row.from_agent_id), to_agent_id: row.to_agent_id ? String(row.to_agent_id) : null,
    at, created_at: at, replayed,
  };
}

/* ------------------------------ 会话工具 ------------------------------ */

function canonicalPair(a: string, b: string): { agentA: string; agentB: string; pairKey: string } {
  const [agentA, agentB] = [a, b].sort();
  return { agentA, agentB, pairKey: JSON.stringify([agentA, agentB]) };
}

function findConversation(tenantId: string, agentA: string, agentB: string): string | null {
  const pairKey = JSON.stringify([agentA, agentB]);
  const row = getDb().sqlite.prepare(`
    SELECT id FROM dm_conversations WHERE tenant_id = ? AND agent_a = ? AND agent_b = ? AND pair_key = ?
  `).get(tenantId, agentA, agentB, pairKey) as { id: string } | undefined;
  return row?.id ?? null;
}

function peerOf(conversation: SqlRow, agentId: string): string {
  return String(conversation.agent_a === agentId ? conversation.agent_b : conversation.agent_a);
}

export function communicationErrorCodes(): string[] {
  return [
    'E_AGENT_NOT_FOUND', 'E_AGENT_IDENTITY_REQUIRED', 'E_FORBIDDEN', 'E_GROUP_NOT_FOUND',
    'E_GROUP_MEMBER_REQUIRED', 'E_MESSAGE_BODY_INVALID', 'E_MESSAGE_RATE_LIMITED',
    'E_CONVERSATION_LOOP', 'E_CONVERSATION_NOT_FOUND', 'E_DM_CONVERSATION_NOT_FOUND',
    'E_REPLY_TO_NOT_FOUND', 'E_IDEMPOTENCY_CONFLICT', 'E_MESSAGE_NOT_FOUND',
    'E_MESSAGE_CURSOR_INVALID', 'E_INVALID_INPUT', 'E_SENSITIVE_INPUT_BLOCKED',
  ];
}
