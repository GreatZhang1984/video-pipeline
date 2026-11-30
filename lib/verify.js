/**
 * Automated final-video verification (MotionGit §7 动效验收 + 生产契约第 3/5 条):
 *  1. ffprobe container/stream facts (dimensions, fps, duration, audio presence)
 *  2. ebur128 measured loudness vs target (compose 只返回目标值，这里是实测值)
 *  3. per-scene start/mid/end frame sampling with signalstats
 *     (black frames, frozen-scene suspicion = 三点 YDIF≈0)
 *  4. subtitle burn-in spot check on the bottom band
 * Report lands in verify-report.json. Automated checks never replace human
 * viewing — they are recorded separately on purpose.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { exists } from './episodes.js'
import { run } from './proc.js'

const FRAME_BUDGET = 72        // 上限：全片抽帧点数（超出则按步跨采样）
const SUBTITLE_SAMPLES = 6    // 字幕烧录抽查条数
const BLACK_YAVG = 10         // YAVG 低于此值视为疑似黑帧（BT.709 黑≈16）
const FROZEN_YDIF = 0.18       // 入场窗口峰值帧差低于此值 → 疑似动效未生效（静态保持≈0.0-0.05，小面积精致入场≈0.2+）
const SUBTITLE_YMAX = 150     // 底部字幕带亮像素峰值（白字≈235，暗背景≈60）

/** Parse "I:         -21.3 LUFS" from ebur128 summary. */
function parseEbur128(stderr) {
  const match = String(stderr).match(/I:\s+(-?\d+(?:\.\d+)?)\s+LUFS/)
  return match === null ? null : Number(match[1])
}

/** Parse signalstats metadata blocks; grab YAVG / YMAX / YDIF. */
function parseSignalstats(stdout) {
  const yavg = Number(String(stdout).match(/lavfi\.signalstats\.YAVG=([\d.]+)/)?.[1])
  const ymax = Number(String(stdout).match(/lavfi\.signalstats\.YMAX=([\d.]+)/)?.[1])
  const ydif = Number(String(stdout).match(/lavfi\.signalstats\.YDIF=([\d.]+)/)?.[1])
  return {
    yavg: Number.isFinite(yavg) ? yavg : null,
    ymax: Number.isFinite(ymax) ? ymax : null,
    ydif: Number.isFinite(ydif) ? ydif : null,
  }
}

/**
 * Sample a ~2s motion window starting at t (seconds): decode 62 frames and
 * report first-frame mean luma + PEAK frame-to-frame difference across the
 * window. 入场动效只有 0.5–0.7s，固定三点采样大多落在静态保持段（YDIF≈0 误报），
 * 因此逐镜从场景起点解码窗口、取峰值帧差专测入场是否发生。
 */
async function sampleMotion(config, video, t, signal) {
  const result = await run(config.ffmpegPath, [
    '-hide_banner', '-nostats', '-ss', t.toFixed(3), '-i', video,
    '-frames:v', '62', '-vf', 'signalstats,metadata=print:file=-', '-f', 'null', '-',
  ], { timeoutMs: 60_000, signal })
  const blocks = result.stdout.match(/lavfi\.signalstats\.YAVG=[\d.]+[\s\S]*?lavfi\.signalstats\.YDIF=[\d.]+/g) ?? []
  if (blocks.length === 0) return { yavg: null, maxYdif: null }
  const first = parseSignalstats(blocks[0])
  let maxYdif = 0
  for (const block of blocks) {
    const { ydif } = parseSignalstats(block)
    if (ydif !== null && ydif > maxYdif) maxYdif = ydif
  }
  return { yavg: first.yavg, maxYdif: blocks.length > 1 ? maxYdif : null }
}

/** Sample the luma peak (YMAX) of a cropped band at time t — 亮像素判定（白字≈235，暗背景≈60）。 */
async function sampleBandPeak(config, video, t, crop, signal) {
  const result = await run(config.ffmpegPath, [
    '-hide_banner', '-nostats', '-ss', t.toFixed(3), '-i', video,
    '-frames:v', '1', '-vf', `${crop}signalstats,metadata=print:file=-`, '-f', 'null', '-',
  ], { timeoutMs: 60_000, signal })
  return parseSignalstats(result.stdout)
}

/** Parse SRT into [{startMs, endMs, text}] for subtitle spot checks. */
export function parseSrtTimes(text) {
  const blocks = String(text).replace(/\r/g, '').split('\n\n')
  const segments = []
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => line.trim() !== '')
    const timeLine = lines.find((line) => line.includes('-->'))
    if (timeLine === undefined) continue
    const parse = (value) => {
      const m = value.trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/)
      if (m === null) return null
      return Number(m[1]) * 3_600_000 + Number(m[2]) * 60_000 + Number(m[3]) * 1000 + Number(m[4])
    }
    const [rawStart, rawEnd] = timeLine.split('-->')
    const startMs = parse(rawStart)
    const endMs = parse(rawEnd)
    const body = lines.filter((line) => line !== timeLine && !/^\d+$/.test(line.trim())).join(' ')
    if (startMs !== null && endMs !== null && body !== '') segments.push({ startMs, endMs, text: body })
  }
  return segments
}

/** Build per-scene sample points (start+200 / mid / end−200), budgeted. */
export function samplePoints(film, durationMs) {
  const raw = []
  for (const scene of film?.scenes ?? []) {
    const start = Math.max(0, scene.startMs + 200)
    const end = Math.max(start + 1, scene.endMs - 200)
    raw.push(start, Math.round((scene.startMs + scene.endMs) / 2), end)
  }
  if (raw.length === 0) {
    for (let i = 1; i <= 6; i += 1) raw.push(Math.round((durationMs * i) / 7))
  }
  const capped = raw.length > FRAME_BUDGET
    ? raw.filter((_, i) => i % Math.ceil(raw.length / FRAME_BUDGET) === 0)
    : raw
  return [...new Set(capped)]
    .map((ms) => Math.min(Math.max(ms, 0), Math.max(durationMs - 150, 0)))
    .sort((a, b) => a - b)
}

/**
 * Run the full inspection.
 * @param {string} dir episode directory
 * @param {object} opts { config, signal, film, loudnessTarget }
 * @returns {object} report (also written to verify-report.json)
 */
export async function verifyFinalVideo(dir, { config, signal, film = null, loudnessTarget = config.loudness } = {}) {
  const entries = (await fs.readdir(dir)).filter((name) => name.endsWith('_9x16.mp4'))
  if (entries.length === 0) throw new Error('未找到成片 *_9x16.mp4；先运行 video_pipeline_compose')
  let newest = { name: '', mtime: 0 }
  for (const name of entries) {
    const stat = await fs.stat(path.join(dir, name))
    if (stat.mtimeMs > newest.mtime) newest = { name, mtime: stat.mtimeMs }
  }
  const video = path.join(dir, newest.name)
  const checks = []

  // 1. 容器/流事实
  const probe = await run(config.ffprobePath, [
    '-v', 'error', '-show_format', '-show_streams', '-of', 'json', video,
  ], { timeoutMs: 60_000, signal })
  if (probe.code !== 0) throw new Error(`ffprobe 失败: ${probe.stderr.slice(0, 300)}`)
  const media = JSON.parse(probe.stdout)
  const v = media.streams?.find((s) => s.codec_type === 'video')
  const a = media.streams?.find((s) => s.codec_type === 'audio')
  const [fpsNum, fpsDen] = String(v?.avg_frame_rate ?? '0/1').split('/').map(Number)
  const fps = fpsDen > 0 ? fpsNum / fpsDen : 0
  const durationMs = Math.round(Number(media.format?.duration ?? 0) * 1000)
  checks.push({ name: '分辨率 1080×1920', ok: v?.width === 1080 && v?.height === 1920, detail: `${v?.width}×${v?.height} ${v?.codec_name}` })
  checks.push({ name: '帧率 30fps', ok: Math.abs(fps - 30) < 0.5, detail: `${fps.toFixed(2)} fps` })
  checks.push({ name: '音轨存在', ok: a !== undefined, detail: a === undefined ? '无音轨' : `${a.codec_name} ${a.sample_rate ?? ''}Hz` })
  checks.push({ name: '时长记录', ok: durationMs > 0, detail: `${(durationMs / 1000).toFixed(1)}s` })

  // 2. 实测响度（ebur128）
  const loud = await run(config.ffmpegPath, [
    '-hide_banner', '-nostats', '-i', video, '-map', '0:a',
    '-af', 'ebur128=framelog=quiet', '-f', 'null', '-',
  ], { timeoutMs: 300_000, signal })
  const measured = parseEbur128(loud.stderr)
  checks.push(measured === null
    ? { name: '响度实测（ebur128）', ok: false, detail: '无法解析 ebur128 结果' }
    : {
      name: '响度实测（ebur128）',
      ok: Math.abs(measured - loudnessTarget) <= 2.0,
      detail: `实测 ${measured} LUFS / 目标 ${loudnessTarget} LUFS`,
    })

  // 3. 逐镜运动窗口（黑帧 / 冻结怀疑）：每镜从 start+150ms 解码 ~1s 取峰值帧差。
  //    各镜窗口互相独立 → 并行解码（v2.22 执行效率，5 镜从 ~5s 降到 ~1s）
  const frames = []
  const frozenScenes = []
  const motionTargets = film?.scenes?.length > 0
    ? film.scenes.map((scene) => ({ id: scene.id ?? `${(scene.startMs / 1000).toFixed(1)}s`, t: Math.max(0, scene.startMs + 150) / 1000 }))
    : Array.from({ length: 6 }, (_, i) => ({ id: `p${i + 1}`, t: (durationMs * (i + 1)) / 7000 }))
  const motionResults = await Promise.all(motionTargets.map((w) => sampleMotion(config, video, w.t, signal)))
  motionTargets.forEach((w, i) => {
    const m = motionResults[i]
    frames.push({ tMs: Math.round(w.t * 1000), yavg: m.yavg, ydif: m.maxYdif })
    if (m.yavg !== null && m.yavg < BLACK_YAVG) frames.blackFlag = frames.blackFlag ?? []
    if (m.maxYdif !== null && m.maxYdif < FROZEN_YDIF) frozenScenes.push(w.id)
  })
  const blackFrames = frames.filter((f) => f.yavg !== null && f.yavg < BLACK_YAVG)
  checks.push(blackFrames.length === 0
    ? { name: '黑帧抽查', ok: true, detail: `逐镜 ${frames.length} 个运动窗口，无黑帧起始` }
    : { name: '黑帧抽查', ok: false, detail: `疑似黑帧 ${blackFrames.length} 点: ${blackFrames.map((f) => `${(f.tMs / 1000).toFixed(1)}s`).join(', ')}` })
  checks.push(frozenScenes.length === 0
    ? { name: '动效活性抽查（逐镜入场窗口峰值帧差）', ok: true, detail: `逐镜 ${frames.length} 个 ~1s 窗口，各镜入场均有运动` }
    : {
      name: '动效活性抽查（逐镜入场窗口峰值帧差）',
      ok: false,
      detail: `以下镜入场窗口（start+150ms 起 ~1s）峰值帧差 < ${FROZEN_YDIF}，疑似动效未生效: ${frozenScenes.join(', ')}`,
      hint: '人工看片确认；若该镜确为刻意静态保持段可忽略',
    })

  // 4. 字幕烧录抽查（底部字幕带：黑条上方 ~520px 区域，亮像素 YMAX 判定）——各抽样点并行
  const srtFile = path.join(dir, 'captions.srt')
  if (await exists(srtFile)) {
    const segments = parseSrtTimes(await fs.readFile(srtFile, 'utf8'))
    const picks = segments.filter((_, i) => i % Math.max(1, Math.ceil(segments.length / SUBTITLE_SAMPLES)) === 0).slice(0, SUBTITLE_SAMPLES)
    const bandResults = await Promise.all(picks.map((seg) => {
      const t = Math.min((seg.startMs + 400) / 1000, Math.max(durationMs / 1000 - 0.2, 0))
      // 字幕实际渲染位置：ASS MarginV 按 PlayResY=288 缩放（40 → ~267px from bottom），
      // 文字主体在 y≈1400–1820，不在 100px 黑条内 → 检测黑条上方 420px 带的亮像素峰值
      return sampleBandPeak(config, video, t, 'crop=iw:420:0:ih-520,', signal)
    }))
    const withPixels = bandResults.filter((b) => b.ymax !== null && b.ymax > SUBTITLE_YMAX).length
    checks.push(picks.length === 0
      ? { name: '字幕烧录抽查', ok: false, detail: 'captions.srt 无有效条目' }
      : {
        name: '字幕烧录抽查',
        ok: withPixels === picks.length,
        detail: `底部字幕带 ${withPixels}/${picks.length} 抽样检出文字亮像素${withPixels === 0 ? '（未检出字幕，若合成时未烧录可忽略）' : ''}`,
      })
  }

  const ok = checks.every((c) => c.ok)
  const report = {
    version: 1,
    file: newest.name,
    checkedAt: new Date().toISOString(),
    ok,
    loudnessTarget,
    measuredLoudness: measured,
    durationMs,
    framesSampled: frames.length,
    checks,
    frames,
  }
  await fs.writeFile(path.join(dir, 'verify-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  return report
}
