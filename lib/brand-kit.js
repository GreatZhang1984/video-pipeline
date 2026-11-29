/**
 * Brand Kit（v2.21，借鉴 OpenMotion Motion.md 的 Brand Kit 小节）：
 * 系列根（或集目录）放一份 brand-kit.md，人可维护的 key: value 行格式；
 * film 渲染时自动注入——卡片 accent 三色、画面底色、字体、结尾 CTA、出品方。
 * 未配置的键全部回退默认值（不强制完整填写）。
 *
 * 格式示例（## 小节任意，解析只认 `- key: value` 行）：
 *   ## 配色
 *   - accent-blue: "#0ea5e9"
 *   - accent-blue-light: "#7dd3fc"
 *   - accent-blue-dark: "#0369a1"
 *   ## 字体
 *   - family: "HarmonyOS Sans SC"
 *   ## 结尾 CTA
 *   - cta-text: "关注安全学院，每周三更新"
 *   ## 出品方
 *   - org: "集团信息安全部"
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { exists } from './episodes.js'

export const BRAND_KEYS = [
  'accent-blue', 'accent-blue-light', 'accent-blue-dark',
  'accent-alert', 'accent-alert-light', 'accent-alert-dark',
  'accent-orange', 'accent-orange-light', 'accent-orange-dark',
  'bg-dark',
  'family',
  'cta-text', 'cta-sub', 'org',
]

/** 解析 brand-kit.md 文本 → 结构化 brand（仅收录合法键）。 */
export function parseBrandKitMd(text) {
  const brand = {}
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*-\s*([a-zA-Z][a-zA-Z0-9-]*)\s*:\s*(.+?)\s*$/.exec(line)
    if (m === null) continue
    const key = m[1].toLowerCase()
    const value = m[2].replace(/^["']|["']$/g, '').trim()
    if (BRAND_KEYS.includes(key) && value !== '') brand[key] = value
  }
  return brand
}

/** 集目录优先、系列根兜底；两处都没有 → null（全部走默认）。 */
export async function resolveBrandKit(dir) {
  for (const file of [path.join(dir, 'brand-kit.md'), path.join(path.dirname(path.resolve(dir)), 'brand-kit.md')]) {
    if (await exists(file)) {
      try {
        return { file: path.relative(dir, file).replace(/\\/g, '/') || 'brand-kit.md', brand: parseBrandKitMd(await fs.readFile(file, 'utf8')) }
      } catch { /* 读失败回退下一处 */ }
    }
  }
  return null
}

/** 十六进制色 → rgba 字符串（glow 用），非法输入回退默认蓝。 */
export function hexToRgba(hex, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? '').trim())
  if (m === null) return `rgba(59,130,246,${alpha})`
  const n = parseInt(m[1], 16)
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`
}
