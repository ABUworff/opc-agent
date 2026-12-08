/**
 * 前端接入示例：在 Relay 的 React 画布里嵌入 ONLYOFFICE 在线编辑器。
 *
 * 流程：
 * 1. 调 WOPI 网关创建文件（四类能力生成 / 上传）
 * 2. 拿到 action URL，构造 ONLYOFFICE 的 `docservice/editor` 加载地址
 * 3. iframe 打开；用户编辑；ONLYOFFICE 通过 callbackUrl 回调网关保存
 */
import { useEffect, useRef, useState } from 'react'

const DOCS_SERVER = 'http://localhost:9980'
const WOPI_GATEWAY = 'http://localhost:8080'

type DocKind = 'docx' | 'xlsx' | 'pptx'

interface OfficeEditorProps {
  fileId: string
  fileName: string
  kind: DocKind
  onClose?: () => void
}

export function OfficeEditor({ fileId, fileName, kind, onClose }: OfficeEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    // 1. 向网关确认文件元数据（CheckFileInfo 由 ONLYOFFICE 间接调用；这里仅探活）
    fetch(`${WOPI_GATEWAY}/health`)
      .then((r) => r.json())
      .catch((e) => setError(`网关不可用：${e.message}`))

    // 2. 构造 ONLYOFFICE 编辑器配置。
    //    生产环境建议用官方 docs-api.js 的 DocsAPI.DocEditor（会自动处理 iframe 与 postMessage）。
    const editorConfig = {
      document: {
        fileType: kind,
        key: `${fileId}-v1`, // 文件版本 key，内容变化时要变
        title: fileName,
        url: `${WOPI_GATEWAY}/wopi/files/${fileId}/contents?access_token=local`,
        permissions: {
          edit: true,
          download: true,
          print: true,
        },
      },
      editorConfig: {
        callbackUrl: `${WOPI_GATEWAY}/wopi/files/${fileId}`,
        mode: 'edit',
        user: { id: 'local-user', name: '本地用户' },
        customization: {
          autosave: true,
          macros: false,
        },
      },
      // WOPI 模式下用 wopiUrl 让 ONLYOFFICE 走 WOPI 协议读取 CheckFileInfo/GetFile
      wopiUrl: `${WOPI_GATEWAY}/wopi/files/${fileId}?access_token=local`,
      type: 'embedded',
    }

    // 3. 加载官方 docs-api.js 并挂载编辑器
    const scriptId = 'onlyoffice-api'
    const mount = () => {
      const w = window as any
      if (!w.DocsAPI) {
        setError('docs-api.js 加载失败')
        return
      }
      if (hostRef.current) {
        hostRef.current.innerHTML = ''
        new w.DocsAPI.DocEditor('office-editor', editorConfig)
      }
    }
    let script = document.getElementById(scriptId) as HTMLScriptElement | null
    if (!script) {
      script = document.createElement('script')
      script.id = scriptId
      script.src = `${DOCS_SERVER}/web-apps/apps/api/documents/api.js`
      script.onload = mount
      document.head.appendChild(script)
    } else {
      mount()
    }
    return () => {
      // 卸载编辑器释放资源
      const w = window as any
      if (w.DocsAPI?.editor) w.DocsAPI.editor.destroyEditor?.()
    }
  }, [fileId, fileName, kind])

  if (error) return <div className="office-error">编辑器加载失败：{error}</div>

  return (
    <div className="office-editor-wrap">
      <div className="office-editor-header">
        <span>{fileName}</span>
        {onClose && <button onClick={onClose}>关闭</button>}
      </div>
      <div ref={hostRef} id="office-editor" style={{ width: '100%', height: '75vh' }} />
    </div>
  )
}

/**
 * 四类能力调用示例（配合网关的 capability_* 接口）：
 *
 * // 能力1 读取提取：把文档内容给 Agent 理解
 * const text = await fetch(`${GW}/api/extract/${fileId}`).then(r => r.text())
 *
 * // 能力2 生成：让网关生成 docx/xlsx 并直接打开编辑
 * await fetch(`${GW}/api/generate/docx`, {
 *   method: 'POST',
 *   body: JSON.stringify({ id: 'report', name: '报告.docx', title: '季度报告', paragraphs: [...] })
 * })
 *
 * // 能力3 模板填充
 * await fetch(`${GW}/api/fill/${fileId}`, {
 *   method: 'POST', body: JSON.stringify({ party: '腾讯科技', date: '2026-11-28' })
 * })
 *
 * // 能力4 表格公式
 * await fetch(`${GW}/api/formula/${fileId}`, {
 *   method: 'POST', body: JSON.stringify({ cell: 'C10', formula: 'SUM(C1:C9)' })
 * })
 *
 * 注意：上述 /api/* 是可选的便捷路由；如需直接在 Rust 后端进程内调用，
 * 可 `use relay_office::Gateway` 然后调 capability_extract / generate_docx 等方法，零 HTTP 开销。
 */
