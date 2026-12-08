import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Ic } from './Icon'
import { baseName, type ProjectItem } from '../lib/projects'
import { loadPrefs } from '../lib/prefs'

type Props = {
  open: boolean
  /** 传入时为「编辑项目」，否则为「新建项目」 */
  editing?: ProjectItem | null
  onClose: () => void
  onCreate: (name: string, dir: string) => void
}

/**
 * 新建项目：本机 + 项目名称 + 项目目录。
 * 点「创建」后先弹「是否信任此文件夹？」授权，确认后才真正落库。
 */
export default function NewProjectDialog({ open, editing, onClose, onCreate }: Props) {
  const isEdit = !!editing
  const lang = loadPrefs().lang
  const L = (zh: string, en: string) => (lang === 'en' ? en : zh)
  const [name, setName] = useState('')
  const [dir, setDir] = useState('')
  const [step, setStep] = useState<'form' | 'trust'>('form')
  /** P1-6：授权状态以主进程为准，不从 localStorage 猜 */
  const [auth, setAuth] = useState<'loading' | 'granted' | 'revoked' | 'none' | 'archived' | 'trashed'>('loading')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const nameRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setName(editing?.name ?? '')
    setDir(editing?.dir ?? '')
    setStep('form')
    setAuth('loading')
    setBusy(false)
    setError('')
    const t = window.setTimeout(() => nameRef.current?.focus(), 40)
    return () => window.clearTimeout(t)
  }, [open, editing?.id])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      if (step === 'trust') setStep('form')
      else onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, step, onClose])

  // 进入信任步骤时查一次主进程真实状态（已授权 / 已撤销 / 未授权）
  useEffect(() => {
    if (!open || step !== 'trust') return
    let alive = true
    setAuth('loading')
    void window.relay
      .projectStatus({ root: dir.trim() })
      .then((res) => {
        if (!alive) return
        if (!res.ok) return setAuth('none')
        const v = res.view
        setAuth(
          v.lifecycle === 'archived'
            ? 'archived'
            : v.lifecycle === 'trashed'
              ? 'trashed'
              : v.status === 'revoked'
                ? 'revoked'
                : v.status === 'granted'
                  ? 'granted'
                  : 'none'
        )
      })
      .catch(() => {
        if (alive) setAuth('none')
      })
    return () => {
      alive = false
    }
  }, [open, step, dir])

  if (!open) return null

  const pick = async (): Promise<void> => {
    const picked = await window.relay.chooseFolder()
    if (!picked) return
    setDir(picked)
    setError('')
    setName((prev) => prev.trim() || baseName(picked))
  }

  /** 真正的主进程授权：IPC 成功后才让上层把项目落库 */
  const confirmTrust = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const res = await window.relay.projectGrant({
        projectId: isEdit && editing && editing.dir.trim() === dir.trim() ? editing.id : undefined,
        root: dir.trim(),
        name: name.trim()
      })
      if (!res.ok) {
        setError(res.detail)
        setAuth(res.code === 'AUTH_REVOKED' ? 'revoked' : 'none')
        return
      }
      onCreate(name.trim(), dir.trim())
    } catch (err) {
      setError((err as Error).message || L('授权失败', 'Authorization failed'))
    } finally {
      setBusy(false)
    }
  }

  const authText =
    auth === 'loading'
      ? L('正在查询主进程授权状态…', 'Checking main-process authorization…')
      : auth === 'granted'
        ? L('主进程授权状态：已授权', 'Main process: trusted')
        : auth === 'revoked'
          ? L('主进程授权状态：已撤销（确认后重新授权）', 'Main process: revoked (confirm to grant again)')
          : auth === 'archived'
            ? L('主进程授权状态：已归档（请先恢复项目）', 'Main process: archived (restore first)')
            : auth === 'trashed'
              ? L('主进程授权状态：在回收站（请先恢复项目）', 'Main process: in trash (restore first)')
              : L('主进程授权状态：未授权', 'Main process: not trusted')

  const ready = name.trim().length > 0 && dir.trim().length > 0

  const submitForm = (): void => {
    if (!ready) return
    // 编辑时目录没变就不必再次授权
    if (isEdit && editing && dir.trim() === editing.dir.trim()) onCreate(name.trim(), dir.trim())
    else setStep('trust')
  }

  return createPortal(
    <div className="dialog-layer" role="presentation">
      <div className="dialog-mask" onClick={onClose} />
      <div className="np-box" role="dialog" aria-modal="true" aria-labelledby="np-title">
        {step === 'form' ? (
          <>
            <header className="np-head">
              <Ic name={isEdit ? 'pencil' : 'box-plus'} />
              <h3 id="np-title">{isEdit ? L('编辑项目', 'Edit project') : L('新建项目', 'New project')}</h3>
            </header>

            <div className="np-field">
              <label>{L('项目所在主机', 'Host')}</label>
              <div className="np-host">
                <Ic name="monitor" />
                <span>{L('本机', 'This computer')}</span>
              </div>
            </div>

            <div className="np-field">
              <label htmlFor="np-name">{L('项目名称', 'Project name')}</label>
              <input
                id="np-name"
                ref={nameRef}
                className="np-input"
                value={name}
                placeholder={L('输入项目名称', 'Enter a project name')}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && ready) submitForm()
                }}
              />
            </div>

            <div className="np-field">
              <label>{L('项目目录', 'Project folder')}</label>
              <button type="button" className={`np-dir${dir ? ' has' : ''}`} onClick={() => void pick()} title={dir || undefined}>
                <Ic name="folder" />
                <span>{dir || L('点击添加可读写的项目文件夹', 'Add a folder Relay can read and write')}</span>
                <em>{dir ? L('更换', 'Change') : L('添加', 'Add')}</em>
              </button>
            </div>

            <p className="np-note">{L('创建后，Relay 仅能访问你信任的文件夹。', 'After creating, Relay only accesses folders you trust.')}</p>

            <div className="np-actions">
              <button type="button" className="dialog-btn" onClick={onClose}>
                {L('取消', 'Cancel')}
              </button>
              <button type="button" className="dialog-btn primary" disabled={!ready} onClick={submitForm}>
                {isEdit ? L('保存', 'Save') : L('创建', 'Create')}
              </button>
            </div>
          </>
        ) : (
          <>
            <header className="np-head">
              <Ic name="shield-alert" />
              <h3 id="np-title">{L('是否信任此文件夹？', 'Trust this folder?')}</h3>
            </header>

            <div className="np-trust">
              <div className="np-trust-head">
                <Ic name="shield-alert" />
                <div>
                  <h4>{L(`信任「${name.trim()}」的文件夹`, `Trust the folder for "${name.trim()}"`)}</h4>
                  <p>
                    {L(
                      '信任后，Relay 才能在该文件夹中读取、修改和创建文件。你随时可以在项目中移除。',
                      'Relay can read, modify and create files in this folder only after you trust it. You can remove it anytime.'
                    )}
                  </p>
                </div>
              </div>
              <div className="np-trust-path">{dir}</div>
              <p className="np-note" data-auth={auth} role="status">
                {authText}
              </p>
              {error && (
                <p className="np-note" data-auth="error" role="alert">
                  {error}
                </p>
              )}
            </div>

            <div className="np-actions">
              <button type="button" className="dialog-btn" disabled={busy} onClick={() => setStep('form')}>
                {L('取消', 'Cancel')}
              </button>
              <button type="button" className="dialog-btn primary" disabled={busy} onClick={() => void confirmTrust()}>
                {busy ? L('正在授权…', 'Authorizing…') : isEdit ? L('信任并保存', 'Trust and save') : L('信任并创建', 'Trust and create')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body
  )
}
