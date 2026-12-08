import type { TestResult } from './types'
import { runPointerTests } from './pointer'
import { runCardTypeTests } from './cardtype'
import { runMediaTests } from './media'
import { runAuthTests } from './auth'
import { runOfficeTests } from './office'
import { runWebEditTests } from './webedit'
import { runTtsWiringTests } from './ttswiring'
import { runP28RevTests } from './p28rev'

export type { TestResult }

/**
 * 分区回归汇总入口。
 * 每个分区有独立文件，施工时只改自己的分区，避免多人同时改 selftest.ts 造成冲突。
 */
export async function runExtraTests(): Promise<TestResult[]> {
  const groups = [
    runPointerTests,
    runCardTypeTests,
    runMediaTests,
    runTtsWiringTests,
    runAuthTests,
    runOfficeTests,
    runP28RevTests,
    runWebEditTests
  ]
  const results: TestResult[] = []
  for (const group of groups) {
    try {
      results.push(...(await group()))
    } catch (error) {
      results.push({ name: `分区回归异常：${group.name}`, pass: false, detail: String((error as Error)?.stack ?? error) })
    }
  }
  return results
}
