/**
 * HyperFrames 9:16 composition generator — v2 kind-based card system.
 * 借鉴 Overlay Studio 的「预制动效卡 + AI 只挑卡和对时间」理念。
 *
 * 核心改进：
 * - kind 路由：25 种预制卡片（RENDERER_ENTRIES 注册表），每种有独立 HTML/CSS/动画
 * - RENDERED_KINDS 导出：与 film.js KIND_TYPES 对账，杜绝「词汇表有、渲染器无」的静默降级
 * - accent 色变量：blue(数据)/alert(否定)/orange(转变)，整段统一
 * - dimAt 讲过变浅：旧信息在场但压暗让位
 * - seg 段落分组：同段卡片左侧共线顺排
 * - chapter-bar 常驻层：顶部章节导航，全程在场
 * - 卡内节奏自动计算：stagger/step 按 scene 时长均匀分布
 * - 确定性输出：composition id 取 film 内容哈希（无墙钟时间），同输入必得同字节
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { collectRefs, calcStaggerMs, fillAppearAt, STAGGER_KINDS, PERSISTENT_KINDS, FULLSCREEN_KINDS } from './film.js'
import { resolveBrandKit, hexToRgba } from './brand-kit.js'

const ESCAPE_HTML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ESCAPE_HTML[c])

function seconds(ms) {
  const value = (ms / 1000).toFixed(3)
  return value.replace(/0+$/, '').replace(/\.$/, '')
}

function assetUrl(ref) {
  return 'assets/' + String(ref).split(/[\\/]/).map(encodeURIComponent).join('/')
}

function esc(ref) {
  return escapeHtml(assetUrl(ref))
}

/** accent → CSS 变量色值；brand（Brand Kit）存在时覆盖对应色（glow 由主色 + alpha 计算） */
function accentVars(accent, brand) {
  const map = {
    blue:   { '--c-accent': '#3b82f6', '--c-accent-light': '#60a5fa', '--c-accent-dark': '#1d4ed8', '--c-accent-glow': 'rgba(59,130,246,0.35)' },
    alert:  { '--c-accent': '#ef4444', '--c-accent-light': '#f87171', '--c-accent-dark': '#b91c1c', '--c-accent-glow': 'rgba(239,68,68,0.35)' },
    orange: { '--c-accent': '#f59e0b', '--c-accent-light': '#fbbf24', '--c-accent-dark': '#d97706', '--c-accent-glow': 'rgba(245,158,11,0.35)' },
  }
  const vars = { ...(map[accent] ?? map.blue) }
  const b = brand ?? {}
  const group = accent === 'alert' ? 'alert' : accent === 'orange' ? 'orange' : 'blue'
  const primary = b[`accent-${group}`]
  if (primary) {
    vars['--c-accent'] = primary
    vars['--c-accent-light'] = b[`accent-${group}-light`] ?? vars['--c-accent-light']
    vars['--c-accent-dark'] = b[`accent-${group}-dark`] ?? vars['--c-accent-dark']
    if (!b[`accent-${group}-light`]) vars['--c-accent-light'] = primary
    vars['--c-accent-glow'] = hexToRgba(primary, 0.35)
  }
  return vars
}

/** film 内容哈希（确定性 composition id；禁止墙钟时间） */
export function filmHash(film) {
  return crypto.createHash('sha256').update(JSON.stringify(film), 'utf8').digest('hex').slice(0, 12)
}

// ========== 数据卡片共享数值解析（渲染与动画两侧共用） ==========

/** 从文本尾部解析数字（支持 92 / 92% / 12.5），失败返回 null。 */
function parseTrailingNumber(textValue) {
  const match = String(textValue).match(/(\d+(?:\.\d+)?)\s*%?\s*$/)
  return match ? Number(match[1]) : null
}

/** 取 bullets 的纯文本数组（兼容 string 与 {text} 两种形态）。 */
function bulletTexts(scene) {
  return (scene.bullets ?? []).map((b) => (typeof b === 'object' && b !== null ? b.text : b))
}

/**
 * 取每个 bullet 对应的数值：params.values 优先，否则解析 bullet 文本尾部数字，
 * 无法解析的项为 null（由各渲染器决定回退策略）。
 */
function sceneNumbers(scene) {
  const p = scene.params ?? {}
  if (Array.isArray(p.values) && p.values.length > 0 && p.values.every((v) => Number.isFinite(Number(v)))) {
    return p.values.map((v) => Number(v))
  }
  return bulletTexts(scene).map((t) => parseTrailingNumber(t))
}

/** ring-metric 数值（0–100）：params.value → headline/bullet 尾部数字 → 0。 */
function ringValue(scene) {
  const p = scene.params ?? {}
  const candidates = [Number(p.value), parseTrailingNumber(scene.headline ?? '')]
  const first = (scene.bullets ?? [])[0]
  if (first !== undefined) candidates.push(parseTrailingNumber(typeof first === 'object' ? first.text : first))
  for (const c of candidates) {
    if (Number.isFinite(c) && c !== null && String(c).trim() !== '') {
      return Math.min(100, Math.max(0, Number(c)))
    }
  }
  return 0
}

/** growth-curve 数据点（≥2 个）：params.points → bullet 数字 → 等差递增回退。 */
function curveValues(scene) {
  const p = scene.params ?? {}
  if (Array.isArray(p.points) && p.points.length >= 2 && p.points.every((v) => Number.isFinite(Number(v)))) {
    return p.points.map(Number)
  }
  const parsed = sceneNumbers(scene)
  const usable = parsed.filter((v) => Number.isFinite(v) && v !== null)
  if (usable.length >= 2) return usable
  const n = Math.max(2, (scene.bullets ?? []).length || 4)
  return Array.from({ length: n }, (_, i) => i + 1)
}

/** 每条 bullet 对应的数值（无效项回退 null），供 rank-bars / growth-bars 使用。 */
function seriesValues(scene) {
  return sceneNumbers(scene)
}

/** donut 分块数值：params.values → bullet 数字 → 按 bullet 数等分。 */
function donutValues(scene) {
  const parsed = sceneNumbers(scene)
  if (parsed.some((v) => Number.isFinite(v) && v !== null && v > 0)) {
    return parsed.map((v) => (Number.isFinite(v) && v !== null && v > 0 ? v : 0)).filter((v) => v > 0)
  }
  const n = Math.max(2, (scene.bullets ?? []).length || 2)
  return Array.from({ length: n }, () => 1)
}

export async function generateComposition({ film, dir, renderDir, warnings = [] }) {
  await fs.mkdir(renderDir, { recursive: true })
  // Brand Kit（v2.21）：集目录/系列根 brand-kit.md → 配色/字体/CTA 注入渲染
  const brandResolved = await resolveBrandKit(dir).catch(() => null)
  const brand = brandResolved?.brand ?? null
  if (brandResolved !== null && Object.keys(brand).length > 0) {
    warnings.push(`Brand Kit 已应用: ${brandResolved.file}（${Object.keys(brand).length} 项）`)
  }
  const copied = []
  const refs = collectRefs(film)
  if (film.host?.video) refs.push(film.host.video) // 人物主画面层素材
  // concept-3d 的多角度图序列（params.refs）也需复制进工程
  for (const scene of film.scenes ?? []) {
    if (scene.kind === 'concept-3d' && Array.isArray(scene.params?.refs)) refs.push(...scene.params.refs)
  }
  for (const ref of [...new Set(refs)]) {
    const from = path.join(dir, ref)
    const to = path.join(renderDir, 'assets', ref)
    try {
      await fs.mkdir(path.dirname(to), { recursive: true })
      await fs.copyFile(from, to)
      copied.push(ref)
    } catch {
      warnings.push(`画面来源 "${ref}" 复制失败，渲染时该画面将缺失`)
    }
  }
  // v2.9 词级时钟（captions-words.json，借鉴 talkcraft 字级配音同步）：
  // 存在时供 wordHighlight 场景做逐词脉冲；缺失则词级高亮静默跳过（降级为句级节奏）
  const wordClock = await loadWordClock(dir)
  if (wordClock !== null && film.scenes?.some((s) => s.wordHighlight === true)) {
    warnings.push(`词级时钟可用（${wordClock.words.length} 词）——wordHighlight 场景将逐词脉冲；注意 captions-words.json 与 voice.wav 需同批生成`)
  }
  // v2.9.1 字体修复：集目录 fonts/ 下存在 msyh-*.woff2 才复制并引用；
  // 缺失时降级 local() 声明（满足确定性渲染契约，不再产生 404 error）
  const fonts = await copyEpisodeFonts(dir, renderDir)
  const html = composeHTML({ film, dir, renderDir, warnings, wordClock, fonts, brand })
  await fs.writeFile(path.join(renderDir, 'index.html'), html, 'utf8')
  return { copied }
}

/** 集目录 fonts/msyh-*.woff2 → render/assets/fonts/；返回可用字重。 */
async function copyEpisodeFonts(dir, renderDir) {
  const fonts = {}
  for (const [weight, file] of [['regular', 'msyh-regular.woff2'], ['bold', 'msyh-bold.woff2']]) {
    const from = path.join(dir, 'fonts', file)
    try {
      await fs.mkdir(path.join(renderDir, 'assets', 'fonts'), { recursive: true })
      await fs.copyFile(from, path.join(renderDir, 'assets', 'fonts', file))
      fonts[weight] = true
    } catch {
      fonts[weight] = false
    }
  }
  return fonts
}

/** 读取词级时钟；不存在或损坏返回 null。 */
async function loadWordClock(dir) {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(dir, 'captions-words.json'), 'utf8'))
    if (raw && Array.isArray(raw.words) && raw.words.length > 0) {
      return {
        durationMs: Number.isFinite(raw.durationMs) ? raw.durationMs : null,
        words: raw.words
          .filter((w) => w && typeof w.w === 'string' && w.w !== '' && Number.isFinite(w.s) && Number.isFinite(w.e))
          .map((w) => ({ w: w.w, s: Number(w.s), e: Number(w.e) })),
      }
    }
  } catch {}
  return null
}

// ========== 词级高亮（v2.9）：bullet 词块 ↔ 配音词窗匹配 ==========

const normalizeWordText = (s) => String(s).replace(/[\s\p{P}\p{S}]+/gu, '')

function bigramCount(a, b) {
  const gramsA = new Set()
  const ca = normalizeWordText(a)
  for (let i = 0; i < ca.length - 1; i++) gramsA.add(ca.slice(i, i + 2))
  const gramsB = new Set()
  const cb = normalizeWordText(b)
  for (let i = 0; i < cb.length - 1; i++) gramsB.add(cb.slice(i, i + 2))
  let shared = 0
  for (const g of gramsA) if (gramsB.has(g)) shared++
  return shared
}

/**
 * 把 bullet 词块文本切分为 token 序列：CJK 两两一组、拉丁/数字连读串为一个 token。
 */
export function splitWordTokens(text) {
  const matches = String(text).match(/[\u4e00-\u9fff]{1,2}|[A-Za-z0-9]+(?:[.%+\-×÷]*[A-Za-z0-9]+)*[.%+\-×÷]?|[^\s\p{P}\p{S}]/gu) ?? []
  return matches.filter((t) => normalizeWordText(t) !== '')
}

/**
 * 为一条 bullet 文本计算词级高亮 token 及其绝对时刻（毫秒）。
 * 匹配策略：在词级时钟的词序列上滑窗，取与 bullet 文本 bigram 相似度最高的窗口
 * （bullet 是提炼词块而非口播原句，用模糊窗口而非精确子串）；
 * 窗口时间 [s0, e0] 按各 token 的字符权重比例内插出每个 token 的脉冲时刻。
 * @returns {{tokens: {text: string, delayMs: number}[]}|null} 无词时钟/匹配失败返回 null
 */
export function computeWordHighlight(bulletText, wordClock, scene) {
  if (wordClock === null || wordClock.words.length === 0) return null
  const target = normalizeWordText(bulletText)
  if (target.length < 2) return null
  const words = wordClock.words.map((w) => ({ w: normalizeWordText(w.w), s: w.s, e: w.e })).filter((x) => x.w !== '')
  if (words.length === 0) return null
  let best = null
  for (let start = 0; start < words.length; start++) {
    let concat = ''
    for (let end = start; end < words.length; end++) {
      concat += words[end].w
      const score = bigramCount(target, concat)
      if (best === null || score > best.score) best = { start, end: end + 1, score }
      if (concat.length > target.length * 2 + 8) break
    }
  }
  if (best === null || best.score < 2) return null
  const window = words.slice(best.start, best.end)
  const s0 = window[0].s
  const e0 = Math.max(s0 + 300, window[window.length - 1].e)
  const tokens = splitWordTokens(bulletText)
  if (tokens.length === 0) return null
  const weights = tokens.map((t) => normalizeWordText(t).length)
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1
  let cum = 0
  const spans = tokens.map((t, i) => {
    const delay = Math.round(s0 + ((e0 - s0) * cum) / totalWeight)
    cum += weights[i]
    return { text: t, delayMs: delay }
  })
  // 脉冲时刻夹进场景范围（词窗可能越界于 bullet 的 appearAt 调整）
  const clamp = (v) => Math.min(scene.endMs - 200, Math.max(scene.startMs, v))
  return { tokens: spans.map((s) => ({ text: s.text, delayMs: clamp(s.delayMs) })) }
}

function composeHTML(project) {
  const { film, brand } = project
  const canvasW = film.canvas?.width ?? 1080
  const canvasH = film.canvas?.height ?? 1920
  const totalMs = film.scenes?.length ? Math.max(...film.scenes.map((s) => s.endMs)) : 0
  const durationAttr = seconds(totalMs)
  const theme = film.theme === 'light' ? 'light' : 'dark'

  // 收集 seg 分组信息
  const segMap = new Map()
  for (const scene of film.scenes ?? []) {
    if (scene.seg) {
      if (!segMap.has(scene.seg)) segMap.set(scene.seg, [])
      segMap.get(scene.seg).push(scene)
    }
  }

  const scenesHTML = (film.scenes ?? []).map((scene) => generateScene(scene, project)).join('\n')
  project.brand = brand
  // 人物主画面层（v2.18）：host 实拍视频作全幅底层（框架接管 video 帧同步，muted 契约）
  const hostLayer = film.host?.video
    ? `  <!-- 人物主画面层（timed media clip，框架接管播放与可见性；独立轨道避免与场景 clip 重叠） -->
  <video id="host-layer" class="host-layer clip" src="${esc(film.host.video)}" data-start="0" data-duration="${seconds(totalMs)}" data-track-index="9" muted playsinline></video>`
    : ''
  const animations = generateAnimations(film.scenes ?? [], totalMs, project)
  // 人物层幕间运镜（v2.19）：按 scene.hostFx 生成 host-layer 的 transform 幕序列。
  // 每条动画 from = 上一幕终态（fill both 的 backwards 应用才不会产生跳变）
  const posXToPx = (posX, canvasW) => {
    if (posX === 'left') return Math.round(canvasW * 0.07)
    if (posX === 'right') return -Math.round(canvasW * 0.07)
    return typeof posX === 'number' ? posX : 0
  }
  let hostFxAnim = ''
  if (film.host?.video) {
    const canvasW = film.canvas?.width ?? 1080
    const layoutOf = (scene) => {
      const fx = scene?.hostFx ?? {}
      return { px: posXToPx(fx.posX ?? 'center', canvasW), scale: fx.scale ?? 1.12 }
    }
    const lines = []
    const tf = (l) => `translateX(${l.px}px) scale(${l.scale})`
    const sceneList = film.scenes ?? []
    let prev = layoutOf(sceneList[0])
    lines.push(`  A(E('host-layer'), [{ transform: '${tf(prev)}' }], { duration: 1, delay: 0, fill: 'both' });`)
    for (let i = 1; i < sceneList.length; i++) {
      const next = layoutOf(sceneList[i])
      if (next.px === prev.px && next.scale === prev.scale) continue
      const at = Math.max(0, sceneList[i].startMs - 350) // 切镜前 350ms 开始软过渡
      lines.push(`  A(E('host-layer'), [{ transform: '${tf(prev)}' }, { transform: '${tf(next)}' }], { duration: 650, delay: ${at}, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'both' });`)
      prev = next
    }
    hostFxAnim = lines.join('\n')
  }

  // chapter-bar 常驻层（若任意 scene 带了 chapters 参数）
  const chapterBar = generateChapterBar(film, totalMs)

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=${canvasW}">
<title>${escapeHtml(film.title ?? 'Composition')}</title>
<style>
  @font-face {
    font-family: "Microsoft YaHei";
    src: ${project.fonts?.regular ? 'url("assets/fonts/msyh-regular.woff2") format("woff2")' : 'local("Microsoft YaHei")'};
    font-weight: 400 500;
    font-display: block;
  }
  @font-face {
    font-family: "Microsoft YaHei";
    src: ${project.fonts?.bold ? 'url("assets/fonts/msyh-bold.woff2") format("woff2")' : 'local("Microsoft YaHei Bold")'};
    font-weight: 600 900;
    font-display: block;
  }
  /* terminal 等宽字体：声明 local() @font-face 满足确定性渲染契约
     （无声明时 hyperframes check 报 font_family_without_font_face error） */
  @font-face {
    font-family: "Cascadia Mono";
    src: local("Cascadia Mono");
    font-display: block;
  }
  @font-face {
    font-family: "Consolas";
    src: local("Consolas");
    font-display: block;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: ${brand?.family ? `"${brand.family}", ` : ''}"Microsoft YaHei", sans-serif;
    color: #f0f4f8;
    -webkit-font-smoothing: antialiased;
  }
  #root {
    position: relative;
    width: ${canvasW}px;
    height: ${canvasH}px;
    overflow: hidden;
    background: ${brand?.['bg-dark'] ?? (theme === 'light' ? '#f8fafc' : '#0a0f1a')};
  }

  /* ========== CSS 变量：主题 & 强调色 ========== */
  :root {
    --c-bg: ${brand?.['bg-dark'] ?? (theme === 'light' ? '#f8fafc' : '#0a0f1a')};
    --c-surface: ${theme === 'light' ? 'rgba(255,255,255,0.88)' : 'rgba(15,23,42,0.88)'};
    --c-text: ${theme === 'light' ? '#0f172a' : '#f0f4f8'};
    --c-text-secondary: ${theme === 'light' ? '#475569' : '#94a3b8'};
    --c-border: ${theme === 'light' ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.08)'};
    --c-accent: #3b82f6;
    --c-accent-light: #60a5fa;
    --c-accent-dark: #1d4ed8;
    --c-accent-glow: rgba(59,130,246,0.35);
  }

  section {
    position: absolute; inset: 0;
    display: flex; flex-direction: column;
    padding: 80px 44px 150px;
  }

  /* ========== 常驻 chapter-bar ========== */
  .chapter-bar {
    position: absolute; top: 0; left: 0; right: 0; height: 56px;
    z-index: 100;
    display: flex; align-items: center; gap: 0;
    padding: 0 44px;
    background: linear-gradient(180deg, rgba(10,15,26,0.85) 0%, rgba(10,15,26,0) 100%);
    pointer-events: none;
  }
  .chapter-item {
    flex: 1; height: 26px; border-radius: 6px;
    background: rgba(255,255,255,0.06); margin: 0 4px;
    position: relative; overflow: hidden;
    display: flex; align-items: center; justify-content: center;
  }
  .chapter-item.active { background: var(--c-accent); }
  .chapter-item.active::after {
    content: attr(data-label);
    position: static;
    font-size: 13px; color: #fff; white-space: nowrap;
    letter-spacing: 0.08em; font-weight: 600;
  }
  .chapter-progress {
    position: absolute; top: 0; left: 0; height: 100%; width: 0%;
    background: var(--c-accent); border-radius: 2px;
    /* 宽度变化由 WAAPI（generateChapterAnim）驱动；禁用 CSS transition 保证确定性 seek */
  }

  /* ========== 进度条（底部） ========== */
  .progress {
    position: absolute; left: 0; right: 0; bottom: 0; height: 4px; z-index: 60;
    background: rgba(255,255,255,0.06);
  }
  #progress-fill {
    width: 100%; height: 100%; background: var(--c-accent);
    transform: scaleX(0); transform-origin: left center;
  }

  /* ========== 媒体层 ========== */
  .media-bg {
    position: absolute; inset: 0; z-index: 5;
    overflow: hidden;
  }
  .media-bg img { display: block; will-change: transform; }
  .ppt-img {
    position: absolute; left: -5%; top: -5%;
    width: 110%; height: 110%; object-fit: cover;
  }

  /* Ken Burns */
  @keyframes kbZoomIn {
    0%   { transform: scale(1.0) translate(0, 0); }
    100% { transform: scale(1.12) translate(-3%, -3%); }
  }
  @keyframes kbZoomOut {
    0%   { transform: scale(1.12) translate(-3%, -3%); }
    100% { transform: scale(1.0) translate(0, 0); }
  }
  @keyframes kbPanRight {
    0%   { transform: scale(1.1) translate(-5%, 0); }
    100% { transform: scale(1.1) translate(5%, 0); }
  }
  @keyframes kbPanUp {
    0%   { transform: scale(1.1) translate(0, 5%); }
    100% { transform: scale(1.1) translate(0, -5%); }
  }
  .kb-zoom-in   { animation-name: kbZoomIn;   animation-fill-mode: both; animation-timing-function: ease-in-out; }
  .kb-zoom-out  { animation-name: kbZoomOut;  animation-fill-mode: both; animation-timing-function: ease-in-out; }
  .kb-pan-right { animation-name: kbPanRight; animation-fill-mode: both; animation-timing-function: ease-in-out; }
  .kb-pan-up    { animation-name: kbPanUp;    animation-fill-mode: both; animation-timing-function: ease-in-out; }

  /* 遮罩 */
  .bottom-scrim {
    position: absolute; left: 0; right: 0; bottom: 0;
    height: 280px; z-index: 8;
    background: linear-gradient(180deg, rgba(10,15,26,0) 0%, rgba(10,15,26,0.85) 60%, rgba(10,15,26,1) 100%);
    pointer-events: none;
  }
  .top-scrim {
    position: absolute; left: 0; right: 0; top: 0;
    height: 200px; z-index: 8;
    background: linear-gradient(0deg, rgba(10,15,26,0) 0%, rgba(10,15,26,0.4) 100%);
    pointer-events: none;
  }

  /* ========== 文字层基础 ========== */
  .text-layer { position: relative; z-index: 15; }
  .kicker {
    display: inline-flex; align-items: center; gap: 12px;
    font-size: 24px; letter-spacing: 0.18em;
    color: var(--c-accent-light); font-weight: 600;
    text-transform: uppercase;
  }
  .kicker::before {
    content: ""; width: 36px; height: 4px;
    background: var(--c-accent); border-radius: 2px;
  }
  .headline {
    margin: 24px 0 0;
    font-size: 68px; line-height: 1.22;
    font-weight: 800; letter-spacing: 0.01em;
    color: var(--c-text);
    text-shadow: 0 4px 24px rgba(0,0,0,0.5);
  }
  .subline {
    margin: 18px 0 0;
    font-size: 36px; line-height: 1.5;
    color: var(--c-text-secondary);
    text-shadow: 0 2px 12px rgba(0,0,0,0.4);
  }
  .counter {
    position: absolute; right: 44px; bottom: 170px;
    font-size: 24px; color: rgba(148,163,184,0.35);
    letter-spacing: 0.12em; font-variant-numeric: tabular-nums;
    z-index: 15;
  }

  /* ========== dimAt 压暗层 ========== */
  .dim-layer {
    position: absolute; inset: 0; z-index: 50;
    background: rgba(10,15,26,0);
    pointer-events: none; opacity: 0;
  }
  .dim-layer.on {
    background: rgba(10,15,26,0.55);
    opacity: 1;
  }

  /* ========== cover ========== */
  .card-cover { padding: 0; }
  .cover-media { position: absolute; inset: 0; z-index: 5; }
  .cover-media img { width: 100%; height: 100%; object-fit: cover; }
  .cover-scrim {
    position: absolute; inset: 0; z-index: 7;
    background: linear-gradient(180deg, rgba(10,15,26,0.35) 0%, rgba(10,15,26,0.05) 35%, rgba(10,15,26,0.92) 78%);
  }
  .cover-body {
    position: absolute; left: 44px; right: 44px; top: 30%;
    display: flex; flex-direction: column; align-items: flex-start;
    z-index: 15;
  }
  .cover-ep {
    font-size: 24px; letter-spacing: 0.2em;
    color: #0a0f1a; background: var(--c-accent);
    padding: 10px 22px; border-radius: 999px; font-weight: 700;
  }
  .cover-head {
    margin: 28px 0 0;
    font-size: 84px; line-height: 1.18;
    font-weight: 900; letter-spacing: 0.01em;
    color: #f0f4f8;
    text-shadow: 0 6px 32px rgba(0,0,0,0.6);
  }
  .cover-sub {
    margin: 20px 0 0;
    font-size: 38px; line-height: 1.45;
    color: #cbd5e1;
    text-shadow: 0 3px 16px rgba(0,0,0,0.5);
  }

  /* ========== transition / end ========== */
  .card-transition, .card-end {
    justify-content: center; align-items: center; text-align: center;
    padding: 80px 44px 180px;
  }
  .card-end .end-org {
    margin-top: 34px; font-size: 20px; color: var(--c-text-secondary);
    letter-spacing: 0.12em;
  }
  .trans-icon {
    width: 96px; height: 96px; border-radius: 28px;
    background: var(--c-accent-glow);
    border: 1px solid rgba(59,130,246,0.25);
    display: flex; align-items: center; justify-content: center;
    font-size: 44px; color: var(--c-accent); margin-bottom: 32px;
  }
  .trans-head {
    font-size: 56px; font-weight: 800; color: var(--c-text);
    text-shadow: 0 4px 20px rgba(0,0,0,0.5);
  }
  .trans-sub {
    margin-top: 16px; font-size: 30px; color: var(--c-text-secondary);
  }
  .end-head {
    font-size: 72px; font-weight: 900; color: var(--c-text);
    text-shadow: 0 6px 28px rgba(0,0,0,0.5);
  }
  .end-sub {
    margin-top: 20px; font-size: 32px; color: var(--c-text-secondary);
  }
  .end-cta {
    margin-top: 48px;
    font-size: 26px; color: var(--c-accent-light); font-weight: 600;
    letter-spacing: 0.08em;
  }

  /* ========== bullet-reveal（原 ppt/points 合并升级版） ========== */
  .bullet-reveal-bg {
    position: absolute; inset: 0; z-index: 5; background: var(--c-bg);
  }
  .bullet-reveal-bgimg {
    position: absolute; inset: 0; z-index: 5;
    width: 100%; height: 100%; object-fit: cover; opacity: 0.35;
  }
  .bullet-reveal-dim {
    position: absolute; inset: 0; z-index: 6;
    background: linear-gradient(180deg, rgba(10,15,26,0.55) 0%, rgba(10,15,26,0.75) 50%, rgba(10,15,26,0.90) 100%);
    pointer-events: none;
  }
  .bullet-reveal-stack {
    position: absolute;
    left: 44px; right: 44px;
    top: 50%; transform: translateY(-50%);
    display: flex; flex-direction: column; gap: 8px;
    z-index: 25; pointer-events: none;
    max-height: 1640px;
  }
  .br-item {
    display: flex; align-items: center; gap: 10px;
    background: var(--c-surface);
    border-left: 3px solid var(--c-accent);
    border-radius: 10px;
    padding: 10px 14px;
    opacity: 0; transform: translateY(20px);
  }
  .br-item.head {
    background: rgba(59,130,246,0.18);
    border-left: 3px solid var(--c-accent-light);
    padding: 12px 16px;
  }
  .br-item.head .br-text { font-size: 32px; font-weight: 800; color: var(--c-text); }
  .br-item.sub {
    background: rgba(30,41,59,0.70);
    border-left: 3px solid var(--c-text-secondary);
    margin-bottom: 4px;
  }
  .br-item.sub .br-text { font-size: 22px; font-weight: 500; color: var(--c-text-secondary); }
  .br-text {
    font-size: 24px; line-height: 1.35; font-weight: 600; color: #e2e8f0;
  }

  /* ========== stat-proof（大数字滚动） ========== */
  .stat-proof-card {
    position: absolute;
    left: 44px; right: 44px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none;
    text-align: center;
  }
  .stat-kicker {
    font-size: 22px; letter-spacing: 0.15em; color: var(--c-accent-light);
    font-weight: 600; text-transform: uppercase; margin-bottom: 16px;
  }
  .stat-value {
    font-size: 140px; font-weight: 900; line-height: 1;
    color: var(--c-text);
    text-shadow: 0 8px 40px var(--c-accent-glow);
    font-variant-numeric: tabular-nums;
  }
  .stat-foot {
    margin-top: 20px; font-size: 26px; color: var(--c-text-secondary);
  }

  /* ========== quote-lockup（金句定格） ========== */
  .quote-lockup-card {
    position: absolute;
    left: 60px; right: 60px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none;
    background: var(--c-surface);
    border-left: 4px solid var(--c-accent);
    border-radius: 20px;
    padding: 40px 36px;
    backdrop-filter: blur(10px);
  }
  .quote-line {
    font-size: 36px; line-height: 1.6; font-weight: 700;
    color: var(--c-text); margin-bottom: 12px;
    opacity: 0; transform: translateY(12px);
  }
  .quote-line:last-child { margin-bottom: 0; }
  .quote-author {
    margin-top: 24px; font-size: 22px; color: var(--c-text-secondary);
    font-weight: 500; text-align: right;
  }

  /* ========== step-timeline（步骤时间线） ========== */
  .step-timeline-card {
    position: absolute;
    left: 44px; right: 44px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none;
    display: flex; flex-direction: column; gap: 18px;
  }
  .step-item {
    display: flex; align-items: center; gap: 20px;
    opacity: 0; transform: translateX(-30px);
  }
  .step-num {
    flex: none; width: 52px; height: 52px; border-radius: 50%;
    background: var(--c-accent-glow); border: 2px solid var(--c-accent);
    display: flex; align-items: center; justify-content: center;
    font-size: 24px; font-weight: 800; color: var(--c-accent-light);
  }
  .step-num.done { background: var(--c-accent); color: #fff; }
  .step-text {
    flex: 1; font-size: 30px; line-height: 1.45;
    font-weight: 600; color: var(--c-text);
  }

  /* ========== versus-card（左右对比） ========== */
  .versus-card-wrap {
    position: absolute;
    left: 44px; right: 44px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none;
    display: flex; gap: 20px; align-items: stretch;
  }
  .versus-side {
    flex: 1; display: flex; flex-direction: column; gap: 14px;
    background: var(--c-surface);
    border-radius: 18px;
    padding: 28px 22px; text-align: center;
    opacity: 0;
  }
  .versus-side.winner { box-shadow: 0 0 0 2px var(--c-accent), 0 0 30px var(--c-accent-glow); }
  .versus-label {
    font-size: 22px; font-weight: 700; color: var(--c-accent);
    padding-bottom: 10px; border-bottom: 1px solid var(--c-border);
  }
  .versus-title { font-size: 36px; font-weight: 800; color: var(--c-text); margin-top: 8px; }
  .versus-sub  { font-size: 24px; color: var(--c-text-secondary); margin-top: 6px; }
  .versus-vs {
    position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%);
    width: 56px; height: 56px; border-radius: 50%;
    background: var(--c-accent); color: #fff;
    display: flex; align-items: center; justify-content: center;
    font-size: 22px; font-weight: 900; z-index: 30;
  }

  /* ========== pin-board（要点钉板） ========== */
  .pin-board-card {
    position: absolute;
    left: 44px; width: 520px;
    top: 280px;
    z-index: 25; pointer-events: none;
    display: flex; flex-direction: column; gap: 10px;
  }
  .pin-item {
    display: flex; align-items: center; gap: 12px;
    background: var(--c-surface);
    border-left: 3px solid var(--c-accent);
    border-radius: 10px; padding: 12px 16px;
    opacity: 0; transform: translateY(16px);
  }
  .pin-dot {
    width: 8px; height: 8px; border-radius: 50%;
    background: var(--c-accent); flex: none;
  }
  .pin-text { font-size: 22px; line-height: 1.35; font-weight: 600; color: var(--c-text); }

  /* ========== focus-card（人物聚焦/全屏要点） ========== */
  .focus-card {
    position: absolute; inset: 0; z-index: 20;
    display: flex; flex-direction: column;
    justify-content: center; align-items: center;
    padding: 120px 60px 180px;
    pointer-events: none;
  }
  .focus-item {
    font-size: 44px; line-height: 1.5; font-weight: 700;
    color: var(--c-text); text-align: center;
    margin-bottom: 16px;
    opacity: 0; transform: translateY(20px);
    text-shadow: 0 4px 20px rgba(0,0,0,0.6);
  }
  .focus-ring {
    position: absolute; inset: 60px; border-radius: 40px;
    border: 2px solid var(--c-accent-glow); z-index: 19;
    pointer-events: none; opacity: 0;
  }

  /* ========== 词级高亮（v2.9，wordHighlight + captions-words.json） ========== */
  .w-chip {
    display: inline-block;
    will-change: transform;
  }

  /* ========== screencast-full（v2.19 全屏录屏/截图段） ========== */
  .sc-full { position: absolute; inset: 0; z-index: 7; width: 100%; height: 100%; }
  .sc-full.sc-empty {
    display: flex; align-items: center; justify-content: center; text-align: center;
    background: repeating-linear-gradient(180deg, rgba(30,41,59,0.9) 0 60px, rgba(15,23,42,0.9) 60px 120px);
    color: #64748b; font-size: 26px; line-height: 1.6;
  }
  .sc-dim { position: absolute; inset: 0; z-index: 8; pointer-events: none; }

  /* ========== loop-cycle-diagram（v2.24 循环流程图） ========== */
  .lc-stage { position: absolute; inset: 0; z-index: 10; pointer-events: none; }
  .lc-node { position: absolute; width: 210px; text-align: center; }
  .lc-node .lc-chip {
    display: flex; align-items: center; justify-content: center;
    width: 150px; height: 150px; margin: 0 auto 12px;
    border-radius: 50%;
    background: linear-gradient(180deg, rgba(59,130,246,0.28), rgba(15,23,42,0.92));
    border: 2px solid var(--c-accent);
    box-shadow: 0 0 34px var(--c-accent-glow), inset 0 0 18px rgba(59,130,246,0.18);
    font-size: 44px; font-weight: 800; color: var(--c-text);
    opacity: 0; transform: scale(0.4);
  }
  .lc-node .lc-chip .lc-no { font-size: 30px; opacity: 0.85; }
  .lc-node .lc-label {
    font-size: 26px; font-weight: 700; color: var(--c-text); line-height: 1.35;
    opacity: 0;
  }
  .lc-center {
    position: absolute; border-radius: 50%;
    background: radial-gradient(circle, var(--c-accent-glow) 0%, rgba(15,23,42,0.94) 62%);
    border: 1px solid var(--c-accent-glow);
    display: flex; align-items: center; justify-content: center;
    font-size: 34px; font-weight: 800; color: var(--c-accent-light); text-align: center;
    line-height: 1.3; opacity: 0;
    box-shadow: 0 0 50px var(--c-accent-glow);
  }
  .lc-arc { fill: none; stroke: var(--c-accent-glow); stroke-width: 5; stroke-linecap: round;
    stroke-dasharray: 14 12; opacity: 0; }

  /* ========== concept-3d（v2.24 3D 插图主体段） ========== */
  .c3d-stack { position: absolute; inset: 0; z-index: 7; }
  .c3d-stack img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; opacity: 0; }
  .c3d-badge {
    position: absolute; z-index: 12; left: 60px; bottom: 260px;
    background: rgba(15,23,42,0.8); border: 1px solid var(--c-accent-glow);
    border-radius: 10px; padding: 8px 18px;
    font-size: 20px; color: var(--c-accent-light); letter-spacing: 0.08em;
    opacity: 0;
  }

  /* 人物主画面层（v2.18）：host 实拍 + scene.hostFx 分段重布局（幕间数字运镜/让位） */
  .host-layer {
    position: absolute; inset: 0; z-index: 1;
    width: 100%; height: 100%; object-fit: cover;
    /* 基态放大留出平移裁切余量（transform 由 WAAPI 按 scene.hostFx 幕间驱动） */
    transform: scale(1.12);
    will-change: transform;
  }
  .ov-card {
    position: absolute; z-index: 28;
    width: 400px;
    background: rgba(15, 23, 42, 0.82);
    backdrop-filter: blur(10px);
    border-radius: 16px;
    padding: 18px 20px;
    opacity: 0; pointer-events: none;
    box-shadow: 0 14px 40px rgba(0,0,0,0.45);
  }
  /* talkcraft 级入场节奏：底板先弹入 → 内容逐条 stagger → 勾选脉冲 */
  .ov-card .ov-kicker, .ov-card .ov-title, .ov-card .ov-line { opacity: 0; }
  .ov-card .ov-line .tick { display: inline-block; }
  .ov-card.side-left { left: 44px; }
  .ov-card.side-right { right: 44px; }
  .ov-kicker {
    display: inline-block; font-size: 16px; font-weight: 700; letter-spacing: 0.06em;
    color: var(--c-accent-light); background: rgba(59,130,246,0.16);
    border-radius: 999px; padding: 3px 12px; margin-bottom: 8px;
  }
  .ov-title { font-size: 30px; font-weight: 800; color: var(--c-text); line-height: 1.3; }
  .ov-line { display: flex; align-items: flex-start; gap: 10px; margin-top: 10px; font-size: 22px; line-height: 1.4; color: var(--c-text); }
  .ov-line .no {
    flex: none; width: 28px; height: 28px; border-radius: 50%;
    background: var(--c-accent); color: #fff; font-size: 15px; font-weight: 700;
    display: flex; align-items: center; justify-content: center; margin-top: 2px;
  }
  .ov-line .tick { flex: none; color: #22c55e; font-size: 22px; font-weight: 900; margin-top: 1px; }
  .ov-card.plain .ov-line { color: var(--c-text-secondary); }
  /* host 人物层在场时：深色底/压暗层让位给实拍画面（bgRef 图叠画也会挡人物，一并禁用） */
  ${film.host?.video ? `.bullet-reveal-bg, .bullet-reveal-dim { background: transparent !important; background-image: none !important; }
  .bullet-reveal-bgimg { display: none !important; }
  /* 人物 video 是合成媒体层：场景 clip 需建立更高堆叠上下文，浮层内容才能盖在实拍之上 */
  section.clip { z-index: 5; }
  .chapter-bar { z-index: 100; }` : ''}

  /* ========== focus-dim-spotlight（聚焦压暗切换，v2.7 移植自 Remotion focus-dim-spotlight） ==========
     一个聚光窗口靠超大 spread box-shadow 把窗口外整屏压暗 + 目标行上的发光描边；
     焦点在行间跳转（对齐 bullets 的 appearAt），最后撑到整卡再恢复。 */
  .fd-card {
    position: absolute; left: 44px; width: 992px; top: 400px;
    z-index: 20; pointer-events: none;
    background: var(--c-surface);
    border-radius: 18px;
    padding: 20px;
  }
  .fd-head {
    height: 70px; display: flex; align-items: center;
    font-size: 34px; font-weight: 700; color: var(--c-text);
    padding: 0 10px;
  }
  .fd-row {
    height: 96px; margin-bottom: 18px;
    border-radius: 14px;
    background: rgba(255,255,255,0.04);

    display: flex; align-items: center; padding: 0 30px;
    opacity: 0; transform: translateY(18px);
  }
  .fd-row-text { font-size: 30px; font-weight: 600; color: var(--c-text); }
  .fd-foot {
    height: 64px; display: flex; align-items: center;
    padding: 0 10px; margin-top: 4px;
    font-size: 20px; color: var(--c-text-secondary);
    
  }
  .fd-spot {
    position: absolute; left: 0; top: 0;
    border-radius: 14px;
    pointer-events: none; z-index: 26; opacity: 0;
    will-change: transform, width, height;
  }
  .fd-ring {
    position: absolute; left: 0; top: 0;
    border: 3px solid var(--c-accent); border-radius: 14px;
    pointer-events: none; z-index: 27; opacity: 0;
    will-change: transform, width, height;
  }
  .fd-ring-glow {
    position: absolute; inset: -2px; border-radius: 16px;
    box-shadow: 0 0 22px 4px var(--c-accent-glow);
  }

  /* ========== blur-text（模糊浮现） ========== */
  .blur-text-card {
    position: absolute;
    left: 60px; right: 60px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none;
    text-align: center;
  }
  .blur-line {
    font-size: 42px; line-height: 1.5; font-weight: 700;
    color: var(--c-text);
    opacity: 0; filter: blur(8px);
    margin-bottom: 10px;
  }

  /* ========== checklist（步骤打勾） ========== */
  .checklist-card {
    position: absolute;
    left: 44px; right: 44px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none;
    display: flex; flex-direction: column; gap: 14px;
  }
  .check-item {
    display: flex; align-items: center; gap: 16px;
    background: var(--c-surface);
    border-radius: 14px;
    padding: 18px 24px;
    opacity: 0; transform: translateX(-20px);
  }
  .check-box {
    width: 32px; height: 32px; border-radius: 8px;
    border: 2px solid var(--c-accent);
    display: flex; align-items: center; justify-content: center;
    font-size: 18px; color: var(--c-accent); flex: none;
  }
  .check-box.done { background: var(--c-accent); color: #fff; }
  .check-text { font-size: 28px; font-weight: 600; color: var(--c-text); }

  /* ========== terminal-3d（终端打字机） ========== */
  .terminal-card {
    position: absolute; inset: 80px 44px 150px; z-index: 20;
    background: rgba(15,23,42,0.95);
    border-radius: 16px;
    padding: 24px; overflow: hidden;
    display: flex; flex-direction: column;
    opacity: 0;
  }
  .terminal-header {
    display: flex; gap: 8px; margin-bottom: 16px;
  }
  .terminal-dot { width: 12px; height: 12px; border-radius: 50%; }
  .terminal-dot.r { background: #ef4444; }
  .terminal-dot.y { background: #eab308; }
  .terminal-dot.g { background: #22c55e; }
  .terminal-title { font-size: 14px; color: var(--c-text-secondary); margin-left: 8px; }
  .terminal-body { flex: 1; font-family: "Cascadia Mono", "Consolas", monospace; font-size: 20px; line-height: 1.6; color: #e2e8f0; }
  .terminal-line { opacity: 0; margin-bottom: 4px; }
  .term-prompt { color: var(--c-accent-light); }
  .term-success { color: #22c55e; }
  .term-fail { color: #ef4444; }
  .term-comment { color: #64748b; }

  /* ========== term-card（术语解释） ========== */
  .term-card-wrap {
    position: absolute;
    left: 44px; width: 600px;
    top: 320px;
    z-index: 25; pointer-events: none;
    background: var(--c-surface);
    border-left: 4px solid var(--c-accent);
    border-radius: 16px; padding: 28px 32px;
    opacity: 0; transform: translateY(20px);
  }
  .term-en { font-size: 18px; color: var(--c-accent-light); letter-spacing: 0.05em; margin-bottom: 4px; }
  .term-name { font-size: 32px; font-weight: 800; color: var(--c-text); margin-bottom: 10px; }
  .term-def  { font-size: 24px; line-height: 1.5; color: var(--c-text-secondary); }

  /* ========== ring-metric（指标环） ========== */
  .ring-metric-card {
    position: absolute; left: 44px; right: 44px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none; text-align: center;
  }
  .ring-svg { width: 460px; height: 460px; margin: 0 auto; display: block; }
  .ring-track { fill: none; stroke: rgba(255,255,255,0.08); stroke-width: 20; }
  .ring-rot { transform: rotate(-90deg); transform-origin: 170px 170px; }
  .ring-arc { fill: none; stroke: var(--c-accent); stroke-width: 20; stroke-linecap: round;
    stroke-dasharray: 879.6; stroke-dashoffset: 879.6; }
  .ring-center {
    position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);
    display: flex; flex-direction: column; align-items: center;
  }
  .ring-num { font-size: 88px; font-weight: 900; color: var(--c-text);
    text-shadow: 0 8px 40px var(--c-accent-glow); font-variant-numeric: tabular-nums; }
  .ring-label { margin-top: 6px; font-size: 26px; color: var(--c-text-secondary); }

  /* ========== odometer（翻牌计数） ========== */
  .odometer-card {
    position: absolute; left: 44px; right: 44px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none; text-align: center;
  }
  .odo-row { display: flex; justify-content: center; gap: 8px; }
  .odo-tile {
    width: 96px; height: 132px; border-radius: 14px;
    background: linear-gradient(180deg, rgba(30,41,59,0.95) 0%, rgba(15,23,42,0.95) 49%, rgba(30,41,59,0.95) 51%, rgba(15,23,42,0.95) 100%);

    display: flex; align-items: center; justify-content: center;
    font-size: 84px; font-weight: 900; color: var(--c-text);
    font-variant-numeric: tabular-nums; position: relative;
    box-shadow: 0 10px 30px rgba(0,0,0,0.35);
  }
  .odo-tile::after { content: ""; position: absolute; left: 0; right: 0; top: 50%; height: 2px; background: rgba(0,0,0,0.55); }
  .odo-sep { width: 40px; background: none; border: none; box-shadow: none; color: var(--c-text-secondary); font-size: 64px; }
  .odo-sep::after { display: none; }

  /* ========== rank-bars（排名条） ========== */
  .rank-card {
    position: absolute; left: 44px; right: 44px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none;
    display: flex; flex-direction: column; gap: 18px;
  }
  .rank-row { display: flex; align-items: center; gap: 16px; opacity: 0; }
  .rank-badge {
    flex: none; width: 44px; height: 44px; border-radius: 50%;
    background: var(--c-surface); border: 2px solid var(--c-border);
    display: flex; align-items: center; justify-content: center;
    font-size: 22px; font-weight: 800; color: var(--c-text-secondary);
  }
  .rank-row.top .rank-badge { border-color: var(--c-accent); color: var(--c-accent-light); background: var(--c-accent-glow); }
  .rank-track { flex: 1; height: 44px; border-radius: 10px; background: rgba(255,255,255,0.06); overflow: hidden; }
  .rank-bar { height: 100%; border-radius: 10px; background: var(--c-accent); transform-origin: left center; }
  .rank-row.top .rank-bar { background: linear-gradient(90deg, var(--c-accent-dark), var(--c-accent-light)); }
  .rank-label { flex: none; width: 250px; font-size: 24px; font-weight: 600; color: var(--c-text);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .rank-val { flex: none; width: 96px; text-align: right; font-size: 24px; font-weight: 800;
    color: var(--c-text); font-variant-numeric: tabular-nums; }

  /* ========== growth-curve（增长曲线） ========== */
  .gc-card {
    position: absolute; left: 44px; right: 44px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none;
  }
  .gc-svg { width: 100%; height: auto; display: block; }
  .gc-line { fill: none; stroke: var(--c-accent); stroke-width: 6; stroke-linecap: round;
    stroke-dasharray: 1000; stroke-dashoffset: 1000; }
  .gc-area { fill: var(--c-accent-glow); stroke: none; opacity: 0; }
  .gc-dot { fill: var(--c-accent-light); stroke: #0a0f1a; stroke-width: 3; }
  .gc-label { fill: var(--c-text-secondary); font-size: 20px; font-weight: 600; text-anchor: middle; }

  /* ========== growth-bars（增长柱） ========== */
  .gb-card {
    position: absolute; left: 44px; right: 44px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none;
    display: flex; flex-direction: column;
  }
  .gb-plot { display: flex; align-items: flex-end; justify-content: center; gap: 26px; height: 560px; }
  .gb-col { display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 8px; opacity: 0; }
  .gb-bar { width: 108px; border-radius: 12px 12px 4px 4px;
    background: linear-gradient(180deg, var(--c-accent-light), var(--c-accent-dark));
    transform-origin: bottom center; box-shadow: 0 10px 24px rgba(0,0,0,0.3); }
  .gb-col.top .gb-bar { background: linear-gradient(180deg, var(--c-accent-light), var(--c-accent)); box-shadow: 0 0 34px var(--c-accent-glow); }
  .gb-val { font-size: 26px; font-weight: 800; color: var(--c-text); font-variant-numeric: tabular-nums; }
  .gb-caption { display: flex; justify-content: center; gap: 26px; margin-top: 14px; }
  .gb-cap { width: 108px; text-align: center; font-size: 20px; line-height: 1.3;
    color: var(--c-text-secondary); overflow: hidden; }

  /* ========== donut-split（环形分块） ========== */
  .donut-card {
    position: absolute; left: 44px; right: 44px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none;
    display: flex; align-items: center; gap: 30px;
  }
  .donut-svg { flex: none; width: 420px; height: 420px; }
  .donut-rot { transform: rotate(-90deg); transform-origin: 170px 170px; }
  .donut-seg { fill: none; stroke-width: 44; }
  .donut-center-num { fill: var(--c-text); font-size: 56px; font-weight: 900; text-anchor: middle; }
  .donut-center-sub { fill: var(--c-text-secondary); font-size: 24px; text-anchor: middle; }
  .donut-legend { flex: 1; display: flex; flex-direction: column; gap: 12px; }
  .donut-legend-item { display: flex; align-items: center; gap: 12px; opacity: 0;
    background: var(--c-surface); border-radius: 10px; padding: 10px 14px; }
  .donut-legend-dot { flex: none; width: 14px; height: 14px; border-radius: 4px; }
  .donut-legend-text { font-size: 22px; font-weight: 600; color: var(--c-text); }

  /* ========== punch-pill（金句药丸） ========== */
  .punch-card {
    position: absolute; left: 44px; right: 44px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none; text-align: center;
  }
  .punch-kicker { font-size: 24px; letter-spacing: 0.2em; color: var(--c-accent-light);
    font-weight: 700; margin-bottom: 26px; text-transform: uppercase; }
  .punch-pill {
    display: inline-block; padding: 30px 52px; border-radius: 999px;
    background: var(--c-accent); color: #fff;
    font-size: 52px; font-weight: 900; line-height: 1.35;
    box-shadow: 0 18px 50px var(--c-accent-glow);
  }
  .punch-foot { margin-top: 24px; font-size: 24px; color: var(--c-text-secondary); }

  /* ========== type-shift（排版流） ========== */
  .ts-card {
    position: absolute; left: 60px; right: 60px;
    top: 50%; transform: translateY(-50%);
    z-index: 25; pointer-events: none;
    display: flex; flex-direction: column; align-items: flex-start; gap: 10px;
  }
  .ts-line { color: var(--c-text); opacity: 0; }
  .ts-line.size-xl { font-size: 84px; font-weight: 900; line-height: 1.15; }
  .ts-line.size-lg { font-size: 60px; font-weight: 800; line-height: 1.2; }
  .ts-line.size-md { font-size: 42px; font-weight: 600; line-height: 1.3; color: var(--c-text-secondary); }
  .ts-line.accent { color: var(--c-accent-light); }

  /* ========== ui-callout（界面标注） ========== */
  .ui-callout-card {
    position: absolute; inset: 80px 44px 150px; z-index: 20;
    pointer-events: none; opacity: 0;
  }
  .uc-window {
    position: absolute; inset: 90px 20px 20px;
    background: rgba(15,23,42,0.92);
    border-radius: 18px;
    overflow: hidden;
    box-shadow: 0 24px 60px rgba(0,0,0,0.4);
  }
  .uc-titlebar { height: 52px; display: flex; align-items: center; gap: 8px; padding: 0 18px;
    background: rgba(30,41,59,0.95); border-bottom: 1px solid var(--c-border); }
  .uc-dot { width: 12px; height: 12px; border-radius: 50%; }
  .uc-dot.r { background: #ef4444; } .uc-dot.y { background: #eab308; } .uc-dot.g { background: #22c55e; }
  .uc-url { margin-left: 14px; font-size: 16px; color: var(--c-text-secondary);
    background: rgba(10,15,26,0.8); border-radius: 8px; padding: 5px 14px; }
  .uc-body { height: 420px; margin: 26px;
    background: repeating-linear-gradient(180deg, rgba(148,163,184,0.05) 0 40px, rgba(148,163,184,0.02) 40px 80px);
    border: 1px dashed rgba(148,163,184,0.25); border-radius: 10px; }
  .uc-callout {
    position: absolute; z-index: 30; display: flex; align-items: center; gap: 10px;
    background: var(--c-surface); border-left: 3px solid var(--c-accent); border-radius: 10px;
    padding: 10px 16px; opacity: 0; max-width: 560px;
  }
  .uc-callout-text { font-size: 22px; font-weight: 600; color: var(--c-text); line-height: 1.3; }
  .uc-pin { position: absolute; width: 18px; height: 18px; border-radius: 50%;
    background: var(--c-accent); border: 3px solid #0a0f1a; z-index: 31; opacity: 0; }
  .uc-slot-l1 { left: 0; top: 0; } .uc-slot-l2 { left: 0; top: 90px; }
  .uc-slot-r1 { right: 0; top: 180px; } .uc-slot-r2 { right: 0; top: 270px; }
  .uc-pin-l1 { left: 560px; top: 26px; } .uc-pin-l2 { left: 520px; top: 116px; }
  .uc-pin-r1 { right: 560px; top: 206px; } .uc-pin-r2 { right: 520px; top: 296px; }

  /* ========== versus-card 左右图片（v1 compare 兼容） ========== */
  .versus-img { width: 100%; height: 230px; object-fit: cover; border-radius: 12px; margin-top: 12px; }
</style>
</head>
<body>
<div id="root"
  data-composition-id="${escapeHtml(film.episode ?? 'ep')}_${filmHash(film)}"
  data-width="${canvasW}"
  data-height="${canvasH}"
  data-duration="${durationAttr}"
  data-no-timeline>

  ${chapterBar}
  ${hostLayer}

  <!-- 进度条 -->
  <div class="progress"><div id="progress-fill"></div></div>

  <!-- 场景层 -->
  ${scenesHTML}
</div>
<script>
  const FADE = 'cubic-bezier(0.22, 1, 0.36, 1)';
  const SNAP = 'cubic-bezier(0.16, 1, 0.3, 1)';
  const E = (id) => document.getElementById(id);
  const A = (el, kf, opts) => {
    if (!el) return;
    const anim = el.animate(kf, { fill: 'both', ...opts });
    anim.pause();
    return anim;
  };

  /* 进度条 */
  A(E('progress-fill'), [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], {
    duration: ${totalMs}, delay: 0, easing: 'linear',
  });

  /* chapter-bar 进度 */
  ${generateChapterAnim(film, totalMs)}

  /* 人物层幕间运镜 */
  ${hostFxAnim}

  ${animations}
</script>
</body>
</html>`
}

// ========== kind 路由 ==========

function generateScene(scene, project) {
  const { id, kind } = scene
  const dur = scene.endMs - scene.startMs
  const kbClass = pickKenBurns(id, dur)
  const styleVars = Object.entries(accentVars(scene.accent, project?.brand))
    .map(([k, v]) => `${k}:${v}`).join(';')
  const segOffset = scene.seg ? `left:${44 + (scene.offsetX ?? 0)}px;top:${280 + (scene.offsetY ?? 0)}px;` : ''

  // 通用入口属性（data-kind 供审计与测试对账）
  const baseAttrs = `id="${id}" data-kind="${escapeHtml(kind)}" data-start="${seconds(scene.startMs)}" data-duration="${seconds(dur)}" data-track-index="0"`
  const styleAttr = styleVars ? ` style="${styleVars}"` : ''

  // 未消费的媒体字段显式警告（禁止静默丢弃，v1 迁移常见坑）
  if (scene.ref !== undefined && kind !== 'cover' && kind !== 'screencast-full') {
    project.warnings?.push(`scene ${id}（${kind}）的 ref "${scene.ref}" 未被该 kind 使用：v2 架构中 PPT 页面图不再作为画面层；如需背景请改用 bgRef，封面请用 cover`)
  }
  if ((scene.leftRef !== undefined || scene.rightRef !== undefined) && kind !== 'versus-card') {
    project.warnings?.push(`scene ${id}（${kind}）的 leftRef/rightRef 未被该 kind 使用（仅 versus-card 消费）`)
  }

  const renderer = RENDERER_ENTRIES[kind]
  const base = renderer !== undefined
    ? renderer(scene, baseAttrs, styleAttr, kbClass, segOffset, project)
    : (() => {
      project.warnings?.push(`kind "${kind}" 无渲染器实现，scene ${id} 已降级为 bullet-reveal`)
      return renderBulletReveal(scene, baseAttrs, styleAttr, kbClass, segOffset, project)
    })()
  // 浮层卡（v2.18）：与 kind 独立的人物层左右信息卡，enterAt/exitAt 生命周期
  const overlaysHtml = Array.isArray(scene.overlay) && scene.overlay.length > 0 ? renderOverlays(scene) : ''
  return base.replace(/(\s*<\/section>)$/, overlaysHtml + '$1')
}

function renderOverlays(scene) {
  const html = (scene.overlay ?? []).map((o, i) => {
    const id = `${scene.id}-ov${i}`
    const lines = (o.lines ?? []).map((line, li) => {
      if (o.variant === 'steps') return `        <div class="ov-line" id="${id}-l${li}"><span class="no">${li + 1}</span><span>${escapeHtml(line)}</span></div>`
      if (o.variant === 'check') return `        <div class="ov-line" id="${id}-l${li}"><span class="tick">${escapeHtml('✔')}</span><span>${escapeHtml(line)}</span></div>`
      return `        <div class="ov-line" id="${id}-l${li}"><span>${escapeHtml(line)}</span></div>`
    }).join('\n')
    return `      <div class="ov-card side-${o.side}${o.variant ? ' ' + o.variant : ''}" id="${id}">
        ${o.kicker ? `<div class="ov-kicker" id="${id}-k">${escapeHtml(o.kicker)}</div>` : ''}
        ${o.title ? `<div class="ov-title" id="${id}-t">${escapeHtml(o.title)}</div>` : ''}
${lines}
      </div>`
  }).join('\n')
  return '\n' + html
}

// ========== 各 kind 渲染器 ==========

function renderCover(scene, baseAttrs, styleAttr, kbClass) {
  const img = scene.ref
    ? `<div class="cover-media ${kbClass}"><img src="${esc(scene.ref)}" /></div>`
    : `<div class="cover-media none" style="background:linear-gradient(150deg,#1e293b 0%,#0f172a 70%)"></div>`
  return `    <section class="clip card-cover" ${baseAttrs}${styleAttr}>
      ${img}
      <div class="cover-scrim"></div>
      <div class="cover-body">
        ${scene.headline !== undefined ? `<div class="cover-ep" id="${scene.id}-ep">${escapeHtml(scene.headline)}</div>` : ''}
        ${scene.subline !== undefined ? `<div class="cover-head" id="${scene.id}-head">${escapeHtml(scene.subline)}</div>` : ''}
        ${scene.notes !== undefined ? `<div class="cover-sub" id="${scene.id}-sub">${escapeHtml(scene.notes)}</div>` : ''}
      </div>
      <div class="bottom-scrim"></div>
    </section>`
}

function renderTransition(scene, baseAttrs, styleAttr) {
  return `    <section class="clip card-transition" ${baseAttrs}${styleAttr}>
      <div class="text-layer">
        <div class="trans-icon" id="${scene.id}-icon">→</div>
        ${scene.headline !== undefined ? `<div class="trans-head" id="${scene.id}-head">${escapeHtml(scene.headline)}</div>` : ''}
        ${scene.subline !== undefined ? `<div class="trans-sub" id="${scene.id}-sub">${escapeHtml(scene.subline)}</div>` : ''}
      </div>
    </section>`
}

function renderEnd(scene, baseAttrs, styleAttr, _kb, _seg, project) {
  const brand = project?.brand ?? null
  // Brand Kit 注入：scene 未显式写 subline/notes 时用 cta-text/cta-sub；org 追加出品方行
  const ctaText = scene.subline ?? (brand?.['cta-text'] !== undefined ? brand['cta-text'] : undefined)
  const ctaSub = scene.notes ?? (brand?.['cta-sub'] !== undefined ? brand['cta-sub'] : undefined)
  const org = brand?.org
  return `    <section class="clip card-end" ${baseAttrs}${styleAttr}>
      <div class="text-layer">
        ${scene.headline !== undefined ? `<div class="end-head" id="${scene.id}-head">${escapeHtml(scene.headline)}</div>` : ''}
        ${ctaText !== undefined ? `<div class="end-sub" id="${scene.id}-sub">${escapeHtml(ctaText)}</div>` : ''}
        ${ctaSub !== undefined ? `<div class="end-cta" id="${scene.id}-cta">${escapeHtml(ctaSub)}</div>` : ''}
        ${org ? `<div class="end-org">${escapeHtml(org)}</div>` : ''}
      </div>
    </section>`
}

function renderBulletReveal(scene, baseAttrs, styleAttr, kbClass, segOffset, project) {
  const filled = fillAppearAt(scene.bullets ?? [], scene.startMs, scene.endMs)
  const allItems = []
  if (scene.headline !== undefined) {
    allItems.push({ text: scene.headline, cls: 'br-item head' })
  }
  if (scene.subline !== undefined) {
    allItems.push({ text: scene.subline, cls: 'br-item sub' })
  }
  filled.forEach((b) => allItems.push({ text: b.text, cls: 'br-item', appearAt: b.appearAt }))

  const bulletsHtml = allItems.length > 0
    ? `      <div class="bullet-reveal-stack" id="${scene.id}-stack">
`
      + allItems.map((item, i) => {
          const isStatic = item.cls.includes('head') || item.cls.includes('sub')
          const staticStyle = isStatic ? ' style="opacity:1;transform:none"' : ''
          // v2.9 词级高亮：wordHighlight 场景 + 词级时钟可用 + 匹配成功 → 词块 span 化
          const inner = !isStatic && scene.wordHighlight === true && project?.wordClock != null
            ? renderWordChips(scene.id, i, item.text, project.wordClock, scene)
            : null
          return `        <div class="${item.cls}" id="${scene.id}-b${i}" data-appear="${item.appearAt ?? ''}"${staticStyle}><div class="br-text">${inner ?? escapeHtml(item.text)}</div></div>`
        }).join('\n')
      + '\n      </div>'
    : ''

  const bgImgHtml = scene.bgRef !== undefined
    ? `      <img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" />
      <div class="bullet-reveal-dim"></div>`
    : '      <div class="bullet-reveal-dim" style="background:rgba(10,15,26,0.95)"></div>'
  // PPT page images removed: content is carried by kind cards only
  const dimLayer = scene.dimAt !== undefined
    ? `      <div class="dim-layer" id="${scene.id}-dim"></div>`
    : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
${bgImgHtml}
      ${bulletsHtml}
${dimLayer}
      <div class="bottom-scrim"></div>
      <div class="counter" id="${scene.id}-num"></div>
    </section>`
}

/** 词级高亮 span 渲染：匹配失败时返回 null（回退整条纯文本）。 */
function renderWordChips(sceneId, itemIndex, text, wordClock, scene) {
  const result = computeWordHighlight(text, wordClock, scene)
  if (result === null) return null
  return result.tokens
    .map((t, ti) => `<span class="w-chip" id="${sceneId}-w${itemIndex}-${ti}">${escapeHtml(t.text)}</span>`)
    .join('')
}

function renderStatProof(scene, baseAttrs, styleAttr) {
  const p = scene.params ?? {}
  const value = p.value ?? scene.headline ?? '0'
  const kicker = p.kickerZh ?? p.kicker ?? scene.subline ?? ''
  const foot = p.footZh ?? p.footEn ?? scene.notes ?? ''
  const prefix = p.prefix ?? ''
  const suffix = p.suffix ?? ''
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="stat-proof-card" id="${scene.id}-card">
        ${kicker ? `<div class="stat-kicker" id="${scene.id}-kicker">${escapeHtml(kicker)}</div>` : ''}
        <div class="stat-value" id="${scene.id}-value">${escapeHtml(prefix)}${escapeHtml(value)}${escapeHtml(suffix)}</div>
        ${foot ? `<div class="stat-foot" id="${scene.id}-foot">${escapeHtml(foot)}</div>` : ''}
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

function renderQuoteLockup(scene, baseAttrs, styleAttr) {
  const lines = (scene.bullets ?? []).map((b) => typeof b === 'object' ? b.text : b)
  if (scene.headline) lines.unshift(scene.headline)
  const author = scene.subline ?? scene.notes ?? ''
  const lineHtml = lines.map((l, i) =>
    `        <div class="quote-line" id="${scene.id}-q${i}">${escapeHtml(l)}</div>`
  ).join('\n')
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="quote-lockup-card" id="${scene.id}-card">
${lineHtml}
        ${author ? `<div class="quote-author" id="${scene.id}-auth">— ${escapeHtml(author)}</div>` : ''}
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

function renderStepTimeline(scene, baseAttrs, styleAttr) {
  const steps = scene.bullets ?? []
  const revealed = scene.params?.revealed ?? steps.length
  const stepHtml = steps.map((b, i) => {
    const text = typeof b === 'object' ? b.text : b
    const done = i < revealed ? ' done' : ''
    return `        <div class="step-item" id="${scene.id}-s${i}"><div class="step-num${done}">${i + 1}</div><div class="step-text">${escapeHtml(text)}</div></div>`
  }).join('\n')
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="step-timeline-card" id="${scene.id}-card">
${stepHtml}
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

function renderVersusCard(scene, baseAttrs, styleAttr) {
  const p = scene.params ?? {}
  const aKicker = p.aKicker ?? scene.leftLabel ?? 'A'
  const aTitle = p.aTitle ?? scene.headline ?? ''
  const aSub = p.aSub ?? ''
  const bKicker = p.bKicker ?? scene.rightLabel ?? 'B'
  const bTitle = p.bTitle ?? scene.subline ?? ''
  const bSub = p.bSub ?? ''
  const winner = p.winner ?? 'none'
  const aWin = winner === 'a' ? ' winner' : ''
  const bWin = winner === 'b' ? ' winner' : ''
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="versus-card-wrap" id="${scene.id}-card">
        <div class="versus-side${aWin}" id="${scene.id}-left">
          <div class="versus-label">${escapeHtml(aKicker)}</div>
          <div class="versus-title">${escapeHtml(aTitle)}</div>
          ${aSub ? `<div class="versus-sub">${escapeHtml(aSub)}</div>` : ''}
          ${scene.leftRef ? `<img class="versus-img" src="${esc(scene.leftRef)}" alt="" />` : ''}
        </div>
        <div class="versus-vs" id="${scene.id}-vs">VS</div>
        <div class="versus-side${bWin}" id="${scene.id}-right">
          <div class="versus-label">${escapeHtml(bKicker)}</div>
          <div class="versus-title">${escapeHtml(bTitle)}</div>
          ${bSub ? `<div class="versus-sub">${escapeHtml(bSub)}</div>` : ''}
          ${scene.rightRef ? `<img class="versus-img" src="${esc(scene.rightRef)}" alt="" />` : ''}
        </div>
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

function renderPinBoard(scene, baseAttrs, styleAttr, segOffset) {
  const items = scene.bullets ?? []
  const title = scene.headline ?? ''
  const itemHtml = items.map((b, i) => {
    const text = typeof b === 'object' ? b.text : b
    return `        <div class="pin-item" id="${scene.id}-p${i}"><div class="pin-dot"></div><div class="pin-text">${escapeHtml(text)}</div></div>`
  }).join('\n')
  const style = segOffset ? ` style="${segOffset}"` : ''
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="pin-board-card" id="${scene.id}-card"${style}>
        ${title ? `<div class="kicker" id="${scene.id}-title">${escapeHtml(title)}</div>` : ''}
${itemHtml}
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

// ========== focus-dim-spotlight 布局几何（渲染器与动画生成共用，杜绝两处漂移） ==========

const FD_LAYOUT = {
  cardX: 44, cardW: 992, cardTop: 400, cardPad: 20,
  headH: 70, footH: 64, rowH: 96, rowGap: 18,
  insetX: 10, padY: 4, widePad: 8,
}

/** 计算各行聚光窗口与整卡 WIDE 矩形（与 .fd-* CSS 常量一致，生成期定值，无运行时测量）。 */
function fdGeometry(scene) {
  const rows = (scene.bullets ?? []).length
  const hasHead = scene.headline !== undefined
  const hasFoot = scene.subline !== undefined || scene.notes !== undefined
  const rowsTop = FD_LAYOUT.cardTop + FD_LAYOUT.cardPad + (hasHead ? FD_LAYOUT.headH : 0)
  const rowX = FD_LAYOUT.cardX + FD_LAYOUT.cardPad
  const rowW = FD_LAYOUT.cardW - FD_LAYOUT.cardPad * 2
  const targets = Array.from({ length: rows }, (_, i) => ({
    x: rowX + FD_LAYOUT.insetX,
    y: rowsTop + i * (FD_LAYOUT.rowH + FD_LAYOUT.rowGap) - FD_LAYOUT.padY,
    w: rowW - FD_LAYOUT.insetX * 2,
    h: FD_LAYOUT.rowH + FD_LAYOUT.padY * 2,
  }))
  const cardH = FD_LAYOUT.cardPad * 2
    + (hasHead ? FD_LAYOUT.headH : 0)
    + rows * FD_LAYOUT.rowH
    + Math.max(0, rows - 1) * FD_LAYOUT.rowGap
    + (hasFoot ? FD_LAYOUT.footH : 0)
  const wide = {
    x: FD_LAYOUT.cardX - FD_LAYOUT.widePad,
    y: FD_LAYOUT.cardTop - FD_LAYOUT.widePad,
    w: FD_LAYOUT.cardW + FD_LAYOUT.widePad * 2,
    h: cardH + FD_LAYOUT.widePad * 2,
  }
  return { targets, wide }
}

function renderFocusDimSpotlight(scene, baseAttrs, styleAttr) {
  const items = scene.bullets ?? []
  const p = scene.params ?? {}
  const dimTo = Number.isFinite(Number(p.dimTo)) ? Math.min(0.9, Math.max(0.2, Number(p.dimTo))) : 0.55
  const { targets } = fdGeometry(scene)
  const g0 = targets[0] ?? { x: 60, y: 480, w: 920, h: 104 }
  const rowsHtml = items.map((b, i) => {
    const text = typeof b === 'object' ? b.text : b
    return `        <div class="fd-row" id="${scene.id}-r${i}"><div class="fd-row-text">${escapeHtml(text)}</div></div>`
  }).join('\n')
  const foot = scene.subline ?? scene.notes
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="fd-card" id="${scene.id}-card">
        ${scene.headline !== undefined ? `<div class="fd-head">${escapeHtml(scene.headline)}</div>` : ''}
${rowsHtml}
        ${foot !== undefined ? `<div class="fd-foot">${escapeHtml(foot)}</div>` : ''}
      </div>
      <div class="fd-spot" id="${scene.id}-spot" style="width:${g0.w}px;height:${g0.h}px;transform:translate(${g0.x}px,${g0.y}px);box-shadow:0 0 0 9999px rgba(0,0,0,${dimTo})"></div>
      <div class="fd-ring" id="${scene.id}-ring" style="width:${g0.w}px;height:${g0.h}px;transform:translate(${g0.x}px,${g0.y}px) scale(0.95)"><div class="fd-ring-glow" id="${scene.id}-glow"></div></div>
${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

function renderScreencastFull(scene, baseAttrs, styleAttr) {
  // 全屏录屏/截图段（v2.19）：ref 铺满 + 顶部轻压暗 + 浮层文字卡（renderOverlays 通用）
  // 无 ref 时显示深色底 + 占位提示（素材后补，例如录屏/界面截图）
  const p = scene.params ?? {}
  const fit = p.fit === 'contain' ? 'contain' : 'cover'
  const dimTop = Number.isFinite(Number(p.dimTop)) ? Number(p.dimTop) : 0.25
  const imgHtml = scene.ref
    ? `<img class="sc-full" src="${esc(scene.ref)}" alt="" style="object-fit:${fit}" />`
    : '<div class="sc-full sc-empty">界面演示素材后补<br>（录屏 / 界面截图 → s02.ref）</div>'
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''
  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      ${imgHtml}
      <div class="sc-dim" style="background:linear-gradient(180deg, rgba(10,15,26,${dimTop}) 0%, rgba(10,15,26,0.12) 40%, rgba(10,15,26,0.55) 100%)"></div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

function renderLoopCycleDiagram(scene, baseAttrs, styleAttr) {
  // 循环流程图（v2.24）：SVG 环形弧线箭头 + 圆周节点逐个点亮 + 中心主题圆
  const p = scene.params ?? {}
  const labels = Array.isArray(p.nodes) && p.nodes.length >= 2
    ? p.nodes.slice(0, 8)
    : (scene.bullets ?? []).map((b) => (typeof b === 'object' ? b.text : b)).slice(0, 8)
  const n = Math.max(2, labels.length)
  const cx = 540, cy = 880
  const R = Number.isFinite(Number(p.radius)) ? Math.max(180, Math.min(420, Number(p.radius))) : 300
  const chipR = 74
  // 节点圆心角：从顶部（-90°）顺时针均布
  const pos = (i) => {
    const ang = (-90 + (360 / n) * i) * Math.PI / 180
    return { x: cx + R * Math.cos(ang), y: cy + R * Math.sin(ang) }
  }
  let arcs = ''
  for (let i = 0; i < n; i++) {
    const a = pos(i)
    const b2 = pos((i + 1) % n)
    // 两节点间留出圆片半径的空隙，弧线沿圆周走
    const gap = (chipR + 12) / R
    const angA = (-90 + (360 / n) * i) * Math.PI / 180 + gap
    const angB = (-90 + (360 / n) * (i + 1)) * Math.PI / 180 - gap
    const x1 = cx + R * Math.cos(angA), y1 = cy + R * Math.sin(angA)
    const x2 = cx + R * Math.cos(angB), y2 = cy + R * Math.sin(angB)
    arcs += `<path class="lc-arc" id="${scene.id}-arc${i}" d="M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${R} ${R} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}" marker-end="url(#${scene.id}-arrow)" />`
  }
  const nodesHtml = labels.map((label, i) => {
    const pt = pos(i)
    const lx = pt.x - 105, ly = pt.y + chipR / 2 + 14
    const text = escapeHtml(label)
    return `      <div class="lc-node" id="${scene.id}-node${i}" style="left:${lx.toFixed(0)}px;top:${ly.toFixed(0)}px">
        <div class="lc-chip" id="${scene.id}-chip${i}"><span class="lc-no">${i + 1}</span></div>
        <div class="lc-label" id="${scene.id}-lab${i}">${text}</div>
      </div>`
  }).join('\n')
  const centerText = p.centerText ?? scene.headline ?? ''
  const centerSize = 190
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''
  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="lc-stage">
        <svg width="1080" height="1920" viewBox="0 0 1080 1920" style="position:absolute;inset:0">
          <defs>
            <marker id="${scene.id}-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--c-accent)" />
            </marker>
          </defs>
          ${arcs}
        </svg>
        <div class="lc-center" id="${scene.id}-center" style="left:${cx - centerSize / 2}px;top:${cy - centerSize / 2}px;width:${centerSize}px;height:${centerSize}px">${escapeHtml(centerText)}</div>
${nodesHtml}
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

function renderConcept3d(scene, baseAttrs, styleAttr) {
  // 3D 插图主体段（v2.24）：多角度静态图序列交叉淡化推拉，模拟 3D 演变
  const p = scene.params ?? {}
  const refs = Array.isArray(p.refs) && p.refs.length >= 2 ? p.refs.slice(0, 4) : (scene.ref ? [scene.ref] : [])
  const holdMs = Number.isFinite(Number(p.holdMs)) ? Math.max(800, Math.min(6000, Number(p.holdMs))) : 2600
  const badge = scene.headline ?? ''
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''
  const imgs = refs.map((r, i) => `<img id="${scene.id}-v${i}" src="${esc(r)}" alt="" />`).join('\n')
  const badgeHtml = badge ? `<div class="c3d-badge" id="${scene.id}-badge">${escapeHtml(badge)}</div>` : ''
  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      <div class="c3d-stack" id="${scene.id}-stack">
${imgs}
      </div>
      ${badgeHtml}
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

function renderFocusCard(scene, baseAttrs, styleAttr) {
  const items = scene.bullets ?? []
  if (scene.headline) items.unshift({ text: scene.headline, highlight: true })
  const itemHtml = items.map((b, i) => {
    const text = typeof b === 'object' ? b.text : b
    return `        <div class="focus-item" id="${scene.id}-f${i}">${escapeHtml(text)}</div>`
  }).join('\n')
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="focus-ring" id="${scene.id}-ring"></div>
      <div class="focus-card" id="${scene.id}-card">
${itemHtml}
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

function renderBlurText(scene, baseAttrs, styleAttr) {
  const lines = scene.bullets ?? []
  if (scene.headline) lines.unshift(scene.headline)
  const lineHtml = lines.map((b, i) => {
    const text = typeof b === 'object' ? b.text : b
    return `        <div class="blur-line" id="${scene.id}-l${i}">${escapeHtml(text)}</div>`
  }).join('\n')
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="blur-text-card" id="${scene.id}-card">
${lineHtml}
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

function renderChecklist(scene, baseAttrs, styleAttr) {
  const items = scene.bullets ?? []
  const checked = scene.params?.checked ?? 0
  const title = scene.headline ?? ''
  const itemHtml = items.map((b, i) => {
    const text = typeof b === 'object' ? b.text : b
    const done = i < checked ? ' done' : ''
    const mark = i < checked ? '✓' : ''
    return `        <div class="check-item" id="${scene.id}-c${i}"><div class="check-box${done}">${mark}</div><div class="check-text">${escapeHtml(text)}</div></div>`
  }).join('\n')
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="checklist-card" id="${scene.id}-card">
        ${title ? `<div class="kicker" style="margin-bottom:12px">${escapeHtml(title)}</div>` : ''}
${itemHtml}
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

function renderTerminal(scene, baseAttrs, styleAttr) {
  const p = scene.params ?? {}
  const file = p.file ?? scene.headline ?? 'terminal'
  const lines = scene.bullets ?? []
  const cps = p.cps ?? 30
  const lineHtml = lines.map((b, i) => {
    const raw = typeof b === 'object' ? b.text : b
    let cls = 'terminal-line'
    let text = raw
    if (raw.startsWith('$')) { cls += ' term-prompt'; text = raw; }
    else if (raw.startsWith('✓')) { cls += ' term-success'; }
    else if (raw.startsWith('✗')) { cls += ' term-fail'; }
    else if (raw.startsWith('#')) { cls += ' term-comment'; }
    return `        <div class="${cls}" id="${scene.id}-t${i}">${escapeHtml(text)}</div>`
  }).join('\n')
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      <div class="terminal-card" id="${scene.id}-card">
        <div class="terminal-header">
          <div class="terminal-dot r"></div><div class="terminal-dot y"></div><div class="terminal-dot g"></div>
          <div class="terminal-title">${escapeHtml(file)}</div>
        </div>
        <div class="terminal-body">
${lineHtml}
        </div>
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

function renderTermCard(scene, baseAttrs, styleAttr) {
  const p = scene.params ?? {}
  const en = p.en ?? ''
  const term = p.term ?? scene.headline ?? ''
  const def = p.def ?? scene.subline ?? ''
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="term-card-wrap" id="${scene.id}-card">
        ${en ? `<div class="term-en">${escapeHtml(en)}</div>` : ''}
        <div class="term-name">${escapeHtml(term)}</div>
        <div class="term-def">${escapeHtml(def)}</div>
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

// ========== ring-metric（指标环） ==========

function renderRingMetric(scene, baseAttrs, styleAttr) {
  const p = scene.params ?? {}
  const value = ringValue(scene)
  const unit = p.unit ?? '%'
  const label = p.labelZh ?? scene.subline ?? scene.headline ?? ''
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="ring-metric-card" id="${scene.id}-card">
        <svg class="ring-svg" viewBox="0 0 340 340">
          <g class="ring-rot" id="${scene.id}-rot">
            <circle class="ring-track" cx="170" cy="170" r="140" />
            <circle class="ring-arc" id="${scene.id}-ring" cx="170" cy="170" r="140" />
          </g>
        </svg>
        <div class="ring-center">
          <div class="ring-num" id="${scene.id}-value">${escapeHtml(String(value))}${escapeHtml(unit)}</div>
          ${label ? `<div class="ring-label" id="${scene.id}-label">${escapeHtml(label)}</div>` : ''}
        </div>
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

// ========== odometer（翻牌计数） ==========

function renderOdometer(scene, baseAttrs, styleAttr) {
  const p = scene.params ?? {}
  const raw = String(p.value ?? scene.headline ?? '0')
  const kicker = p.kickerZh ?? scene.subline ?? ''
  const foot = p.footZh ?? scene.notes ?? ''
  const tiles = [...raw].map((ch, i) => {
    const isDigit = ch >= '0' && ch <= '9'
    return `<div class="odo-tile${isDigit ? '' : ' odo-sep'}" id="${scene.id}-d${i}">${escapeHtml(ch)}</div>`
  }).join('\n      ')
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="odometer-card" id="${scene.id}-card">
        ${kicker ? `<div class="stat-kicker" id="${scene.id}-kicker">${escapeHtml(kicker)}</div>` : ''}
        <div class="odo-row" style="margin-top:${kicker ? 20 : 0}px">
      ${tiles}
        </div>
        ${foot ? `<div class="stat-foot" id="${scene.id}-foot">${escapeHtml(foot)}</div>` : ''}
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

// ========== rank-bars（排名条） ==========

function renderRankBars(scene, baseAttrs, styleAttr) {
  const p = scene.params ?? {}
  const labels = bulletTexts(scene)
  const values = seriesValues(scene)
  const unit = p.unit ?? ''
  const numbers = labels.map((_, i) => values[i])
  const hasNumbers = numbers.some((v) => Number.isFinite(v) && v !== null)
  const max = Number.isFinite(Number(p.max)) && p.max > 0 ? Number(p.max)
    : hasNumbers ? Math.max(...numbers.map((v) => (Number.isFinite(v) && v !== null ? v : 0))) : 100
  const rows = labels.map((text, i) => {
    const v = numbers[i]
    const width = Number.isFinite(v) && v !== null ? Math.max(4, Math.min(100, (v / max) * 100)) : 100
    const top = i === 0 ? ' top' : ''
    const valHtml = Number.isFinite(v) && v !== null
      ? `<div class="rank-val">${escapeHtml(String(v))}${escapeHtml(unit)}</div>`
      : '<div class="rank-val"></div>'
    return `        <div class="rank-row${top}" id="${scene.id}-row${i}">
          <div class="rank-badge">${i + 1}</div>
          <div class="rank-label">${escapeHtml(text)}</div>
          <div class="rank-track"><div class="rank-bar" id="${scene.id}-bar${i}" style="width:${width.toFixed(1)}%"></div></div>
          ${valHtml}
        </div>`
  }).join('\n')
  const title = scene.headline ?? ''
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="rank-card" id="${scene.id}-card">
        ${title ? `<div class="kicker" style="margin-bottom:16px">${escapeHtml(title)}</div>` : ''}
${rows}
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

// ========== growth-curve（增长曲线） ==========

const GC = { W: 900, H: 400, PAD_L: 50, PAD_R: 50, PAD_T: 60, PAD_B: 70 }

function growthCurveGeometry(scene) {
  const values = curveValues(scene)
  const n = values.length
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = (max - min) || 1
  const innerW = GC.W - GC.PAD_L - GC.PAD_R
  const innerH = GC.H - GC.PAD_T - GC.PAD_B
  const xs = values.map((_, i) => GC.PAD_L + (n === 1 ? innerW / 2 : (i * innerW) / (n - 1)))
  const ys = values.map((v) => GC.PAD_T + (1 - (v - min) / span) * innerH)
  let d = `M ${xs[0].toFixed(1)} ${ys[0].toFixed(1)}`
  for (let i = 1; i < n; i++) {
    const cx = ((xs[i - 1] + xs[i]) / 2).toFixed(1)
    d += ` C ${cx} ${ys[i - 1].toFixed(1)}, ${cx} ${ys[i].toFixed(1)}, ${xs[i].toFixed(1)} ${ys[i].toFixed(1)}`
  }
  const area = `${d} L ${xs[n - 1].toFixed(1)} ${GC.H - GC.PAD_B} L ${xs[0].toFixed(1)} ${GC.H - GC.PAD_B} Z`
  const points = xs.map((x, i) => ({ x, y: ys[i] }))
  return { d, area, points }
}

function renderGrowthCurve(scene, baseAttrs, styleAttr) {
  const geo = growthCurveGeometry(scene)
  const labels = bulletTexts(scene)
  const title = scene.headline ?? ''
  const dots = geo.points.map((pt, i) => {
    const label = labels[i] !== undefined ? `<text class="gc-label" x="${pt.x.toFixed(1)}" y="${(GC.H - GC.PAD_B + 34).toFixed(1)}">${escapeHtml(labels[i])}</text>` : ''
    return `          <circle class="gc-dot" id="${scene.id}-dot${i}" cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="9" />${label}`
  }).join('\n')
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="gc-card" id="${scene.id}-card">
        ${title ? `<div class="kicker" style="margin-bottom:16px">${escapeHtml(title)}</div>` : ''}
        <svg class="gc-svg" viewBox="0 0 ${GC.W} ${GC.H}">
          <path class="gc-area" id="${scene.id}-area" d="${geo.area}" />
          <path class="gc-line" id="${scene.id}-line" d="${geo.d}" pathLength="1000" />
${dots}
        </svg>
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

// ========== growth-bars（增长柱） ==========

function renderGrowthBars(scene, baseAttrs, styleAttr) {
  const p = scene.params ?? {}
  const labels = bulletTexts(scene)
  const values = seriesValues(scene)
  const unit = p.unit ?? ''
  const numbers = labels.map((_, i) => values[i])
  const hasNumbers = numbers.some((v) => Number.isFinite(v) && v !== null)
  const max = Number.isFinite(Number(p.max)) && p.max > 0 ? Number(p.max)
    : hasNumbers ? Math.max(...numbers.map((v) => (Number.isFinite(v) && v !== null ? v : 0))) : 100
  const maxIdx = numbers.reduce((best, v, i) => (Number.isFinite(v) && v !== null && v > (numbers[best] ?? -Infinity) ? i : best), 0)
  const cols = labels.map((text, i) => {
    const v = numbers[i]
    const height = Number.isFinite(v) && v !== null ? Math.max(6, (v / max) * 100) : 100
    const top = i === maxIdx ? ' top' : ''
    const valHtml = Number.isFinite(v) && v !== null ? `${escapeHtml(String(v))}${escapeHtml(unit)}` : ''
    return `        <div class="gb-col${top}" id="${scene.id}-col${i}">
          ${valHtml ? `<div class="gb-val">${valHtml}</div>` : ''}
          <div class="gb-bar" id="${scene.id}-gbar${i}" style="height:${(height * 5.0).toFixed(0)}px"></div>
        </div>`
  }).join('\n')
  const captions = labels.map((text, i) =>
    `          <div class="gb-cap">${escapeHtml(text)}</div>`,
  ).join('\n')
  const title = scene.headline ?? ''
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="gb-card" id="${scene.id}-card">
        ${title ? `<div class="kicker" style="margin-bottom:16px">${escapeHtml(title)}</div>` : ''}
        <div class="gb-plot">
${cols}
        </div>
        <div class="gb-caption">
${captions}
        </div>
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

// ========== donut-split（环形分块） ==========

const DONUT_C = 879.6

const DONUT_PALETTE = [
  'var(--c-accent)',
  'var(--c-accent-light)',
  'var(--c-accent-dark)',
  '#94a3b8',
  '#64748b',
  '#475569',
]

function renderDonutSplit(scene, baseAttrs, styleAttr) {
  const values = donutValues(scene)
  const labels = bulletTexts(scene)
  const total = values.reduce((sum, v) => sum + v, 0) || 1
  let acc = 0
  const segs = values.map((v, i) => {
    const frac = v / total
    const seg = {
      len: frac * DONUT_C,
      start: acc * DONUT_C,
      color: DONUT_PALETTE[i % DONUT_PALETTE.length],
    }
    acc += frac
    return seg
  })
  const centerLabel = scene.subline ?? ''
  const circleHtml = segs.map((s, i) =>
    `          <circle class="donut-seg" id="${scene.id}-seg${i}" cx="170" cy="170" r="140"
            stroke="${s.color}" stroke-dasharray="${s.len.toFixed(1)} ${(DONUT_C - s.len).toFixed(1)}"
            stroke-dashoffset="${(-s.start).toFixed(1)}" />`,
  ).join('\n')
  const legendHtml = labels.map((text, i) =>
    `          <div class="donut-legend-item" id="${scene.id}-leg${i}">
            <div class="donut-legend-dot" style="background:${DONUT_PALETTE[i % DONUT_PALETTE.length]}"></div>
            <div class="donut-legend-text">${escapeHtml(text)}</div>
          </div>`,
  ).join('\n')
  const title = scene.headline ?? ''
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="donut-card" id="${scene.id}-card">
        <svg class="donut-svg" viewBox="0 0 340 340">
          <g class="donut-rot">
${circleHtml}
          </g>
          <text class="donut-center-num" x="170" y="164">${escapeHtml(title || String(values.length))}</text>
          ${centerLabel ? `<text class="donut-center-sub" x="170" y="204">${escapeHtml(centerLabel)}</text>` : ''}
        </svg>
        <div class="donut-legend">
${legendHtml}
        </div>
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

// ========== punch-pill（金句药丸） ==========

function renderPunchPill(scene, baseAttrs, styleAttr) {
  const p = scene.params ?? {}
  const first = (scene.bullets ?? [])[0]
  const quote = p.text ?? scene.headline ?? (typeof first === 'object' ? first?.text : first) ?? ''
  const kicker = p.kickerZh ?? scene.subline ?? ''
  const foot = p.footZh ?? scene.notes ?? ''
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="punch-card" id="${scene.id}-card">
        ${kicker ? `<div class="punch-kicker" id="${scene.id}-kicker">${escapeHtml(kicker)}</div>` : ''}
        <div class="punch-pill" id="${scene.id}-pill">${escapeHtml(quote)}</div>
        ${foot ? `<div class="punch-foot" id="${scene.id}-foot">${escapeHtml(foot)}</div>` : ''}
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

// ========== type-shift（排版流） ==========

function renderTypeShift(scene, baseAttrs, styleAttr) {
  const lines = bulletTexts(scene)
  if (scene.headline) lines.unshift(scene.headline)
  const sizeClasses = ['size-xl', 'size-lg', 'size-md']
  const lineHtml = lines.map((text, i) => {
    const size = sizeClasses[i % sizeClasses.length]
    const accentLine = i === 0 && (scene.bullets ?? [])[0]?.highlight === true ? ' accent' : ''
    return `        <div class="ts-line ${size}${accentLine}" id="${scene.id}-t${i}">${escapeHtml(text)}</div>`
  }).join('\n')
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      ${scene.bgRef ? `<img class="bullet-reveal-bgimg" src="${esc(scene.bgRef)}" alt="" /><div class="bullet-reveal-dim"></div>` : ''}
      <div class="ts-card" id="${scene.id}-card">
${lineHtml}
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

// ========== ui-callout（界面标注） ==========

const UC_SLOTS = ['uc-slot-l1', 'uc-slot-l2', 'uc-slot-r1', 'uc-slot-r2']
const UC_PINS = ['uc-pin-l1', 'uc-pin-l2', 'uc-pin-r1', 'uc-pin-r2']

function renderUiCallout(scene, baseAttrs, styleAttr) {
  const p = scene.params ?? {}
  const url = p.url ?? scene.headline ?? 'preview'
  const items = bulletTexts(scene)
  const calloutHtml = items.map((text, i) => {
    const slot = UC_SLOTS[i % UC_SLOTS.length]
    const pin = UC_PINS[i % UC_PINS.length]
    return `      <div class="uc-pin ${pin}" id="${scene.id}-pin${i}"></div>
      <div class="uc-callout ${slot}" id="${scene.id}-c${i}"><div class="uc-callout-text">${escapeHtml(text)}</div></div>`
  }).join('\n')
  const dimLayer = scene.dimAt !== undefined ? `<div class="dim-layer" id="${scene.id}-dim"></div>` : ''

  return `    <section class="clip" ${baseAttrs}${styleAttr}>
      <div class="bullet-reveal-bg" id="${scene.id}-bg"></div>
      <div class="ui-callout-card" id="${scene.id}-card">
        <div class="uc-window">
          <div class="uc-titlebar">
            <div class="uc-dot r"></div><div class="uc-dot y"></div><div class="uc-dot g"></div>
            <div class="uc-url">${escapeHtml(url)}</div>
          </div>
          <div class="uc-body"></div>
        </div>
${calloutHtml}
      </div>
      ${dimLayer}
      <div class="bottom-scrim"></div>
    </section>`
}

// ========== kind 渲染器注册表（与 film.js KIND_TYPES 对账的单一事实源） ==========

const RENDERER_ENTRIES = {
  cover: (s, a, st, kb) => renderCover(s, a, st, kb),
  transition: (s, a, st) => renderTransition(s, a, st),
  end: (s, a, st, kb, seg, project) => renderEnd(s, a, st, kb, seg, project),
  'chapter-bar': () => '', // 常驻层在 composeHTML 中统一生成
  'bullet-reveal': (s, a, st, kb, seg, project) => renderBulletReveal(s, a, st, kb, seg, project),
  'pin-board': (s, a, st, _kb, seg) => renderPinBoard(s, a, st, seg),
  'focus-card': (s, a, st) => renderFocusCard(s, a, st),
  'focus-dim-spotlight': (s, a, st) => renderFocusDimSpotlight(s, a, st),
  'stat-proof': (s, a, st) => renderStatProof(s, a, st),
  'ring-metric': (s, a, st) => renderRingMetric(s, a, st),
  odometer: (s, a, st) => renderOdometer(s, a, st),
  'rank-bars': (s, a, st) => renderRankBars(s, a, st),
  'growth-curve': (s, a, st) => renderGrowthCurve(s, a, st),
  'growth-bars': (s, a, st) => renderGrowthBars(s, a, st),
  'donut-split': (s, a, st) => renderDonutSplit(s, a, st),
  'versus-card': (s, a, st) => renderVersusCard(s, a, st),
  'quote-lockup': (s, a, st) => renderQuoteLockup(s, a, st),
  'punch-pill': (s, a, st) => renderPunchPill(s, a, st),
  'blur-text': (s, a, st) => renderBlurText(s, a, st),
  'type-shift': (s, a, st) => renderTypeShift(s, a, st),
  'step-timeline': (s, a, st) => renderStepTimeline(s, a, st),
  checklist: (s, a, st) => renderChecklist(s, a, st),
  'term-card': (s, a, st) => renderTermCard(s, a, st),
  'ui-callout': (s, a, st) => renderUiCallout(s, a, st),
  'terminal-3d': (s, a, st) => renderTerminal(s, a, st),
  'screencast-full': (s, a, st) => renderScreencastFull(s, a, st),
  'loop-cycle-diagram': (s, a, st) => renderLoopCycleDiagram(s, a, st),
  'concept-3d': (s, a, st) => renderConcept3d(s, a, st),
}

/** 已实现渲染器的 kind 集合（供一致性自检：KIND_TYPES ⊆ RENDERED_KINDS）。 */
export const RENDERED_KINDS = new Set(Object.keys(RENDERER_ENTRIES))

// ========== chapter-bar 常驻层 ==========

function generateChapterBar(film, totalMs) {
  const chapters = film.chapters ?? []
  if (chapters.length === 0) return ''
  const items = chapters.map((ch, i) => {
    const label = typeof ch === 'string' ? ch : (ch.label ?? '')
    const start = typeof ch === 'object' ? (ch.startMs ?? 0) : 0
    return `    <div class="chapter-item" id="ch-item-${i}" data-label="${escapeHtml(label)}" data-start="${start}"><div class="chapter-progress" id="ch-prog-${i}"></div></div>`
  }).join('\n')

  return `  <!-- chapter-bar 常驻层 -->
  <div class="chapter-bar" id="chapter-bar">
${items}
  </div>`
}

function generateChapterAnim(film, totalMs) {
  const chapters = film.chapters ?? []
  if (chapters.length === 0) return ''
  const lines = []
  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i]
    const start = typeof ch === 'object' ? (ch.startMs ?? 0) : 0
    const nextStart = i + 1 < chapters.length
      ? (typeof chapters[i + 1] === 'object' ? (chapters[i + 1].startMs ?? totalMs) : totalMs)
      : totalMs
    const dur = nextStart - start
    lines.push(`  A(E('ch-item-${i}'), [{ className: 'chapter-item' }, { className: 'chapter-item active' }], { duration: 1, delay: ${start}, easing: 'step-end', fill: 'both' });`)
    lines.push(`  A(E('ch-prog-${i}'), [{ width: '0%' }, { width: '100%' }], { duration: ${dur}, delay: ${start}, easing: 'linear' });`)
  }
  return lines.join('\n')
}

// ========== 动画生成器 ==========

function generateAnimations(scenes, _totalMs, project) {
  const lines = []
  for (const scene of scenes) {
    const { id, kind } = scene
    const t0 = scene.startMs
    const dur = scene.endMs - scene.startMs
    if (PERSISTENT_KINDS.has(kind)) continue // 常驻层动画单独生成

    // dimAt 压暗动画
    if (scene.dimAt !== undefined && scene.dimAt >= 0) {
      lines.push(`      A(E('${id}-dim'), [{ opacity: 0 }, { opacity: 1 }], { duration: 600, delay: ${scene.dimAt}, easing: FADE });`)
    }

    // 浮层卡（v2.19 talkcraft 级动效）：底板 spring 弹入 → kicker/title 淡入 →
    // 行逐条 stagger（灰→亮滑入）→ check 行勾选脉冲 → 整卡 exitAt 反向退出
    if (Array.isArray(scene.overlay)) {
      scene.overlay.forEach((o, i) => {
        const fromX = o.side === 'right' ? '40px' : '-40px';
        const outX = o.side === 'right' ? '30px' : '-30px';
        const enterAt = Math.max(t0, Math.round(Number(o.enterAt) || 0));
        const exitAt = o.exitAt !== undefined && Number(o.exitAt) > enterAt ? Math.round(Number(o.exitAt)) : null;
        const cardId = `${id}-ov${i}`;
        // 底板：模糊+缩放弹入（spring 质感）
        lines.push(`      A(E('${cardId}'), [{ opacity: 0, transform: 'translateX(${fromX}) scale(0.92)', filter: 'blur(6px)' }, { opacity: 1, transform: 'translateX(0) scale(1)', filter: 'blur(0px)', offset: 0.55 }, { opacity: 1, transform: 'translateX(0) scale(1)', filter: 'blur(0px)' }], { duration: 550, delay: ${enterAt}, easing: SNAP, fill: 'both' });`);
        if (exitAt !== null) {
          lines.push(`      A(E('${cardId}'), [{ opacity: 1, transform: 'translateX(0) scale(1)', filter: 'blur(0px)' }, { opacity: 0, transform: 'translateX(${outX}) scale(0.96)', filter: 'blur(4px)' }], { duration: 400, delay: ${exitAt}, easing: FADE, fill: 'forwards' });`);
        }
        // kicker/title：底板落定后淡入
        const innerBase = enterAt + 320;
        if (o.kicker) lines.push(`      A(E('${cardId}-k'), [{ opacity: 0, transform: 'translateY(-8px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 350, delay: ${innerBase}, easing: SNAP, fill: 'both' });`);
        if (o.title) lines.push(`      A(E('${cardId}-t'), [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 400, delay: ${innerBase + 120}, easing: SNAP, fill: 'both' });`);
        // 行逐条 stagger + check 勾选脉冲
        (o.lines ?? []).forEach((_, li) => {
          const lineAt = innerBase + 260 + li * 260;
          lines.push(`      A(E('${cardId}-l${li}'), [{ opacity: 0, transform: 'translateX(-14px)' }, { opacity: 1, transform: 'translateX(0)' }], { duration: 320, delay: ${lineAt}, easing: SNAP, fill: 'both' });`);
          if (o.variant === 'check') {
            lines.push(`      A(E('${cardId}-l${li}'), [{ transform: 'translateX(0) scale(1)' }, { transform: 'translateX(0) scale(1.06)', offset: 0.4 }, { transform: 'translateX(0) scale(1)' }], { duration: 320, delay: ${lineAt + 300}, easing: SNAP, fill: 'both' });`);
          }
        })
      })
    }

    switch (kind) {
      case 'cover': {
        lines.push(`      A(E('${id}-ep'), [{ opacity: 0, transform: 'translateY(30px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 700, delay: ${t0 + 120}, easing: SNAP });`)
        lines.push(`      A(E('${id}-head'), [{ opacity: 0, transform: 'translateY(40px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 800, delay: ${t0 + 280}, easing: SNAP });`)
        if (scene.notes !== undefined) {
          lines.push(`      A(E('${id}-sub'), [{ opacity: 0, transform: 'translateY(30px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 700, delay: ${t0 + 480}, easing: SNAP });`)
        }
        break
      }
      case 'transition': {
        lines.push(`      A(E('${id}-icon'), [{ opacity: 0, transform: 'scale(0.6)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 600, delay: ${t0 + 80}, easing: SNAP });`)
        lines.push(`      A(E('${id}-head'), [{ opacity: 0, transform: 'translateY(30px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 700, delay: ${t0 + 220}, easing: SNAP });`)
        if (scene.subline !== undefined) {
          lines.push(`      A(E('${id}-sub'), [{ opacity: 0 }, { opacity: 1 }], { duration: 600, delay: ${t0 + 420}, easing: FADE });`)
        }
        break
      }
      case 'end': {
        lines.push(`      A(E('${id}-head'), [{ opacity: 0, transform: 'translateY(40px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 800, delay: ${t0 + 100}, easing: SNAP });`)
        lines.push(`      A(E('${id}-sub'), [{ opacity: 0 }, { opacity: 1 }], { duration: 600, delay: ${t0 + 350}, easing: FADE });`)
        if (scene.notes !== undefined) {
          lines.push(`      A(E('${id}-cta'), [{ opacity: 0, transform: 'translateY(20px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 600, delay: ${t0 + 550}, easing: SNAP });`)
        }
        break
      }
      case 'bullet-reveal':
      default: {
        const filled = fillAppearAt(scene.bullets ?? [], t0, scene.endMs)
        let offset = 0
        if (scene.headline !== undefined) {
          lines.push(`      A(E('${id}-b${offset}'), [{ opacity: 0, transform: 'translateY(20px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 500, delay: ${t0 + 200}, easing: SNAP });`)
          offset++
        }
        if (scene.subline !== undefined) {
          lines.push(`      A(E('${id}-b${offset}'), [{ opacity: 0, transform: 'translateY(20px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 500, delay: ${t0 + 400}, easing: SNAP });`)
          offset++
        }
        if (filled.length > 0) {
          for (let j = 0; j < filled.length; j++) {
            const bDelay = Math.round(Number(filled[j].appearAt))
            lines.push(`      A(E('${id}-b${offset + j}'), [{ opacity: 0, transform: 'translateY(20px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 550, delay: ${bDelay}, easing: SNAP });`)
            // v2.9 词级脉冲：wordHighlight 场景按词级时钟逐词 scale+accent 脉冲（匹配失败则静默跳过）
            if (scene.wordHighlight === true && project?.wordClock != null) {
              const chips = computeWordHighlight(filled[j].text, project.wordClock, scene)
              if (chips !== null) {
                for (let c = 0; c < chips.tokens.length; c++) {
                  lines.push(`      A(E('${id}-w${offset + j}-${c}'), [{ transform: 'scale(1)', color: 'var(--c-text)' }, { transform: 'scale(1.16)', color: 'var(--c-accent)', offset: 0.3 }, { transform: 'scale(1)', color: 'var(--c-text)' }], { duration: 700, delay: ${chips.tokens[c].delayMs}, easing: SNAP });`)
                }
              }
            }
          }
        }
        break
      }
      case 'stat-proof': {
        lines.push(`      A(E('${id}-card'), [{ opacity: 0, transform: 'scale(0.92) translateY(20px)' }, { opacity: 1, transform: 'scale(1) translateY(0)' }], { duration: 700, delay: ${t0 + 100}, easing: SNAP });`)
        if (scene.params?.kickerZh ?? scene.subline) {
          lines.push(`      A(E('${id}-kicker'), [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: ${t0 + 200}, easing: FADE });`)
        }
        // 数字滚动用 scale 模拟
        lines.push(`      A(E('${id}-value'), [{ opacity: 0, transform: 'scale(0.8)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 900, delay: ${t0 + 300}, easing: SNAP });`)
        if (scene.params?.footZh ?? scene.notes) {
          lines.push(`      A(E('${id}-foot'), [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: ${t0 + 600}, easing: FADE });`)
        }
        break
      }
      case 'quote-lockup': {
        const qLines = (scene.bullets ?? []).length + (scene.headline ? 1 : 0)
        const stagger = calcStaggerMs(dur, qLines + 1)
        for (let j = 0; j < qLines; j++) {
          lines.push(`      A(E('${id}-q${j}'), [{ opacity: 0, transform: 'translateY(12px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 600, delay: ${t0 + 200 + j * stagger}, easing: SNAP });`)
        }
        if (scene.subline ?? scene.notes) {
          lines.push(`      A(E('${id}-auth'), [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: ${t0 + 200 + qLines * stagger}, easing: FADE });`)
        }
        break
      }
      case 'step-timeline': {
        const steps = scene.bullets ?? []
        const stagger = calcStaggerMs(dur, steps.length)
        for (let j = 0; j < steps.length; j++) {
          lines.push(`      A(E('${id}-s${j}'), [{ opacity: 0, transform: 'translateX(-30px)' }, { opacity: 1, transform: 'translateX(0)' }], { duration: 600, delay: ${t0 + 200 + j * stagger}, easing: SNAP });`)
        }
        break
      }
      case 'versus-card': {
        lines.push(`      A(E('${id}-left'), [{ opacity: 0, transform: 'translateX(-50px)' }, { opacity: 1, transform: 'translateX(0)' }], { duration: 700, delay: ${t0 + 150}, easing: SNAP });`)
        lines.push(`      A(E('${id}-right'), [{ opacity: 0, transform: 'translateX(50px)' }, { opacity: 1, transform: 'translateX(0)' }], { duration: 700, delay: ${t0 + 300}, easing: SNAP });`)
        lines.push(`      A(E('${id}-vs'), [{ opacity: 0, transform: 'scale(0.5)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 500, delay: ${t0 + 450}, easing: SNAP });`)
        break
      }
      case 'pin-board': {
        const pins = scene.bullets ?? []
        const stagger = calcStaggerMs(dur, pins.length + 1)
        if (scene.headline) {
          lines.push(`      A(E('${id}-title'), [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 500, delay: ${t0 + 100}, easing: SNAP });`)
        }
        for (let j = 0; j < pins.length; j++) {
          lines.push(`      A(E('${id}-p${j}'), [{ opacity: 0, transform: 'translateY(16px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 500, delay: ${t0 + 200 + j * stagger}, easing: SNAP });`)
        }
        break
      }
      case 'focus-card': {
        const fItems = (scene.bullets ?? []).length + (scene.headline ? 1 : 0)
        const stagger = calcStaggerMs(dur, fItems + 1)
        lines.push(`      A(E('${id}-ring'), [{ opacity: 0, transform: 'scale(0.96)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 800, delay: ${t0 + 100}, easing: SNAP });`)
        for (let j = 0; j < fItems; j++) {
          lines.push(`      A(E('${id}-f${j}'), [{ opacity: 0, transform: 'translateY(20px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 600, delay: ${t0 + 250 + j * stagger}, easing: SNAP });`)
        }
        break
      }
      case 'focus-dim-spotlight': {
        // 移植自 Remotion focus-dim-spotlight：聚光窗口行间跳转 + 发光描边 + 撑到整卡 + 恢复。
        // 行时刻取 bullets 的 appearAt（字幕句首对齐），时间轴以 scene 实测时序为准。
        const filled = fillAppearAt(scene.bullets ?? [], t0, scene.endMs)
        if (filled.length === 0) break
        const { targets, wide } = fdGeometry(scene)
        const ats = filled.map((b) => Math.max(t0 + 50, Math.round(Number(b.appearAt))))
        const end = scene.endMs
        const p = scene.params ?? {}
        const DIM_IN = 300, JUMP = 200, MORPH = 450, RESTORE = 400, RING_IN = 300
        const WIDE_HOLD = Number.isFinite(Number(p.wideHoldMs)) ? Math.min(4000, Math.max(400, Number(p.wideHoldMs))) : 1500
        let tWide = Math.max(ats[ats.length - 1] + 900, end - (MORPH + WIDE_HOLD + RESTORE + 300))
        tWide = Math.min(tWide, end - (MORPH + 600))
        const tRestore = Math.min(tWide + MORPH + WIDE_HOLD, end - RESTORE)
        const hasWide = tWide > ats[ats.length - 1] + JUMP
        const animEnd = hasWide ? Math.min(tRestore + RESTORE, end) : end
        const delay = ats[0]
        const D = Math.max(1, animEnd - delay)
        const geoStr = (g, scale) => `width: '${g.w}px', height: '${g.h}px', transform: 'translate(${g.x}px, ${g.y}px)${scale !== undefined ? ` scale(${scale})` : ''}'`
        // 帧序列：{ time, code } → 单调递增 offset（WAAPI 要求非降序，最小步长 0.0005）
        const buildFrames = (raw) => {
          let prevOff = -1
          const out = []
          for (const f of raw) {
            let o = Math.min(1, Math.max(0, (f.time - delay) / D))
            if (o <= prevOff) o = Math.min(1, prevOff + 0.0005)
            prevOff = o
            out.push(`{ offset: ${o.toFixed(4)}, ${f.code} }`)
          }
          return out
        }
        // ① 聚光窗口几何：行间跳转 →（可选）撑到整卡
        const spotRaw = [{ time: ats[0], code: `${geoStr(targets[0])}, easing: SNAP` }]
        for (let i = 1; i < ats.length; i++) {
          spotRaw.push({ time: ats[i], code: geoStr(targets[i - 1]) })
          spotRaw.push({ time: ats[i] + JUMP, code: `${geoStr(targets[i])}, easing: SNAP` })
        }
        const last = targets[targets.length - 1]
        if (hasWide) {
          spotRaw.push({ time: tWide, code: geoStr(last) })
          spotRaw.push({ time: tWide + MORPH, code: `${geoStr(wide)}, easing: SNAP` })
          spotRaw.push({ time: animEnd, code: geoStr(wide) })
        } else {
          spotRaw.push({ time: animEnd, code: geoStr(last) })
        }
        lines.push(`      A(E('${id}-spot'), [${buildFrames(spotRaw).join(', ')}], { duration: ${D}, delay: ${delay} });`)
        // ①b 窗口透明度：建立（缓入）→ 保持 → 恢复（退场）
        const spotOp = [{ time: ats[0], code: 'opacity: 0' }, { time: ats[0] + DIM_IN, code: 'opacity: 1' }]
        if (hasWide) {
          spotOp.push({ time: tRestore, code: 'opacity: 1' }, { time: tRestore + RESTORE, code: 'opacity: 0' })
        } else {
          spotOp.push({ time: animEnd, code: 'opacity: 1' })
        }
        lines.push(`      A(E('${id}-spot'), [${buildFrames(spotOp).join(', ')}], { duration: ${D}, delay: ${delay} });`)
        // ② 发光描边：0.95 撑开亮起 → 行间跳转（描边不跟 morph，整卡时退场）
        const ringRaw = [
          { time: ats[0], code: `${geoStr(targets[0], 0.95)}, easing: SNAP` },
          { time: ats[0] + RING_IN, code: geoStr(targets[0], 1) },
        ]
        for (let i = 1; i < ats.length; i++) {
          ringRaw.push({ time: ats[i], code: geoStr(targets[i - 1], 1) })
          ringRaw.push({ time: ats[i] + JUMP, code: `${geoStr(targets[i], 1)}, easing: SNAP` })
        }
        ringRaw.push({ time: animEnd, code: geoStr(last, 1) })
        lines.push(`      A(E('${id}-ring'), [${buildFrames(ringRaw).join(', ')}], { duration: ${D}, delay: ${delay} });`)
        const ringOp = [{ time: ats[0], code: 'opacity: 0' }, { time: ats[0] + RING_IN, code: 'opacity: 1' }]
        if (hasWide) {
          ringOp.push({ time: tWide, code: 'opacity: 1' }, { time: tWide + 250, code: 'opacity: 0' }, { time: animEnd, code: 'opacity: 0' })
        } else {
          ringOp.push({ time: animEnd, code: 'opacity: 1' })
        }
        lines.push(`      A(E('${id}-ring'), [${buildFrames(ringOp).join(', ')}], { duration: ${D}, delay: ${delay} });`)
        // ②b 辉光呼吸：连续 sine 呼吸（不是闪烁），覆盖描边在场全程
        const glowFrom = 0.35
        const cycle = 3200
        const glowEnd = hasWide ? tWide : animEnd
        const reps = Math.max(1, Math.floor((glowEnd - (delay + RING_IN)) / cycle))
        lines.push(`      A(E('${id}-glow'), [{ opacity: ${glowFrom} }, { opacity: 1 }, { opacity: ${glowFrom} }], { duration: ${cycle}, delay: ${delay + RING_IN}, easing: 'ease-in-out', iterations: ${reps} });`)
        // ③ 内容行入场（完整清单先可见，聚光再压暗——观众要先认出整张表）
        for (let j = 0; j < filled.length; j++) {
          lines.push(`      A(E('${id}-r${j}'), [{ opacity: 0, transform: 'translateY(18px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 500, delay: ${t0 + 120 + j * 90}, easing: SNAP });`)
        }
        break
      }
      case 'blur-text': {
        const bLines = (scene.bullets ?? []).length + (scene.headline ? 1 : 0)
        const stagger = calcStaggerMs(dur, bLines + 1)
        for (let j = 0; j < bLines; j++) {
          lines.push(`      A(E('${id}-l${j}'), [{ opacity: 0, filter: 'blur(8px)' }, { opacity: 1, filter: 'blur(0px)' }], { duration: 700, delay: ${t0 + 200 + j * stagger}, easing: FADE });`)
        }
        break
      }
      case 'checklist': {
        const checks = scene.bullets ?? []
        const stagger = calcStaggerMs(dur, checks.length + 1)
        for (let j = 0; j < checks.length; j++) {
          lines.push(`      A(E('${id}-c${j}'), [{ opacity: 0, transform: 'translateX(-20px)' }, { opacity: 1, transform: 'translateX(0)' }], { duration: 550, delay: ${t0 + 200 + j * stagger}, easing: SNAP });`)
        }
        break
      }
      case 'terminal-3d': {
        const tLines = scene.bullets ?? []
        const stagger = calcStaggerMs(dur, tLines.length + 1)
        lines.push(`      A(E('${id}-card'), [{ opacity: 0 }, { opacity: 1 }], { duration: 600, delay: ${t0 + 100}, easing: FADE });`)
        for (let j = 0; j < tLines.length; j++) {
          lines.push(`      A(E('${id}-t${j}'), [{ opacity: 0 }, { opacity: 1 }], { duration: 400, delay: ${t0 + 250 + j * stagger}, easing: FADE });`)
        }
        break
      }
      case 'screencast-full': {
        // 全屏录屏段：整屏缓慢推近（Ken Burns 呼吸）+ 浮层卡由通用 overlay 动画驱动
        lines.push(`      A(E('${id}'), [{ transform: 'scale(1)' }, { transform: 'scale(1.04)' }], { duration: ${dur}, delay: ${t0}, easing: 'linear', fill: 'both' });`)
        break
      }
      case 'screencast-full': {
        // 全屏录屏段：整屏缓慢推近（Ken Burns 呼吸）+ 浮层卡由通用 overlay 动画驱动
        lines.push(`      A(E('${id}'), [{ transform: 'scale(1)' }, { transform: 'scale(1.04)' }], { duration: ${dur}, delay: ${t0}, easing: 'linear', fill: 'both' });`)
        break
      }
      case 'loop-cycle-diagram': {
        // 循环流程图：中心圆亮起 → 弧线流动 → 节点逐个点亮（对齐 bullets appearAt）→ 标签淡入
        const p2 = scene.params ?? {}
        const labels = Array.isArray(p2.nodes) && p2.nodes.length >= 2 ? p2.nodes.slice(0, 8) : (scene.bullets ?? []).map((b) => (typeof b === 'object' ? b.text : b)).slice(0, 8)
        const n2 = Math.max(2, labels.length)
        const appears = fillAppearAt(scene.bullets ?? [], t0, scene.endMs).map((b) => Math.round(Number(b.appearAt)))
        lines.push(`      A(E('${id}-center'), [{ opacity: 0, transform: 'scale(0.6)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 600, delay: ${t0 + 100}, easing: SNAP, fill: 'both' });`)
        const arcDur = Math.max(600, Math.round((dur * 0.5) / n2))
        for (let i = 0; i < n2; i++) {
          const at = appears[i] !== undefined && !Number.isNaN(appears[i]) ? appears[i] : t0 + 400 + i * Math.round(dur * 0.35 / n2)
          const prev = i === 0 ? Math.max(t0 + 200, at - 500) : at
          lines.push(`      A(E('${id}-arc${i}'), [{ opacity: 0.25, strokeDashoffset: 60 }, { opacity: 1, strokeDashoffset: 0 }], { duration: ${arcDur}, delay: ${prev}, easing: 'linear', fill: 'both' });`)
          lines.push(`      A(E('${id}-chip${i}'), [{ opacity: 0, transform: 'scale(0.4)' }, { opacity: 1, transform: 'scale(1.12)', offset: 0.6 }, { opacity: 1, transform: 'scale(1)' }], { duration: 500, delay: ${at}, easing: SNAP, fill: 'both' });`)
          lines.push(`      A(E('${id}-lab${i}'), [{ opacity: 0 }, { opacity: 1 }], { duration: 380, delay: ${at + 200}, easing: FADE, fill: 'both' });`)
        }
        // 尾段整圈高亮呼吸一轮（有限循环，确定性契约）
        lines.push(`      A(E('${id}-center'), [{ filter: 'brightness(1)' }, { filter: 'brightness(1.5)' }, { filter: 'brightness(1)' }], { duration: 1800, delay: ${t0 + dur - 2200 < t0 ? t0 : t0 + dur - 2200}, easing: 'ease-in-out', fill: 'both' });`)
        break
      }
      case 'concept-3d': {
        // 3D 插图主体：多角度序列交叉淡化 + KenBurns 推拉 + 标题徽标
        const p3 = scene.params ?? {}
        const refs = Array.isArray(p3.refs) && p3.refs.length >= 2 ? p3.refs.slice(0, 4) : (scene.ref ? [scene.ref] : [])
        if (refs.length === 0) break
        const hold = Number.isFinite(Number(p3.holdMs)) ? Math.max(800, Math.min(6000, Number(p3.holdMs))) : 2600
        const breath = p3.breath !== false
        lines.push(`      A(E('${id}-stack'), [{ transform: 'scale(1)' }, { transform: 'scale(${breath ? '1.06' : '1'})' }], { duration: ${dur}, delay: ${t0}, easing: 'linear', fill: 'both' });`)
        refs.forEach((_, i) => {
          if (i === 0) {
            lines.push(`      A(E('${id}-v${i}'), [{ opacity: 1 }], { duration: 1, delay: ${t0}, fill: 'both' });`)
            return
          }
          const at = t0 + hold * i
          if (at + 900 > t0 + dur) return
          lines.push(`      A(E('${id}-v${i - 1}'), [{ opacity: 1 }, { opacity: 0 }], { duration: 800, delay: ${at}, easing: FADE, fill: 'both' });`)
          lines.push(`      A(E('${id}-v${i}'), [{ opacity: 0 }, { opacity: 1 }], { duration: 800, delay: ${at}, easing: FADE, fill: 'both' });`)
        })
        if (scene.headline) {
          lines.push(`      A(E('${id}-badge'), [{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 500, delay: ${t0 + 300}, easing: SNAP, fill: 'both' });`)
        }
        break
      }
      case 'term-card': {
        lines.push(`      A(E('${id}-card'), [{ opacity: 0, transform: 'translateY(20px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 600, delay: ${t0 + 150}, easing: SNAP });`)
        break
      }
      case 'ring-metric': {
        const value = ringValue(scene)
        const target = (879.6 * (1 - value / 100)).toFixed(1)
        lines.push(`      A(E('${id}-card'), [{ opacity: 0, transform: 'scale(0.94)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 700, delay: ${t0 + 100}, easing: SNAP });`)
        lines.push(`      A(E('${id}-ring'), [{ strokeDashoffset: 879.6 }, { strokeDashoffset: ${target} }], { duration: 1100, delay: ${t0 + 250}, easing: 'ease-out' });`)
        lines.push(`      A(E('${id}-value'), [{ opacity: 0, transform: 'scale(0.8)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 700, delay: ${t0 + 500}, easing: SNAP });`)
        lines.push(`      A(E('${id}-label'), [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: ${t0 + 800}, easing: FADE });`)
        break
      }
      case 'odometer': {
        const p = scene.params ?? {}
        const raw = String(p.value ?? scene.headline ?? '0')
        const stagger = calcStaggerMs(dur, raw.length + 1)
        lines.push(`      A(E('${id}-card'), [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: ${t0 + 100}, easing: FADE });`)
        if (p.kickerZh ?? scene.subline) {
          lines.push(`      A(E('${id}-kicker'), [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: ${t0 + 200}, easing: FADE });`)
        }
        for (let j = 0; j < raw.length; j++) {
          lines.push(`      A(E('${id}-d${j}'), [{ opacity: 0, transform: 'rotateX(-90deg)' }, { opacity: 1, transform: 'rotateX(0deg)' }], { duration: 550, delay: ${t0 + 250 + j * stagger}, easing: SNAP });`)
        }
        if (p.footZh ?? scene.notes) {
          lines.push(`      A(E('${id}-foot'), [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: ${t0 + 400 + raw.length * stagger}, easing: FADE });`)
        }
        break
      }
      case 'rank-bars': {
        const labels = bulletTexts(scene)
        const stagger = calcStaggerMs(dur, labels.length + 1)
        lines.push(`      A(E('${id}-card'), [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: ${t0 + 100}, easing: FADE });`)
        for (let j = 0; j < labels.length; j++) {
          lines.push(`      A(E('${id}-row${j}'), [{ opacity: 0, transform: 'translateX(-24px)' }, { opacity: 1, transform: 'translateX(0)' }], { duration: 550, delay: ${t0 + 200 + j * stagger}, easing: SNAP });`)
          lines.push(`      A(E('${id}-bar${j}'), [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], { duration: 700, delay: ${t0 + 250 + j * stagger}, easing: 'ease-out' });`)
        }
        break
      }
      case 'growth-curve': {
        const labels = bulletTexts(scene)
        const dotCount = curveValues(scene).length
        lines.push(`      A(E('${id}-card'), [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: ${t0 + 100}, easing: FADE });`)
        lines.push(`      A(E('${id}-area'), [{ opacity: 0 }, { opacity: 0.55 }], { duration: 800, delay: ${t0 + 1400}, easing: FADE });`)
        lines.push(`      A(E('${id}-line'), [{ strokeDashoffset: 1000 }, { strokeDashoffset: 0 }], { duration: 1400, delay: ${t0 + 250}, easing: 'ease-out' });`)
        const stagger = calcStaggerMs(dur, dotCount + 1)
        for (let j = 0; j < dotCount; j++) {
          const dotDelay = Math.round(t0 + 250 + ((j + 1) / (dotCount + 1)) * 1400)
          lines.push(`      A(E('${id}-dot${j}'), [{ opacity: 0, transform: 'scale(0)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 450, delay: ${dotDelay}, easing: SNAP });`)
        }
        break
      }
      case 'growth-bars': {
        const labels = bulletTexts(scene)
        const stagger = calcStaggerMs(dur, labels.length + 1)
        lines.push(`      A(E('${id}-card'), [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: ${t0 + 100}, easing: FADE });`)
        for (let j = 0; j < labels.length; j++) {
          lines.push(`      A(E('${id}-col${j}'), [{ opacity: 0 }, { opacity: 1 }], { duration: 400, delay: ${t0 + 200 + j * stagger}, easing: FADE });`)
          lines.push(`      A(E('${id}-gbar${j}'), [{ transform: 'scaleY(0)' }, { transform: 'scaleY(1)' }], { duration: 800, delay: ${t0 + 200 + j * stagger}, easing: 'ease-out' });`)
        }
        break
      }
      case 'donut-split': {
        const segCount = donutValues(scene).length
        const legCount = bulletTexts(scene).length
        const stagger = calcStaggerMs(dur, Math.max(segCount, legCount) + 1)
        lines.push(`      A(E('${id}-card'), [{ opacity: 0, transform: 'scale(0.94)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 700, delay: ${t0 + 100}, easing: SNAP });`)
        for (let j = 0; j < segCount; j++) {
          lines.push(`      A(E('${id}-seg${j}'), [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: ${t0 + 250 + j * stagger}, easing: FADE });`)
        }
        for (let j = 0; j < legCount; j++) {
          lines.push(`      A(E('${id}-leg${j}'), [{ opacity: 0, transform: 'translateX(20px)' }, { opacity: 1, transform: 'translateX(0)' }], { duration: 500, delay: ${t0 + 300 + j * stagger}, easing: SNAP });`)
        }
        break
      }
      case 'punch-pill': {
        lines.push(`      A(E('${id}-kicker'), [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: ${t0 + 100}, easing: FADE });`)
        lines.push(`      A(E('${id}-pill'), [{ opacity: 0, transform: 'scale(0.6)' }, { opacity: 1, transform: 'scale(1.06)', offset: 0.7 }, { opacity: 1, transform: 'scale(1)' }], { duration: 800, delay: ${t0 + 200}, easing: 'ease-out' });`)
        lines.push(`      A(E('${id}-foot'), [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: ${t0 + 700}, easing: FADE });`)
        break
      }
      case 'type-shift': {
        const lines2 = bulletTexts(scene)
        const count = lines2.length + (scene.headline !== undefined ? 1 : 0)
        const stagger = calcStaggerMs(dur, count + 1)
        for (let j = 0; j < count; j++) {
          const fromLeft = j % 2 === 0
          const enter = fromLeft ? 'translateX(-64px) skewX(6deg)' : 'translateX(64px) skewX(-6deg)'
          lines.push(`      A(E('${id}-t${j}'), [{ opacity: 0, transform: '${enter}' }, { opacity: 1, transform: 'translateX(0) skewX(0deg)' }], { duration: 650, delay: ${t0 + 200 + j * stagger}, easing: SNAP });`)
        }
        break
      }
      case 'ui-callout': {
        const items = bulletTexts(scene)
        const stagger = calcStaggerMs(dur, items.length + 1)
        lines.push(`      A(E('${id}-card'), [{ opacity: 0, transform: 'translateY(24px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 700, delay: ${t0 + 120}, easing: SNAP });`)
        for (let j = 0; j < items.length; j++) {
          lines.push(`      A(E('${id}-pin${j}'), [{ opacity: 0, transform: 'scale(0)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 400, delay: ${t0 + 450 + j * stagger}, easing: SNAP });`)
          lines.push(`      A(E('${id}-c${j}'), [{ opacity: 0, transform: 'scale(0.7)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 500, delay: ${t0 + 520 + j * stagger}, easing: SNAP });`)
        }
        break
      }
    }
  }
  return lines.join('\n')
}

/** deterministic Ken Burns */
function pickKenBurns(id, durMs) {
  const variants = ['kb-zoom-in', 'kb-zoom-out', 'kb-pan-right', 'kb-pan-up']
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = ((hash << 5) - hash) + id.charCodeAt(i)
  const idx = Math.abs(hash) % variants.length
  return variants[idx]
}
