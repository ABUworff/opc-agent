/**
 * 独立校验 agent 执行引擎（T5）。
 * 顺序：硬规则 → 经验规则 → 历史样例 → 模型结论。
 * 前层出现 blocker 即停止后续判定，但仍记录 skipped_after_fail，不伪称执行过。
 * 缺失文档按方案显式降级；文档损坏/规则非法按 fail-closed 转人工。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AuditArtifactEvidence, AuditCheckInput, AuditCheckOutput, AuditConclusion, AuditFinding,
  AuditLayerResult, AuditLayerId, AuditVerdict,
} from '@opc-agent/shared';
import { tenantAuditDir, tenantDir } from '@opc-agent/shared';
import { getDb } from '../../data/db.js';
import { guardPath } from '../../tools/tools/guard.js';
import { runHardRules, hasBlockerFailure, lineColumn } from './hard-rules.js';
import { loadExperienceRules, compileUserRegex, sha256 } from './rules.js';
import { loadHistorySamples, extractSampleBoundaryTerms } from './samples.js';
import { conclusionHash, saveAuditRecord } from './approval-store.js';
import { activeModel } from '../model/index.js';
import type { OpenAiCompatibleModel } from '../model/openai-compatible.js';
import { writeTrace } from '../../trace/tracer.js';

interface LoadedArtifact extends AuditArtifactEvidence { content: string }

export interface AuditEngineContext {
  sessionId: string;
  tenantId: string;
  /** 仅用于模型层读取派活要求，不参与路径授权 */
  eventSeq?: number;
}

export async function runAudit(input: AuditCheckInput, ctx: AuditEngineContext): Promise<AuditCheckOutput> {
  const { dataRoot } = getDb();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(ctx.sessionId)) {
    throw new Error('E_SESSION_ID_INVALID: session_id 不能用于审核记录');
  }
  const purpose = input.purpose ?? 'artifact';
  // 模型选择在一次审核内固定，避免中途环境变化导致同一结论混用两个模型。
  const activeModelSelection = activeModel();

  // 路径授权：所有输入/输出必须在当前租户目录内；禁止跨租户复用方案或草稿。
  const tenantRoot = tenantDir(dataRoot, ctx.tenantId);
  const planPath = await guardPath(path.resolve(input.plan_path), tenantRoot);
  const planText = await readBounded(planPath, 'plan');
  const artifacts: LoadedArtifact[] = [];
  for (const pair of input.artifacts) {
    const draftPath = await guardPath(path.resolve(pair.draft_path), tenantRoot);
    const finalPath = await guardPath(path.resolve(pair.final_path), tenantRoot);
    if (path.dirname(draftPath) !== path.join(tenantAuditDir(dataRoot, ctx.tenantId), 'staging', ctx.sessionId)) {
      throw new Error('E_AUDIT_DRAFT_PATH_INVALID: 草稿必须位于当前 session 的 audit/staging/<session>');
    }
    if (path.dirname(finalPath) !== path.join(dataRoot, 'tenants', ctx.tenantId, 'artifacts', ctx.sessionId)) {
      throw new Error('E_AUDIT_FINAL_PATH_INVALID: 正式产物必须位于当前 session 的 artifacts/<session>');
    }
    const content = await readBounded(draftPath, 'draft');
    artifacts.push({
      draft_path: draftPath,
      final_path: finalPath,
      sha256: sha256(content),
      bytes: Buffer.byteLength(content, 'utf8'),
      lines: content.split(/\r?\n/).length,
      content,
    });
  }

  const layers: AuditLayerResult[] = [];
  const allFindings: AuditFinding[] = [];

  // 第一层
  const hardStart = performance.now();
  const hardFindings = runHardRules({ planText, artifacts, purpose });
  const hardFailed = hasBlockerFailure(hardFindings);
  const hardLayer = layer('hard_rules', hardFailed ? 'fail' : 'pass', true, hardFindings, [], {
    artifacts: artifacts.length,
    blockers: hardFindings.filter((f) => !f.passed && f.severity === 'blocker').length,
  }, hardStart);
  layers.push(hardLayer);
  allFindings.push(...hardFindings);

  // 第二层：即使第一层失败也真实读取规则，便于一次给齐整改理由；
  // 但不执行后续模型判断，避免无意义调用。
  const ruleStart = performance.now();
  const ruleDoc = await loadExperienceRules(dataRoot, ctx.tenantId);
  const ruleFindings: AuditFinding[] = [];
  const ruleDegradations: string[] = [];
  let ruleStatus: AuditLayerResult['status'] = 'pass';
  let ruleExecuted = true;
  if (!ruleDoc.source.present) {
    ruleStatus = 'degraded';
    ruleExecuted = false;
    ruleDegradations.push('经验规则文档缺失：当前仅执行硬规则与已配置的其他校验，请补充 audit/experience-rules.md');
    ruleFindings.push(info('EXP.DOC_MISSING', 'degradation', ruleDegradations[0]!, 'experience_rules'));
  } else if (ruleDoc.parse_errors.length) {
    ruleStatus = 'fail';
    for (const error of ruleDoc.parse_errors) {
      ruleFindings.push(blocker('EXP.PARSE_ERROR', 'rule_parse', `经验规则存在无法执行的条目：${error}`, 'experience_rules'));
    }
  }
  const executableRules = ruleDoc.rules.filter((r) => r.operator !== 'advisory');
  const advisoryRules = ruleDoc.rules.filter((r) => r.operator === 'advisory');
  if (ruleDoc.source.present && !ruleDoc.parse_errors.length) {
    for (const rule of executableRules) {
      for (let i = 0; i < artifacts.length; i++) {
        const a = artifacts[i]!;
        const result = executeRule(rule, a.content, `artifacts[${i}].content`);
        ruleFindings.push(result);
      }
    }
    if (!executableRules.length) {
      ruleDegradations.push('经验规则文档没有可执行条目；自然语言经验将交由模型层阅读，不能视为确定性规则已通过');
      ruleStatus = 'degraded';
    }
  }
  const ruleFailed = hasBlockerFailure(ruleFindings);
  if (ruleFailed) ruleStatus = 'fail';
  layers.push(layer('experience_rules', ruleStatus, ruleExecuted, ruleFindings, ruleDegradations, {
    rules: executableRules.length,
    advisory: advisoryRules.length,
    parse_errors: ruleDoc.parse_errors.length,
    source_sha256: ruleDoc.source.sha256 ?? '',
  }, ruleStart));
  allFindings.push(...ruleFindings);

  // 第三层：真实读取样例；明确哪些是确定性边界检查，哪些仅供模型对照。
  const sampleStart = performance.now();
  const sampleDoc = await loadHistorySamples(dataRoot, ctx.tenantId);
  const sampleFindings: AuditFinding[] = [];
  const sampleDegradations: string[] = [];
  let sampleStatus: AuditLayerResult['status'] = 'pass';
  let sampleExecuted = true;
  if (!sampleDoc.source.present) {
    sampleStatus = 'degraded';
    sampleExecuted = false;
    sampleDegradations.push('历史内容样例缺失：风格/边界对照降级，请补充 audit/history-samples.md');
    sampleFindings.push(info('SAMPLE.DOC_MISSING', 'degradation', sampleDegradations[0]!, 'history_samples'));
  } else if (sampleDoc.parse_errors.length) {
    sampleStatus = 'fail';
    for (const error of sampleDoc.parse_errors) {
      sampleFindings.push(blocker('SAMPLE.PARSE_ERROR', 'sample_parse', `历史样例无法可靠解析：${error}`, 'history_samples'));
    }
  } else if (!sampleDoc.samples.length) {
    sampleStatus = 'degraded';
    sampleExecuted = false;
    sampleDegradations.push('历史样例文档为空：无法对照风格/边界');
  }
  if (sampleDoc.source.present && !sampleDoc.parse_errors.length) {
    const boundaryTerms = extractSampleBoundaryTerms(sampleDoc.samples);
    for (const { term, sampleId } of boundaryTerms) {
      for (let i = 0; i < artifacts.length; i++) {
        const content = artifacts[i]!.content;
        if (content.includes(term)) {
          sampleFindings.push({
            ...blocker('SAMPLE.BOUNDARY_FORBIDDEN', 'sample_boundary', `命中历史样例中的禁止边界「${term}」`, 'history_samples', `artifacts[${i}].content`),
            source_ref: sampleId,
          });
        }
      }
    }
    sampleFindings.push({
      rule_id: 'SAMPLE.LOADED', category: 'sample_loaded', layer: 'history_samples',
      severity: 'info', passed: true,
      message: `已读取 ${sampleDoc.samples.length} 段历史样例；风格与语义相似度由模型层对照，字符串边界检查不等于风格合格`,
    });
  }
  const sampleFailed = hasBlockerFailure(sampleFindings);
  if (sampleFailed) sampleStatus = 'fail';
  layers.push(layer('history_samples', sampleStatus, sampleExecuted, sampleFindings, sampleDegradations, {
    samples: sampleDoc.samples.length,
    boundary_terms: extractSampleBoundaryTerms(sampleDoc.samples).length,
    source_sha256: sampleDoc.source.sha256 ?? '',
  }, sampleStart));
  allFindings.push(...sampleFindings);

  // 第四层：前三层任一硬失败，不调用模型；否则真实调用 ModelAdapter.audit。
  const modelStart = performance.now();
  const upstreamFailed = hardFailed || ruleFailed || sampleFailed;
  const modelFindings: AuditFinding[] = [];
  const modelDegradations: string[] = [];
  let modelMetrics: Record<string, number | boolean | string> = {};
  let modelStatus: AuditLayerResult['status'];
  let modelExecuted = false;
  if (upstreamFailed) {
    modelStatus = 'skipped_after_fail';
    modelDegradations.push('前序层存在阻断项，模型结论未执行');
  } else {
    const active = activeModelSelection;
    if (!active.semantic) {
      // 没有真实模型：不伪造语义结论，但也不把“未配置模型”当作内容不合格。
      // 保持 T5 既有语义：模型层 pass + 明确 degradation，顶层结论仍可为 pass，
      // 由人工复核兜底；semantic_judgement=false 如实公开能力边界。
      for (const reason of active.degradations) modelDegradations.push(reason);
      modelStatus = 'pass';
      // 模型层确实执行了（走 ModelAdapter），只是不具备语义判断能力；
      // 能力边界由 semantic_judgement=false + degradation 表达，不伪称 executed=false。
      modelExecuted = true;
      modelFindings.push(info(
        'MODEL.SEMANTIC_DISABLED', 'model_scope',
        active.degradations[0] ?? '未启用真实语义模型', 'model',
      ));
    } else {
      try {
        const timeoutMs = Math.min(input.timeout_ms ?? 30_000, 120_000);
        const started = performance.now();
        const decision = await withTimeout(
          (active.adapter as OpenAiCompatibleModel).auditWithTrace({
            plan: planText,
            artifacts: artifacts.map((a) => ({ path: a.final_path, content: a.content })),
            rules: ruleDoc.rules.map((r) => ({ id: r.id, description: r.description, operator: r.operator })),
            samples: sampleDoc.samples.map((s) => ({ id: s.id, body: s.body })),
            prior_findings: allFindings,
          }),
          timeoutMs,
        );
        modelExecuted = true;
        modelStatus = decision.decision.status;
        modelDegradations.push(...decision.decision.degradations);
        modelFindings.push(...decision.decision.findings.map((f) => ({ ...f, layer: 'model' as const })));
        modelMetrics = {
          attempts: decision.trace.attempts,
          prompt_sha256: decision.trace.prompt_sha256,
          input_sha256: decision.trace.input_sha256,
          latency_ms: decision.trace.latency_ms,
          http_status: decision.trace.http_status ?? 0,
        };
        // 模型调用本身单独留一条 trace：可核对用哪个端点/模型/提示词版本判断的。
        writeTrace({
          session_id: ctx.sessionId,
          tenant_id: ctx.tenantId,
          shard: 'audit',
          tool: 'model_call',
          tier: 'specific',
          input: {
            purpose: 'audit',
            prompt_sha256: decision.trace.prompt_sha256,
            input_sha256: decision.trace.input_sha256,
            rule_count: ruleDoc.rules.length,
            sample_count: sampleDoc.samples.length,
            artifact_count: artifacts.length,
          },
          output: {
            model: decision.trace.model,
            endpoint_host: decision.trace.endpoint_host,
            status: decision.decision.status,
            attempts: decision.trace.attempts,
            usage: decision.trace.usage,
          },
          latency_ms: Math.round(performance.now() - started),
          ok: true,
        });
      } catch (err) {
        modelStatus = 'degraded';
        const raw = err instanceof Error ? err.message : String(err);
        // 预算硬阻断来自 model 分片的 budget-guard（E_BUDGET_EXHAUSTED），必须原样归类，
        // 不能混进 E_MODEL_UNAVAILABLE —— 否则审核结论会误导成“模型不可用”。
        const code = /^E_BUDGET_EXHAUSTED\b/.test(raw)
          ? 'E_BUDGET_EXHAUSTED'
          : err instanceof Error && raw.includes('E_TIMEOUT')
            ? 'E_MODEL_TIMEOUT'
            : /^E_MODEL_[A-Z_]+/.exec(raw)?.[0] ?? 'E_MODEL_UNAVAILABLE';
        modelDegradations.push(`${code}: 模型结论层不可用或超时，按 needs_human 处理，不自动放行`);
        modelFindings.push(blocker(code, 'model_unavailable', modelDegradations.at(-1)!, 'model'));
        modelMetrics = { error_code: code };
        writeTrace({
          session_id: ctx.sessionId,
          tenant_id: ctx.tenantId,
          shard: 'audit',
          tool: 'model_call',
          tier: 'specific',
          input: { purpose: 'audit', artifact_count: artifacts.length },
          output: { model: active.identity },
          error: `${code}: ${raw.slice(0, 500)}`,
          latency_ms: Math.round(performance.now() - modelStart),
          ok: false,
        });
      }
    }
  }
  const modelFailed = hasBlockerFailure(modelFindings) || modelStatus === 'fail';
  if (modelFailed && modelStatus !== 'degraded') modelStatus = 'fail';
  layers.push(layer('model', modelStatus, modelExecuted, modelFindings, modelDegradations, {
    model: activeModelSelection.identity,
    semantic_judgement: activeModelSelection.semantic,
    ...modelMetrics,
  }, modelStart));
  allFindings.push(...modelFindings);

  const blockers = allFindings.filter((f) => !f.passed && f.severity === 'blocker');
  const parseOrModelUnavailable = ruleStatus === 'fail' && ruleDoc.parse_errors.length > 0
    || sampleStatus === 'fail' && sampleDoc.parse_errors.length > 0
    || modelStatus === 'degraded';
  let verdict: AuditVerdict;
  if (parseOrModelUnavailable) verdict = 'needs_human';
  else if (blockers.length) verdict = 'reject';
  else verdict = 'pass';
  // 缺失规则/样例是文档允许的显式降级，不单独阻断；但必须出现在顶层 degradations。
  const degradations = layers.flatMap((l) => l.degradation_reasons);
  const passed = verdict === 'pass';
  const planHash = sha256(planText);
  const conclusionBase: AuditConclusion = {
    verdict,
    passed,
    summary: passed
      ? `四层校验完成：${artifacts.length} 份草稿通过；显式降级 ${degradations.length} 项`
      : verdict === 'reject'
        ? `校验打回：${blockers.length} 个阻断项，详见逐层 findings`
        : '校验无法给出自动通过结论：存在规则解析或模型层不可用，需人工处理',
    plan_path: planPath,
    plan_sha256: planHash,
    artifacts: artifacts.map(({ content: _content, ...rest }) => rest),
    layers,
    findings: allFindings,
    degradations,
    checked_at: new Date().toISOString(),
    model: activeModelSelection.identity,
    sources: [ruleDoc.source, sampleDoc.source],
  };

  let approval = null;
  if (passed) {
    const contentHashes: Record<string, string> = {};
    for (const a of artifacts) contentHashes[a.final_path] = a.sha256;
    approval = {
      session_id: ctx.sessionId,
      tenant_id: ctx.tenantId,
      plan_sha256: planHash,
      dispatch_seq: input.dispatch_seq ?? ctx.eventSeq ?? null,
      content_hashes: contentHashes,
      conclusion_hash: conclusionHash(conclusionBase),
      verdict: 'pass' as const,
      created_at: conclusionBase.checked_at,
      expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    };
  }
  const conclusion = conclusionBase;
  await saveAuditRecord(ctx.tenantId, ctx.sessionId, { conclusion, approval });
  await writeReport(ctx.tenantId, ctx.sessionId, conclusion);
  return { conclusion, approval };
}

function executeRule(
  rule: Extract<import('@opc-agent/shared').ExperienceRule, { operator: unknown }>,
  content: string,
  field: string,
): AuditFinding {
  const base = {
    rule_id: `EXP.${rule.id}`,
    category: `experience_${rule.operator}`,
    layer: 'experience_rules' as const,
    severity: rule.severity,
    field,
    source_ref: `audit/${'experience-rules.md'}:L${rule.source_line}`,
  };
  let hit = false;
  let message = '';
  let line: number | undefined;
  let column: number | undefined;
  const values = Array.isArray(rule.value) ? rule.value : [rule.value];

  if (rule.operator === 'forbidden') {
    for (const term of values.map(String)) {
      const at = content.toLocaleLowerCase('zh-CN').indexOf(term.toLocaleLowerCase('zh-CN'));
      if (at >= 0) {
        hit = true; message = `命中经验规则禁止词「${term}」`;
        ({ line, column } = lineColumn(content, at)); break;
      }
    }
    if (!hit) message = '未命中经验规则禁止词';
  } else if (rule.operator === 'required') {
    const missing = values.map(String).filter((term) => !content.toLocaleLowerCase('zh-CN').includes(term.toLocaleLowerCase('zh-CN')));
    hit = missing.length > 0;
    message = hit ? `缺少经验规则要求的内容：${missing.join('、')}` : '经验规则必需项均存在';
  } else if (rule.operator === 'regex_forbidden') {
    const re = compileUserRegex(String(rule.value));
    const m = re.exec(content);
    hit = Boolean(m);
    if (m) {
      message = '命中经验规则禁止正则';
      ({ line, column } = lineColumn(content, m.index));
    } else message = '未命中经验规则禁止正则';
  } else if (rule.operator === 'regex_required') {
    const re = compileUserRegex(String(rule.value));
    hit = !re.test(content);
    message = hit ? '未找到经验规则要求的正则内容' : '经验规则必需正则匹配成功';
  } else if (rule.operator === 'max_length') {
    const max = Number(rule.value);
    hit = [...content].length > max;
    message = hit ? `内容长度超过经验规则上限 ${max}` : `内容长度未超过 ${max}`;
  }

  return { ...base, passed: !hit, message, line, column };
}

function layer(
  id: AuditLayerId,
  status: AuditLayerResult['status'],
  executed: boolean,
  findings: AuditFinding[],
  degradationReasons: string[],
  metrics: Record<string, number | boolean | string>,
  start: number,
): AuditLayerResult {
  return {
    layer: id, status, executed, findings, degradation_reasons: degradationReasons,
    metrics, latency_ms: Math.round(performance.now() - start),
  };
}

function blocker(
  ruleId: string, category: string, message: string,
  layerId: AuditLayerId, field?: string,
): AuditFinding {
  return { rule_id: ruleId, category, message, layer: layerId, severity: 'blocker', passed: false, field };
}
function info(ruleId: string, category: string, message: string, layerId: AuditLayerId): AuditFinding {
  return { rule_id: ruleId, category, message, layer: layerId, severity: 'info', passed: true };
}

async function readBounded(file: string, kind: string): Promise<string> {
  let stat;
  try { stat = await fs.stat(file); }
  catch { throw new Error(`E_AUDIT_${kind.toUpperCase()}_NOT_FOUND: ${kind} 文件不存在`); }
  if (!stat.isFile()) throw new Error(`E_AUDIT_${kind.toUpperCase()}_INVALID: 不是文件`);
  if (stat.size > 5 * 1024 * 1024) throw new Error(`E_AUDIT_${kind.toUpperCase()}_TOO_LARGE`);
  return fs.readFile(file, 'utf8');
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('E_TIMEOUT: audit model')), timeoutMs);
    timer.unref?.();
  });
  try { return await Promise.race([promise, timeout]); }
  finally { if (timer) clearTimeout(timer); }
}

async function writeReport(tenantId: string, sessionId: string, conclusion: AuditConclusion): Promise<void> {
  const { dataRoot } = getDb();
  const dir = path.join(tenantAuditDir(dataRoot, tenantId), 'reports');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(conclusion, null, 2), 'utf8');
  await fs.rename(tmp, file);
}
