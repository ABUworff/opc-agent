import { z } from 'zod'

export const resourceRefSchema = z.object({
  kind: z.enum(['doc', 'browser', 'export']),
  id: z.string().min(1).max(64),
  blockId: z.string().min(1).max(64).optional(),
  scope: z.enum(['node', 'subtree', 'whole']).optional()
})

const configPatchSchema = z
  .object({
    baseUrl: z.string().max(300).optional(),
    apiKey: z.string().max(400).optional(),
    model: z.string().max(120).optional(),
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().min(64).max(8000).optional(),
    timeoutMs: z.number().min(5000).max(180000).optional(),
    contextLength: z.union([z.literal(128000), z.literal(256000), z.literal(1000000)]).optional(),
    reasoningEffort: z.enum(['none', 'low', 'med', 'high', 'xhigh', 'max']).optional()
  })
  .passthrough()

export const actionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), goal: z.string().min(1).max(600) }),
  z.object({ type: z.literal('startSideTask'), goal: z.string().min(1).max(600) }),
  z.object({ type: z.literal('pause') }),
  z.object({ type: z.literal('resume') }),
  z.object({ type: z.literal('cancel') }),
  z.object({ type: z.literal('retry') }),
  z.object({ type: z.literal('answer'), text: z.string().min(1).max(2000) }),
  z.object({ type: z.literal('reset') }),
  z.object({ type: z.literal('takeover') }),
  z.object({ type: z.literal('handoff') }),
  z.object({
    type: z.literal('handoff:confirm'),
    promoteId: z.string().min(1).max(80),
    directive: z.enum(['continue', 'wait', 'replan', 'abort']),
    preserve: z.array(z.object({
      target: z.object({ kind: z.enum(['doc', 'browser', 'export']), id: z.string().min(1).max(120), blockId: z.string().max(120).optional() }),
      strength: z.enum(['pin', 'prefer']),
      note: z.string().max(400).optional()
    })).max(40),
    nextStep: z.string().min(1).max(2000)
  }),
  z.object({ type: z.literal('handoff:cancel'), promoteId: z.string().min(1).max(80) }),
  z.object({ type: z.literal('export') }),
  z.object({ type: z.literal('setIntent'), value: z.string().max(32) }),
  z.object({ type: z.literal('dismissIntro') }),
  z.object({ type: z.literal('revealExport') }),
  z.object({ type: z.literal('saveConfig'), config: configPatchSchema }),
  z.object({ type: z.literal('testConfig'), config: configPatchSchema }),
  z.object({ type: z.literal('clearKey') }),
  z.object({
    type: z.literal('setPermissions'),
    permissions: z.object({
      mode: z.enum(['readonly', 'partial', 'auto']).optional(),
      allowlist: z.array(z.enum(['browser', 'doc', 'canvas', 'export', 'files', 'bash'])).optional()
    })
  }),
  z.object({ type: z.literal('openUrl'), url: z.string().min(1).max(2048) }),
  z.object({ type: z.literal('openExternal'), url: z.string().min(1).max(2048) }),
  z.object({ type: z.literal('openPath'), path: z.string().min(1).max(2048) }),
  z.object({ type: z.literal('browser:newTab'), url: z.string().max(2048).optional() }),
  z.object({ type: z.literal('browser:closeTab'), tabId: z.string().min(1).max(120) }),
  z.object({ type: z.literal('browser:switchTab'), tabId: z.string().min(1).max(120) }),
  z.object({
    type: z.literal('browserCmd'),
    cmd: z.enum([
      'back',
      'forward',
      'reload',
      'stop',
      'zoom-reset',
      'zoom-in',
      'zoom-out',
      'print',
      'find',
      'screenshot',
      'devtools',
      'clear-data',
      'device',
      'downloads',
      'history',
      'app-settings'
    ]),
    value: z.string().max(600).optional()
  }),
  z.object({
    type: z.literal('canvas:sync'),
    canvas: z.object({
      nodes: z
        .array(
          z.object({
            id: z.string().max(120),
            kind: z.enum([
              'doc',
              'browser',
              'file',
              'mind',
              'html',
              'source',
              'conclusion',
              'design',
              'template',
              'md',
              'sheet',
              'slide',
              'image',
              'video',
              'audio'
            ]),
            label: z.string().max(200),
            /** 媒体绝对路径（audio.tts 等工具直接落盘后建卡用；与 file.path 二选一） */
            path: z.string().max(2048).optional(),
            x: z.number(),
            y: z.number(),
            w: z.number(),
            h: z.number(),
            contentDigest: z.string().max(500).optional(),
            content: z.string().max(20000).optional(),
            file: z
              .object({
                name: z.string().min(1).max(240),
                path: z.string().min(1).max(2048),
                kind: z.enum(['image', 'docx', 'audio', 'video', 'other']),
                size: z.number().int().nonnegative(),
                mtime: z.number()
              })
              .optional(),
            author: z.string().max(80).optional(),
            parentId: z.string().max(120).optional(),
            collapsed: z.boolean().optional(),
            pages: z.number().int().min(1).max(200).optional(),
            absolute: z
              .object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() })
              .optional(),
            flags: z.array(z.string().max(40)).max(8).optional(),
            implicit: z.boolean().optional(),
            meta: z.record(z.unknown()).optional()
          })
        )
        .max(10000),
      edges: z
        .array(
          z.object({
            id: z.string().max(120),
            from: z.string().max(120),
            to: z.string().max(120),
            label: z.string().max(120).optional(),
            kind: z.enum(['arrow', 'line', 'design-binding'])
          })
        )
        .max(20000),
      selectedId: z.string().max(120).optional(),
      activeTool: z.string().max(80).optional(),
      partitions: z
        .array(
          z.object({
            id: z.string().max(120),
            label: z.string().max(120),
            bounds: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }),
            nodeIds: z.array(z.string().max(120)).max(10000)
          })
        )
        .max(40)
        .optional()
    })
  }),
  z.object({
    type: z.literal('canvas:create'),
    kind: z.enum([
      'doc',
      'mind',
      'html',
      'source',
      'conclusion',
      'design',
      'template',
      'md',
      'sheet',
      'slide',
      'image',
      'video',
      'audio',
      'file'
    ]),
    x: z.number().optional(),
    y: z.number().optional(),
    path: z.string().min(1).max(2048).optional(),
    templateId: z.string().min(1).max(120).optional(),
    parentId: z.string().min(1).max(120).optional(),
    openWith: z.literal('system').optional()
  }),
  z.object({
    type: z.literal('canvas:setImplicit'),
    nodeId: z.string().min(1).max(120),
    implicit: z.boolean()
  }),
  z.object({
    type: z.literal('canvas:edgeCreated'),
    from: z.string().min(1).max(120),
    to: z.string().min(1).max(120),
    label: z.string().max(120).optional(),
    fromSide: z.enum(['top', 'right', 'bottom', 'left']).optional(),
    toSide: z.enum(['top', 'right', 'bottom', 'left']).optional()
  }),
  z.object({
    type: z.literal('doc:switch'),
    docId: z.string().min(1).max(120)
  }),
  z.object({
    type: z.literal('canvas:confirmDelete'),
    pendingId: z.string().min(1).max(120),
    approve: z.boolean()
  }),
  z.object({
    type: z.literal('media:ackPrivacy'),
    pendingId: z.string().min(1).max(120),
    approve: z.boolean()
  }),
  z.object({
    type: z.literal('file:import'),
    paths: z.array(z.string().min(1).max(2048)).max(50).optional(),
    x: z.number().optional(),
    y: z.number().optional()
  }),
  z.object({
    type: z.literal('models:list'),
    baseUrl: z.string().max(300).optional()
  }),
  z.object({
    type: z.literal('canvas:nodeMoved'),
    nodeId: z.string().min(1).max(120),
    from: z.object({ x: z.number(), y: z.number() }),
    to: z.object({ x: z.number(), y: z.number() }),
    absolute: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional()
  }),
  z.object({
    type: z.literal('canvas:nodeResized'),
    nodeId: z.string().min(1).max(120),
    from: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }),
    to: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }),
    absolute: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional()
  }),
  z.object({ type: z.literal('prefs:change'), key: z.string().max(40), from: z.string().max(80), to: z.string().max(80) }),
  z.object({ type: z.literal('annotate:start'), note: z.string().max(600) }),
  z.object({ type: z.literal('session:switch'), sessionId: z.string().min(1).max(80) }),
  z.object({ type: z.literal('session:trash'), sessionId: z.string().min(1).max(80) }),
  z.object({ type: z.literal('environment:check') }),
  z.object({ type: z.literal('runtime:clean') }),
  z.object({ type: z.literal('preview'), path: z.string().max(300).optional() }),
  z.object({ type: z.literal('evidence') }),
  z.object({ type: z.literal('demo') }),
  z.object({ type: z.literal('design:refresh') }),
  z.object({ type: z.literal('design:open'), doc: z.string().max(60).optional() }),
  z.object({ type: z.literal('design:readFile'), doc: z.string().min(1).max(60) }),
  z.object({ type: z.literal('design:writeFile'), doc: z.string().min(1).max(60), content: z.string().max(200000) }),
  z.object({
    type: z.literal('design:setLanguage'),
    presetId: z.string().max(40).optional(),
    language: z.record(z.unknown()).optional()
  }),
  z.object({
    type: z.literal('canvas:autoLayout'),
    scope: z.enum(['all', 'selected']).optional(),
    strategy: z.enum(['semantic', 'grid', 'radial', 'layered']).optional(),
    apply: z.boolean().optional()
  }),
  z.object({ type: z.literal('canvas:undoLayout') }),
  z.object({ type: z.literal('canvas:animateCopy'), nodeId: z.string().min(1).max(120) }),
  z.object({ type: z.literal('deployPreview'), nodeId: z.string().min(1).max(120) }),
  z.object({ type: z.literal('template:insert'), templateId: z.string().min(1).max(120) }),
  z.object({ type: z.literal('template:import') }),
  z.object({ type: z.literal('template:exportZip'), templateId: z.string().min(1).max(120) }),
  z.object({ type: z.literal('template:exportBinary'), templateId: z.string().min(1).max(120) }),
  z.object({ type: z.literal('exportBundle'), format: z.enum(['mcp', 'context', 'zip', 'evidence']) }),
  z.object({
    type: z.literal('startFromPrompt'),
    goal: z.string().min(1).max(600),
    prompt: z.string().min(1).max(4000),
    intent: z.enum(['regenerate', 'animate', 'deploy']),
    nodeId: z.string().max(120).optional()
  }),
  z.object({ type: z.literal('skill:invoke'), id: z.string().min(1).max(120), input: z.record(z.unknown()) }),
  z.object({ type: z.literal('skill:enable'), id: z.string().min(1).max(120), enabled: z.boolean() }),
  z.object({ type: z.literal('plugin:enable'), id: z.string().min(1).max(120), enabled: z.boolean() }),
  z.object({ type: z.literal('plugin:uninstall'), id: z.string().min(1).max(120) }),
  z.object({ type: z.literal('plugin:install') }),
  z.object({ type: z.literal('plugin:exportDev') }),
  z.object({
    type: z.literal('doc:continuePage'),
    nodeId: z.string().min(1).max(120),
    kind: z.enum(['word', 'ppt', 'excel'])
  }),
  z.object({ type: z.literal('sound:choose'), category: z.enum(['taskDone', 'approval', 'failed']) }),
  z.object({ type: z.literal('sound:play'), category: z.enum(['taskDone', 'approval', 'failed']) }),
  z.object({ type: z.literal('usage:export') }),
  z.object({ type: z.literal('feedback:push'), text: z.string().min(1).max(2000) }),
  z.object({ type: z.literal('cache:probe'), rounds: z.number().int().min(3).max(40).optional() })
])

export const commitUserSchema = z.object({
  blockId: z.string().regex(/^blk_[0-9]{2,3}$/),
  html: z.string().max(20000),
  baseRev: z.number().int().min(0).max(1_000_000).optional()
})

export const beginEditSchema = z.object({
  blockId: z.string().regex(/^blk_[0-9]{2,3}$/)
})

export const messageSchema = z.object({ text: z.string().min(1).max(2000) })

export const boundsSchema = z
  .object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number()
  })
  .nullable()

export const windowControlSchema = z.enum(['minimize', 'maximize', 'close'])

/** 工具 payload 的运行时 schema —— 封闭性来自注册表 + 这里，而不是 TS 联合 */
export const docPayloadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('patch'), mode: z.enum(['append', 'prepend']), html: z.string().max(12000) }),
  z.object({ kind: z.literal('replaceNode'), html: z.string().max(12000) }),
  z.object({
    kind: z.literal('insert'),
    afterBlockId: z.string(),
    newBlockId: z.string().regex(/^blk_[0-9]{2,3}$/),
    html: z.string().max(12000),
    kindHint: z.string().max(32)
  }),
  z.object({ kind: z.literal('delete') })
])

export const browserPayloadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('snapshot') }),
  z.object({ kind: z.literal('navigate'), url: z.string().max(2048), skipIfSameUrl: z.boolean() }),
  z.object({
    kind: z.literal('extract'),
    mode: z.enum(['readability', 'selection', 'element']),
    selector: z.string().max(256).optional(),
    maxChars: z.number().int().min(1).max(20000)
  }),
  z.object({ kind: z.literal('click'), ref: z.string().min(1).max(256) }),
  z.object({ kind: z.literal('type'), ref: z.string().min(1).max(256), text: z.string().max(5000) }),
  z.object({ kind: z.literal('press'), key: z.string().min(1).max(32) }),
  z.object({ kind: z.literal('hover'), ref: z.string().min(1).max(256) }),
  z.object({ kind: z.literal('select'), ref: z.string().min(1).max(256), value: z.string().max(500) }),
  z.object({ kind: z.literal('scroll'), dy: z.number().int().min(-20000).max(20000) }),
  z.object({ kind: z.literal('back') }),
  z.object({
    kind: z.literal('wait'),
    mode: z.enum(['load', 'networkidle', 'selector', 'ms']),
    value: z.string().max(256).optional(),
    ms: z.number().int().min(100).max(15000).optional(),
    timeoutMs: z.number().int().min(500).max(30000).optional()
  })
])

export const exportPayloadSchema = z.object({
  kind: z.literal('docx'),
  includeSources: z.boolean()
})

export const operationSchema = z.object({
  opId: z.string().min(1).max(128),
  taskId: z.string().min(1).max(64),
  stepId: z.string().min(1).max(64),
  rationale: z.string().max(600),
  tool: z.enum(['doc', 'browser', 'export']),
  primitive: z.enum(['observe', 'apply', 'act']),
  target: resourceRefSchema,
  expect: z.object({
    baseRev: z.number().optional(),
    baseHash: z.string().optional(),
    baseEpoch: z.number().optional(),
    mustPreserve: z.array(z.string()).optional()
  }),
  leaseEpoch: z.number().int().min(0),
  payload: z.unknown()
})

export const TOOL_SCHEMAS = {
  doc: docPayloadSchema,
  browser: browserPayloadSchema,
  export: exportPayloadSchema
} as const

export type ToolName = keyof typeof TOOL_SCHEMAS
