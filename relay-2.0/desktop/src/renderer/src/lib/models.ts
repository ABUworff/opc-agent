/**
 * 模型清单已上移到 shared，主进程 `models:list` 与渲染层共用同一份厂商 / 兜底数据。
 * 保留本文件作为渲染层的历史入口，避免改动所有 import。
 */
export * from '../../../shared/models'
