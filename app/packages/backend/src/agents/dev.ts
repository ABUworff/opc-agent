/**
 * 开发部（方案 v2.1 §3）：调工具出产物，不接客、不派活。
 * T5 顺序：生成草稿 → audit/staging → audit_check 四层 → write_artifact 正式落盘。
 * 校验拒绝时不写 artifacts，不发“产物就绪”结论；错误带逐层规则证据。
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  DomainEvent, DispatchTask, MarketingPlan, ArtifactManifest,
  AuditCheckOutput,
} from '@opc-agent/shared';
import type { WriteArtifactOutput } from '@opc-agent/shared';
import { tenantAuditStagingDir } from '@opc-agent/shared';
import { getDb } from '../data/db.js';
import { tenantArtifactsDir, assertInside } from '@opc-agent/shared';
import { activeModel } from './model/index.js';
import { writeTrace } from '../trace/tracer.js';
import { invokeByName, type InvokeResult } from '../tools/invoke.js';
import { sha256 } from './audit/rules.js';
import { writeCheckpointDetailed } from '../session/checkpoint.js';
import { runInAgentSession, taskItemKey } from './runtime.js';

export async function handleDev(event: DomainEvent): Promise<Record<string, unknown>> {
  const start = performance.now();
  const { adapter: model, identity, semantic } = activeModel();
  const tasks = event.payload.tasks as unknown as DispatchTask[];
  const plan = event.payload.plan as unknown as MarketingPlan;
  const planPath = event.payload.plan_path;
  if (!tasks || !Array.isArray(tasks) || !tasks.length) {
    throw new Error('E_TASKS_MISSING: secretary.dispatched 事件缺 tasks 载荷');
  }
  if (typeof planPath !== 'string' || !planPath) {
    throw new Error('E_PLAN_PATH_MISSING: secretary.dispatched 事件缺 plan_path');
  }
  // item_key 只由派活 seq + task_index 决定；索引必须唯一且为正整数，
  // 否则 dev/audit/review 会绑到同一 key 覆盖彼此。
  const seenIndexes = new Set<number>();
  for (const task of tasks) {
    if (!Number.isInteger(task?.task_index) || task.task_index < 1) {
      throw new Error(`E_TASK_INDEX_INVALID: task_index 必须是正整数（收到 ${String(task?.task_index)}）`);
    }
    if (seenIndexes.has(task.task_index)) {
      throw new Error(`E_TASK_INDEX_DUPLICATE: task_index ${task.task_index} 在同一次派活中重复`);
    }
    seenIndexes.add(task.task_index);
  }

  const { dataRoot } = getDb();
  const artifactsDir = tenantArtifactsDir(dataRoot, event.tenant_id, event.session_id);
  const stagingDir = tenantAuditStagingDir(dataRoot, event.tenant_id, event.session_id);
  fs.mkdirSync(artifactsDir, { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  const candidates: Array<{
    task: DispatchTask; draftPath: string; finalPath: string; content: string; hash: string;
  }> = [];

  for (const task of tasks) {
    const content = await model.generateArtifact(task, plan);
    const itemKey = taskItemKey(event.seq, task.task_index);
    writeCheckpointDetailed(event.session_id, event.tenant_id, {
      step: 'dev', item_key: itemKey, status: 'generated', content_sha256: sha256(content),
      detail: { task_index: task.task_index, event_seq: event.seq },
    }, { ignoreRegression: true });
    const ext = task.layout?.format === 'md' ? 'md' : 'txt';
    const rel = `artifact-seq${event.seq}-task${task.task_index}.${ext}`;
    const finalPath = assertInside(artifactsDir, path.join(artifactsDir, rel));
    const draftPath = assertInside(stagingDir, path.join(stagingDir, rel));
    // 草稿允许同派活重放时覆盖；正式产物由 write_artifact 的 wx + 哈希幂等保护。
    fs.writeFileSync(draftPath, content, 'utf8');
    candidates.push({ task, draftPath, finalPath, content, hash: sha256(content) });
  }

  // §10-2：校验在独立 audit session 内执行，输入/输出走持久化消息总线；
  // 审核记录仍绑定业务 session（write_artifact 需要按业务 session 校验结论）。
  const auditResult = await runInAgentSession<InvokeResult<AuditCheckOutput>>(
    'audit',
    {
      tenantId: event.tenant_id,
      businessSessionId: event.session_id,
      eventSeq: event.seq,
      kind: 'audit.invoke',
      input: {
        business_session_id: event.session_id,
        dispatch_seq: event.seq,
        plan_path: planPath,
        artifact_count: candidates.length,
      },
    },
    () => invokeByName<AuditCheckOutput>('audit_check', {
      plan_path: planPath,
      artifacts: candidates.map((c) => ({ draft_path: c.draftPath, final_path: c.finalPath })),
      tasks: tasks as unknown as Record<string, unknown>[],
      dispatch_seq: event.seq,
      purpose: 'artifact',
    }, {
      sessionId: event.session_id,
      tenantId: event.tenant_id,
      tenantDir: path.join(dataRoot, 'tenants', event.tenant_id),
      shard: 'audit',
      // 部门固定工作流：身份来自事件队列，不接受外部 actor。
      trustedInternal: true,
      maxRetries: 0,
    }),
    {
      storeFullResult: true,
      // 崩溃窗口（审核出站已落、入站未提交）复用既有通过结论，避免重复审核；
      // 只复用与当前草稿/派活一致且未过期的 pass：被打回的审核必须重跑，
      // 否则外部规则修复后（T7 恢复）永远复用旧失败结论，无法恢复。
      reuse: (payload) => {
        if (payload.__truncated || payload.ok !== true) return null;
        const output = payload.output as AuditCheckOutput | undefined;
        const conclusion = output?.conclusion;
        const approval = output?.approval;
        if (!conclusion || conclusion.passed !== true || !approval) return null;
        if (approval.session_id !== event.session_id || approval.tenant_id !== event.tenant_id) return null;
        if (approval.dispatch_seq !== event.seq) return null;
        if (Date.parse(approval.expires_at) <= Date.now()) return null;
        const evidence = new Map(conclusion.artifacts.map((a) => [a.final_path, a.sha256]));
        for (const candidate of candidates) {
          if (evidence.get(candidate.finalPath) !== candidate.hash) return null;
          if (approval.content_hashes[candidate.finalPath] !== candidate.hash) return null;
        }
        return payload as unknown as InvokeResult<AuditCheckOutput>;
      },
    },
  );

  if (!auditResult.ok) {
    throw new Error(`E_AUDIT_INVOKE_FAILED: ${auditResult.error.code} ${auditResult.error.message}`);
  }
  const conclusion = auditResult.output.conclusion;
  if (!conclusion.passed) {
    const blockers = conclusion.findings
      .filter((f) => !f.passed && f.severity === 'blocker')
      .map((f) => `${f.rule_id}${f.line ? `@L${f.line}` : ''}: ${f.message}`)
      .slice(0, 20);
    writeTrace({
      session_id: event.session_id,
      tenant_id: event.tenant_id,
      shard: 'audit',
      tool: 'artifact_audit_rejected',
      tier: 'specific',
      input: { seq: event.seq, artifact_count: candidates.length },
      output: {
        verdict: conclusion.verdict,
        blockers,
        degradations: conclusion.degradations,
        content_hashes: candidates.map((c) => c.hash),
      },
      latency_ms: Math.round(performance.now() - start),
      ok: false,
      error: `E_AUDIT_REJECTED: ${blockers.join(' | ') || conclusion.summary}`,
    });
    throw new Error(`E_AUDIT_REJECTED: ${blockers.join(' | ') || conclusion.summary}`);
  }

  const files: ArtifactManifest['files'] = [];
  for (const candidate of candidates) {
    const written = await invokeByName<WriteArtifactOutput>('write_artifact', {
      plan_path: planPath,
      dispatch_seq: event.seq,
      draft_path: candidate.draftPath,
      final_path: candidate.finalPath,
      content_sha256: candidate.hash,
    }, {
      sessionId: event.session_id,
      tenantId: event.tenant_id,
      tenantDir: path.join(dataRoot, 'tenants', event.tenant_id),
      shard: 'dev',
      trustedInternal: true,
      maxRetries: 0,
    });
    if (!written.ok) {
      throw new Error(`E_WRITE_ARTIFACT_DENIED: ${written.error.code} ${written.error.message}`);
    }
    files.push({
      path: written.output.path,
      type: candidate.task.type,
      bytes: written.output.bytes,
    });
    writeTrace({
      session_id: event.session_id,
      tenant_id: event.tenant_id,
      shard: 'dev',
      tool: 'write_artifact',
      tier: 'specific',
      input: {
        task_index: candidate.task.task_index,
        layout: candidate.task.layout,
        audit_conclusion_hash: written.output.audit_conclusion_hash,
        content_sha256: candidate.hash,
      },
      output: { path: written.output.path, bytes: written.output.bytes, created: written.output.created },
      latency_ms: 0,
      ok: true,
    });
    const itemKey = taskItemKey(event.seq, candidate.task.task_index);
    writeCheckpointDetailed(event.session_id, event.tenant_id, {
      step: 'dev', item_key: itemKey, status: 'written', content_sha256: candidate.hash,
      detail: { path: written.output.path, audit_conclusion_hash: written.output.audit_conclusion_hash },
    });
    writeCheckpointDetailed(event.session_id, event.tenant_id, {
      step: 'audit', item_key: itemKey, status: 'audited', content_sha256: candidate.hash,
      detail: { verdict: conclusion.verdict, degradations: conclusion.degradations },
    }, { ignoreRegression: true });
  }

  const manifest: ArtifactManifest = {
    session_id: event.session_id,
    tenant_id: event.tenant_id,
    task_index: tasks.length,
    files,
    created_at: new Date().toISOString(),
  };

  writeTrace({
    session_id: event.session_id,
    tenant_id: event.tenant_id,
    shard: 'dev',
    tool: 'artifact_ready',
    tier: 'system',
    input: { task_count: tasks.length, audit_verdict: conclusion.verdict },
    output: { file_count: files.length, audit_degradations: conclusion.degradations, model: identity, semantic_judgement: semantic },
    latency_ms: Math.round(performance.now() - start),
    ok: true,
  });

  return {
    manifest: manifest as unknown as Record<string, unknown>,
    audit: {
      verdict: conclusion.verdict,
      passed: conclusion.passed,
      summary: conclusion.summary,
      degradations: conclusion.degradations,
      layers: conclusion.layers.map((l) => ({ layer: l.layer, status: l.status, executed: l.executed })),
    },
  };
}
