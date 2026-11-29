/** Configuration resolution for the video pipeline plugin. */

export const DEFAULT_CONFIG = {
  /** LibreOffice executable (soffice). Absolute path recommended on Windows. */
  sofficePath: 'soffice',
  /** Python 3 interpreter used by the bundled scripts. */
  pythonPath: 'python',
  /** FFmpeg / FFprobe executables. */
  ffmpegPath: 'ffmpeg',
  ffprobePath: 'ffprobe',
  /** HyperFrames CLI invocation prefix (split on whitespace). */
  hyperframesCommand: 'npx --yes hyperframes',
  /**
   * 豆包 CLI（画面来源环节用）：按 film.json 逐场景生成 ai-assets 背景图。
   * 命令前缀（split on whitespace），可用全路径覆盖。
   */
  doubaoCommand: 'doubao',
  /** 豆包背景图并行生成上限（场景间无依赖；过高可能触发 CLI 限流） */
  assetConcurrency: 3,
  /** AI 背景图固定风格尾缀（无字是流水线红线：AI 配图只做氛围层）。 */
  assetStyle:
    '3D等轴测插画，C4D玻璃拟态科技风，深蓝暗色调蓝白配色，柔和摄影棚打光，OC渲染器质感，'
    + '超高细节，竖版 9:16 构图（1080x1920），画面中绝对不要出现任何文字',
  /** TTS 提供方：'edge' = 微软 Edge-TTS 云端（zh-CN-YunxiNeural 等，内容会上传云端——涉密内容必须改回 'openai' 本地端点）；'openai' = 自托管 OpenAI 兼容端点（默认架构路线） */
  ttsProvider: 'edge',
  edgeVoice: 'zh-CN-YunxiNeural',
  /** Local TTS: OpenAI-compatible speech endpoint of a self-hosted server. */
  ttsEndpoint: 'http://127.0.0.1:9880/v1/audio/speech',
  ttsModel: 'cosyvoice3',
  ttsVoice: 'lecturer',
  /** Optional static headers for the TTS request, e.g. { Authorization: 'Bearer …' }. */
  ttsHeaders: {},
  /** Locked-script length limits (non-whitespace characters). */
  scriptMinChars: 600,
  scriptMaxChars: 900,
  /** faster-whisper defaults. */
  whisperModel: 'small',
  whisperLanguage: 'zh',
  /**
   * Optional avatar (MuseTalk etc.) command template. Placeholders:
   * {image} source portrait, {audio} voice wav, {output} target mp4, {dir} episode dir.
   * Empty disables the avatar stage with a clear error.
   */
  avatarCommand: '',
  /** Corner window width in px and overlay offsets used at compose time. */
  avatarWidth: 300,
  avatarMargin: 60,
  /** Default licensed BGM file; the compose tool argument overrides it. */
  bgmPath: '',
  /** BGM base volume when mixed with voice (0–1). Ducking is applied on top. */
  bgmVolume: 0.18,
  /** Render quality passed to `hyperframes render`. */
  renderQuality: 'high',
  /** FFmpeg delivery defaults. */
  crf: 19,
  loudness: -22,
  loudnessTP: -9,
  loudnessLRA: 2,
  burnSubtitles: true,
  subtitleStyle:
    // ASS 字号/边距按 PlayResY=288 缩放到 1920 高：FontSize 8 ≈ 53px/行，MarginV 18 ≈ 底距 120px（贴近 100px 黑条上沿）
    'FontName=Microsoft YaHei,FontSize=8,PrimaryColour=&H00FFFFFF,'
    + 'OutlineColour=&H80000000,BackColour=&H00000000,BorderStyle=1,Outline=1,Shadow=0,Alignment=2,MarginV=18',
  /** Register the pipeline prompt section. */
  promptSection: true,

  // ===== Overlay-Studio 借鉴：Lint 阈值配置 =====
  lintMinCardDurationMs: 1500,
  lintMaxBlankGapMs: 3000,
  lintMaxCardsOnScreen: 4,
  lintMaxSameKindGapMs: 500,
  lintMaxBulletChars: 24,
  lintMaxHeadlineChars: 30,
  lintMaxSceneBullets: 8,
  lintMinSceneBullets: 3,
  lintMinSceneTextChars: 60,
  lintPlaceholderPatterns: [
    '示例',
    'placeholder',
    '请替换',
    'TODO',
    'FIXME',
  ],
  /** 默认强调色：blue(数据)/alert(否定)/orange(转变) */
  defaultAccent: 'blue',
  /** 每段是否自动带 chapter-bar（true=自动按 seg 生成章节） */
  autoChapterBar: true,
}

const NUMERIC_KEYS = new Set([
  'scriptMinChars', 'scriptMaxChars', 'avatarWidth', 'avatarMargin',
  'crf', 'loudness', 'bgmVolume',
  'lintMinCardDurationMs', 'lintMaxBlankGapMs', 'lintMaxCardsOnScreen',
  'lintMaxSameKindGapMs', 'lintMaxBulletChars', 'lintMaxHeadlineChars',
  'lintMaxSceneBullets', 'lintMinSceneBullets', 'lintMinSceneTextChars',
])
const BOOLEAN_KEYS = new Set([
  'burnSubtitles', 'promptSection', 'autoChapterBar',
])

/**
 * Merge user config over defaults, coercing types and reporting ignored keys.
 * @param {unknown} raw - row config from the Loader.
 * @param {(message: string) => void} [warn] - logger for ignored entries.
 * @returns {typeof DEFAULT_CONFIG}
 */
export function resolveConfig(raw, warn = () => {}) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const config = { ...DEFAULT_CONFIG }
  for (const [key, value] of Object.entries(input)) {
    if (!(key in DEFAULT_CONFIG)) {
      warn(`video-pipeline: ignoring unknown config key "${key}"`)
      continue
    }
    if (value === undefined || value === null) continue
    if (NUMERIC_KEYS.has(key)) {
      const number = Number(value)
      if (Number.isFinite(number)) config[key] = number
      else warn(`video-pipeline: config "${key}" expects a number, got ${JSON.stringify(value)}; using default`)
      continue
    }
    if (BOOLEAN_KEYS.has(key)) {
      config[key] = value === true
      continue
    }
    if (key === 'ttsHeaders') {
      if (typeof value === 'object' && !Array.isArray(value)) {
        config.ttsHeaders = Object.fromEntries(
          Object.entries(value).filter(([, v]) => typeof v === 'string'),
        )
      } else {
        warn('video-pipeline: config "ttsHeaders" expects an object of string values; using default')
      }
      continue
    }
    if (key === 'lintPlaceholderPatterns') {
      if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
        config.lintPlaceholderPatterns = value
      } else {
        warn('video-pipeline: config "lintPlaceholderPatterns" expects string[]; using default')
      }
      continue
    }
    config[key] = String(value)
  }
  if (config.scriptMinChars < 0) config.scriptMinChars = 0
  if (config.scriptMaxChars <= config.scriptMinChars) config.scriptMaxChars = config.scriptMinChars + 1
  return config
}

/**
 * 将 config 中的 lint 规则提取为 lintFilm 可用的规则对象。
 */
export function getLintRules(config) {
  return {
    minCardDurationMs: config.lintMinCardDurationMs,
    maxBlankGapMs: config.lintMaxBlankGapMs,
    maxCardsOnScreen: config.lintMaxCardsOnScreen,
    maxSameKindGapMs: config.lintMaxSameKindGapMs,
    maxBulletChars: config.lintMaxBulletChars,
    maxHeadlineChars: config.lintMaxHeadlineChars,
    maxSceneBullets: config.lintMaxSceneBullets,
    minSceneBullets: config.lintMinSceneBullets,
    minSceneTextChars: config.lintMinSceneTextChars,
    placeholderPatterns: config.lintPlaceholderPatterns.map((p) => new RegExp(p)),
  }
}
