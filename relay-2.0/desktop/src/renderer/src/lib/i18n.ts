import type { Lang } from './prefs'

/** 全应用界面文案：只有「界面」跟随语言，用户内容 / 模型产出不改写 */
export function T(lang: Lang, zh: string, en: string): string {
  return lang === 'en' ? en : zh
}

export function makeT(lang: Lang): (zh: string, en: string) => string {
  return (zh: string, en: string) => T(lang, zh, en)
}
