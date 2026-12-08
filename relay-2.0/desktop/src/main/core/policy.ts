import { TOOL_SCHEMAS, operationSchema } from '../../shared/schemas'
import type { Operation } from '../../shared/protocol'
import type { ReasonCode } from '../../shared/errors'

export type PolicyVerdict = { ok: true } | { ok: false; code: ReasonCode; hint: string }

/** 编译期写死的注册表：v1 只有三种工具，不存在 shell / eval / 任意 HTTP */
const REGISTERED = new Set(['doc', 'browser', 'export'])

export class PolicyEngine {
  /** 工具准入 + payload schema + 目标类型一致性，核心层不解释内容 */
  checkOperation(op: Operation): PolicyVerdict {
    if (!REGISTERED.has(op.tool)) {
      return { ok: false, code: 'POLICY_DENIED', hint: `工具 ${String(op.tool)} 未注册` }
    }
    const parsed = operationSchema.safeParse(op)
    if (!parsed.success) {
      return { ok: false, code: 'POLICY_DENIED', hint: `op 信封不合规：${parsed.error.issues[0]?.message ?? ''}` }
    }
    const payload = TOOL_SCHEMAS[op.tool].safeParse(op.payload)
    if (!payload.success) {
      return {
        ok: false,
        code: 'POLICY_DENIED',
        hint: `payload 不合规：${payload.error.issues[0]?.message ?? ''}`
      }
    }
    if (op.tool === 'doc' && op.target.kind !== 'doc') {
      return { ok: false, code: 'POLICY_DENIED', hint: 'doc 工具只能写文档资源' }
    }
    if (op.tool === 'browser' && op.target.kind !== 'browser') {
      return { ok: false, code: 'POLICY_DENIED', hint: 'browser 工具只能操作标签页' }
    }
    if (op.tool === 'export' && op.target.kind !== 'export') {
      return { ok: false, code: 'POLICY_DENIED', hint: 'export 工具只能持有导出作业' }
    }
    return { ok: true }
  }
}
