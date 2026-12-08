import { describe, expect, it } from 'vitest'
import {
  ApiError,
  formatBytes,
  normalizeContextStatus,
  normalizeOfficeFiles
} from './api'

describe('normalizeContextStatus', () => {
  it('parses a raw StatusView with lists and ledger records', () => {
    const view = normalizeContextStatus({
      rev: 3,
      round: 2,
      status: 'running',
      goal: '把三条链路接上',
      done_count: 1,
      open_count: 1,
      decision_count: 1,
      event_count: 4,
      archive_count: 0,
      read_ids: ['a'],
      open: ['待办 A'],
      decisions: [{ seq: 1, choice: '选 A', rationale: '因为 B' }],
      ledger: {
        records: [
          {
            round: 2,
            estimated_tokens: 1200,
            actions: [{ kind: 'injected' }, { kind: 'masked' }, { kind: 'read_hint_skipped' }]
          }
        ]
      }
    })
    expect(view.status).toBe('running')
    expect(view.goal).toBe('把三条链路接上')
    expect(view.doneCount).toBe(1)
    expect(view.open).toEqual(['待办 A'])
    expect(view.decisions).toEqual([{ seq: 1, choice: '选 A', rationale: '因为 B' }])
    expect(view.ledger[0]).toBe('round 2 | ~1200 tok | 注入 1 | 遮蔽 1 | 跳过read提示 1')
  })

  it('unwraps { ok, data: { status_view } } and normalizes fact objects', () => {
    const view = normalizeContextStatus({
      ok: true,
      data: {
        status_view: {
          goal: 'G',
          status: 'paused',
          open_count: 2,
          open_items: [{ text: 'x' }, 'y'],
          ledger_summary: 'round 1 | ~10 tok | 注入 0 | 遮蔽 0 | 跳过read提示 0'
        }
      }
    })
    expect(view.status).toBe('paused')
    expect(view.open).toEqual(['x', 'y'])
    expect(view.ledger).toHaveLength(1)
    expect(view.ledger[0]).toContain('round 1')
  })

  it('parses the relay-api { ok, chain, server, status } envelope', () => {
    const view = normalizeContextStatus({
      ok: true,
      chain: 'context',
      server: 'D:/relay/context-server.exe',
      status: { rev: 7, round: 3, status: 'done', goal: '收尾', open_count: 0, done_count: 5 }
    })
    expect(view.status).toBe('done')
    expect(view.round).toBe(3)
    expect(view.doneCount).toBe(5)
    expect(view.open).toEqual([])
  })

  it('throws a shape ApiError for unrelated JSON', () => {
    try {
      normalizeContextStatus({ hello: 'world' })
      throw new Error('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError)
      expect((err as ApiError).kind).toBe('shape')
    }
  })
})

describe('normalizeOfficeFiles', () => {
  it('parses a raw StoredFile array', () => {
    const files = normalizeOfficeFiles([
      { id: 'f1', name: 'a.docx', version: 'v2', size: 2048, updated_at: 1710000000 }
    ])
    expect(files).toEqual([
      { id: 'f1', name: 'a.docx', version: 'v2', size: 2048, locked: false, updatedAt: 1710000000, kind: 'word' }
    ])
  })

  it('unwraps { data: { files } }, maps kind and lock', () => {
    const files = normalizeOfficeFiles({
      data: { files: [{ id: 'f2', name: 'b.xlsx', lock_id: 'L', size: 10 }] }
    })
    expect(files).toHaveLength(1)
    expect(files[0].kind).toBe('cell')
    expect(files[0].locked).toBe(true)
    expect(files[0].version).toBe('v1')
  })

  it('parses the relay-api { ok, chain, server, files } envelope', () => {
    const files = normalizeOfficeFiles({
      ok: true,
      chain: 'office',
      server: 'D:/relay/office-server.exe',
      files: [{ id: 'f3', name: 'c.pptx', size: 512 }]
    })
    expect(files).toHaveLength(1)
    expect(files[0].kind).toBe('slide')
  })

  it('accepts an empty file list', () => {
    expect(normalizeOfficeFiles({ files: [] })).toEqual([])
  })

  it('throws a shape ApiError when no files array exists', () => {
    expect(() => normalizeOfficeFiles({ foo: 'bar' })).toThrowError(/files/)
  })
})

describe('formatBytes', () => {
  it('formats sizes', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
  })
})
