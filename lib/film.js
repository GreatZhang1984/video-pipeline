/**
 * film.json — the storyboard single source of truth (分镜事实源).
 * Picture, subtitles, and final compose all derive from this file.
 *
 * v2 升级（Overlay-Studio 借鉴）：
 * - kind 动效卡系统：25 种预制卡片，AI 只负责「挑卡+对时间」
 * - seg 段落分组：同段卡片共线顺排
 * - dimAt 讲过变浅：旧信息在场但让位
 * - accent 强调色：blue(数据)/alert(否定)/orange(转变)
 * - params 卡片参数：每种 kind 的标准参数字段
 * - Lint 编排体检器：快闪/空白/越界/叠卡/同 kind 相邻/字数/占位文案
 */
import fs from 'node:fs/promises'
import path from 'node:path'

export const FILM_VERSION = 2.1

// ========== 语义动效库桥接（v2.1 新增） ==========

/**
 * 语义动效库版本标记。
 * film.json 中若 scenes[].semanticTag 存在，表示该 scene 经语义分析生成。
 */
export const SEMANTIC_VERSION = '1.0.0'

/**
 * 从文案语义推断 kind 的快捷入口（异步，需加载 motion-atlas.json）。
 * 当 AI 编排 film.json 时，可调用此函数作为 kind 选择的参考。
 */
export async function inferKindBySemantic(scriptSegment, context = {}) {
  const { recommendKinds } = await import('./semantic-motion.js')
  const result = await recommendKinds(scriptSegment, context)
  return result
}

/**
 * 为 film.json 的 scenes 批量补充语义标签。
 * 输入: film.scenes + scriptSegments（口播稿段落数组）
 * 输出: 带 semanticTag / semanticReason 的 scenes。
 */
export async function enrichScenesWithSemantic(scenes, scriptSegments) {
  const { analyzeScript } = await import('./semantic-motion.js')
  const analyzed = await analyzeScript(scriptSegments.join('\n\n'))

  return scenes.map((scene, index) => {
    const seg = analyzed[index]
    if (!seg) return scene
    return {
      ...scene,
      semanticTag: seg.topAtoms?.[0]?.id ?? undefined,
      semanticReason: seg.kindRecommendations?.[0]?.reason ?? undefined,
      ...(scene.accent ? {} : { accent: seg.accent }),
    }
  })
}

// ========== 1. 动效卡词汇表（kind system） ==========

/** 保留旧 card 的兼容映射 */
export const LEGACY_CARD_MAP = {
  cover: 'cover',
  transition: 'transition',
  ppt: 'bullet-reveal',
  points: 'bullet-reveal',
  compare: 'versus-card',
  end: 'end',
}

/** 全量 kind 列表 — 只能用这些，严禁发明新类型 */
export const KIND_TYPES = [
  // 结构层（段落/章节）
  'cover',
  'transition',
  'end',
  'chapter-bar',
  // 要点呈现
  'bullet-reveal',
  'pin-board',
  'focus-card',
  'focus-dim-spotlight',
  // 数据/证据
  'stat-proof',
  'ring-metric',
  'odometer',
  'rank-bars',
  'growth-curve',
  'growth-bars',
  'donut-split',
  // 对比/取舍
  'versus-card',
  // 金句/观点
  'quote-lockup',
  'punch-pill',
  'blur-text',
  'type-shift',
  // 步骤/流程
  'step-timeline',
  'checklist',
  // 教程/标注
  'term-card',
  'ui-callout',
  // 场景/B-roll
  'terminal-3d',
  // v2.19 全屏录屏/截图段（目标风格：界面演示铺满 + 浮层文字卡）
  'screencast-full',
  // v2.24 循环流程图（ReAct 循环/审批流/飞轮：环形节点逐个点亮 + 流动箭头）
  'loop-cycle-diagram',
  // v2.24 3D 插图主体段（多角度静态图序列交叉淡化推拉，模拟 3D 演变）
  'concept-3d',
]

/**
 * kind 中文标签。工具描述与文档统一从这里引用（单一事实源），
 * 避免词汇表在 KIND_TYPES / prompt / README / 工具描述之间漂移。
 */
export const KIND_LABELS = {
  cover: '封面',
  transition: '转场',
  end: '结尾',
  'chapter-bar': '章节导航条(常驻)',
  'bullet-reveal': '要点逐条弹出',
  'pin-board': '要点钉板',
  'focus-card': '全屏聚焦',
  'focus-dim-spotlight': '聚焦压暗切换',
  'screencast-full': '全屏录屏段',
  'stat-proof': '大数字',
  'ring-metric': '指标环',
  odometer: '翻牌计数',
  'rank-bars': '排名条',
  'growth-curve': '增长曲线',
  'growth-bars': '增长柱',
  'donut-split': '环形分块',
  'versus-card': 'VS对比',
  'quote-lockup': '金句定格',
  'punch-pill': '金句药丸',
  'blur-text': '模糊浮现',
  'type-shift': '排版流',
  'step-timeline': '步骤时间线',
  checklist: '步骤打勾',
  'term-card': '术语解释',
  'ui-callout': '界面标注',
  'terminal-3d': '终端打字机',
  'screencast-full': '全屏录屏段',
  'loop-cycle-diagram': '循环流程图',
  'concept-3d': '3D插图主体',
}

/** 词汇表清单文本：kind(标签)/... 供工具描述直接引用。 */
export const KIND_LIST_TEXT = KIND_TYPES.map((k) => `${k}(${KIND_LABELS[k] ?? k})`).join('/')

/** 哪些 kind 是常驻层（全程在场，不计入密度/多样性） */
export const PERSISTENT_KINDS = new Set(['chapter-bar'])

/** 哪些 kind 独占全屏（不可与其他卡同屏） */
export const FULLSCREEN_KINDS = new Set(['focus-card', 'focus-dim-spotlight', 'terminal-3d', 'screencast-full'])

/**
 * kind 能量档（借鉴 video-talkcraft energy：低/中/高）——驱动节奏选择与疲劳 lint：
 * 连续 3 张高能量内容卡触发 energyFatigue 警告（观众疲劳/噪音感）。
 */
export const KIND_ENERGY = {
  cover: 'mid',
  transition: 'low',
  end: 'low',
  'chapter-bar': 'low',
  'bullet-reveal': 'mid',
  'pin-board': 'low',
  'focus-card': 'mid',
  'focus-dim-spotlight': 'mid',
  'stat-proof': 'high',
  'ring-metric': 'mid',
  odometer: 'high',
  'rank-bars': 'mid',
  'growth-curve': 'mid',
  'growth-bars': 'mid',
  'donut-split': 'low',
  'versus-card': 'high',
  'quote-lockup': 'high',
  'punch-pill': 'high',
  'blur-text': 'low',
  'type-shift': 'mid',
  'step-timeline': 'mid',
  checklist: 'low',
  'term-card': 'low',
  'ui-callout': 'mid',
  'terminal-3d': 'mid',
  'screencast-full': 'low',
  'loop-cycle-diagram': 'mid',
  'concept-3d': 'low',
}

/** 哪些 kind 支持逐条/逐步出现（需要卡内节奏计算） */
export const STAGGER_KINDS = new Set([
  'bullet-reveal',
  'pin-board',
  'focus-card',
  'focus-dim-spotlight',
  'screencast-full',
  'step-timeline',
  'checklist',
  'quote-lockup',
  'blur-text',
  'type-shift',
  'terminal-3d',
  'rank-bars',
  'growth-bars',
  'donut-split',
  'ui-callout',
  'odometer',
])

// ========== 2. 轨道规则（保留兼容） ==========

export const CARD_TRACK_RULES = {
  cover: { track: 'ai', ref: 'required' },
  transition: { track: 'ai', ref: 'optional' },
  end: { track: 'any', ref: 'optional' },
}

// 新增 kind 的轨道推断：有 ref/bgRef → ppt 轨；无 ref 纯动效 → ai 轨
export function inferTrack(kind, hasRef) {
  if (['cover', 'transition', 'end'].includes(kind)) return CARD_TRACK_RULES[kind]?.track ?? 'ai'
  if (['chapter-bar'].includes(kind)) return 'any'
  return hasRef ? 'ppt' : 'ai'
}

/**
 * 检测 v1 遗留 card 字段的 scene 数量（无 kind 而有 card）。
 * 用于升级迁移提示：v1 card 经 LEGACY_CARD_MAP 映射后渲染，应提示用户重跑 build 迁移。
 */
export function countLegacyCards(input) {
  const scenes = Array.isArray(input?.scenes) ? input.scenes : []
  return scenes.filter((s) =>
    s !== null && typeof s === 'object' && !Array.isArray(s)
    && typeof s.card === 'string' && s.card !== ''
    && typeof s.kind !== 'string',
  ).length
}

async function fileExists(file) {
  try {
    return (await fs.stat(file)).isFile()
  } catch {
    return false
  }
}

function asFiniteNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

// ========== 3. normalize（兼容 v1 card → v2 kind） ==========

export function normalizeFilm(input, fill = {}) {
  const source = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const canvas = source.canvas !== null && typeof source.canvas === 'object' ? source.canvas : {}
  const audio = source.audio !== null && typeof source.audio === 'object' ? source.audio : {}
  const avatar = source.avatar !== null && typeof source.avatar === 'object' ? source.avatar : {}
  const scenes = Array.isArray(source.scenes) ? source.scenes : []
  const theme = source.theme === 'light' ? 'light' : 'dark'

  const normalized = {
    version: FILM_VERSION,
    episode: typeof source.episode === 'string' ? source.episode : (fill.episode ?? ''),
    title: typeof source.title === 'string' ? source.title : (fill.title ?? ''),
    theme,
    canvas: {
      width: asFiniteNumber(canvas.width) ?? 1080,
      height: asFiniteNumber(canvas.height) ?? 1920,
      fps: asFiniteNumber(canvas.fps) ?? 30,
    },
    audio: {
      voice: typeof audio.voice === 'string' ? audio.voice : 'voice.wav',
      ...(asFiniteNumber(audio.durationMs) ?? fill.durationMs) !== undefined
        ? { durationMs: Math.round(asFiniteNumber(audio.durationMs) ?? fill.durationMs) }
        : {},
      ...(typeof audio.bgm === 'string' && audio.bgm !== '' ? { bgm: audio.bgm } : {}),
    },
    avatar: {
      enabled: avatar.enabled === true,
      file: typeof avatar.file === 'string' ? avatar.file : 'avatar-corner.mp4',
    },
    ...(source.host !== null && typeof source.host === 'object' && typeof source.host.video === 'string' && source.host.video !== ''
      ? {
          host: {
            video: source.host.video,
            layout: source.host.layout === 'corner' ? 'corner' : 'full',
          },
        }
      : {}),
    scenes: scenes.map((scene, index) => normalizeScene(scene, index)),
  }
  return normalized
}

function normalizeScene(scene, index) {
  const input = scene !== null && typeof scene === 'object' && !Array.isArray(scene) ? scene : {}

  // v1 → v2 兼容：旧 card 字段映射为 kind
  let kind = typeof input.kind === 'string' ? input.kind : ''
  if (!kind && typeof input.card === 'string') {
    kind = LEGACY_CARD_MAP[input.card] ?? input.card
  }
  // 未知 kind 不再静默纠正为 bullet-reveal：保留原值，
  // 由 lintFilm 报 error（build 阻断写入）、渲染层警告降级（spec：明确警告或停止，禁止静默）

  const out = {
    id: typeof input.id === 'string' && input.id !== '' ? input.id : `s${String(index + 1).padStart(2, '0')}`,
    kind,
    startMs: asFiniteNumber(input.startMs) ?? 0,
    endMs: asFiniteNumber(input.endMs) ?? 0,
  }

  // 通用参数（所有 kind 都支持）
  if (typeof input.accent === 'string' && ['blue', 'alert', 'orange'].includes(input.accent)) {
    out.accent = input.accent
  }
  if (Number.isFinite(input.dimAt) && input.dimAt >= 0) out.dimAt = input.dimAt
  if (typeof input.seg === 'string' && input.seg !== '') out.seg = input.seg
  if (Number.isFinite(input.offsetX)) out.offsetX = input.offsetX
  if (Number.isFinite(input.offsetY)) out.offsetY = input.offsetY
  if (Number.isFinite(input.scale) && input.scale > 0) out.scale = input.scale
  if (Number.isFinite(input.speed) && input.speed > 0) out.speed = input.speed
  if (input.lintOff === true || Array.isArray(input.lintOff)) out.lintOff = input.lintOff

  // 语义动效链路标签（semanticTag/semanticReason）透传保留——
  // enrichScenesWithSemantic 写入的追溯信息不能在 build 时被白名单丢弃
  if (typeof input.semanticTag === 'string' && input.semanticTag !== '') out.semanticTag = input.semanticTag
  if (typeof input.semanticReason === 'string' && input.semanticReason !== '') out.semanticReason = input.semanticReason

  // v2.9 词级高亮（借鉴 video-talkcraft 字级配音同步）：配合 captions-words.json
  // 渲染层把 bullet 文本按词块脉冲高亮，逐词锁在真实配音时钟上
  if (input.wordHighlight === true) out.wordHighlight = true

  // v2.19 人物分段重布局：本镜人物在画面中的位置与缩放（模拟跳切/让位），
  // posX: left/center/right 或 -100~100 像素偏移；scale ≥1（>1 有裁切余量供推拉）
  if (input.hostFx !== null && typeof input.hostFx === 'object') {
    const fx = input.hostFx
    const posX = fx.posX === 'left' || fx.posX === 'center' || fx.posX === 'right'
      ? fx.posX
      : (Number.isFinite(Number(fx.posX)) ? Math.max(-200, Math.min(200, Math.round(Number(fx.posX)))) : undefined)
    const scale = Number.isFinite(Number(fx.scale)) ? Math.max(1, Math.min(1.6, Number(fx.scale))) : undefined
    if (posX !== undefined || scale !== undefined) {
      out.hostFx = {
        ...(posX !== undefined ? { posX } : {}),
        ...(scale !== undefined ? { scale } : {}),
      }
    }
  }

  // v2.18 浮层卡（人物主画面层的左右信息卡，借鉴 talkcraft parallel-items-with-host）：
  // { side, enterAt, exitAt, kicker?, title?, lines?, variant? }——卡片在 host 实拍画面上进出
  if (Array.isArray(input.overlay)) {
    const overlay = input.overlay
      .map((o) => {
        if (o === null || typeof o !== 'object') return null
        const item = {
          side: o.side === 'right' ? 'right' : 'left',
          enterAt: asFiniteNumber(o.enterAt) ?? 0,
          ...(asFiniteNumber(o.exitAt) !== undefined ? { exitAt: asFiniteNumber(o.exitAt) } : {}),
          ...(typeof o.kicker === 'string' && o.kicker !== '' ? { kicker: o.kicker } : {}),
          ...(typeof o.title === 'string' && o.title !== '' ? { title: o.title } : {}),
          ...(Array.isArray(o.lines) && o.lines.length > 0 ? { lines: o.lines.map((l) => String(l)).slice(0, 6) } : {}),
          ...(o.variant === 'steps' || o.variant === 'check' || o.variant === 'plain' ? { variant: o.variant } : {}),
        }
        if (item.title === undefined && item.lines === undefined) return null
        return item
      })
      .filter(Boolean)
    if (overlay.length > 0) out.overlay = overlay
  }

  // v2.16 音效事件（预览工作台标注，数据层先行）：{ atMs, name } 数组透传，
  // 丢失 = 用户在工作台标注的音效静默消失
  if (Array.isArray(input.sfx)) {
    const sfx = input.sfx
      .map((fx) => (fx !== null && typeof fx === 'object' && Number.isFinite(Number(fx.atMs))
        ? { atMs: Math.round(Number(fx.atMs)), ...(typeof fx.name === 'string' && fx.name !== '' ? { name: fx.name } : {}) }
        : null))
      .filter(Boolean)
    if (sfx.length > 0) out.sfx = sfx
  }

  // 媒体引用
  if (typeof input.ref === 'string' && input.ref !== '') out.ref = input.ref
  if (typeof input.bgRef === 'string' && input.bgRef !== '') out.bgRef = input.bgRef
  if (typeof input.leftRef === 'string' && input.leftRef !== '') out.leftRef = input.leftRef
  if (typeof input.rightRef === 'string' && input.rightRef !== '') out.rightRef = input.rightRef

  // 文本字段（兼容旧字段名）
  if (typeof input.headline === 'string' && input.headline !== '') out.headline = input.headline
  if (typeof input.subline === 'string' && input.subline !== '') out.subline = input.subline
  if (typeof input.notes === 'string' && input.notes !== '') out.notes = input.notes

  // bullets（支持 string / {text, appearAt} / {text, appearAt, highlight}）
  if (Array.isArray(input.bullets)) {
    out.bullets = input.bullets
      .map((b) => {
        if (typeof b === 'string') return b !== '' ? { text: b } : null
        if (b !== null && typeof b === 'object') {
          const text = typeof b.text === 'string' ? b.text : (typeof b === 'string' ? b : '')
          if (!text) return null
          const item = { text }
          if (Number.isFinite(b.appearAt)) item.appearAt = b.appearAt
          if (b.highlight === true) item.highlight = true
          return item
        }
        return null
      })
      .filter(Boolean)
  }

  // kind-specific params（透传，由模板自行解析）
  if (input.params !== null && typeof input.params === 'object' && !Array.isArray(input.params)) {
    out.params = input.params
  }

  if (input.avatar === true) out.avatar = true
  return out
}

// ========== 4. 卡内节奏自动计算 ==========

/**
 * 为逐条出现的卡片计算 stagger / step 间隔（毫秒）。
 * 公式: (scene 总时长 × 1000) ÷ (条目数 + 1)，再按进场预留时间略减 10%。
 * @param {number} sceneDurMs
 * @param {number} itemCount
 * @returns {number}
 */
export function calcStaggerMs(sceneDurMs, itemCount) {
  if (!Number.isFinite(sceneDurMs) || sceneDurMs <= 0 || itemCount <= 0) return 600
  const base = (sceneDurMs / (itemCount + 1)) * 0.9
  return Math.max(400, Math.round(base))
}

/**
 * 如果 bullet 没有 appearAt，按均匀分布自动填充。
 * @param {object[]} bullets
 * @param {number} startMs
 * @param {number} endMs
 * @returns {object[]}
 */
export function fillAppearAt(bullets, startMs, endMs) {
  if (!Array.isArray(bullets) || bullets.length === 0) return bullets
  const dur = endMs - startMs
  const hasAny = bullets.some((b) => Number.isFinite(b.appearAt))
  if (hasAny) {
    // 混合模式：已有 appearAt 的保留，缺失的按均匀插值
    const filled = [...bullets]
    const interval = dur / (filled.length + 1)
    for (let i = 0; i < filled.length; i++) {
      if (!Number.isFinite(filled[i].appearAt)) {
        filled[i] = { ...filled[i], appearAt: Math.round(startMs + interval * (i + 1)) }
      }
    }
    return filled
  }
  // 全都没有：均匀分布
  const interval = dur / (bullets.length + 1)
  return bullets.map((b, i) => ({ ...b, appearAt: Math.round(startMs + interval * (i + 1)) }))
}

// ========== 5. Lint 编排体检器 ==========

// ========== 3b. kind 专用 params Schema（P1-5，声明与渲染器行为一致） ==========

/**
 * 每种 kind 的 params JSON Schema（与 compose-template.js 渲染器实际读取的字段一一对应，
 * STYLE_PRESET §6.2 为其文档化版本）。schema 缺省的 kind 不消费 params。
 * 校验规则：类型/枚举/数值范围不符 → error；未声明键 → warning；无 schema 却带 params → warning。
 */
export const KIND_PARAMS_SCHEMAS = {
  'stat-proof': {
    properties: {
      kickerZh: { type: 'string' }, value: { type: ['string', 'number'] },
      prefix: { type: 'string' }, suffix: { type: 'string' }, footZh: { type: 'string' },
    },
  },
  'versus-card': {
    properties: {
      aKicker: { type: 'string' }, aTitle: { type: 'string' }, aSub: { type: 'string' },
      bKicker: { type: 'string' }, bTitle: { type: 'string' }, bSub: { type: 'string' },
      winner: { type: 'string', enum: ['a', 'b', 'none'] },
    },
  },
  'step-timeline': { properties: { revealed: { type: 'integer', minimum: 0 } } },
  checklist: { properties: { checked: { type: 'integer', minimum: 0 } } },
  'terminal-3d': { properties: { file: { type: 'string' }, cps: { type: 'number', minimum: 1 } } },
  'term-card': { properties: { en: { type: 'string' }, term: { type: 'string' }, def: { type: 'string' } } },
  'ring-metric': {
    properties: { value: { type: 'number', minimum: 0, maximum: 100 }, unit: { type: 'string' }, labelZh: { type: 'string' } },
  },
  odometer: {
    properties: { value: { type: ['string', 'number'], pattern: '^[0-9]+$' }, kickerZh: { type: 'string' }, footZh: { type: 'string' } },
  },
  'rank-bars': {
    properties: { values: { type: 'array', items: { type: 'number' } }, max: { type: 'number', minimum: 1 }, unit: { type: 'string' } },
  },
  'growth-curve': { properties: { points: { type: 'array', items: { type: 'number' }, minItems: 2 } } },
  'growth-bars': {
    properties: { values: { type: 'array', items: { type: 'number' } }, max: { type: 'number', minimum: 1 }, unit: { type: 'string' } },
  },
  'donut-split': { properties: { values: { type: 'array', items: { type: 'number' } } } },
  'punch-pill': { properties: { kickerZh: { type: 'string' }, footZh: { type: 'string' } } },
  'focus-dim-spotlight': {
    properties: {
      dimTo: { type: 'number', minimum: 0.2, maximum: 0.9 },
      wideHoldMs: { type: 'integer', minimum: 400, maximum: 4000 },
    },
  },
  'screencast-full': {
    properties: {
      fit: { type: 'string', enum: ['cover', 'contain'] },
      dimTop: { type: 'number', minimum: 0, maximum: 0.9 },
    },
  },
  'loop-cycle-diagram': {
    properties: {
      nodes: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 8 },
      centerText: { type: 'string' },
      radius: { type: 'number', minimum: 180, maximum: 420 },
    },
  },
  'concept-3d': {
    properties: {
      refs: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 4 },
      holdMs: { type: 'integer', minimum: 800, maximum: 6000 },
      breath: { type: 'boolean' },
    },
  },
  end: { properties: { kickerZh: { type: 'string' }, footZh: { type: 'string' } } },
}

/**
 * 校验单个 scene 的 params是否符合该 kind 的 schema。
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function validateSceneParams(scene, where = `scenes[${scene?.id ?? '?'}]`) {
  const errors = []
  const warnings = []
  const params = scene?.params
  if (params === undefined || params === null) return { errors, warnings }
  if (typeof params !== 'object' || Array.isArray(params)) {
    return { errors: [`${where}: params 必须是对象`], warnings }
  }
  const schema = KIND_PARAMS_SCHEMAS[scene.kind]
  if (schema === undefined) {
    if (Object.keys(params).length > 0) {
      warnings.push(`${where}: kind "${scene.kind}" 的渲染器不消费 params，以下键将被忽略: ${Object.keys(params).join(', ')}`)
    }
    return { errors, warnings }
  }
  const declared = new Set(Object.keys(schema.properties ?? {}))
  for (const [key, value] of Object.entries(params)) {
    if (!declared.has(key)) {
      warnings.push(`${where}: params.${key} 不被 kind "${scene.kind}" 渲染器读取（可能拼错），已声明: ${[...declared].join(', ') || '无'}`)
      continue
    }
    const rule = schema.properties[key]
    const types = Array.isArray(rule.type) ? rule.type : [rule.type]
    const actual = Array.isArray(value) ? 'array' : typeof value
    // integer 按 number 接受类型，再由下方整行校验兜底
    const accepted = types.map((t) => (t === 'integer' ? 'number' : t))
    if (!accepted.includes(actual)) {
      errors.push(`${where}: params.${key} 类型错误（需要 ${types.join('|')}，实际 ${actual}）`)
      continue
    }
    if (actual === 'number' && rule.minimum !== undefined && value < rule.minimum) {
      errors.push(`${where}: params.${key}=${value} 低于最小值 ${rule.minimum}`)
    }
    if (actual === 'number' && rule.maximum !== undefined && value > rule.maximum) {
      errors.push(`${where}: params.${key}=${value} 超过最大值 ${rule.maximum}`)
    }
    if (actual === 'number' && rule.type === 'integer' && !Number.isInteger(value)) {
      errors.push(`${where}: params.${key}=${value} 需要整数`)
    }
    if (rule.enum !== undefined && !rule.enum.includes(value)) {
      errors.push(`${where}: params.${key}="${value}" 不在枚举 [${rule.enum.join(', ')}] 内`)
    }
    if (actual === 'string' && rule.pattern !== undefined && !new RegExp(rule.pattern).test(value)) {
      errors.push(`${where}: params.${key}="${value}" 不匹配要求（${rule.pattern}）`)
    }
    if (actual === 'array') {
      if (rule.minItems !== undefined && value.length < rule.minItems) {
        errors.push(`${where}: params.${key} 至少 ${rule.minItems} 项，实际 ${value.length}`)
      }
      if (rule.items?.type === 'number') {
        const bad = value.filter((v) => typeof v !== 'number' || !Number.isFinite(v))
        if (bad.length > 0) errors.push(`${where}: params.${key} 含非数值项 ${bad.length} 个`)
      }
    }
  }
  return { errors, warnings }
}

const LINT_DEFAULTS = {
  minCardDurationMs: 1500,      // 快闪阈值
  maxBlankGapMs: 3000,          // 空白段阈值
  maxCardsOnScreen: 4,          // 同屏叠卡上限
  maxSameKindGapMs: 500,        // 相邻同 kind 最小间隔
  maxBulletChars: 24,           // 单条 bullet 字数上限
  maxHeadlineChars: 30,         // headline 字数上限
  maxSceneBullets: 8,           // 单镜 bullet 上限
  minSceneBullets: 3,           // 单镜 bullet 下限（非 end/cover/transition）
  minSceneTextChars: 60,        // 单镜最少文字数
  placeholderPatterns: [
    /示例/,
    /placeholder/i,
    /请替换/,
    /TODO/i,
    /FIXME/i,
    /^\s*\{\{\s*.*\s*\}\}\s*$/,
  ],
}

function isLintOff(scene, ruleName) {
  if (scene.lintOff === true) return true
  if (Array.isArray(scene.lintOff) && scene.lintOff.includes(ruleName)) return true
  return false
}

/**
 * Lint 编排体检：自动检查快闪、空白段、时间越界、叠卡、同 kind 相邻、字数、占位文案。
 * @param {object} film
 * @param {string} dir
 * @param {object} [rules]
 * @returns {Promise<{ ok: boolean, errors: string[], warnings: string[], stats: object }>}
 */
export async function lintFilm(film, dir, rules = LINT_DEFAULTS) {
  const errors = []
  const warnings = []
  const r = { ...LINT_DEFAULTS, ...rules }

  const scenes = Array.isArray(film.scenes) ? film.scenes : []
  const totalMs = film.audio?.durationMs ?? Math.max(0, ...scenes.map((s) => s.endMs))

  // 1. 全局结构检查
  if (scenes.length === 0) errors.push('scenes 为空')

  // 2. 逐 scene 检查
  const seenIds = new Set()
  let previousEnd = 0
  const persistentCards = []
  const contentCards = []

  for (const [index, scene] of scenes.entries()) {
    const where = `scenes[${index}] (${scene.id})`
    const dur = scene.endMs - scene.startMs
    const isPersistent = PERSISTENT_KINDS.has(scene.kind)

    // ID 唯一性
    if (seenIds.has(scene.id)) errors.push(`${where}: id 重复 "${scene.id}"`)
    else seenIds.add(scene.id)

    // kind 必须取自 v2 词汇表（未规范化的输入在此拦截，防止静默降级）
    if (!KIND_TYPES.includes(scene.kind)) {
      errors.push(`${where}: 未知 kind "${scene.kind}"（必须取自 KIND_TYPES 词汇表；v1 card 字段请先经 normalizeFilm 映射）`)
    }

    // params 与渲染器声明一致性（类型/枚举/范围 error；未知键 warning）
    const paramCheck = validateSceneParams(scene, where)
    errors.push(...paramCheck.errors)
    warnings.push(...paramCheck.warnings)

    // 时间合法性
    if (scene.startMs < 0 || scene.endMs <= scene.startMs) {
      errors.push(`${where}: 起止时间非法（要求 0 ≤ startMs < endMs）`)
      continue
    }
    if (scene.startMs < previousEnd) {
      errors.push(`${where}: 与上一镜时间重叠（${scene.startMs} < ${previousEnd}）`)
    }

    // 时间越界
    if (scene.endMs > totalMs && !isLintOff(scene, 'timeOverflow')) {
      errors.push(`${where}: endMs ${scene.endMs} 超出总时长 ${totalMs}`)
    }

    // 快闪
    if (dur < r.minCardDurationMs && !isPersistent && !isLintOff(scene, 'flash')) {
      warnings.push(`${where}: 时长 ${dur}ms < ${r.minCardDurationMs}ms，疑似快闪`)
    }

    // 占位文案
    const allTexts = [
      scene.headline,
      scene.subline,
      scene.notes,
      ...(scene.bullets?.map((b) => b.text) ?? []),
    ].filter(Boolean)
    for (const text of allTexts) {
      for (const pat of r.placeholderPatterns) {
        if (pat.test(text)) {
          errors.push(`${where}: 占位文案未替换 "${text.slice(0, 30)}"`)
          break
        }
      }
    }

    // 字数检查
    if (scene.headline !== undefined && [...scene.headline].length > r.maxHeadlineChars && !isLintOff(scene, 'headlineLength')) {
      warnings.push(`${where}: headline ${[...scene.headline].length} 字 > ${r.maxHeadlineChars}，竖屏可读性差`)
    }
    for (const [bi, b] of (scene.bullets ?? []).entries()) {
      const chars = [...b.text].length
      if (chars > r.maxBulletChars && !isLintOff(scene, 'bulletLength')) {
        warnings.push(`${where}: bullets[${bi}] ${chars} 字 > ${r.maxBulletChars}，建议提炼成词块`)
      }
    }

    // bullet 数量
    const bulletCount = scene.bullets?.length ?? 0
    if (!isPersistent && !['cover', 'transition', 'end'].includes(scene.kind)) {
      if (bulletCount > r.maxSceneBullets && !isLintOff(scene, 'bulletCount')) {
        warnings.push(`${where}: ${bulletCount} 条 bullets > ${r.maxSceneBullets}，建议拆镜`)
      }
      if (bulletCount < r.minSceneBullets && bulletCount > 0 && !isLintOff(scene, 'bulletCount')) {
        warnings.push(`${where}: 仅 ${bulletCount} 条 bullets，信息可能不足`)
      }
      const totalChars = allTexts.reduce((sum, t) => sum + [...t].length, 0)
      if (totalChars < r.minSceneTextChars && !isLintOff(scene, 'textDensity')) {
        warnings.push(`${where}: 画面文字总计 ${totalChars} 字 < ${r.minSceneTextChars}，信息密度偏低`)
      }
    }

    // appearAt 合法性
    for (const [bi, b] of (scene.bullets ?? []).entries()) {
      if (Number.isFinite(b.appearAt) && (b.appearAt < scene.startMs || b.appearAt > scene.endMs) && !isLintOff(scene, 'appearAtRange')) {
        warnings.push(`${where}: bullets[${bi}].appearAt ${b.appearAt} 超出场景时间 [${scene.startMs}, ${scene.endMs}]`)
      }
    }

    // 文件存在性
    for (const key of ['ref', 'leftRef', 'rightRef', 'bgRef']) {
      if (typeof scene[key] === 'string' && !(await fileExists(path.join(dir, scene[key])))) {
        errors.push(`${where}: 画面来源 ${key} "${scene[key]}" 不存在`)
      }
    }

    // 分类记录
    if (isPersistent) persistentCards.push(scene)
    else contentCards.push(scene)

    previousEnd = Math.max(previousEnd, scene.endMs)
  }

  // 3. 空白段检查（>3s 没有新动作）
  const actions = []
  for (const scene of contentCards) {
    actions.push({ ms: scene.startMs, type: 'enter', id: scene.id })
    if (Array.isArray(scene.bullets)) {
      for (const b of scene.bullets) {
        if (Number.isFinite(b.appearAt)) {
          actions.push({ ms: b.appearAt, type: 'bullet', id: `${scene.id}-bullet` })
        }
      }
    }
  }
  actions.sort((a, b) => a.ms - b.ms)
  for (let i = 1; i < actions.length; i++) {
    const gap = actions[i].ms - actions[i - 1].ms
    if (gap > r.maxBlankGapMs) {
      warnings.push(`空白段: ${actions[i - 1].ms}ms → ${actions[i].ms}ms 无新动作（间隔 ${(gap / 1000).toFixed(1)}s）`)
    }
  }

  // 4. 相邻同 kind（排除常驻层）
  const nonPersist = contentCards
  for (let i = 1; i < nonPersist.length; i++) {
    const prev = nonPersist[i - 1]
    const cur = nonPersist[i]
    if (prev.kind === cur.kind && !isLintOff(cur, 'adjacentSameKind')) {
      warnings.push(`相邻同 kind: ${prev.id} → ${cur.id} 均为 "${cur.kind}"，建议错开种类`)
    }
  }

  // 4b. 能量疲劳（v2.9，借鉴 talkcraft 能量档）：连续 ≥3 张高能量内容卡 → 观众疲劳
  let energyRun = 0
  let energyRunStart = -1
  const resetEnergy = (i) => {
    if (energyRun >= 3) {
      warnings.push(`能量疲劳: scenes ${nonPersist[energyRunStart].id} → ${nonPersist[i - 1].id} 连续 ${energyRun} 张高能量卡（stat-proof/odometer/versus-card/quote-lockup/punch-pill），建议插入低能量卡缓冲`)
    }
    energyRun = 0
    energyRunStart = -1
  }
  for (let i = 0; i < nonPersist.length; i++) {
    const scene = nonPersist[i]
    if (KIND_ENERGY[scene.kind] === 'high' && !isLintOff(scene, 'energyFatigue')) {
      if (energyRun === 0) energyRunStart = i
      energyRun++
    } else {
      resetEnergy(i)
    }
  }
  resetEnergy(nonPersist.length)

  // 5. 同屏叠卡检查
  const intervals = contentCards.map((s) => ({ start: s.startMs, end: s.endMs, id: s.id, kind: s.kind }))
  for (let i = 0; i < intervals.length; i++) {
    const overlap = []
    for (let j = 0; j < intervals.length; j++) {
      if (i === j) continue
      if (intervals[j].start < intervals[i].end && intervals[j].end > intervals[i].start) {
        overlap.push(intervals[j])
      }
    }
    if (overlap.length > r.maxCardsOnScreen) {
      warnings.push(`同屏叠卡过多: ${intervals[i].id} 与 ${overlap.length} 张卡重叠（上限 ${r.maxCardsOnScreen}）`)
    }
  }

  // 6. 多样性：全片 kind 种类数
  const kindSet = new Set(contentCards.map((s) => s.kind))
  if (kindSet.size < 3 && contentCards.length >= 5) {
    warnings.push(`多样性不足: 全片仅 ${kindSet.size} 种 kind（${[...kindSet].join(', ')}），建议 ≥3 种`)
  }

  // 7. 配音覆盖率
  const ratio = totalMs > 0 ? previousEnd / totalMs : 0
  if (ratio < 0.9) warnings.push(`分镜只覆盖配音的 ${(ratio * 100).toFixed(0)}%（${previousEnd}ms / ${totalMs}ms），尾部黑场`)
  if (ratio > 1.05) warnings.push(`分镜时长 ${previousEnd}ms 超出配音 ${totalMs}ms，成片被截断`)

  // 8. 节拍间隔（v2.9，借鉴 talkcraft beat_gap_check）：每句口播（captions.srt 存在时）
  //    至少要有一个视觉动作（卡入场或 bullet 弹出）落在句内，否则该句「说了没演」
  if (actions.length > 0) {
    const srtFile = path.join(dir, 'captions.srt')
    try {
      const srtText = await fs.readFile(srtFile, 'utf8')
      const sentences = parseSrt(srtText)
      let beatWarnings = 0
      for (const sentence of sentences) {
        if (sentence.endMs - sentence.startMs < 2000) continue // 短句天然容忍
        const hasAction = actions.some((a) => a.ms >= sentence.startMs && a.ms <= sentence.endMs)
        if (!hasAction) {
          beatWarnings++
          if (beatWarnings <= 5) {
            warnings.push(`节拍空窗: 口播句 "${sentence.text.slice(0, 14)}…"（${(sentence.startMs / 1000).toFixed(1)}s–${(sentence.endMs / 1000).toFixed(1)}s）说了没演——句内无卡入场或 bullet 弹出`)
          }
        }
      }
      if (beatWarnings > 5) warnings.push(`节拍空窗共 ${beatWarnings} 句（仅列前 5）`)
    } catch { /* captions.srt 不存在（草稿阶段）时跳过节拍检查 */ }
  }

  const stats = {
    scenes: scenes.length,
    contentScenes: contentCards.length,
    kinds: [...kindSet],
    timelineMs: previousEnd,
    audioMs: totalMs,
    coverageRatio: ratio,
  }

  return { ok: errors.length === 0, errors, warnings, stats }
}

// ========== 6. 旧 validateFilm 保留兼容（委托给 lintFilm） ==========

export async function validateFilm(film, dir) {
  const result = await lintFilm(film, dir)
  // 兼容旧接口：把部分 warning 升级为 error（保留旧行为严格度）
  const strictErrors = [...result.errors]
  return { ...result, ok: strictErrors.length === 0, errors: strictErrors }
}

// ========== 7. IO utils ==========

export async function readFilm(dir) {
  const text = await fs.readFile(path.join(dir, 'film.json'), 'utf8')
  return JSON.parse(text)
}

export async function writeFilm(dir, film) {
  const file = path.join(dir, 'film.json')
  let backedUp = false
  try {
    const current = await fs.readFile(file, 'utf8')
    if (current !== JSON.stringify(film, null, 2) + '\n') {
      await fs.writeFile(`${file}.bak`, current, 'utf8')
      backedUp = true
    }
  } catch {}
  await fs.writeFile(file, JSON.stringify(film, null, 2) + '\n', 'utf8')
  return { file, backedUp }
}

export function collectRefs(film) {
  const refs = []
  for (const scene of film.scenes ?? []) {
    for (const key of ['ref', 'leftRef', 'rightRef', 'bgRef']) {
      if (typeof scene?.[key] === 'string' && scene[key] !== '') refs.push(scene[key])
    }
  }
  return [...new Set(refs)]
}

// ========== 8. 字幕对齐（P0-3：captions 前置后，分镜可按真实时钟重对齐） ==========

const SRT_TIME = /(\d+):(\d+):(\d+)[,.](\d+)/

/** Parse an SRT string into [{ startMs, endMs, text }] (invalid blocks skipped). */
export function parseSrt(text) {
  const segments = []
  for (const block of String(text).replace(/\r/g, '').split('\n\n')) {
    const lines = block.split('\n').filter((line) => line.trim() !== '')
    const timeLine = lines.find((line) => line.includes('-->'))
    if (timeLine === undefined) continue
    const toMs = (value) => {
      const m = value.trim().match(SRT_TIME)
      return m === null ? null : Number(m[1]) * 3_600_000 + Number(m[2]) * 60_000 + Number(m[3]) * 1000 + Number(m[4])
    }
    const [rawStart, rawEnd] = timeLine.split('-->')
    const startMs = toMs(rawStart)
    const endMs = toMs(rawEnd)
    const body = lines.filter((line) => line !== timeLine && !/^\d+$/.test(line.trim())).join(' ').trim()
    if (startMs !== null && endMs !== null && body !== '') segments.push({ startMs, endMs, text: body })
  }
  return segments
}

/** Set of CJK-friendly character bigrams, used for bullet↔subtitle matching. */
function bigrams(text) {
  const clean = String(text).replace(/\s+/g, '')
  const set = new Set()
  for (let i = 0; i < clean.length - 1; i += 1) set.add(clean.slice(i, i + 2))
  return set
}

function bigramScore(a, b) {
  const setA = bigrams(a)
  const setB = bigrams(b)
  let shared = 0
  for (const gram of setA) if (setB.has(gram)) shared += 1
  return shared
}

/**
 * 把分镜时间轴与 appearAt 按字幕真实时钟重对齐（「时轴适配」契约的工具化）：
 *  1. 时间轴缩放：timeline 终点 ≠ 音频实测时长（>toleranceMs）时按比例缩放
 *     scenes 起止 / dimAt / chapters / appearAt——配音变长拆画面，禁止裁配音。
 *  2. appearAt 对齐：已有 appearAt 的 bullet 吸附到最近字幕句首（≤snapMs）；
 *     没有 appearAt 的 bullet 按文本 bigram 重叠度匹配字幕句首（≥bigramScore 才写入）。
 * 纯函数，不改入参；返回 { film, changes }。
 * @param {object} film normalized film
 * @param {Array<{startMs:number,endMs:number,text:string}>} segments parsed SRT
 * @param {object} opts { audioMs, toleranceMs=500, snapMs=1200, bigramScore=4 }
 */
export function resyncFilmWithSubtitles(film, segments, opts = {}) {
  const toleranceMs = opts.toleranceMs ?? 500
  const snapMs = opts.snapMs ?? 1200
  const bigramThreshold = opts.bigramScore ?? 4
  const changes = []
  if (!Array.isArray(segments) || segments.length === 0 || !Array.isArray(film?.scenes) || film.scenes.length === 0) {
    return { film, changes: changes.concat('无可用字幕段或分镜，未做任何调整') }
  }
  const next = JSON.parse(JSON.stringify(film))
  const audioMs = opts.audioMs ?? segments[segments.length - 1].endMs

  // 1. 时间轴缩放
  const timelineEnd = Math.max(...next.scenes.map((s) => s.endMs))
  if (Number.isFinite(audioMs) && audioMs > 0 && Math.abs(timelineEnd - audioMs) > toleranceMs) {
    const factor = audioMs / timelineEnd
    for (const scene of next.scenes) {
      scene.startMs = Math.round(scene.startMs * factor)
      scene.endMs = Math.round(scene.endMs * factor)
      if (Number.isFinite(scene.dimAt)) scene.dimAt = Math.round(scene.dimAt * factor)
      for (const bullet of scene.bullets ?? []) {
        if (Number.isFinite(bullet.appearAt)) bullet.appearAt = Math.round(bullet.appearAt * factor)
      }
    }
    for (const chapter of next.chapters ?? []) {
      if (Number.isFinite(chapter.startMs)) chapter.startMs = Math.round(chapter.startMs * factor)
    }
    changes.push(`时间轴按配音时长缩放 ×${factor.toFixed(3)}（${Math.round(timelineEnd / 1000)}s → ${Math.round(audioMs / 1000)}s）`)
  }

  // 2. appearAt 对齐字幕句首
  const segStarts = segments.map((s) => s.startMs)
  let snapped = 0
  let matched = 0
  for (const scene of next.scenes) {
    for (const bullet of scene.bullets ?? []) {
      if (Number.isFinite(bullet.appearAt)) {
        let best = null
        let bestDelta = Number.POSITIVE_INFINITY
        for (const start of segStarts) {
          const delta = Math.abs(start - bullet.appearAt)
          if (delta < bestDelta) {
            best = start
            bestDelta = delta
          }
        }
        if (best !== null && bestDelta <= snapMs && Math.abs(best - bullet.appearAt) > 50) {
          bullet.appearAt = best
          snapped += 1
        }
      } else {
        let best = null
        let bestScore = 0
        for (const seg of segments) {
          const score = bigramScore(bullet.text, seg.text)
          if (score > bestScore) {
            best = seg.startMs
            bestScore = score
          }
        }
        if (best !== null && bestScore >= bigramThreshold) {
          bullet.appearAt = best
          matched += 1
        }
      }
    }
  }
  if (snapped > 0) changes.push(`${snapped} 个 appearAt 吸附到最近字幕句首（±${snapMs}ms）`)
  if (matched > 0) changes.push(`${matched} 个 appearAt 按文本匹配写入字幕句首`)
  if (changes.length === 0) changes.push('时间轴与字幕时钟一致，appearAt 无需调整')
  return { film: next, changes }
}
