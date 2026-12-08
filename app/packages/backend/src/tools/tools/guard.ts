/**
 * 基础工具共用路径守卫（工具清单 §1 安全红线）
 * 双重校验：词法 resolve（assertInside）+ 真实 realpath（防符号链接逃逸）。
 * 所有文件类工具必须先过本守卫，禁止裸 fs 暴露给模型。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertInside } from '@opc-agent/shared';
import { getDb } from '../../data/db.js';

/** 允许的读写根：应用 dataRoot（ tenants/ 与 traces/ 都在其下） */
export function allowedRoot(): string {
  return getDb().dataRoot;
}

/**
 * 校验目标路径在允许根目录内；返回词法解析后的绝对路径。
 * 文件不存在时（写类 create）无法 realpath，只做词法校验 + 父目录 realpath 校验。
 */
export async function guardPath(target: string, root = allowedRoot(), allowRoot = false): Promise<string> {
  const resolved = assertInside(root, target); // 词法防 ../
  await fs.mkdir(root, { recursive: true });
  const rel = path.relative(path.resolve(root), resolved);
  if (rel === '' && !allowRoot) throw new Error('E_PATH_OUT_OF_SCOPE: 文件目标不能是根目录');

  // 对已存在的最深祖先做 realpath，防符号链接把路径带出根目录
  let probe = resolved;
  while (!await exists(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (await exists(probe)) {
    const realProbe = await fs.realpath(probe);
    const realRoot = await fs.realpath(path.resolve(root));
    const tail = path.relative(probe, resolved);
    const realTarget = path.resolve(realProbe, tail);
    assertInside(realRoot, realTarget); // 真实路径二次校验
    // probe 是最近的已存在祖先；返回真实路径，避免后续 fs 调用再次经过被替换的链接。
    return realTarget;
  }
  return resolved;
}

async function exists(p: string): Promise<boolean> {
  try { await fs.access(p); return true; } catch { return false; }
}

/** 文件大小上限（read 用）：默认 5MB */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
