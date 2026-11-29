/**
 * Integrity chain for one episode (MotionGit §3 integrity.json / §9 + 生产契约第 4/5 条):
 *  - asset-manifest.json: sha256/bytes/duration snapshot of every asset film.json
 *    references at build time; validate re-checks to catch post-hoc swaps.
 *  - pipeline-state.json: per-artifact verification stage
 *    (generated → human_verified / auto_verified → encoded_output_verified).
 *    When an upstream file's hash changes, downstream human confirmations are
 *    automatically downgraded back to generated — 契约第 4 条的可执行形式.
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import streamFs from 'node:fs'
import path from 'node:path'
import { exists } from './episodes.js'
import { collectRefs } from './film.js'

export const MANIFEST_FILE = 'asset-manifest.json'
export const STATE_FILE = 'pipeline-state.json'
export const FINAL_KEY = 'final'

/** Verification stages, ordered. */
export const STAGES = ['generated', 'preview_verified', 'human_verified', 'auto_verified', 'encoded_output_verified']

/**
 * Static dependency edges between artifacts. When a dependency's current hash
 * differs from the hash recorded inside a downstream artifact's record, that
 * downstream stage is downgraded to `generated`.
 */
export const ARTIFACT_DEPS = {
  'film.json': ['voice.wav'],
  'render/index.html': ['film.json'],
  'render/preview.mp4': ['render/index.html', 'film.json'],
  'render/video.mp4': ['render/index.html', 'film.json'],
  'captions.srt': ['voice.wav'],
  [FINAL_KEY]: ['render/video.mp4', 'captions.srt'],
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = streamFs.createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}

async function statOrNull(file) {
  try {
    return await fs.stat(file)
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* P1-1 asset manifest                                                 */
/* ------------------------------------------------------------------ */

/**
 * Snapshot every asset referenced by film.json into asset-manifest.json.
 * @param {string} dir episode directory
 * @param {object} film normalized film
 * @param {object} opts { filmHash, probeDurationMs(file, signal), signal }
 */
export async function writeAssetManifest(dir, film, { filmHash, probeDurationMs, signal } = {}) {
  const refs = collectRefs(film)
  const names = [...new Set([...refs, 'voice.wav'])]
  const assets = {}
  for (const name of names) {
    const full = path.join(dir, name)
    if (!(await exists(full))) continue
    const entry = { sha256: await sha256File(full), bytes: (await statOrNull(full))?.size ?? 0 }
    if (name === 'voice.wav' && typeof probeDurationMs === 'function') {
      entry.durationMs = await probeDurationMs(full, signal)
    }
    const avatar = path.join(dir, 'avatar-corner.mp4')
    if (name === 'voice.wav' && await exists(avatar)) {
      assets['avatar-corner.mp4'] = {
        sha256: await sha256File(avatar),
        bytes: (await statOrNull(avatar))?.size ?? 0,
        durationMs: typeof probeDurationMs === 'function' ? await probeDurationMs(avatar, signal) : null,
      }
    }
    assets[name] = entry
  }
  const manifest = { version: 1, ...(filmHash ? { filmHash } : {}), assets }
  const file = path.join(dir, MANIFEST_FILE)
  await fs.writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return { file, manifest }
}

/**
 * Re-check the manifest against current file contents.
 * @returns {{ warnings: string[], checked: number, changed: string[], missing: string[] }}
 */
export async function checkAssetManifest(dir, film, { probeDurationMs, signal } = {}) {
  const warnings = []
  const file = path.join(dir, MANIFEST_FILE)
  let manifest = null
  try {
    manifest = JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return { warnings: ['无 asset-manifest.json（旧版本构建的 film.json），素材内容无法核对；建议重跑 video_pipeline_film action=build 生成完整性清单'], checked: 0, changed: [], missing: [] }
  }
  const recorded = manifest.assets ?? {}
  const changed = []
  const missing = []
  for (const [name, entry] of Object.entries(recorded)) {
    const full = path.join(dir, name)
    if (!(await exists(full))) {
      missing.push(name)
      warnings.push(`清单中的素材已不存在: ${name}（分镜引用它会导致渲染缺图）`)
      continue
    }
    const current = await sha256File(full)
    if (current !== entry.sha256) {
      changed.push(name)
      if (name === 'voice.wav' && typeof probeDurationMs === 'function') {
        const freshMs = await probeDurationMs(full, signal)
        warnings.push(
          `voice.wav 已重新合成（哈希不一致${Number.isFinite(freshMs) && Number.isFinite(entry.durationMs) ? `，时长 ${Math.round(entry.durationMs / 1000)}s → ${Math.round(freshMs / 1000)}s` : ''}）；`
          + 'film 时间轴基于旧音频，建议重跑 video_pipeline_film action=resync 对齐新时钟',
        )
      } else {
        warnings.push(`素材内容已变化（哈希不一致）: ${name}；确认是刻意替换后重跑 build 更新清单，否则恢复原文件`)
      }
    }
  }
  // film 新引用了清单外的素材
  for (const ref of collectRefs(film)) {
    if (!(ref in recorded)) warnings.push(`film 引用的素材不在清单中: ${ref}（构建后才新增的引用），建议重跑 build`)
  }
  return { warnings, checked: Object.keys(recorded).length, changed, missing }
}

/* ------------------------------------------------------------------ */
/* P1-2 pipeline state chain                                           */
/* ------------------------------------------------------------------ */

/** dir-relative POSIX-style path for state records; basename fallback for out-of-tree files. */
function toRel(dir, file) {
  const rel = path.relative(dir, file).replace(/\\/g, '/')
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return path.basename(file)
  return rel
}

export async function readPipelineState(dir) {
  try {
    const state = JSON.parse(await fs.readFile(path.join(dir, STATE_FILE), 'utf8'))
    if (state && typeof state === 'object' && state.artifacts && typeof state.artifacts === 'object') return state
  } catch {}
  return { version: 1, artifacts: {} }
}

async function writePipelineState(dir, state) {
  await fs.writeFile(path.join(dir, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

/**
 * Downgrade recorded stages whose artifact or any dependency hash no longer
 * matches. Never resets anything when content is unchanged (契约第 4 条).
 * @returns {string[]} human-readable downgrade notes
 */
async function refreshDowngrades(dir, state) {
  const notes = []
  for (const [key, record] of Object.entries(state.artifacts)) {
    if (!record || typeof record.stage !== 'string' || record.stage === 'generated') continue
    const full = path.join(dir, record.file ?? key)
    const reasons = []
    if (!(await exists(full))) {
      reasons.push('产物文件已不存在')
    } else if (await sha256File(full) !== record.sha256) {
      reasons.push('产物内容已变化（当前哈希与确认时不一致）')
    }
    for (const [dep, depHash] of Object.entries(record.deps ?? {})) {
      const depFull = path.join(dir, dep)
      if (!(await exists(depFull))) reasons.push(`上游 ${dep} 已不存在`)
      else if (await sha256File(depFull) !== depHash) reasons.push(`上游 ${dep} 已重新生成`)
    }
    if (reasons.length > 0) {
      notes.push(`${key}: ${record.stage} → generated（${reasons[0]}）`)
      record.history = [...(record.history ?? []).slice(-4), {
        at: new Date().toISOString(),
        from: record.stage,
        to: 'generated',
        reason: reasons.join('；'),
      }]
      record.stage = 'generated'
      record.deps = {}
    }
  }
  return notes
}

/**
 * Record an artifact's hash + stage, refreshing downgrades first.
 * @param {string} dir episode directory
 * @param {string} key state key ('film.json' | 'render/index.html' | ... | 'final')
 * @param {string} file actual file path (absolute or dir-relative)
 * @param {string} stage one of STAGES
 */
export async function recordArtifact(dir, key, file, stage) {
  const state = await readPipelineState(dir)
  await refreshDowngrades(dir, state)
  const record = {
    file: toRel(dir, file),
    sha256: await sha256File(file),
    stage,
    deps: {},
  }
  for (const dep of ARTIFACT_DEPS[key] ?? []) {
    const depFull = path.join(dir, dep)
    if (await exists(depFull)) record.deps[dep] = await sha256File(depFull)
  }
  state.artifacts[key] = record
  await writePipelineState(dir, state)
  return record
}

/**
 * Mark artifacts as human-verified with the current file hash.
 * @param {string} dir
 * @param {Array<{key: string, file: string, stage?: string}>} entries
 * @returns {string[]} notes
 */
export async function confirmArtifacts(dir, entries) {
  const state = await readPipelineState(dir)
  await refreshDowngrades(dir, state)
  const notes = []
  for (const { key, file, stage } of entries) {
    const full = path.join(dir, file)
    if (!(await exists(full))) {
      notes.push(`${key}: 文件不存在，无法确认`)
      continue
    }
    const record = state.artifacts[key]
    state.artifacts[key] = {
      ...(record ?? {}),
      file: toRel(dir, full),
      sha256: await sha256File(full),
      stage: stage ?? 'human_verified',
      deps: record?.deps ?? {},
    }
    notes.push(`${key}: → ${stage ?? 'human_verified'}（哈希 ${state.artifacts[key].sha256.slice(0, 12)}）`)
  }
  await writePipelineState(dir, state)
  return notes
}

/**
 * Snapshot of recorded stages for status display. Runs the downgrade pass so
 * the reported state always reflects current content hashes.
 * @returns {Record<string, {file: string, stage: string, stale?: boolean}>}
 */
export async function artifactStages(dir) {
  const state = await readPipelineState(dir)
  await refreshDowngrades(dir, state)
  if (Object.keys(state.artifacts).length > 0) await writePipelineState(dir, state)
  const out = {}
  for (const [key, record] of Object.entries(state.artifacts)) {
    out[key] = { file: record.file, stage: record.stage }
  }
  return out
}
