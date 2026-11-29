/**
 * 素材池管理模块 —— 用户本地视频/图片素材的自动索引、语义匹配与分镜分配。
 *
 * 核心流程：
 * 1. 用户把素材放入 <集目录>/media-pool/
 * 2. video_pipeline_media action=scan 用 ffprobe 提取元数据 → media-index.json
 * 3. 可人工/自动给素材打 tags/description
 * 4. 编排 film.json 时，video_pipeline_media action=match/auto_assign
 *    根据口播语义自动匹配最合适的素材填入 ref/bgRef
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { run } from './proc.js'

const SUPPORTED_IMAGE = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])
const SUPPORTED_VIDEO = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi'])
const SUPPORTED = new Set([...SUPPORTED_IMAGE, ...SUPPORTED_VIDEO])

const INDEX_FILE = 'media-index.json'
const THUMB_DIR = '.thumbs'

/**
 * 素材状态机（P1-3，MotionGit 素材状态借鉴）：
 *  - unverified      默认。索引存在但未人工确认——auto_assign 填入分镜后不当已绑定。
 *  - reuse_supplied  用户显式确认复用（action=tag 打标/写描述即视为确认，或直接传 status）。
 *  - unsupported     格式/轨道不支持（扫描时标记，不会进入分配候选）。
 *  - not_needed      用户明确本集不用（不会被分配）。
 */
export const MEDIA_STATUSES = ['unverified', 'reuse_supplied', 'unsupported', 'not_needed']
const ASSIGNABLE_STATUSES = new Set(['unverified', 'reuse_supplied'])

/** 判断文件扩展名是否在支持列表 */
export function isSupportedMedia(file) {
  return SUPPORTED.has(path.extname(file).toLowerCase())
}

/** 生成素材唯一 ID（基于相对路径的短哈希） */
export function mediaId(relPath) {
  const base = path.basename(relPath, path.extname(relPath))
  const hash = crypto.createHash('sha256').update(relPath, 'utf8').digest('hex').slice(0, 6)
  return `${base}_${hash}`
}

// ========== 1. 元数据提取（ffprobe） ==========

/**
 * 用 ffprobe 获取媒体元数据。
 * @param {string} filePath
 * @param {string} ffprobePath
 * @returns {Promise<object|null>}
 */
export async function probeMedia(filePath, ffprobePath = 'ffprobe') {
  const ext = path.extname(filePath).toLowerCase()
  const type = SUPPORTED_VIDEO.has(ext) ? 'video' : 'image'

  // 回退：无论 ffprobe 是否成功，至少返回基础文件信息
  let fallbackMeta = null
  try {
    const stat = await fs.stat(filePath)
    fallbackMeta = {
      type,
      mime: type === 'video' ? `video/${ext.slice(1)}` : `image/${ext.slice(1)}`,
      width: null,
      height: null,
      durationMs: null,
      fps: null,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString(),
    }
  } catch {
    return null
  }

  try {
    const result = await run(ffprobePath, [
      '-v', 'error',
      '-show_entries', 'format=duration,bit_rate:stream=codec_type,width,height,r_frame_rate',
      '-of', 'json',
      filePath,
    ], { timeoutMs: 30000 })
    if (result.code !== 0 || !result.stdout.trim()) {
      // ffprobe 不可用或失败，回退到基础信息
      return fallbackMeta
    }
    const data = JSON.parse(result.stdout)
    const fmt = data.format ?? {}
    const streams = Array.isArray(data.streams) ? data.streams : []
    const videoStream = streams.find((s) => s.codec_type === 'video')

    let durationMs = null
    let fps = null
    let width = null
    let height = null

    if (videoStream) {
      width = Number(videoStream.width) || null
      height = Number(videoStream.height) || null
      if (videoStream.r_frame_rate) {
        const [num, den] = videoStream.r_frame_rate.split('/').map(Number)
        if (num && den) fps = Math.round((num / den) * 100) / 100
      }
    }

    const durSec = Number(fmt.duration)
    if (Number.isFinite(durSec)) durationMs = Math.round(durSec * 1000)

    return {
      ...fallbackMeta,
      width,
      height,
      durationMs,
      fps,
    }
  } catch {
    // ffprobe 异常，回退到基础信息
    return fallbackMeta
  }
}

/**
 * 为视频提取缩略图（第 1 秒或中间帧）。
 * @param {string} videoPath
 * @param {string} thumbPath
 * @param {string} ffmpegPath
 * @returns {Promise<boolean>}
 */
export async function extractThumbnail(videoPath, thumbPath, ffmpegPath = 'ffmpeg') {
  try {
    await fs.mkdir(path.dirname(thumbPath), { recursive: true })
    const result = await run(ffmpegPath, [
      '-y', '-ss', '00:00:01.000',
      '-i', videoPath,
      '-vf', 'scale=320:-1',
      '-frames:v', '1',
      '-q:v', '2',
      thumbPath,
    ], { timeoutMs: 60000 })
    return result.code === 0
  } catch {
    return false
  }
}

// ========== 2. 索引管理 ==========

/**
 * 读取素材索引；不存在则返回空索引结构。
 */
export async function readMediaIndex(dir) {
  const file = path.join(dir, INDEX_FILE)
  try {
    const text = await fs.readFile(file, 'utf8')
    const data = JSON.parse(text)
    if (data.version && Array.isArray(data.items)) return data
  } catch {}
  return { version: '1.0.0', scannedAt: null, items: [] }
}

export async function writeMediaIndex(dir, index) {
  const file = path.join(dir, INDEX_FILE)
  await fs.writeFile(file, JSON.stringify(index, null, 2) + '\n', 'utf8')
}

/**
 * 扫描 media-pool/ 目录，生成/更新索引。
 * @param {string} dir —— 集目录（media-pool 在其中）
 * @param {object} config —— { ffprobePath, ffmpegPath }
 * @returns {Promise<{ added: number, updated: number, removed: number, items: object[] }>}
 */
export async function scanMediaPool(dir, config = {}) {
  const poolDir = path.join(dir, 'media-pool')
  const thumbDir = path.join(poolDir, THUMB_DIR)
  await fs.mkdir(poolDir, { recursive: true })
  await fs.mkdir(thumbDir, { recursive: true })

  let index = await readMediaIndex(poolDir)
  const oldByPath = new Map(index.items.map((it) => [it.path, it]))
  const newByPath = new Map()

  // 遍历目录（仅一层，不递归）
  let entries = []
  try {
    entries = await fs.readdir(poolDir)
  } catch { /* empty */ }

  const ffprobe = config.ffprobePath ?? 'ffprobe'
  const ffmpeg = config.ffmpegPath ?? 'ffmpeg'

  let added = 0
  let updated = 0

  for (const entry of entries) {
    if (entry.startsWith('.')) continue
    const fullPath = path.join(poolDir, entry)
    const stat = await fs.stat(fullPath).catch(() => null)
    if (!stat || !stat.isFile()) continue
    if (!isSupportedMedia(entry)) continue

    const relPath = path.join('media-pool', entry).replace(/\\/g, '/')
    const id = mediaId(relPath)
    const old = oldByPath.get(relPath)

    // 若文件未修改且已有索引，复用
    if (old && old.modifiedAt === stat.mtime.toISOString() && old.sizeBytes === stat.size) {
      newByPath.set(relPath, old)
      continue
    }

    const meta = await probeMedia(fullPath, ffprobe)
    if (!meta) continue

    // 视频提取缩略图
    let thumbnail = null
    if (meta.type === 'video') {
      const thumbName = `${path.parse(entry).name}.jpg`
      const thumbPath = path.join(thumbDir, thumbName)
      const ok = await extractThumbnail(fullPath, thumbPath, ffmpeg)
      if (ok) thumbnail = path.join('media-pool', THUMB_DIR, thumbName).replace(/\\/g, '/')
    }

    const item = {
      id,
      path: relPath,
      ...meta,
      status: old?.status ?? 'unverified',
      tags: old?.tags ?? inferTagsFromFilename(entry),
      description: old?.description ?? inferDescriptionFromFilename(entry),
      thumbnail,
      addedAt: old?.addedAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    newByPath.set(relPath, item)
    if (old) updated++
    else added++
  }

  // 检测已删除
  let removed = 0
  for (const [relPath, oldItem] of oldByPath) {
    if (!newByPath.has(relPath)) {
      removed++
      // 清理缩略图
      if (oldItem.thumbnail) {
        try { await fs.unlink(path.join(dir, oldItem.thumbnail)) } catch { /* ignore */ }
      }
    }
  }

  index = {
    version: '1.0.0',
    scannedAt: new Date().toISOString(),
    items: [...newByPath.values()].sort((a, b) => a.path.localeCompare(b.path)),
  }
  await writeMediaIndex(poolDir, index)
  return { added, updated, removed, items: index.items }
}

/**
 * 从文件名推断初始标签。
 */
function inferTagsFromFilename(filename) {
  const base = path.basename(filename, path.extname(filename))
  const tags = []
  const keywordMap = {
    cover: '封面', transition: '转场', bg: '背景', background: '背景',
    data: '数据', chart: '图表', graph: '图表', stat: '数据',
    step: '步骤', process: '流程', timeline: '时间线',
    compare: '对比', versus: '对比', vs: '对比',
    quote: '金句', slogan: '口号', highlight: '强调',
    end: '结尾', outro: '结尾', close: '结尾',
    intro: '开场', opening: '开场', start: '开场',
    team: '团队', people: '人物', person: '人物',
    code: '代码', terminal: '终端', screen: '屏幕',
    demo: '演示', example: '示例', sample: '示例',
    error: '错误', warning: '警告', alert: '警告',
    success: '成功', check: '勾选', done: '完成',
    growth: '增长', up: '上升', trend: '趋势',
    down: '下降', drop: '下跌', fall: '下跌',
    map: '地图', location: '地点', place: '地点',
    network: '网络', connection: '连接', link: '连接',
    security: '安全', lock: '安全', shield: '安全',
    cloud: '云', server: '服务器', database: '数据库',
    ai: 'AI', robot: '机器人', bot: '机器人',
    phone: '手机', mobile: '移动端', app: 'APP',
    desktop: '桌面', computer: '电脑', laptop: '笔记本',
    meeting: '会议', conference: '会议', talk: '演讲',
    city: '城市', building: '建筑', office: '办公',
    nature: '自然', landscape: '风景', sky: '天空',
    blue: '蓝色', green: '绿色', red: '红色', dark: '暗色', light: '亮色',
  }
  const lower = base.toLowerCase()
  for (const [en, zh] of Object.entries(keywordMap)) {
    if (lower.includes(en)) tags.push(zh)
  }

  // 中文关键词匹配（keywordMap 的值也反向检查）
  for (const zh of Object.values(keywordMap)) {
    if (base.includes(zh)) tags.push(zh)
  }

  // 额外：从中文文件名中提取常见 2-4 字词作为标签
  const zhWords = [
    '封面', '背景', '转场', '开场', '结尾',
    '数据', '图表', '统计', '分析', '增长',
    '团队', '人物', '用户', '客户',
    '代码', '终端', '屏幕', '演示',
    '步骤', '流程', '过程', '方法',
    '对比', '差异', '优势', '选择',
    '错误', '风险', '警告', '问题',
    '成功', '完成', '达成', '结果',
    '科技', '互联网', '软件', '硬件',
    '安全', '隐私', '加密', '防护',
    '会议', '培训', '演讲', '讨论',
    '城市', '建筑', '风景', '自然',
    '蓝色', '红色', '绿色', '黄色', '黑色', '白色',
  ]
  for (const w of zhWords) {
    if (base.includes(w) && !tags.includes(w)) tags.push(w)
  }

  // 去重
  return [...new Set(tags)]
}

function inferDescriptionFromFilename(filename) {
  const base = path.basename(filename, path.extname(filename))
  // 替换下划线/连字符为空格
  return base.replace(/[_\-]+/g, ' ').trim()
}

// ========== 3. 语义匹配引擎 ==========

/**
 * 对文本提取关键词（中文 + 英文）。
 */
function extractKeywords(text) {
  const t = String(text)
  const words = new Set()

  // 常见语义词库（与 motion-atlas 互补，聚焦素材语义）
  const vocab = [
    // 场景
    '封面', '转场', '背景', '开场', '结尾', '过渡',
    '数据', '图表', '统计', '数字', '比例', '百分比', '排名', '增长', '下降', '趋势',
    '步骤', '流程', '过程', '顺序', '阶段', '环节', '节点',
    '对比', '比较', '差异', '优势', '劣势', 'A和B', 'versus', 'vs',
    '金句', '口号', '强调', '重点', '核心', '关键', '本质',
    '错误', '问题', '风险', '警告', '注意', '失败', '缺陷', '隐患',
    '成功', '完成', '达成', '通过', '合格', '确认', '勾选',
    '团队', '人物', '角色', '用户', '客户', '讲师', '专家',
    '代码', '终端', '屏幕', '界面', 'UI', '演示', '操作',
    '安全', '防护', '加密', '隐私', '合规', '认证',
    '云', '服务器', '数据库', '网络', '连接', '架构', '系统',
    'AI', '智能', '算法', '模型', '训练', '推理', '自动化',
    '手机', 'APP', '移动端', '桌面', '电脑', '网页',
    '会议', '演讲', '培训', '课堂', '讨论', '协作',
    '城市', '建筑', '办公室', '自然', '风景', '科技',
    // 颜色
    '蓝色', '红色', '绿色', '橙色', '紫色', '黑色', '白色', '深色', '浅色', '暗色', '亮色',
    // 情感
    '紧急', '轻松', '严肃', '活泼', '专业', '正式', '休闲',
  ]

  for (const w of vocab) {
    if (t.includes(w)) words.add(w)
  }

  // 额外提取 2-4 字中文词
  for (let i = 0; i < t.length - 1; i++) {
    for (let l = 2; l <= 4 && i + l <= t.length; l++) {
      const seg = t.slice(i, i + l)
      if (/^[\u4e00-\u9fa5]{2,4}$/.test(seg)) words.add(seg)
    }
  }

  return [...words]
}

/**
 * 计算素材与文本的匹配得分。
 */
function scoreMediaItem(text, item) {
  const keywords = extractKeywords(text)
  if (keywords.length === 0) return { score: 0, matched: [] }

  const searchable = [
    ...(item.tags ?? []),
    item.description ?? '',
    path.basename(item.path, path.extname(item.path)),
  ].join(' ')

  let score = 0
  const matched = []
  for (const kw of keywords) {
    const regex = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
    const count = (searchable.match(regex) ?? []).length
    if (count > 0) {
      score += count * (kw.length >= 3 ? 2 : 1)
      matched.push(kw)
    }
  }

  // 类型偏好加权
  // 若文本含"视频/动图/动画"，视频素材加权
  if (/视频|动图|动画|动态|播放/.test(text) && item.type === 'video') score *= 1.3
  // 若文本含"图片/静态/截图"，图片素材加权
  if (/图片|静态|截图|照片/.test(text) && item.type === 'image') score *= 1.3

  return { score: Math.round(score * 10) / 10, matched: [...new Set(matched)] }
}

/**
 * 为单段口播文案匹配最合适的素材。
 * @param {string} text
 * @param {object} mediaIndex
 * @param {object} [options] —— { type?: 'image'|'video', limit?: number }
 * @returns {{results: object[]}}
 */
export function matchMediaForSegment(text, mediaIndex, options = {}) {
  const { type, limit = 5 } = options
  const items = (mediaIndex.items ?? [])
    // not_needed / unsupported 不进候选；assignable = unverified + reuse_supplied
    .filter((it) => ASSIGNABLE_STATUSES.has(it.status ?? 'unverified'))

  const scored = items
    .filter((it) => !type || it.type === type)
    .map((it) => {
      const s = scoreMediaItem(text, it)
      return { ...it, matchScore: s.score, matchedKeywords: s.matched }
    })
    .filter((it) => it.matchScore > 0)
    .sort((a, b) => b.matchScore - a.matchScore)

  return { results: scored.slice(0, limit) }
}

/**
 * 批量为口播稿段落匹配素材。
 * @param {object[]} segments —— analyzeScript 输出 或 简单 { text } 数组
 * @param {object} mediaIndex
 * @returns {object[]}
 */
export function matchMediaForSegments(segments, mediaIndex) {
  return segments.map((seg, i) => {
    const text = seg.text ?? String(seg)
    const { results } = matchMediaForSegment(text, mediaIndex, { limit: 3 })
    return {
      index: i,
      text: text.slice(0, 60),
      bestMatch: results[0] ?? null,
      alternatives: results.slice(1),
    }
  })
}

// ========== 4. 自动分配素材到 film.json scenes ==========

/**
 * 根据语义匹配结果，为 scenes 自动填入 ref/bgRef。
 * @param {object[]} scenes
 * @param {object[]} matchResults —— matchMediaForSegments 输出
 * @param {object} [options] —— { preferField?: 'bgRef'|'ref', coverOnly?: boolean }
 * @returns {object[]}
 */
export function autoAssignMediaToScenes(scenes, matchResults, options = {}) {
  const { preferField = 'bgRef' } = options
  const assigned = new Set()

  return scenes.map((scene, i) => {
    const match = matchResults[i]
    if (!match?.bestMatch) return scene

    const media = match.bestMatch
    // 避免同一素材重复使用（可选，后续可改）
    const field = scene.kind === 'cover' ? 'ref' : preferField

    const out = { ...scene }
    if (field === 'ref' && !out.ref) out.ref = media.path
    else if (!out.bgRef && !out.ref) out.bgRef = media.path

    // 附加语义信息（status 一并透传，草稿审核时可见「未确认」）
    out.mediaMatch = {
      id: media.id,
      score: media.matchScore,
      keywords: media.matchedKeywords,
      status: media.status ?? 'unverified',
    }

    assigned.add(media.path)
    return out
  })
}

// ========== 5. 标签管理 ==========

/**
 * 给素材打标签/写描述/确认状态。
 * 打标或写描述属于人工处置动作：status 未显式给出时从 unverified 升为 reuse_supplied
 * （「不确认不当已绑定」的确认入口）。
 * @param {string} poolDir
 * @param {string} id
 * @param {object} patch —— { tags?: string[], description?: string, status?: MEDIA_STATUSES }
 * @returns {Promise<object>}
 */
export async function tagMedia(poolDir, id, patch) {
  const index = await readMediaIndex(poolDir)
  const item = index.items.find((it) => it.id === id)
  if (!item) throw new Error(`素材 "${id}" 不存在`)

  if (Array.isArray(patch.tags)) item.tags = [...new Set(patch.tags)]
  if (typeof patch.description === 'string') item.description = patch.description
  if (typeof patch.status === 'string') {
    if (!MEDIA_STATUSES.includes(patch.status)) throw new Error(`非法 status: ${patch.status}（可选 ${MEDIA_STATUSES.join(' / ')}）`)
    item.status = patch.status
  } else if ((Array.isArray(patch.tags) || typeof patch.description === 'string') && item.status === 'unverified') {
    item.status = 'reuse_supplied'
  }
  item.updatedAt = new Date().toISOString()

  await writeMediaIndex(poolDir, index)
  return item
}

/**
 * 找出 film.json 引用了但状态为 unverified 的素材（非阻断提醒用）。
 * @param {object} film —— normalize 后的 film
 * @param {object} mediaIndex —— readMediaIndex 输出
 * @returns {Array<{sceneId: string, field: string, path: string}>}
 */
export function unverifiedMediaRefs(film, mediaIndex) {
  const byPath = new Map((mediaIndex.items ?? []).map((it) => [it.path, it]))
  const hits = []
  for (const scene of film?.scenes ?? []) {
    for (const field of ['ref', 'bgRef', 'leftRef', 'rightRef']) {
      const p = scene?.[field]
      if (typeof p !== 'string' || p === '') continue
      const item = byPath.get(p)
      if (item && item.status === 'unverified') hits.push({ sceneId: scene.id, field, path: p })
    }
  }
  return hits
}

// ========== 6. 查询接口 ==========

/**
 * 列出一级素材（支持过滤）。
 */
export function listMedia(mediaIndex, filter = {}) {
  let items = mediaIndex.items ?? []
  if (filter.type) items = items.filter((it) => it.type === filter.type)
  if (filter.tag) items = items.filter((it) => it.tags?.includes(filter.tag))
  if (filter.status) items = items.filter((it) => (it.status ?? 'unverified') === filter.status)
  if (filter.keyword) {
    const kw = filter.keyword.toLowerCase()
    items = items.filter((it) =>
      (it.description ?? '').toLowerCase().includes(kw) ||
      (it.path ?? '').toLowerCase().includes(kw) ||
      it.tags?.some((t) => t.toLowerCase().includes(kw)),
    )
  }
  return items.map((it) => ({
    id: it.id,
    path: it.path,
    type: it.type,
    status: it.status ?? 'unverified',
    width: it.width,
    height: it.height,
    durationMs: it.durationMs,
    tags: it.tags,
    description: it.description,
    thumbnail: it.thumbnail,
  }))
}
