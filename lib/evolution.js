/**
 * 进化机制（v2.4）：每轮生成视频后总结失败经验教训与最佳实践，
 * 沉淀为跨集知识库（系列根目录 .evolution/lessons.json），
 * 新一集开工时自动透出历史经验，形成「生成 → 复盘 → 进化」闭环。
 *
 * 数据形态：
 * - 集目录 retrospective.json：本轮复盘的完整证据（outcome、错误、教训、
 *   最佳实践 + 从 pipeline-state / verify-report / film.json 自动收割的证据）。
 * - 系列根 .evolution/lessons.json：去重合并后的跨集知识库条目
 *   （lesson=失败教训 / practice=最佳实践，重复出现会累计 count 并升级 severity）。
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

export const EVOLUTION_DIR = '.evolution'
export const KB_FILE = 'lessons.json'
export const RETRO_FILE = 'retrospective.json'
export const OUTCOMES = ['success', 'partial', 'failure']
export const SEVERITIES = ['low', 'medium', 'high']
const SEVERITY_RANK = { low: 0, medium: 1, high: 2 }

/** 知识库文件路径：集目录的上级（系列根）下 .evolution/lessons.json */
export function kbPathFor(episodeDir) {
  return path.join(path.dirname(path.resolve(episodeDir)), EVOLUTION_DIR, KB_FILE)
}

async function exists(file) {
  try {
    await fs.stat(file)
    return true
  } catch {
    return false
  }
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

/** 归一化文本用于去重比对：去空白与标点、小写。 */
function normalizeText(value) {
  return String(value).replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase()
}

/** 规范化 lessons/practices 输入：string | {text, ...} → {text, ...} */
function normalizeItems(items, kind) {
  if (!Array.isArray(items)) return []
  const out = []
  for (const item of items) {
    if (typeof item === 'string') {
      if (item.trim() !== '') out.push({ kind, text: item.trim() })
      continue
    }
    if (item !== null && typeof item === 'object' && typeof item.text === 'string' && item.text.trim() !== '') {
      out.push({
        kind,
        text: item.text.trim(),
        category: typeof item.category === 'string' && item.category.trim() !== '' ? item.category.trim() : undefined,
        stage: typeof item.stage === 'string' && item.stage.trim() !== '' ? item.stage.trim() : undefined,
        severity: SEVERITIES.includes(item.severity) ? item.severity : undefined,
      })
    }
  }
  return out
}

/** 读取知识库（不存在则返回空骨架）。 */
export async function readKnowledgeBase(kbPath) {
  const kb = await readJson(kbPath, null)
  if (kb !== null && Array.isArray(kb.entries)) return kb
  return { version: 1, entries: [] }
}

async function writeKnowledgeBase(kbPath, kb) {
  await fs.mkdir(path.dirname(kbPath), { recursive: true })
  await fs.writeFile(kbPath, JSON.stringify(kb, null, 2) + '\n', 'utf8')
}

function nextId(entries, prefix) {
  let max = 0
  for (const entry of entries) {
    const match = /^L(\d+)$/.exec(String(entry.id ?? ''))
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `${prefix}${String(max + 1).padStart(4, '0')}`
}

/**
 * 合并条目进知识库：同义条目（归一化文本一致）累计 count、追加集名、
 * severity 取更高者、文本保留最新表述（后写往往更精炼）。
 * @returns {{merged: Array, kb: object}} merged 为本轮实际写入/更新的条目
 */
function mergeEntries(kb, items, episodeName, now) {
  const merged = []
  for (const item of items) {
    const key = normalizeText(item.text)
    const existing = kb.entries.find((e) => e.key === key)
    if (existing) {
      existing.count += 1
      existing.text = item.text
      existing.lastSeen = now
      if (!existing.episodes.includes(episodeName)) existing.episodes.push(episodeName)
      if (item.category) existing.category = item.category
      if (item.stage) existing.stage = item.stage
      const nextSeverity = SEVERITY_RANK[item.severity ?? 'low'] > SEVERITY_RANK[existing.severity ?? 'low']
        ? (item.severity ?? existing.severity)
        : existing.severity
      existing.severity = nextSeverity
      merged.push(existing)
    } else {
      const entry = {
        id: nextId(kb.entries, 'L'),
        key,
        kind: item.kind,
        text: item.text,
        category: item.category ?? null,
        stage: item.stage ?? null,
        severity: item.severity ?? (item.kind === 'lesson' ? 'medium' : 'low'),
        episodes: [episodeName],
        count: 1,
        firstSeen: now,
        lastSeen: now,
      }
      kb.entries.push(entry)
      merged.push(entry)
    }
  }
  return merged
}

/**
 * 自动收割本轮证据：不依赖人工输入，能从产物里读出的事实都读出来。
 * 只读不改；缺失的产物跳过。
 */
export async function harvestEvidence(episodeDir) {
  const evidence = {}
  // 状态链：各产物到达的阶段 + 降级历史
  const state = await readJson(path.join(episodeDir, 'pipeline-state.json'), null)
  if (state && typeof state === 'object' && state.artifacts) {
    evidence.stages = Object.fromEntries(
      Object.entries(state.artifacts).map(([k, r]) => [k, r?.stage ?? 'generated']),
    )
    const downgrades = []
    for (const record of Object.values(state.artifacts)) {
      for (const h of record?.history ?? []) {
        downgrades.push(`${h.from}→${h.to}: ${h.reason ?? ''}`)
      }
    }
    if (downgrades.length > 0) evidence.downgrades = downgrades.slice(-10)
  }
  // 成片自动核验：失败项原样保留
  const report = await readJson(path.join(episodeDir, 'verify-report.json'), null)
  if (report && typeof report === 'object') {
    evidence.verify = {
      ok: report.ok === true,
      file: report.file ?? null,
      measuredLoudness: report.measuredLoudness ?? null,
      durationMs: report.durationMs ?? null,
      failedChecks: (Array.isArray(report.checks) ? report.checks : [])
        .filter((c) => c && c.ok !== true)
        .map((c) => `${c.name}: ${c.detail}`),
    }
  }
  // 分镜规模
  const film = await readJson(path.join(episodeDir, 'film.json'), null)
  if (film && typeof film === 'object' && Array.isArray(film.scenes)) {
    evidence.film = {
      scenes: film.scenes.length,
      timelineMs: Math.max(0, ...film.scenes.map((s) => Number(s?.endMs) || 0)),
      kinds: [...new Set(film.scenes.map((s) => s?.kind).filter(Boolean))],
    }
  }
  // 口播稿规模
  const lock = await readJson(path.join(episodeDir, 'script.lock.json'), null)
  if (lock && typeof lock === 'object') {
    evidence.script = { chars: lock.chars ?? null, estMinutes: lock.estMinutes ?? null }
  }
  // 复盘历史（幂等重记时可见）
  if (await exists(path.join(episodeDir, RETRO_FILE))) {
    const retro = await readJson(path.join(episodeDir, RETRO_FILE), null)
    if (retro && typeof retro === 'object') evidence.previousRetroAt = retro.recordedAt ?? null
  }
  return evidence
}

/**
 * 记录一轮复盘：写集目录 retrospective.json + 合并进跨集知识库。
 * @param {string} episodeDir 集目录
 * @param {{outcome?: string, stage?: string, errors?: (string|{text:string})[],
 *          lessons?: (string|{text:string, category?:string, stage?:string, severity?:string})[],
 *          bestPractices?: (string|{text:string, category?:string, stage?:string})[],
 *          notes?: string}} input
 */
export async function recordRetrospective(episodeDir, input = {}) {
  const outcome = OUTCOMES.includes(input.outcome) ? input.outcome : 'success'
  const now = new Date().toISOString()
  const episodeName = path.basename(path.resolve(episodeDir))
  const evidence = await harvestEvidence(episodeDir)

  const retro = {
    version: 1,
    episode: episodeName,
    outcome,
    stage: typeof input.stage === 'string' && input.stage.trim() !== '' ? input.stage.trim() : null,
    recordedAt: now,
    errors: (Array.isArray(input.errors) ? input.errors : [])
      .map((e) => (typeof e === 'string' ? e : typeof e?.text === 'string' ? e.text : null))
      .filter(Boolean),
    lessons: normalizeItems(input.lessons, 'lesson'),
    bestPractices: normalizeItems(input.bestPractices, 'practice'),
    notes: typeof input.notes === 'string' ? input.notes.trim() : '',
    evidence,
    retroSha: crypto.createHash('sha256')
      .update(JSON.stringify({ episodeName, outcome, stage: retroStageOf(input), evidence }))
      .digest('hex')
      .slice(0, 12),
  }
  await fs.writeFile(path.join(episodeDir, RETRO_FILE), JSON.stringify(retro, null, 2) + '\n', 'utf8')

  // 合并进跨集知识库（lessons + practices 同库去重）
  const kbPath = kbPathFor(episodeDir)
  const kb = await readKnowledgeBase(kbPath)
  const merged = [
    ...mergeEntries(kb, retro.lessons, episodeName, now),
    ...mergeEntries(kb, retro.bestPractices, episodeName, now),
  ]
  kb.updatedAt = now
  await writeKnowledgeBase(kbPath, kb)
  return { retro, kbPath, merged, totalEntries: kb.entries.length }
}

function retroStageOf(input) {
  return typeof input.stage === 'string' ? input.stage.trim() : ''
}

/**
 * 知识库摘要：按「severity 优先、count 次之、最近出现」排序。
 * @returns {{kbPath: string, exists: boolean, lessons: object[], practices: object[], total: number}}
 */
export async function summarizeKnowledgeBase(kbPath, limit = 8) {
  const kb = await readKnowledgeBase(kbPath)
  const rank = (e) => (SEVERITY_RANK[e.severity ?? 'low'] ?? 0) * 1_000_000 + (e.count ?? 1) * 10_000
  const sorted = [...kb.entries].sort((a, b) => rank(b) - rank(a) || String(b.lastSeen ?? '').localeCompare(String(a.lastSeen ?? '')))
  return {
    kbPath,
    exists: kb.entries.length > 0,
    total: kb.entries.length,
    lessons: sorted.filter((e) => e.kind === 'lesson').slice(0, limit),
    practices: sorted.filter((e) => e.kind === 'practice').slice(0, limit),
  }
}

/** 新集开工时取「必须带进本轮的历史经验」：init 工具透出给编排 AI。 */
export async function topLessonsForRoot(root, limit = 5) {
  return summarizeKnowledgeBase(path.join(root, EVOLUTION_DIR, KB_FILE), limit)
}

/** 删除一条知识库条目（人工纠错用）。 */
export async function forgetLesson(kbPath, id) {
  const kb = await readKnowledgeBase(kbPath)
  const index = kb.entries.findIndex((e) => e.id === id)
  if (index < 0) return { removed: null, total: kb.entries.length }
  const [removed] = kb.entries.splice(index, 1)
  kb.updatedAt = new Date().toISOString()
  await writeKnowledgeBase(kbPath, kb)
  return { removed, total: kb.entries.length }
}
