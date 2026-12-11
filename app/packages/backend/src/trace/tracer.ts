/**
 * trace 基础设施（工具规范 v1.0 §4）
 * 每次调用写 SQLite traces 表 + 原始 JSONL 旁挂；按 session 一条线串联。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Shard, TraceRecord } from '@opc-agent/shared';
import { traceJsonlPath } from '@opc-agent/shared';
import { getDb, tx } from '../data/db.js';
import {
  redactSensitiveText, redactSensitiveValue, scanSensitiveValue,
} from '../agents/audit/sensitive.js';

export interface TraceInput {
  session_id: string;
  tenant_id: string;
  shard: Shard;
  tool: string;
  tier: 'specific' | 'general' | 'system';
  input: unknown;
  output: unknown;
  error?: string | null;
  latency_ms: number;
  ok: boolean;
  agent_id?: string | null;
  run_id?: string | null;
}

/** 写一条 trace：SQLite + JSONL 双写（JSONL 失败不影响主链路） */
export function writeTrace(t: TraceInput): TraceRecord {
  const record: TraceRecord = {
    ...t,
    input: redactSensitiveValue(t.input),
    output: redactSensitiveValue(t.output),
    error: t.error ? redactSensitiveText(t.error).slice(0, 4000) : null,
    at: new Date().toISOString(),
  };

  tx(() => {
    getDb().sqlite
      .prepare(`INSERT INTO traces
        (session_id, tenant_id, shard, tool, tier, input, output, error, latency_ms, ok, at, agent_id, run_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        record.session_id, record.tenant_id, record.shard, record.tool, record.tier,
        safeStringify(record.input), safeStringify(record.output), record.error,
        record.latency_ms, record.ok ? 1 : 0, record.at,
        record.agent_id ?? null, record.run_id ?? null,
      );
  });

  appendJsonl(record);
  return record;
}

/** 自动记录工具调用：包装 run 函数，统一 trace 出口（T4 工具层直接复用） */
export async function traced<T>(
  meta: { session_id: string; tenant_id: string; shard: Shard; tool: string; tier: TraceInput['tier'] },
  input: unknown,
  run: () => Promise<T>
): Promise<T> {
  const start = performance.now();
  try {
    const output = await run();
    writeTrace({ ...meta, input, output, latency_ms: Math.round(performance.now() - start), ok: true });
    return output;
  } catch (err) {
    writeTrace({
      ...meta, input, output: null,
      error: err instanceof Error ? err.message : String(err),
      latency_ms: Math.round(performance.now() - start), ok: false,
    });
    throw err;
  }
}

/** 按 session 拉整条链（强制 tenant 过滤） */
export function queryTraces(sessionId: string, tenantId: string, limit = 100): TraceRecord[] {
  const rows = getDb().sqlite
    .prepare('SELECT * FROM traces WHERE session_id = ? AND tenant_id = ? ORDER BY at ASC, id ASC LIMIT ?')
    .all(sessionId, tenantId, limit) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    session_id: String(r.session_id),
    tenant_id: String(r.tenant_id),
    shard: String(r.shard) as Shard,
    tool: String(r.tool),
    tier: String(r.tier) as TraceInput['tier'],
    input: redactSensitiveValue(parse(String(r.input))),
    output: redactSensitiveValue(parse(String(r.output))),
    error: r.error ? redactSensitiveText(String(r.error)) : null,
    latency_ms: Number(r.latency_ms),
    ok: Boolean(r.ok),
    at: String(r.at),
  }));
}

function appendJsonl(record: TraceRecord): void {
  try {
    const { dataRoot } = getDb();
    const file = traceJsonlPath(dataRoot, record.session_id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, safeStringify(record) + '\n', 'utf8');
  } catch {
    // JSONL 旁挂是排障辅助，失败不阻断主链路（可观测性降级，不丢数据）
  }
}

function safeStringify(v: unknown): string {
  try { return JSON.stringify(v) ?? 'null'; } catch { return JSON.stringify(String(v)); }
}

function parse(s: string): unknown {
  try { return JSON.parse(s); } catch { return s; }
}
