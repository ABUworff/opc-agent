import { app } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveNodeKind } from '../agent/tools'
import type { TestResult } from './types'

const readSource = (relative: string): string | null => {
  // 源码自检从项目根启动（WorkingDirectory=项目根），但 app.getAppPath() 在
  // `electron out/main/index.js` 直跑时并不等于项目根，导致断言被整组「跳过」而假通过。
  // 这里按 cwd → appPath → appPath/.. 依次探测；打包环境三者都没有 src/ 才真正跳过。
  const candidates = [
    join(process.cwd(), relative),
    join(app.getAppPath(), relative),
    join(app.getAppPath(), '..', relative)
  ]
  const path = candidates.find((candidate) => existsSync(candidate))
  return path ? readFileSync(path, 'utf8') : null
}

/**
 * 3.2 建卡类型偏差回归（cardtype）。
 *
 * 真实事故（会话 s_mwz484tyv8k1，任务 1）：用户要 source 卡，模型只给 label/content，
 * tools.ts 旧代码 `typeof raw.kind === 'string' ? raw.kind : 'mind'` 静默建了 mind 卡，
 * ok=true、warnings=[]，模型据此宣称成功；随后想 update kind 又被告知忽略，
 * 只能尝试 delete，被用户拒绝后错误卡与正确卡同时留在画布上。
 *
 * 这里锁三件事：kind 缺省/非法必须显式失败并给出可用值；别名要被归一；
 * update 改 kind 必须给出可执行的解释而不是静默忽略。
 */
export async function runCardTypeTests(): Promise<TestResult[]> {
  const results: TestResult[] = []
  const tools = readSource('src/main/agent/tools.ts')
  const check = (name: string, ok: boolean, detail: string): void => {
    results.push({ name, pass: ok, detail })
  }

  // 1) 纯函数行为（直接调生产函数，不复制实现）
  const missing = resolveNodeKind({ label: '正文' })
  check(
    'cardtype：add 缺 kind 直接失败且不再默认 mind',
    missing.kind === undefined && String(missing.error ?? '').includes('缺少 kind'),
    `resolveNodeKind({label}) => ${JSON.stringify(missing)}`
  )

  const aliasType = resolveNodeKind({ type: 'source' })
  const aliasCard = resolveNodeKind({ cardKind: 'Conclusion' })
  check(
    'cardtype：type/cardKind 别名归一（含大小写）',
    aliasType.kind === 'source' && aliasCard.kind === 'conclusion',
    `type:source=>${aliasType.kind}；cardKind:Conclusion=>${aliasCard.kind}`
  )

  const bogus = resolveNodeKind({ kind: 'note' })
  const blank = resolveNodeKind({ kind: '   ' })
  check(
    'cardtype：未知/空白 kind 报错并列出可用值',
    String(bogus.error ?? '').includes('未知 kind') &&
      String(bogus.error ?? '').includes('source') &&
      String(blank.error ?? '').includes('缺少 kind'),
    `note=>${bogus.error}；空白=>${blank.error}`
  )

  if (!tools) {
    results.push({
      name: 'cardtype：源码静态契约（打包环境跳过）',
      pass: true,
      detail: '打包环境不含 src/，静态契约断言仅在开发自检中生效（跳过）'
    })
    return results
  }

  check(
    'cardtype：旧的静默默认分支已删除',
    !tools.includes("typeof raw.kind === 'string' ? raw.kind : 'mind'") &&
      tools.includes('if (resolvedKind.error) return resolvedKind.error'),
    'add 分支必须先 resolveNodeKind 再建卡，不得回退成默认 mind'
  )

  check(
    'cardtype：白名单覆盖 15 种节点类型',
    tools.includes("const NODE_KINDS = new Set([") &&
      ['doc', 'browser', 'file', 'mind', 'html', 'source', 'conclusion', 'design', 'template', 'md', 'sheet', 'slide', 'image', 'video', 'audio'].every(
        (kind) => tools.includes(`  '${kind}'`)
      ),
    '白名单必须与 CanvasNode 联合类型一致，缺一个就会把合法 kind 判成非法'
  )

  check(
    'cardtype：update 改 kind 给出可执行解释',
    tools.includes('update 不支持改 kind（卡片类型不可变）') &&
      tools.includes('先 delete 该卡') &&
      !tools.includes("warnings.push('update: 暂不支持改 kind，已忽略')"),
    '静默忽略会让模型以为改成功，必须明确「不可改」并给出换类型路径'
  )

  check(
    'cardtype：失败回执带上同批被忽略字段',
    tools.includes('同批忽略字段：') && tools.includes('data: { failedAt: index, patch: atomic ? [] : patch, warnings }'),
    '失败时 warnings 丢失（旧行为）会让模型重复同样的无效参数'
  )

  return results
}
