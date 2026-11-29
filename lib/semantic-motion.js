/**
 * 语义动效库核心模块 —— 根据口播文案内容自动推荐 kind 动效卡。
 *
 * 设计参考：
 * - ai-xunjian semantic-atlas (github.com/fxl1209739475-fxl/ai-xunjian)
 * - fy-code-animation 语义分镜 (github.com/Akillll-DuoHe/fy-code-animation)
 *
 * 能力：
 * 1. analyzeScript(script) —— 全文语义分析，输出段落级语义标签
 * 2. recommendKinds(segmentText, context) —— 单段文案推荐 kind + accent
 * 3. buildFilmScenes(segments, options) —— 从语义分析结果生成 film.json scenes 草稿
 * 4. extendAtlas(entry) —— 扩展语义动效库（支持用户从视频提炼添加）
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND_TYPES, calcStaggerMs } from './film.js'

const PKG_DIR = fileURLToPath(new URL('..', import.meta.url))
const ATLAS_PATH = path.join(PKG_DIR, 'lib', 'motion-atlas.json')

let _atlasCache = null

/** 加载语义动效库（带缓存；v2.5 归一化补 kindStats 节） */
export async function loadAtlas() {
  if (_atlasCache) return _atlasCache
  const text = await fs.readFile(ATLAS_PATH, 'utf8')
  const atlas = JSON.parse(text)
  if (!atlas.kindStats || typeof atlas.kindStats !== 'object' || Array.isArray(atlas.kindStats)) {
    atlas.kindStats = {}
  }
  _atlasCache = atlas
  return _atlasCache
}

/** 强制刷新缓存 */
export function clearAtlasCache() {
  _atlasCache = null
}

/** 保存动效库（扩展后写入） */
export async function saveAtlas(atlas) {
  await fs.writeFile(ATLAS_PATH, JSON.stringify(atlas, null, 2) + '\n', 'utf8')
  _atlasCache = atlas
}

// ========== 1. 关键词匹配引擎 ==========

/**
 * 对单段文本进行语义标签打分。
 * @param {string} text
 * @param {object} atlas
 * @returns {{atomScores: object, compositeScores: object, accentScores: object}}
 */
export function scoreSegment(text, atlas) {
  const atomScores = {}
  const compositeScores = {}
  const accentScores = { blue: 0, alert: 0, orange: 0 }

  const t = String(text)

  // 原子语义打分
  for (const [id, atom] of Object.entries(atlas.semanticAtoms)) {
    let score = 0
    for (const kw of atom.keywords) {
      const regex = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
      const matches = t.match(regex)
      if (matches) score += matches.length * (kw.length >= 4 ? 2 : 1)
    }
    // 额外：expression 短语整句匹配权重更高
    for (const expr of atom.expression) {
      if (t.includes(expr)) score += 3
    }
    if (score > 0) atomScores[id] = score
  }

  // 复合语义打分（基于原子分组合）
  for (const [id, comp] of Object.entries(atlas.semanticComposites)) {
    let score = 0
    for (const kw of comp.for) {
      if (t.includes(kw)) score += 2
    }
    // 若相关原子得分高，复合也得分
    for (const atomId of comp.combination.split(/\s*\+\s*/)) {
      const cleanId = atomId.trim()
      if (atomScores[cleanId]) score += atomScores[cleanId] * 0.5
    }
    if (score > 0) compositeScores[id] = score
  }

  // accent 语义打分
  for (const [accent, meta] of Object.entries(atlas.accentSemanticMap)) {
    let score = 0
    for (const kw of meta.keywords) {
      const regex = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
      const matches = t.match(regex)
      if (matches) score += matches.length
    }
    for (const atomId of meta.atoms) {
      if (atomScores[atomId]) score += 1
    }
    // v2.9：accent 的语义驱动也可以是复合叙事（引用一致性由机器闸保证）
    for (const compId of meta.composites ?? []) {
      if (compositeScores[compId]) score += 1
    }
    accentScores[accent] = score
  }

  return { atomScores, compositeScores, accentScores }
}

/**
 * 从语义打分结果推断最佳 kind 列表（按匹配度排序）。
 * @param {{atomScores: object, compositeScores: object}} scores
 * @param {object} atlas
 * @param {object} [context] —— { excludeKinds?: string[], preferredKinds?: string[] }
 * @returns {{kind: string, score: number, reason: string}[]}
 */
export function rankKindsBySemantic(scores, atlas, context = {}) {
  const { excludeKinds = [], preferredKinds = [] } = context
  const kindScores = {}
  const kindReasons = {}

  // 通过 atom → kind 映射计分
  for (const [atomId, atomScore] of Object.entries(scores.atomScores)) {
    const atom = atlas.semanticAtoms[atomId]
    if (!atom) continue
    for (const kind of atom.matchedKinds) {
      if (excludeKinds.includes(kind)) continue
      if (!KIND_TYPES.includes(kind)) continue
      const weight = (atom.priority ?? 1) * 1.0
      kindScores[kind] = (kindScores[kind] ?? 0) + atomScore * weight
      if (!kindReasons[kind]) kindReasons[kind] = []
      kindReasons[kind].push(`${atom.name}(+${(atomScore * weight).toFixed(1)})`)
    }
  }

  // 通过 composite → kind 映射计分
  for (const [compId, compScore] of Object.entries(scores.compositeScores)) {
    const comp = atlas.semanticComposites[compId]
    if (!comp) continue
    for (const kind of comp.matchedKinds) {
      if (excludeKinds.includes(kind)) continue
      if (!KIND_TYPES.includes(kind)) continue
      kindScores[kind] = (kindScores[kind] ?? 0) + compScore * 0.8
      if (!kindReasons[kind]) kindReasons[kind] = []
      kindReasons[kind].push(`${comp.name}(+${(compScore * 0.8).toFixed(1)})`)
    }
  }

  // preferredKinds 加权
  for (const kind of preferredKinds) {
    if (kindScores[kind] !== undefined) {
      kindScores[kind] *= 1.5
    }
  }

  // v2.5 使用效果反馈加权：验证过的 kind（hit>miss）小幅加分、翻过车的减分，
  // 幅度夹在 ±3，语义匹配仍主导排序，反馈只做同分附近的优先级裁决
  for (const kind of Object.keys(kindScores)) {
    const stats = atlas.kindStats?.[kind]
    if (!stats) continue
    const feedback = Math.max(-3, Math.min(3, (stats.hit - stats.miss) * 0.6))
    if (feedback === 0) continue
    kindScores[kind] += feedback
    if (!kindReasons[kind]) kindReasons[kind] = []
    kindReasons[kind].push(`反馈(${feedback > 0 ? '+' : ''}${(Math.round(feedback * 10) / 10).toFixed(1)})`)
  }

  const ranked = Object.entries(kindScores)
    .map(([kind, score]) => ({
      kind,
      score: Math.round(score * 10) / 10,
      reason: (kindReasons[kind] ?? []).slice(0, 3).join('、'),
    }))
    .sort((a, b) => b.score - a.score)

  return ranked
}

/**
 * 选择最佳 accent。
 * @param {{accentScores: object}} scores
 * @param {string} [defaultAccent='blue']
 * @returns {string}
 */
export function pickAccent(scores, defaultAccent = 'blue') {
  const entries = Object.entries(scores.accentScores)
  if (entries.length === 0) return defaultAccent
  entries.sort((a, b) => b[1] - a[1])
  return entries[0][1] > 0 ? entries[0][0] : defaultAccent
}

// ========== 2. 口播稿全文分析 ==========

/**
 * 将口播稿按自然段落/时间拆分，逐段分析语义。
 * @param {string} script
 * @param {number} [avgWordsPerMinute=200] —— 中文约 200 字/分钟
 * @returns {object[]}
 */
export async function analyzeScript(script, avgWordsPerMinute = 200) {
  const atlas = await loadAtlas()
  const paragraphs = String(script)
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean)

  const charsPerMs = avgWordsPerMinute / 60 / 1000
  let currentMs = 0
  const segments = []

  for (const text of paragraphs) {
    const chars = [...text].length
    const durMs = Math.max(3000, Math.round(chars / charsPerMs))
    const scores = scoreSegment(text, atlas)
    const ranked = rankKindsBySemantic(scores, atlas)
    const accent = pickAccent(scores)

    // 提取 Top3 语义标签
    const topAtoms = Object.entries(scores.atomScores)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([id, s]) => ({ id, name: atlas.semanticAtoms[id]?.name ?? id, score: s }))

    segments.push({
      text,
      startMs: currentMs,
      endMs: currentMs + durMs,
      durMs,
      accent,
      topAtoms,
      kindRecommendations: ranked.slice(0, 5),
      bestKind: ranked[0]?.kind ?? 'bullet-reveal',
      scores,
    })

    currentMs += durMs
  }

  return segments
}

// ========== 3. 单段推荐接口 ==========

/**
 * 对口播稿单段文本推荐 kind + accent。
 * @param {string} segmentText
 * @param {object} [context]
 * @returns {{kind: string, accent: string, alternatives: string[], reason: string}}
 */
export async function recommendKinds(segmentText, context = {}) {
  const atlas = await loadAtlas()
  const scores = scoreSegment(segmentText, atlas)
  const ranked = rankKindsBySemantic(scores, atlas, context)
  const accent = pickAccent(scores, context.defaultAccent)

  const best = ranked[0]
  const alternatives = ranked.slice(1, 4).map((r) => r.kind)

  return {
    kind: best?.kind ?? 'bullet-reveal',
    accent,
    alternatives,
    reason: best?.reason ?? '默认回退',
  }
}

// ========== 4. 生成 film.json scenes 草稿 ==========

/**
 * 从语义分析结果生成 film.json scenes 草稿（不含封面/结尾，需外部补充）。
 * @param {object[]} segments —— analyzeScript 输出
 * @param {object} [options]
 * @returns {object[]}
 */
export function buildFilmScenes(segments, options = {}) {
  const { prefix = 's', segPrefix = 'seg', includeSeg = true } = options
  const scenes = []

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const id = `${prefix}${String(i + 1).padStart(2, '0')}`
    const scene = {
      id,
      kind: seg.bestKind,
      startMs: seg.startMs,
      endMs: seg.endMs,
      accent: seg.accent,
      headline: seg.text.slice(0, 30),
      bullets: [{ text: seg.text.slice(0, 60) }],
    }
    if (includeSeg) {
      scene.seg = `${segPrefix}${String(Math.floor(i / 3) + 1).padStart(2, '0')}`
    }
    scenes.push(scene)
  }

  return scenes
}

// ========== 5. 动效库扩展接口（支持从视频提炼） ==========

/**
 * 向语义动效库添加新条目（原子或复合）。
 * @param {object} entry
 *   原子: { type: 'atom', id, family, name, mechanism, expression[], keywords[], matchedKinds[], priority? }
 *   复合: { type: 'composite', id, name, combination, for[], matchedKinds[], priority? }
 * @returns {Promise<object>}
 */
export async function extendAtlas(entry) {
  const atlas = await loadAtlas()
  if (!entry?.type || !entry.id) {
    throw new Error('extendAtlas: entry 必须包含 type 和 id')
  }

  if (entry.type === 'atom') {
    if (atlas.semanticAtoms[entry.id]) {
      throw new Error(`extendAtlas: 原子语义 "${entry.id}" 已存在`)
    }
    atlas.semanticAtoms[entry.id] = {
      id: entry.id,
      family: entry.family ?? '自定义',
      name: entry.name ?? entry.id,
      mechanism: entry.mechanism ?? '',
      expression: entry.expression ?? [],
      keywords: entry.keywords ?? [],
      matchedKinds: entry.matchedKinds?.filter((k) => KIND_TYPES.includes(k)) ?? ['bullet-reveal'],
      priority: entry.priority ?? 2,
    }
  } else if (entry.type === 'composite') {
    if (atlas.semanticComposites[entry.id]) {
      throw new Error(`extendAtlas: 复合语义 "${entry.id}" 已存在`)
    }
    atlas.semanticComposites[entry.id] = {
      id: entry.id,
      name: entry.name ?? entry.id,
      combination: entry.combination ?? '',
      for: entry.for ?? [],
      matchedKinds: entry.matchedKinds?.filter((k) => KIND_TYPES.includes(k)) ?? ['bullet-reveal'],
      priority: entry.priority ?? 2,
    }
  } else {
    throw new Error(`extendAtlas: 未知 type "${entry.type}"，仅支持 atom/composite`)
  }

  atlas._meta.lastUpdated = new Date().toISOString()
  await saveAtlas(atlas)
  return atlas
}

// ========== 5b. 使用效果反馈（v2.5 进化闭环） ==========

/**
 * 记录 kind 使用效果，写回 atlas.kindStats。
 * @param {string[]} kinds 本轮实际使用的 kind 列表
 * @param {'used'|'good'|'bad'} effect used=仅计数；good=成片验证有效（hit）；bad=翻车（miss）
 * @returns {Promise<{updated: string[]}>}
 */
export async function recordKindUsage(kinds, effect = 'used') {
  const atlas = await loadAtlas()
  const valid = [...new Set((Array.isArray(kinds) ? kinds : []).filter((k) => KIND_TYPES.includes(k)))]
  if (valid.length === 0) return { updated: [] }
  const now = new Date().toISOString()
  for (const kind of valid) {
    const stats = atlas.kindStats[kind] ?? { used: 0, hit: 0, miss: 0 }
    stats.used += 1
    if (effect === 'good') stats.hit += 1
    else if (effect === 'bad') stats.miss += 1
    stats.lastUsedAt = now
    atlas.kindStats[kind] = stats
  }
  atlas._meta.lastUpdated = now
  await saveAtlas(atlas)
  return { updated: valid }
}

/**
 * kind 使用效果统计摘要（按使用次数排序）。
 * @param {number} [limit=0] 0=全部
 * @returns {Promise<object[]>}
 */
export async function kindStatsSummary(limit = 0) {
  const atlas = await loadAtlas()
  const entries = Object.entries(atlas.kindStats)
    .map(([kind, s]) => {
      const graded = (s.hit ?? 0) + (s.miss ?? 0)
      return {
        kind,
        used: s.used ?? 0,
        hit: s.hit ?? 0,
        miss: s.miss ?? 0,
        hitRate: graded > 0 ? Math.round(((s.hit ?? 0) / graded) * 100) / 100 : null,
        lastUsedAt: s.lastUsedAt ?? null,
      }
    })
    .sort((a, b) => b.used - a.used)
  return limit > 0 ? entries.slice(0, limit) : entries
}

// ========== 5c. 动效库管理（v2.5：单条修改/删除） ==========

/**
 * 修改动效库条目（按 id 定位，只覆盖传入的字段）。
 * @param {object} entry 必须含 id；type 可省略（按 id 自动定位）。
 *   原子可改: family/name/mechanism/expression/keywords/matchedKinds/priority
 *   复合可改: name/combination/for/matchedKinds/priority
 * @returns {Promise<{updatedId: string, type: string, entry: object}>}
 */
export async function updateAtlasEntry(entry) {
  const atlas = await loadAtlas()
  if (!entry?.id) throw new Error('updateAtlasEntry: entry 必须包含 id')
  const inAtoms = atlas.semanticAtoms[entry.id] !== undefined
  const inComposites = atlas.semanticComposites[entry.id] !== undefined
  const type = entry.type === 'atom' || entry.type === 'composite' ? entry.type : inAtoms ? 'atom' : inComposites ? 'composite' : null
  if (type === null) throw new Error(`updateAtlasEntry: 条目 "${entry.id}" 不存在（先 action=add）`)
  if (entry.type === 'atom' && !inAtoms) throw new Error(`updateAtlasEntry: "${entry.id}" 是复合条目，不是原子`)
  if (entry.type === 'composite' && !inComposites) throw new Error(`updateAtlasEntry: "${entry.id}" 是原子条目，不是复合`)
  if (entry.matchedKinds !== undefined && !Array.isArray(entry.matchedKinds)) {
    throw new Error('updateAtlasEntry: matchedKinds 必须是数组')
  }
  if (entry.matchedKinds !== undefined) {
    const invalid = entry.matchedKinds.filter((k) => !KIND_TYPES.includes(k))
    if (invalid.length > 0) throw new Error(`updateAtlasEntry: matchedKinds 含未知 kind: ${invalid.join(', ')}（只能用词汇表 25 种）`)
    if (entry.matchedKinds.length === 0) throw new Error('updateAtlasEntry: matchedKinds 不能为空')
  }
  const filtered = (arr) => (arr === undefined ? undefined : arr.filter((k) => KIND_TYPES.includes(k)))
  let updated
  if (type === 'atom') {
    const current = atlas.semanticAtoms[entry.id]
    updated = atlas.semanticAtoms[entry.id] = {
      ...current,
      ...(entry.family !== undefined ? { family: entry.family } : {}),
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      ...(entry.mechanism !== undefined ? { mechanism: entry.mechanism } : {}),
      ...(Array.isArray(entry.expression) ? { expression: entry.expression } : {}),
      ...(Array.isArray(entry.keywords) ? { keywords: entry.keywords } : {}),
      ...(entry.matchedKinds !== undefined ? { matchedKinds: filtered(entry.matchedKinds) } : {}),
      ...(Number.isFinite(entry.priority) ? { priority: entry.priority } : {}),
    }
  } else {
    const current = atlas.semanticComposites[entry.id]
    updated = atlas.semanticComposites[entry.id] = {
      ...current,
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      ...(entry.combination !== undefined ? { combination: entry.combination } : {}),
      ...(Array.isArray(entry.for) ? { for: entry.for } : {}),
      ...(entry.matchedKinds !== undefined ? { matchedKinds: filtered(entry.matchedKinds) } : {}),
      ...(Number.isFinite(entry.priority) ? { priority: entry.priority } : {}),
    }
  }
  atlas._meta.lastUpdated = new Date().toISOString()
  await saveAtlas(atlas)
  return { updatedId: entry.id, type, entry: updated }
}

/**
 * 删除动效库条目（按 id），并清理 kindSemanticMap / accentSemanticMap 的悬空引用。
 * @param {string} id
 * @returns {Promise<{removed: {id, type, name}|null, cleaned: string[]}>}
 */
export async function removeAtlasEntry(id) {
  const atlas = await loadAtlas()
  let removed = null
  let type = null
  if (atlas.semanticAtoms[id] !== undefined) {
    removed = atlas.semanticAtoms[id]
    type = 'atom'
    delete atlas.semanticAtoms[id]
  } else if (atlas.semanticComposites[id] !== undefined) {
    removed = atlas.semanticComposites[id]
    type = 'composite'
    delete atlas.semanticComposites[id]
  } else {
    return { removed: null, cleaned: [] }
  }
  const cleaned = []
  for (const [kind, meta] of Object.entries(atlas.kindSemanticMap)) {
    const before = (meta.semantics ?? []).length
    meta.semantics = (meta.semantics ?? []).filter((s) => s !== id)
    if (meta.semantics.length !== before) cleaned.push(`kindSemanticMap.${kind}`)
  }
  for (const [accent, meta] of Object.entries(atlas.accentSemanticMap)) {
    const before = (meta.atoms ?? []).length
    meta.atoms = (meta.atoms ?? []).filter((a) => a !== id)
    if (meta.atoms.length !== before) cleaned.push(`accentSemanticMap.${accent}`)
  }
  atlas._meta.lastUpdated = new Date().toISOString()
  await saveAtlas(atlas)
  return { removed: { id, type, name: removed.name ?? id }, cleaned }
}

// ========== 5d. 用户文件导入入口（v2.6：人工维护 motion-custom.json） ==========

/** 用户导入文件的默认文件名（放在系列根目录，与 .evolution/ 平级）。 */
export const MOTION_IMPORT_FILENAME = 'motion-custom.json'

/**
 * 从用户维护的 JSON 文件批量导入动效条目。
 * 文件格式：条目数组，或 { entries: [...] }；每条与 action=add 的 entry 同构
 * （原子 { type:'atom', id, name, family?, mechanism?, expression[], keywords[], matchedKinds[], priority? }；
 *  复合 { type:'composite', id, name, combination, for[], matchedKinds[], priority? }）。
 * @param {string} file JSON 文件绝对路径
 * @param {{mode?: 'skip'|'overwrite'}} [options] id 已存在时 skip（默认）或 overwrite（按 update 语义覆盖传入字段）
 * @returns {Promise<{file: string, added: string[], updated: string[], skipped: {id: string, reason: string}[]}>}
 */
export async function importAtlasFromFile(file, { mode = 'skip' } = {}) {
  let raw
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch {
    throw new Error(`importAtlasFromFile: 无法读取文件 ${file}`)
  }
  let payload
  try {
    payload = JSON.parse(raw)
  } catch (error) {
    throw new Error(`importAtlasFromFile: 文件不是合法 JSON: ${error.message}`)
  }
  const entries = Array.isArray(payload) ? payload : Array.isArray(payload?.entries) ? payload.entries : null
  if (entries === null) {
    throw new Error('importAtlasFromFile: 文件内容应为条目数组或 { "entries": [...] }')
  }
  const added = []
  const updated = []
  const skipped = []
  const atlas = await loadAtlas()
  for (const entry of entries) {
    const id = entry?.id
    if (entry === null || typeof entry !== 'object' || typeof id !== 'string' || id.trim() === '') {
      skipped.push({ id: String(id ?? ''), reason: '缺少 id 或不是对象' })
      continue
    }
    if (entry.type !== 'atom' && entry.type !== 'composite') {
      skipped.push({ id, reason: `type 必须是 atom/composite，收到 ${JSON.stringify(entry.type)}` })
      continue
    }
    // 严格校验：用户文件入口不允许非法/空 matchedKinds 静默回退（与 add 的宽松行为区分）
    if (entry.matchedKinds !== undefined) {
      if (!Array.isArray(entry.matchedKinds) || entry.matchedKinds.length === 0) {
        skipped.push({ id, reason: 'matchedKinds 必须是非空数组' })
        continue
      }
      const invalid = entry.matchedKinds.filter((k) => !KIND_TYPES.includes(k))
      if (invalid.length > 0) {
        skipped.push({ id, reason: `matchedKinds 含未知 kind: ${invalid.join(', ')}（只能用词汇表 25 种）` })
        continue
      }
    }
    const exists = entry.type === 'atom'
      ? atlas.semanticAtoms[id] !== undefined
      : atlas.semanticComposites[id] !== undefined
    try {
      if (exists) {
        if (mode === 'overwrite') {
          await updateAtlasEntry(entry)
          updated.push(id)
        } else {
          skipped.push({ id, reason: '已存在（默认跳过；mode=overwrite 可覆盖）' })
        }
      } else {
        await extendAtlas(entry)
        added.push(id)
      }
    } catch (error) {
      skipped.push({ id, reason: error.message })
    }
  }
  return { file, added, updated, skipped }
}

/**
 * 从视频分析结果批量添加语义动效。
 * 输入格式: [{ id, name, keywords[], matchedKinds[], sampleTexts[] }]
 * @param {object[]} extractedMotions
 * @returns {Promise<{added: string[], skipped: string[]}>}
 */
export async function batchExtendFromVideos(extractedMotions) {
  const added = []
  const skipped = []

  for (const motion of extractedMotions) {
    try {
      await extendAtlas({
        type: 'atom',
        id: motion.id,
        name: motion.name,
        family: '视频提炼',
        mechanism: `从视频分析提炼: ${motion.sampleTexts?.[0] ?? ''}`,
        expression: motion.sampleTexts ?? [],
        keywords: motion.keywords ?? [],
        matchedKinds: motion.matchedKinds ?? ['bullet-reveal'],
        priority: 2,
      })
      added.push(motion.id)
    } catch (error) {
      skipped.push(`${motion.id}: ${error.message}`)
    }
  }

  return { added, skipped }
}

// ========== 6. 工具级辅助 ==========

/**
 * 列出动效库当前全部条目（支持过滤）。
 * @param {object} [filter]
 * @returns {Promise<object>}
 */
export async function listAtlas(filter = {}) {
  const atlas = await loadAtlas()
  const { family, kind, keyword } = filter

  const atoms = Object.entries(atlas.semanticAtoms)
    .filter(([, a]) => {
      if (family && a.family !== family) return false
      if (kind && !a.matchedKinds.includes(kind)) return false
      if (keyword) {
        const hay = `${a.name}${a.mechanism}${a.keywords.join('')}${a.expression.join('')}`
        if (!hay.includes(keyword)) return false
      }
      return true
    })
    .map(([id, a]) => ({ id, name: a.name, family: a.family, matchedKinds: a.matchedKinds, keywords: a.keywords.slice(0, 5) }))

  const composites = Object.entries(atlas.semanticComposites)
    .filter(([, c]) => {
      if (kind && !c.matchedKinds.includes(kind)) return false
      if (keyword) {
        const hay = `${c.name}${c.combination}${c.for.join('')}`
        if (!hay.includes(keyword)) return false
      }
      return true
    })
    .map(([id, c]) => ({ id, name: c.name, combination: c.combination, matchedKinds: c.matchedKinds }))

  return { atoms, composites, meta: atlas._meta, kindStats: atlas.kindStats }
}

/**
 * 逐句语义标注落盘（v2.9，借鉴 talkcraft 的 SHOTBOOK 上游标注文件）：
 * analyze 结果写成集目录 semantic-annotation.json，可 diff、可人工修正；
 * film 构建前必读——AI 只挑卡不猜语义，改稿后重跑 analyze 即重新生成。
 * @param {string} dir 集目录
 * @param {object[]} segments analyzeScript 输出
 * @param {object[]} talkcraftWords 各句的 26 词命中（talkcraft 模块输出，可空）
 * @returns {Promise<{file: string, sentences: number}>}
 */
export async function saveSemanticAnnotation(dir, segments, talkcraftWords = []) {
  const sentences = segments.map((s, i) => ({
    index: i,
    text: s.text,
    startMs: s.startMs,
    endMs: s.endMs,
    kind: s.bestKind,
    accent: s.accent,
    topAtom: s.topAtoms[0]?.name ?? '',
    alternatives: s.kindRecommendations.slice(1, 4).map((r) => r.kind),
    ...(Array.isArray(talkcraftWords[i]) && talkcraftWords[i].length > 0
      ? { semanticWords: talkcraftWords[i].map((w) => w.word) }
      : {}),
  }))
  const payload = {
    version: 1,
    generatedAt: new Date().toISOString(),
    sentences,
  }
  await fs.writeFile(path.join(dir, 'semantic-annotation.json'), JSON.stringify(payload, null, 2) + '\n', 'utf8')
  return { file: 'semantic-annotation.json', sentences: sentences.length }
}

/**
 * 动效库一致性机器闸（v2.9，借鉴 talkcraft cards_index.py --check：手改索引无效，
 * 一致性必须从结构上校验）：kindSemanticMap/accentSemanticMap 的引用必须真实存在、
 * 全部 matchedKinds 必须取自 kind 词汇表。发现问题返回 problems 列表（check 工具报警）。
 * @returns {Promise<{ok: boolean, problems: string[]}>}
 */
export async function checkAtlasConsistency() {
  const atlas = await loadAtlas()
  const problems = []
  const entryExists = (id) => atlas.semanticAtoms[id] !== undefined || atlas.semanticComposites[id] !== undefined
  for (const [kind, meta] of Object.entries(atlas.kindSemanticMap ?? {})) {
    for (const sem of meta.semantics ?? []) {
      if (!entryExists(sem)) problems.push(`kindSemanticMap.${kind} 引用不存在的语义条目 "${sem}"`)
    }
  }
  for (const [accent, meta] of Object.entries(atlas.accentSemanticMap ?? {})) {
    for (const atomId of meta.atoms ?? []) {
      if (atlas.semanticAtoms[atomId] === undefined) problems.push(`accentSemanticMap.${accent} 引用不存在的原子 "${atomId}"`)
    }
    for (const compId of meta.composites ?? []) {
      if (atlas.semanticComposites[compId] === undefined) problems.push(`accentSemanticMap.${accent} 引用不存在的复合 "${compId}"`)
    }
  }
  for (const [id, atom] of Object.entries(atlas.semanticAtoms ?? {})) {
    const invalid = (atom.matchedKinds ?? []).filter((k) => !KIND_TYPES.includes(k))
    if (invalid.length > 0) problems.push(`原子 ${id} 的 matchedKinds 含未知 kind: ${invalid.join(', ')}`)
    if ((atom.matchedKinds ?? []).length === 0) problems.push(`原子 ${id} 的 matchedKinds 为空`)
  }
  for (const [id, comp] of Object.entries(atlas.semanticComposites ?? {})) {
    const invalid = (comp.matchedKinds ?? []).filter((k) => !KIND_TYPES.includes(k))
    if (invalid.length > 0) problems.push(`复合 ${id} 的 matchedKinds 含未知 kind: ${invalid.join(', ')}`)
  }
  for (const kind of Object.keys(atlas.kindStats ?? {})) {
    if (!KIND_TYPES.includes(kind)) problems.push(`kindStats 含未知 kind "${kind}"`)
  }
  return { ok: problems.length === 0, problems }
}

/**
 * 测试一段文案的语义分析结果（调试用）。
 * @param {string} text
 * @returns {Promise<object>}
 */
export async function diagnoseText(text) {
  const atlas = await loadAtlas()
  const scores = scoreSegment(text, atlas)
  const ranked = rankKindsBySemantic(scores, atlas)
  const accent = pickAccent(scores)

  return {
    text,
    accent,
    topAtoms: Object.entries(scores.atomScores)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([id, score]) => ({ id, name: atlas.semanticAtoms[id]?.name ?? id, score })),
    topComposites: Object.entries(scores.compositeScores)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([id, score]) => ({ id, name: atlas.semanticComposites[id]?.name ?? id, score })),
    kindRecommendations: ranked.slice(0, 5),
  }
}
