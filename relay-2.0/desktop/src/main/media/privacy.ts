import { app } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 通用隐私确认机制（首次提示一次、之后不再弹）。
 * 本轮只有 TTS 触发；将来接写实生图时复用同一套 settings.<capability>PrivacyAck。
 */
export type PrivacyAck = { at: number; version: string }

const file = (): string => join(app.getPath('userData'), 'privacy.json')

const readAll = (): Record<string, PrivacyAck> => {
  try {
    return existsSync(file()) ? (JSON.parse(readFileSync(file(), 'utf8')) as Record<string, PrivacyAck>) : {}
  } catch {
    return {}
  }
}

export function getAck(capability: string, version: string): PrivacyAck | null {
  const ack = readAll()[capability]
  return ack && ack.version === version ? ack : null
}

export function setAck(capability: string, version: string): PrivacyAck {
  const all = readAll()
  const ack = { at: Date.now(), version }
  all[capability] = ack
  writeFileSync(file(), JSON.stringify(all, null, 2), 'utf8')
  return ack
}
