/**
 * 第三层：历史内容样例。
 * 路径：tenants/<tenant>/audit/history-samples.md，每次真实读取。
 * 格式：`## SAMPLE-001 标题` 分段；没有分段标题时整篇作为一个样例。
 * 本层负责加载、哈希、边界检索与证据；不假装用字符串相似度证明风格合格。
 * fake-model 下由第四层明确给出“未做语义/风格判定”的降级结论。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AuditSource, HistorySample, SampleDocumentLoadResult } from '@opc-agent/shared';
import { tenantAuditDir } from '@opc-agent/shared';
import { sha256 } from './rules.js';

export const SAMPLES_FILE = 'history-samples.md';
const MAX_DOC_BYTES = 2 * 1024 * 1024;
const MAX_SAMPLES = 100;

export async function loadHistorySamples(dataRoot: string, tenantId: string): Promise<SampleDocumentLoadResult> {
  const file = path.join(tenantAuditDir(dataRoot, tenantId), SAMPLES_FILE);
  const source: AuditSource = {
    kind: 'history_samples', path: file, present: false,
    sha256: null, loaded_entries: 0, error: null,
  };
  let raw: string;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_DOC_BYTES) {
      source.error = stat.isFile() ? 'E_DOC_TOO_LARGE' : 'E_NOT_FILE';
      return { source, samples: [], parse_errors: [source.error] };
    }
    raw = await fs.readFile(file, 'utf8');
    source.present = true;
    source.sha256 = sha256(raw);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      source.error = 'E_HISTORY_SAMPLES_MISSING';
      return { source, samples: [], parse_errors: [] };
    }
    source.error = 'E_HISTORY_SAMPLES_UNREADABLE';
    return { source, samples: [], parse_errors: [source.error] };
  }

  const samples: HistorySample[] = [];
  const parseErrors: string[] = [];
  const heading = /^##\s+(SAMPLE-[A-Za-z0-9_-]+)?\s*(.*)$/i;
  let current: { id?: string; title?: string; line: number; lines: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    const body = current.lines.join('\n').trim();
    if (body) {
      samples.push({
        id: current.id ?? `SAMPLE-${String(samples.length + 1).padStart(3, '0')}`,
        title: current.title || undefined,
        body,
        source_line: current.line,
        sha256: sha256(body),
      });
    }
    current = null;
  };

  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = heading.exec(lines[i]!.trim());
    if (m) {
      flush();
      current = { id: m[1], title: m[2]?.trim(), line: i + 1, lines: [] };
    } else {
      if (!current) current = { line: 1, lines: [] };
      current.lines.push(lines[i]!);
    }
  }
  flush();

  if (samples.length > MAX_SAMPLES) {
    parseErrors.push(`E_SAMPLES_TOO_MANY: 最多 ${MAX_SAMPLES} 段，实际 ${samples.length}`);
    samples.length = MAX_SAMPLES;
  }
  const ids = new Set<string>();
  for (const s of samples) {
    if (ids.has(s.id)) parseErrors.push(`E_SAMPLE_ID_DUPLICATE: ${s.id}`);
    ids.add(s.id);
    if (!s.body.trim()) parseErrors.push(`E_SAMPLE_EMPTY: ${s.id}`);
  }

  source.loaded_entries = samples.length;
  return { source, samples, parse_errors: parseErrors };
}

/** 只做可解释的边界线索：历史样例中的明确禁止词可转成阻断/警告证据。 */
export function extractSampleBoundaryTerms(samples: HistorySample[]): Array<{ term: string; sampleId: string }> {
  const terms: Array<{ term: string; sampleId: string }> = [];
  for (const sample of samples) {
    for (const line of sample.body.split(/\r?\n/)) {
      const m = /^(?:[-*+]\s*)?(?:禁止|不许|不得|不能)[：:\s]*(.+)$/.exec(line.trim());
      if (!m) continue;
      for (const term of m[1]!.split(/\s*(?:,|，|、|;|；|\|)\s*/)) {
        const value = term.trim().replace(/[。.]$/, '');
        if (value.length >= 2 && value.length <= 80) terms.push({ term: value, sampleId: sample.id });
      }
    }
  }
  return terms;
}
