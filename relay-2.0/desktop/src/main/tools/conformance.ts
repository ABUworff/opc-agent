import { FIRST_TIER, LEGACY_TOOL_NAMES, TOOL_CATALOG, TOOL_NAMES, type AgentDecision } from '../../shared/agent'
import { resolveDecision } from '../agent/router'
import { buildRegistry } from './registry'

export type ConformanceResult = { name: string; pass: boolean; detail: string }

/** 规格 M4 的 8 条合规检查：任何新工具接入前必须全绿 */
export function runToolConformance(): { passed: number; total: number; results: ConformanceResult[] } {
  const reg = buildRegistry()
  const adapters = reg.list()
  const results: ConformanceResult[] = []
  const add = (name: string, pass: boolean, detail: string): void => {
    results.push({ name, pass, detail })
  }

  const missing = TOOL_NAMES.filter((n) => !reg.get(n))
  add('1 注册表覆盖全部工具', missing.length === 0, missing.length ? `缺少 ${missing.join(',')}` : `${TOOL_NAMES.length}/${TOOL_NAMES.length}`)

  const badManifest = adapters.filter(
    (a) =>
      a.manifest.manifestVersion !== 'M1' ||
      !a.manifest.tool ||
      !a.manifest.archetype ||
      !a.manifest.address?.kind ||
      !a.manifest.ui?.label
  )
  add('2 manifest 字段完整', badManifest.length === 0, badManifest.map((a) => a.manifest.tool).join(',') || 'ok')

  const seven = ['snapshot', 'diff', 'apply', 'act', 'observe', 'describe', 'schema'] as const
  const incomplete = adapters.filter((a) => seven.some((m) => typeof a[m] !== 'function'))
  add('3 七方法齐全', incomplete.length === 0, incomplete.map((a) => a.manifest.tool).join(',') || 'ok')

  const badSchema = adapters.filter((a) => {
    const s = a.schema()
    return !s || typeof s !== 'object' || !('args' in s)
  })
  add('4 schema 可序列化', badSchema.length === 0, badSchema.map((a) => a.manifest.tool).join(',') || 'ok')

  const badDescribe = adapters.filter((a) => {
    const d = a.describe()
    return !d || d.length > 200
  })
  add('5 describe 有用人话', badDescribe.length === 0, badDescribe.map((a) => a.manifest.tool).join(',') || 'ok')

  const badLimits = adapters.filter((a) => a.manifest.limits.timeoutMs <= 0 || a.manifest.limits.timeoutMs > 120_000 || a.manifest.limits.maxBytes <= 0)
  add('6 limits 有界', badLimits.length === 0, badLimits.map((a) => a.manifest.tool).join(',') || 'ok')

  const badCap = adapters.filter((a) => !a.manifest.capabilities.length)
  add('7 capabilities 非空', badCap.length === 0, badCap.map((a) => a.manifest.tool).join(',') || 'ok')

  const names = adapters.map((a) => a.manifest.tool)
  const dup = names.filter((n, i) => names.indexOf(n) !== i)
  const badName = names.filter((n) => !/^[a-z_]+(\.[a-zA-Z]+)?$/.test(n))
  add('8 名称唯一且可寻址', dup.length === 0 && badName.length === 0, [...dup, ...badName].join(',') || 'ok')

  const catalogNames = TOOL_CATALOG.map((t) => t.name)
  add(
    '9 公开目录恰好 61 且无旧名',
    TOOL_NAMES.length === 61 && TOOL_CATALOG.length === 61 && !catalogNames.some((n) => (LEGACY_TOOL_NAMES as readonly string[]).includes(n)),
    `${TOOL_NAMES.length}/${TOOL_CATALOG.length}`
  )
  add(
    '10 第一层只广播四入口',
    FIRST_TIER.join(',') === 'look,read,write,tools.search',
    FIRST_TIER.join(',')
  )
  const badLegacy = LEGACY_TOOL_NAMES.filter((name) => {
    const decision = { thought: 'conformance', tool: name, args: {}, rationale: 'conformance' } as AgentDecision
    const resolved = resolveDecision(decision)
    return resolved.decision.tool === name || !(TOOL_NAMES as readonly string[]).includes(resolved.decision.tool) || resolved.rerouted?.via !== 'alias'
  })
  add('11 旧名全部经 resolver 保留', badLegacy.length === 0, badLegacy.join(',') || `${LEGACY_TOOL_NAMES.length} aliases`)

  const passed = results.filter((r) => r.pass).length
  return { passed, total: results.length, results }
}
