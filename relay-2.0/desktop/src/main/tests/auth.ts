import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestResult } from './types'
import type { ProjectAuthCode } from '../../shared/ipc'
import { ProjectGrants } from '../workspace/grants'
import { ProjectWorkspace, snapshotDisk } from '../workspace/project'
import { FileTools } from '../workspace/files'
import { CodingTools } from '../workspace/coding'
import { bashDenyReason } from '../workspace/bash'
import { BoundaryError, resolveWithin } from '../workspace/boundary'

/**
 * P1-6：项目目录真实授权的确定性回归。
 * 全部在 os.tmpdir 下的两个隔离目录里跑，不碰用户目录；不依赖 Electron 窗口、对话框或真实 IPC。
 * 断言对齐主进程真实实现：ProjectGrants（持久化授权表）+ ProjectWorkspace（root/代际/在途写）+ FileTools（工具侧拒绝）。
 */

type AnyResult = { ok: boolean; code?: ProjectAuthCode; detail?: string }
const failCode = (value: AnyResult): ProjectAuthCode | null => (value.ok ? null : (value.code ?? null))
const writeAttempts = [
  '../outside/evil.txt',
  'sub/../../outside/evil.txt',
  '%2e%2e/outside/evil.txt',
  '..%5c..%5coutside%5cevil.txt',
  '\\\\server\\share\\evil.txt',
  '//server/share/evil.txt',
  'C:\\Windows\\evil.txt',
  'D:\\relay-evil.txt'
]

export async function runAuthTests(): Promise<TestResult[]> {
  const results: TestResult[] = []
  const add = (name: string, pass: boolean, detail: string): void => {
    results.push({ name, pass, detail })
  }
  const base = join(tmpdir(), 'relay-auth-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8))
  const dirA = join(base, '项目 A 有 空格')
  const dirB = join(base, 'project-b')
  const outside = join(base, 'outside')
  const runtime = join(base, 'runtime')
  const stateDir = join(base, 'state')
  try {
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'outside', 'utf8')

    // ---------- 1. 未授权：读写都拒，且不泄露路径 ----------
    const ghostState = join(base, 'ghost-state')
    mkdirSync(ghostState, { recursive: true })
    writeFileSync(
      join(ghostState, 'grants.json'),
      JSON.stringify({ version: 1, seq: 3, activeProjectId: 'p_missing', projects: [] }),
      'utf8'
    )
    const ghost = new ProjectWorkspace(new ProjectGrants(ghostState))
    const ghostRead = ghost.readText('x.txt')
    add('auth/未授权：读取被拒且错误码 AUTH_REQUIRED', failCode(ghostRead) === 'AUTH_REQUIRED', 'code=' + String(failCode(ghostRead)))
    const ghostWrite = ghost.writeFile('x.txt', 'x')
    add(
      'auth/未授权：写入被拒且没有落盘',
      failCode(ghostWrite) === 'AUTH_REQUIRED' && !existsSync(join(dirA, 'x.txt')),
      'code=' + String(failCode(ghostWrite))
    )
    const ghostDeny = ghost.deny()
    add(
      'auth/未授权：deny() 返回拒绝文案且不含绝对路径',
      typeof ghostDeny === 'string' && !ghostDeny.includes(base) && !ghostDeny.includes(dirA),
      String(ghostDeny)
    )
    const ghostFiles = new FileTools(() => dirA, undefined, { deny: () => ghost.deny(), runtimeRoot: () => runtime })
    const ghostToolWrite = ghostFiles.write('pwn.txt', 'x')
    add(
      'auth/未授权：FileTools 写入同样被拒',
      ghostToolWrite.ok === false && !existsSync(join(dirA, 'pwn.txt')),
      String(ghostToolWrite.detail)
    )

    // ---------- 2. 授权：目录内读写通过，目录外拒绝 ----------
    const grants = new ProjectGrants(stateDir)
    const ws = new ProjectWorkspace(grants)
    const granted = ws.grant({ root: dirA, name: '项目 A' })
    const projectIdA = granted.ok && granted.view.projectId ? granted.view.projectId : ''
    add('auth/授权：主进程授权成功并成为当前项目', granted.ok === true && projectIdA !== '', granted.ok ? 'projectId=' + projectIdA : granted.detail)
    const insideWrite = ws.writeFile('文档/说明 中文.txt', 'hello relay')
    add(
      'auth/授权：中文+空格子目录写入通过',
      insideWrite.ok === true && existsSync(join(dirA, '文档', '说明 中文.txt')),
      insideWrite.ok ? 'relative=' + insideWrite.relative : insideWrite.detail
    )
    const insideRead = ws.readText('文档/说明 中文.txt')
    add(
      'auth/授权：读回内容一致',
      insideRead.ok === true && insideRead.content === 'hello relay',
      insideRead.ok ? 'size=' + insideRead.size : insideRead.detail
    )
    const listDir = ws.listDir('文档')
    add(
      'auth/授权：目录列表可读',
      listDir.ok === true && listDir.entries.some((e) => e.name === '说明 中文.txt'),
      listDir.ok ? 'entries=' + listDir.entries.length : listDir.detail
    )

    // ---------- 3. 路径攻击：traversal / 编码 / UNC / 跨盘符 ----------
    for (const attack of writeAttempts) {
      const res = ws.writeFile(attack, 'pwn')
      add(
        'auth/路径攻击被拒：' + attack,
        res.ok === false,
        res.ok ? '意外写入成功 relative=' + res.relative : String(res.code) + ' / ' + res.detail
      )
    }
    add(
      'auth/路径攻击：目录外没有产生文件',
      !existsSync(join(outside, 'evil.txt')) && !existsSync(join(base, 'outside', 'evil.txt')) && !existsSync(join(base, 'evil.txt')),
      'outside=' + join(outside, 'evil.txt')
    )
    const outsideRead = ws.readText('../outside/secret.txt')
    add('auth/路径攻击：读取目录外文件被拒', failCode(outsideRead) !== null, 'code=' + String(failCode(outsideRead)))
    const rawFiles = new FileTools(() => dirA)
    const absWrite = rawFiles.write(join(outside, 'abs-evil.txt'), 'x')
    add(
      'auth/路径攻击：FileTools 拒绝绝对路径写入',
      absWrite.ok === false && !existsSync(join(outside, 'abs-evil.txt')),
      String(absWrite.detail)
    )
    const rawRead = rawFiles.read('../outside/secret.txt')
    add('auth/路径攻击：FileTools 拒绝 traversal 读取', rawRead.ok === false, String(rawRead.detail))

    // 应用自身产物固定落运行时沙箱，不写进用户项目目录
    const toolFiles = new FileTools(() => ws.toolRoot(dirA), undefined, { deny: () => ws.deny(), runtimeRoot: () => runtime })
    const toolWrite = toolFiles.write('tool-write.txt', 'via tool')
    add(
      'auth/工具绑定：授权后 FileTools 写入项目 root',
      toolWrite.ok === true && existsSync(join(dirA, 'tool-write.txt')),
      String(toolWrite.path ?? toolWrite.detail)
    )
    const runtimeWrite = toolFiles.writeRuntimeBinary('assets/shot.png', Buffer.from('png'))
    add(
      'auth/产物隔离：运行时二进制落沙箱而非项目目录',
      runtimeWrite.ok === true && existsSync(join(runtime, 'assets', 'shot.png')) && !existsSync(join(dirA, 'assets', 'shot.png')),
      String(runtimeWrite.path ?? runtimeWrite.detail)
    )

    // ---------- 4. 撤销：立即失效（含在途写） ----------
    const revoked = ws.revoke(projectIdA)
    add(
      'auth/撤销：授权状态变为 revoked',
      revoked.ok === true && revoked.view.status === 'revoked',
      revoked.ok ? 'status=' + revoked.view.status : revoked.detail
    )
    const afterRevokeWrite = ws.writeFile('after-revoke.txt', 'x')
    add('auth/撤销后：写入立即被拒', failCode(afterRevokeWrite) === 'AUTH_REVOKED', 'code=' + String(failCode(afterRevokeWrite)))
    const afterRevokeRead = ws.readText('文档/说明 中文.txt')
    add('auth/撤销后：读取立即被拒', failCode(afterRevokeRead) === 'AUTH_REVOKED', 'code=' + String(failCode(afterRevokeRead)))
    add(
      'auth/撤销后：磁盘文件仍在（撤销不改磁盘）',
      existsSync(join(dirA, '文档', '说明 中文.txt')),
      join(dirA, '文档', '说明 中文.txt')
    )

    const regranted = ws.grant({ root: dirA, name: '项目 A' })
    add('auth/重新授权：恢复 granted', regranted.ok === true && regranted.view.status === 'granted', regranted.ok ? 'status=' + regranted.view.status : regranted.detail)
    const inflight = ws.beginWrite('in-flight.txt')
    add('auth/在途写：解析阶段登记令牌成功', inflight.ok === true, inflight.ok ? 'token=' + inflight.token.id : inflight.detail)
    // 绕过 ProjectWorkspace 的运行时清理，模拟「撤销发生在写入提交之前」的最坏情况
    grants.revoke({ projectId: projectIdA })
    const inflightCommit = inflight.ok ? ws.commitWrite(inflight.token, 'x') : { ok: false as const, code: 'AUTH_STALE' as ProjectAuthCode, detail: 'no token' }
    const inflightDetail = inflightCommit.ok ? 'unexpected ok ' + inflightCommit.abs : String(inflightCommit.code) + ' / ' + inflightCommit.detail
    add(
      'auth/在途写：撤销后才提交被拒且文件未创建',
      inflightCommit.ok === false && !existsSync(join(dirA, 'in-flight.txt')),
      inflightDetail
    )
    add(
      'auth/撤销后：错误文案不泄露别的项目路径',
      (() => { const d = ws.deny(); return typeof d === 'string' && !d.includes(dirA) && !d.includes(dirB) })(),
      String(ws.deny())
    )

    // ---------- 5. 切换 A -> B：不得串用旧 root / 产物 ----------
    ws.grant({ root: dirA, name: '项目 A' })
    const tokenUnderA = ws.beginWrite('a-only.txt')
    const switched = ws.grant({ root: dirB, name: '项目 B' })
    const projectIdB = switched.ok && switched.view.projectId ? switched.view.projectId : ''
    add(
      'auth/切换：当前项目变为 B',
      switched.ok === true && projectIdB !== '' && projectIdB !== projectIdA,
      switched.ok ? 'from=' + projectIdA + ' to=' + projectIdB : switched.detail
    )
    const bWrite = ws.writeFile('b-only.txt', 'b')
    add(
      'auth/切换：B 的写入落在 B，不落 A',
      bWrite.ok === true && existsSync(join(dirB, 'b-only.txt')) && !existsSync(join(dirA, 'b-only.txt')),
      bWrite.ok ? bWrite.abs : bWrite.detail
    )
    const crossRead = ws.readText('文档/说明 中文.txt')
    add(
      'auth/切换：B 读不到 A 的文件',
      failCode(crossRead) === 'NOT_FOUND',
      'code=' + String(failCode(crossRead))
    )
    const artifacts = ws.artifacts()
    add(
      'auth/切换：产物列表不串用（只剩 B 的文件）',
      artifacts.projectId === projectIdB && artifacts.files.length > 0 && artifacts.files.every((f) => !f.includes('说明') && !f.includes('a-only')),
      'projectId=' + String(artifacts.projectId) + ' files=' + artifacts.files.join(',')
    )
    const staleCommit = tokenUnderA.ok ? ws.commitWrite(tokenUnderA.token, 'x') : { ok: false as const, code: 'AUTH_STALE' as ProjectAuthCode, detail: 'no token' }
    const staleDetail = staleCommit.ok ? 'unexpected ok ' + staleCommit.abs : String(staleCommit.code) + ' / ' + staleCommit.detail
    add(
      'auth/切换：A 的在途写在 B 下被拒',
      staleCommit.ok === false && !existsSync(join(dirA, 'a-only.txt')) && !existsSync(join(dirB, 'a-only.txt')),
      staleDetail
    )

    // ---------- 6. junction / 软链逃逸 ----------
    const backToA = ws.switchTo({ projectId: projectIdA })
    add('auth/切换：切回 A 成功', backToA.ok === true, backToA.ok ? 'root=' + String(backToA.view.root) : backToA.detail)
    let junctionMade = false
    try {
      symlinkSync(outside, join(dirA, 'jump'), 'junction')
      junctionMade = true
    } catch (error) {
      add('auth/软链：junction 逃逸被拒', true, '环境不允许创建 junction，跳过：' + (error as Error).message)
    }
    if (junctionMade) {
      const junctionWrite = ws.writeFile('jump/evil.txt', 'pwn')
      add(
        'auth/软链：junction 逃逸被拒',
        junctionWrite.ok === false && !existsSync(join(outside, 'evil.txt')),
        junctionWrite.ok ? '意外写入 ' + junctionWrite.abs : String(junctionWrite.code) + ' / ' + junctionWrite.detail
      )
      let direct = ''
      try {
        resolveWithin(dirA, 'jump/evil.txt')
      } catch (error) {
        direct = error instanceof BoundaryError ? error.message : String(error)
      }
      add('auth/软链：boundary 直接拒绝 junction 路径', direct !== '', direct || 'resolveWithin 没有拒绝')
      const outsideTarget = join(outside, 'target.txt')
      writeFileSync(outsideTarget, 'outside-content', 'utf8')
      const coding = new CodingTools(() => dirA)
      const escapedPatch = coding.patch('jump/target.txt', [{ find: 'outside-content', replace: 'pwn' }])
      add(
        'auth/软链：coding.patch 拒绝 junction 逃逸',
        escapedPatch.ok === false && readFileSync(outsideTarget, 'utf8') === 'outside-content',
        String(escapedPatch.detail)
      )
    }

    // ---------- 6b. bash 命令参数不能绕过项目 root ----------
    add(
      'auth/bash：拒绝上级目录参数',
      bashDenyReason('type ..\\secret.txt') !== null,
      String(bashDenyReason('type ..\\secret.txt'))
    )
    add(
      'auth/bash：拒绝绝对路径参数',
      bashDenyReason('type C:\\Windows\\win.ini') !== null,
      String(bashDenyReason('type C:\\Windows\\win.ini'))
    )
    add(
      'auth/bash：正常只读命令不被误拒',
      bashDenyReason('git status') === null && bashDenyReason('dir') === null,
      'git status / dir'
    )

    // ---------- 7. 归档 -> 回收站 -> 恢复 -> 删除：磁盘原文件始终存在 ----------
    const snapBefore = snapshotDisk(dirA)
    const archived = ws.lifecycle('archive', projectIdA)
    add(
      'auth/归档：只改应用状态，磁盘指纹不变',
      archived.ok === true && archived.diskUntouched === true && archived.before === archived.after,
      archived.ok ? 'before=' + archived.before + ' after=' + archived.after : archived.detail
    )
    add(
      'auth/归档：磁盘原文件仍在',
      existsSync(join(dirA, '文档', '说明 中文.txt')) && readFileSync(join(dirA, '文档', '说明 中文.txt'), 'utf8') === 'hello relay',
      join(dirA, '文档', '说明 中文.txt')
    )
    const switchArchived = ws.switchTo({ projectId: projectIdA })
    add(
      'auth/归档：已归档项目不能切换/读写',
      failCode(switchArchived) === 'AUTH_LIFECYCLE' || failCode(switchArchived) === 'AUTH_REVOKED',
      'code=' + String(failCode(switchArchived)) + ' lifecycle=' + String(archived.ok ? archived.view.lifecycle : '?')
    )
    const trashed = ws.lifecycle('trash', projectIdA)
    add(
      'auth/回收站：只改应用状态，磁盘指纹不变',
      trashed.ok === true && trashed.diskUntouched === true && trashed.view.lifecycle === 'trashed',
      trashed.ok ? 'lifecycle=' + String(trashed.view.lifecycle) : trashed.detail
    )
    const restored = ws.lifecycle('restore', projectIdA)
    add(
      'auth/恢复：应用状态回到 active',
      restored.ok === true && restored.diskUntouched === true && restored.view.lifecycle === 'active',
      restored.ok ? 'lifecycle=' + String(restored.view.lifecycle) : restored.detail
    )
    add(
      'auth/恢复：恢复不自动重新授权（工具仍需切换）',
      (() => { const r = ws.readText('文档/说明 中文.txt'); return failCode(r) !== null })() ,
      '当前绑定=' + String(ws.projectId())
    )
    const purgeDirBefore = snapshotDisk(dirA)
    const purged = ws.lifecycle('purge', projectIdA)
    const afterPurge = snapshotDisk(dirA)
    add(
      'auth/删除：只删应用内记录，磁盘指纹不变',
      purged.ok === true && purgeDirBefore.digest === afterPurge.digest && existsSync(join(dirA, '文档', '说明 中文.txt')),
      purged.ok ? 'before=' + purgeDirBefore.digest.slice(0, 12) + ' after=' + afterPurge.digest.slice(0, 12) : purged.detail
    )
    const listAfterPurge = ws.list()
    add(
      'auth/删除：授权表里不再有 A，但磁盘文件还在',
      listAfterPurge.ok === true && listAfterPurge.projects.every((p) => p.projectId !== projectIdA) && existsSync(join(dirA, '文档', '说明 中文.txt')),
      listAfterPurge.ok ? 'projects=' + listAfterPurge.projects.map((p) => p.projectId).join(',') : listAfterPurge.detail
    )
  } catch (error) {
    add('auth/异常：测试自身抛错', false, (error as Error).message)
  } finally {
    try {
      rmSync(base, { recursive: true, force: true })
    } catch {
      // 临时目录清理失败不影响断言
    }
  }
  return results
}
