import { useEffect, useRef, useState } from 'react'
import type { OfficeFile } from './api'

type DocsEditor = { destroyEditor?: () => void }
type DocsApi = { DocEditor: new (id: string, config: Record<string, unknown>) => DocsEditor }

declare global {
  interface Window {
    DocsAPI?: DocsApi
  }
}

const DOCS_SERVER = (import.meta.env.VITE_ONLYOFFICE_URL ?? 'http://localhost:9980').replace(/\/+$/, '')
const WOPI_BASE = (import.meta.env.VITE_WOPI_BASE ?? 'http://localhost:8080').replace(/\/+$/, '')
const SCRIPT_ID = 'relay-onlyoffice-api'
const HOST_ID = 'relay-onlyoffice-host'

type Phase = 'checking' | 'ready' | 'missing' | 'failed'

function extensionOf(name: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(name)
  return match ? match[1].toLowerCase() : 'docx'
}

/** 用 no-cors 探活：不读响应体，只判断 Document Server 是否可达。 */
async function docsServerReachable(): Promise<boolean> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), 3000)
  try {
    await fetch(`${DOCS_SERVER}/healthcheck`, {
      mode: 'no-cors',
      signal: controller.signal,
      cache: 'no-store'
    })
    return true
  } catch {
    return false
  } finally {
    window.clearTimeout(timer)
  }
}

function loadDocsApi(): Promise<void> {
  if (window.DocsAPI) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('docs-api.js 加载超时')), 8000)
    const done = () => {
      window.clearTimeout(timer)
      resolve()
    }
    const fail = (message: string) => {
      window.clearTimeout(timer)
      reject(new Error(message))
    }
    const existing = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null
    if (existing) {
      existing.addEventListener('load', done, { once: true })
      existing.addEventListener('error', () => fail('docs-api.js 已存在但加载失败'), { once: true })
      return
    }
    const script = document.createElement('script')
    script.id = SCRIPT_ID
    script.src = `${DOCS_SERVER}/web-apps/apps/api/documents/api.js`
    script.async = true
    script.onload = done
    script.onerror = () => fail('docs-api.js 加载失败')
    document.head.appendChild(script)
  })
}

/**
 * 只读预览：
 * - 探到 Document Server → 加载官方 docs-api.js，以 mode='view' 挂载 ONLYOFFICE；
 * - 探不到 → 显示「需部署 ONLYOFFICE」占位，不报错、不白屏。
 */
export function OfficePreview({ file }: { file: OfficeFile }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<DocsEditor | null>(null)
  const [phase, setPhase] = useState<Phase>('checking')
  const [detail, setDetail] = useState('')

  useEffect(() => {
    let cancelled = false
    setPhase('checking')
    setDetail('')
    const boot = async () => {
      const reachable = await docsServerReachable()
      if (cancelled) return
      if (!reachable) {
        setPhase('missing')
        return
      }
      try {
        await loadDocsApi()
        if (cancelled) return
        const host = hostRef.current
        if (!host || !window.DocsAPI) {
          setPhase('failed')
          setDetail('docs-api.js 未暴露 DocsAPI')
          return
        }
        host.innerHTML = ''
        const config: Record<string, unknown> = {
          document: {
            fileType: extensionOf(file.name),
            key: `${file.id}-${file.version}`,
            title: file.name,
            url: `${WOPI_BASE}/wopi/files/${encodeURIComponent(file.id)}/contents?access_token=local`,
            permissions: { edit: false, download: true, print: true }
          },
          documentType: file.kind,
          editorConfig: {
            mode: 'view',
            lang: 'zh',
            user: { id: 'relay-web', name: '只读预览' },
            customization: { autosave: false, forcesave: false }
          },
          type: 'embedded',
          width: '100%',
          height: '100%'
        }
        editorRef.current = new window.DocsAPI.DocEditor(HOST_ID, config)
        setPhase('ready')
      } catch (err) {
        if (!cancelled) {
          setPhase('failed')
          setDetail(err instanceof Error ? err.message : String(err))
        }
      }
    }
    void boot()
    return () => {
      cancelled = true
      try {
        editorRef.current?.destroyEditor?.()
      } catch {
        // 卸载期的编辑器异常不影响页面。
      }
      editorRef.current = null
    }
  }, [file.id, file.name, file.version, file.kind])

  return (
    <div className="office-preview">
      <div className="office-preview-bar">
        <span>
          只读预览 · {file.name} · {file.version}
        </span>
        <span className="muted">{file.locked ? '已被锁定' : '未锁定'}</span>
      </div>
      <div className="office-preview-body">
        <div ref={hostRef} id={HOST_ID} className="office-frame" />
        {phase === 'checking' ? <p className="office-overlay-text">正在探测 ONLYOFFICE（{DOCS_SERVER}）…</p> : null}
        {phase === 'missing' ? (
          <div className="office-missing" role="status">
            <strong>需部署 ONLYOFFICE</strong>
            <p>未检测到 {DOCS_SERVER} 的 Document Server，预览区改为占位展示。</p>
            <p className="muted">部署方式见 crates/office/deploy/docker-compose.yml；也可用 VITE_ONLYOFFICE_URL 指向真实服务。</p>
          </div>
        ) : null}
        {phase === 'failed' ? (
          <div className="office-missing" role="status">
            <strong>需部署 ONLYOFFICE</strong>
            <p>编辑器加载失败：{detail}</p>
            <p className="muted">请检查 ONLYOFFICE Document Server 与 WOPI 网关（{WOPI_BASE}）是否可访问。</p>
          </div>
        ) : null}
      </div>
    </div>
  )
}
