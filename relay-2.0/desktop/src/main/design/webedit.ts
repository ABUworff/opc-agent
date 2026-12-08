import type { WebApplyResult, WebVisualOp } from '../../shared/webedit'
import {
  WEBEDIT_MAX_HTML,
  applyWebVisualOps,
  parseElementTree,
  sanitizeWebHtml
} from '../../shared/webedit'

export {
  WEBEDIT_MAX_HTML,
  applyWebVisualOps,
  parseElementTree,
  sanitizeWebHtml
}
export type { WebApplyResult, WebVisualOp }

export interface AgentWebEditRequest {
  html: string
  ops: WebVisualOp[]
}

/**
 * Main-process thin wrapper used by the agent internals.  It deliberately
 * calls the exact same pure applyWebVisualOps as the renderer; there is no
 * second implementation and no new IPC channel.
 */
export function applyAgentWebOps(html: string, ops: readonly WebVisualOp[]): WebApplyResult {
  const list = Array.isArray(ops) ? ops.slice(0, 200) : []
  return applyWebVisualOps(typeof html === 'string' ? html : '', list)
}

export function sanitizeAgentWebHtml(html: string): { html: string; removed: string[]; truncated: boolean } {
  return sanitizeWebHtml(typeof html === 'string' ? html : '')
}

export function webEditHtmlFitsCanvas(html: string): boolean {
  return typeof html === 'string' && html.length <= WEBEDIT_MAX_HTML
}
