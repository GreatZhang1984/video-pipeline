/**
 * The fourteen video-pipeline tools, constructed as plain ToolDefinition
 * objects (no runtime imports beyond Node builtins). Each stage of the
 * local production pipeline maps to one tool; the agent orchestrates order:
 * init → ppt_parse → script_lock → tts → (avatar) → captions → film → render
 * → compose → verify. Captions run before film so appearAt can align to real
 * subtitle clock times (P0-3).
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateComposition, RENDERED_KINDS } from './compose-template.js'
import { episodePath, exists, ensureDir, sanitizeName, scanEpisode, scaffoldEpisode } from './episodes.js'
import {
  normalizeFilm,
  readFilm,
  validateFilm,
  writeFilm,
  KIND_TYPES,
  KIND_LIST_TEXT,
  countLegacyCards,
  parseSrt,
  resyncFilmWithSubtitles,
  lintFilm,
} from './film.js'
import {
  writeAssetManifest,
  checkAssetManifest,
  recordArtifact,
  confirmArtifacts,
  artifactStages,
  FINAL_KEY,
} from './integrity.js'
import { verifyFinalVideo } from './verify.js'
import {
  recordRetrospective,
  summarizeKnowledgeBase,
  kbPathFor,
  forgetLesson,
  topLessonsForRoot,
  OUTCOMES,
} from './evolution.js'
import { analyzeScript, recommendKinds, listAtlas, extendAtlas, batchExtendFromVideos, diagnoseText, updateAtlasEntry, removeAtlasEntry, recordKindUsage, kindStatsSummary, importAtlasFromFile, MOTION_IMPORT_FILENAME, saveSemanticAnnotation, checkAtlasConsistency, loadAtlas } from './semantic-motion.js'
import { searchTalkcraft, matchTalkcraftForText, TALKCRAFT_SEMANTIC_KIND_MAP } from './talkcraft.js'
import {
  scanMediaPool,
  matchMediaForSegment,
  matchMediaForSegments,
  autoAssignMediaToScenes,
  tagMedia,
  listMedia,
  readMediaIndex,
  unverifiedMediaRefs,
  MEDIA_STATUSES,
} from './media-pool.js'
import { ProcessError, run, runChecked, runLine, splitCommand, which } from './proc.js'
import { generateWorkbench } from './workbench.js'

const PKG_DIR = fileURLToPath(new URL('..', import.meta.url))
const scriptPath = (name) => path.join(PKG_DIR, 'scripts', name)

// ========== video_pipeline_assets 纯函数（豆包背景图计划与提示词构造） ==========

/** 占位桩阈值：小于此字节数的图片视为占位（如 70 字节 1x1 桩），需要重新生成。 */
export const ASSET_MIN_BYTES = 10_000

/**
 * 规划每个场景的背景图目标与提示词。
 * cover 用 ref（ai-assets/cover-bg.png），内容卡用 bgRef（ai-assets/bg-<sceneId>.png）。
 * @param {object} film normalizeFilm 输出
 * @param {string} style assetStyle 风格尾缀（含无字红线）
 * @returns {Array<{sceneId, kind, file, refField, existsGuess: boolean, prompt}>}
 */
export function planAssets(film, style) {
  const scenes = Array.isArray(film?.scenes) ? film.scenes : []
  return scenes
    .filter((s) => s.kind !== 'chapter-bar')
    .map((scene) => {
      const isCover = scene.kind === 'cover'
      const refField = isCover ? 'ref' : 'bgRef'
      // 尊重场景已挂的 ai-assets 图（如手动生成的语义命名 bg-data.png）：
      // 已挂且路径合法 → 目标就是它（存在即跳过），不与确定性命名 bg-<id>.png 冲突
      const bound = scene[refField]
      const file = typeof bound === 'string' && bound.startsWith('ai-assets/') && bound !== ''
        ? bound
        : (isCover ? 'ai-assets/cover-bg.png' : `ai-assets/bg-${scene.id}.png`)
      const topic = scene.kind === 'cover'
        ? `视频主题「${film.title ?? scene.headline ?? ''}」${scene.subline ? `（${scene.subline}）` : ''}`
        : `${scene.headline ?? ''}${scene.notes ? `。口播要点：${String(scene.notes).slice(0, 100)}` : (scene.bullets?.length ? `。画面要点：${scene.bullets.map((b) => b.text).join('，').slice(0, 100)}` : '')}`
      const prompt = `请生成一张图片：${topic}。请据此设计一张竖版氛围背景插画，主体居中偏上、四周留出暗角供文字卡片叠加。${style}。把生成的图片保存为当前工作目录下 ${file}（png 格式，竖版构图），完成后只需回复保存后的文件绝对路径。`
      return { sceneId: scene.id, kind: scene.kind, file, refField, prompt }
    })
}

const text = (value) => [{ type: 'text', text: value }]
const ANY_OUTPUT = {}

function fail(message) {
  throw new Error(message)
}

function requireString(args, key, label = key) {
  const value = args?.[key]
  if (typeof value !== 'string' || value.trim() === '') fail(`参数 ${label} 必须是非空字符串`)
  return value
}

async function requireDir(dir) {
  let stat = null
  try {
    stat = await fs.stat(dir)
  } catch {}
  if (stat === null || !stat.isDirectory()) fail(`集目录不存在: ${dir}`)
  return dir
}

async function requireFile(file, hint) {
  if (!(await exists(file))) fail(`缺少文件: ${file}${hint === undefined ? '' : `（${hint}）`}`)
  return file
}

async function isDirectory(file) {
  try {
    return (await fs.stat(file)).isDirectory()
  } catch {
    return false
  }
}

async function readText(file) {
  return fs.readFile(file, 'utf8')
}

/** Parse the single JSON status line printed by the bundled Python scripts. */
function parseStatusJson(stdout, label) {
  const line = stdout.trim().split('\n').map((entry) => entry.trim()).filter(Boolean).pop() ?? ''
  try {
    return JSON.parse(line)
  } catch {
    fail(`${label} 未返回状态信息`)
  }
}

/** Probe media duration in milliseconds; null when ffprobe is unavailable. */
async function probeDurationMs(config, file, signal) {
  const result = await run(config.ffprobePath, [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file,
  ], { timeoutMs: 30000, signal })
  if (result.code !== 0) return null
  try {
    const duration = Number(JSON.parse(result.stdout)?.format?.duration)
    return Number.isFinite(duration) ? Math.round(duration * 1000) : null
  } catch {
    return null
  }
}

function present(stage, args) {
  const dir = typeof args?.dir === 'string' ? args.dir : ''
  const base = dir === '' ? '' : ` · ${path.basename(dir)}`
  return {
    card: 'generic',
    title: `视频流水线 · ${stage}${base}`,
    kind: 'execute',
    rawInput: args,
  }
}

/** Parse "<episode>_<title>" back out of an episode directory name. */
function parseEpisodeName(dir) {
  const base = path.basename(dir)
  const index = base.indexOf('_')
  if (index <= 0) return { episode: base, title: '' }
  return { episode: base.slice(0, index), title: base.slice(index + 1) }
}

function countChars(markdown) {
  return [...String(markdown).replace(/\s+/g, '')].length
}

function shortSha(textValue) {
  return crypto.createHash('sha256').update(textValue, 'utf8').digest('hex').slice(0, 12)
}

/** Substitute avatar-command template placeholders with quoted paths. */
function buildAvatarLine(template, values, quote) {
  return String(template).replace(/\{(image|audio|output|dir)\}/g, (match, key) => {
    const value = values[key]
    return value === undefined ? match : quote(value)
  })
}

function checkRow(name, ok, detail, hint) {
  return {
    name,
    ok,
    detail,
    ...(hint === undefined ? {} : { hint }),
  }
}

/** P1-3：film 引用的 media-pool 素材中处于 unverified 状态的，给非阻断提醒。 */
async function unverifiedMediaWarnings(dir, film) {
  const poolDir = path.join(dir, 'media-pool')
  if (!(await exists(path.join(poolDir, 'media-index.json')))) return []
  const index = await readMediaIndex(poolDir)
  const hits = unverifiedMediaRefs(film, index)
  if (hits.length === 0) return []
  const detail = hits.map((h) => `${h.sceneId}.${h.field}→${h.path}`).join('、')
  return [`引用了 ${hits.length} 处未确认素材（unverified）: ${detail}；请人工确认后 video_pipeline_media action=tag 转 reuse_supplied（不确认不当已绑定）`]
}

export function createPipelineTools(ctx, config) {
  const logger = ctx.logger

  /* ------------------------------------------------------------------ */
  /* 1. video_pipeline_init                                              */
  /* ------------------------------------------------------------------ */
  const initTool = {
    name: 'video_pipeline_init',
    description:
      '环节 0：创建一集的流水线目录（EP01_标题/，含 ai-assets、ppt-pages、render 子目录与 PIPELINE.md 指南）。'
      + '每集一个文件夹；已存在的文件不会被覆盖。创建后把原始讲稿放为 source.pptx，AI 配图（仅封面/转场/无字插图）放入 ai-assets/。',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '系列根目录（绝对路径，须已存在），集目录创建在其中。' },
        episode: { type: 'string', description: '集编号，如 "EP01"。' },
        title: { type: 'string', description: '集标题，如 "安全入职第一课"。' },
      },
      required: ['root', 'episode', 'title'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => {
        const lines = [
          `集目录已就绪: ${value.dir}`,
          `新建: ${value.created.length === 0 ? '无' : value.created.join('、')}；保留已有: ${value.kept.length === 0 ? '无' : value.kept.join('、')}`,
        ]
        if (Array.isArray(value.priorLessons) && value.priorLessons.length > 0) {
          lines.push('历史经验（进化库，本轮必须遵守）:')
          lines.push(...value.priorLessons.map((l) => `  ! [${l.severity}] ${l.text}（${l.count} 次出现）`))
        }
        if (Array.isArray(value.priorPractices) && value.priorPractices.length > 0) {
          lines.push('历史最佳实践:', ...value.priorPractices.map((p) => `  ✓ ${p.text}（${p.count} 次）`))
        }
        lines.push('下一步: 放入 source.pptx（原始讲稿）与 ai-assets/（封面、转场、无字插图，不放带字画面），然后运行 video_pipeline_ppt_parse。')
        return text(lines.join('\n'))
      },
    },
    timeoutMs: 60_000,
    async execute(args, exec) {
      const root = requireString(args, 'root', 'root')
      const episode = requireString(args, 'episode', 'episode')
      const title = requireString(args, 'title', 'title')
      if (!(await isDirectory(root))) fail(`系列根目录不存在: ${root}`)
      const dir = episodePath(root, episode, title)
      await ensureDir(dir)
      const result = await scaffoldEpisode(dir, { episode: sanitizeName(episode), title: sanitizeName(title) })
      // 进化闭环输入端：新集开工即透出历史经验教训/最佳实践，编排先读再动工
      const summary = await topLessonsForRoot(root, 5).catch(() => null)
      const prior = summary && summary.exists
        ? { priorLessons: summary.lessons, priorPractices: summary.practices }
        : {}
      return { dir, ...result, ...prior }
    },
    presentCall: (args) => present('建集目录', { dir: path.join(String(args?.root ?? ''), `${args?.episode ?? ''}_${args?.title ?? ''}`) }),
  }

  /* ------------------------------------------------------------------ */
  /* 2. video_pipeline_status                                            */
  /* ------------------------------------------------------------------ */
  const statusTool = {
    name: 'video_pipeline_status',
    description:
      '查询一集流水线的进度：逐项检查产物是否存在、验证状态链真实阶段（pipeline-state.json：generated/human_verified/auto_verified/encoded_output_verified），并给出下一步建议。'
      + '上游产物变化时下游人工确认会自动降级（修订纪律的可执行形式）。只读；confirm 参数例外——把人工校对过的产物（如 captions.srt 校对完、成片看完）用当前哈希标记 human_verified。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '集目录绝对路径，如 D:\\系列\\EP01_标题。' },
        confirm: {
          type: 'array',
          items: { type: 'string' },
          description: '把指定产物标记为 human_verified（用当前文件哈希），可选值：captions.srt / film.json / render/index.html / render/video.mp4 / final。仅在有实际人工校验证据时使用。',
        },
      },
      required: ['dir'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => {
        const stageBadge = { preview_verified: '预览✓', human_verified: '人工✓', auto_verified: '自动核验✓', encoded_output_verified: '人工验收✓' }
        const rows = value.artifacts.map((a) => {
          const badge = a.stage !== undefined && a.stage !== 'generated' ? `［${stageBadge[a.stage] ?? a.stage}］` : ''
          return `${a.present ? '✓' : (a.optional ? '○' : '✗')} ${a.label}${badge}${a.present && a.bytes !== undefined ? `（${(a.bytes / 1024).toFixed(0)} KB）` : ''}`
        })
        const finalBadge = value.finalStage !== undefined && value.finalStage !== 'generated' ? `［${stageBadge[value.finalStage] ?? value.finalStage}］` : ''
        const final = value.final === null ? '✗ 成片 *_9x16.mp4' : `✓ 成片 ${value.final.name}（${(value.final.bytes / 1048576).toFixed(1)} MB）${finalBadge}`
        const lines = [...rows, final, '', `下一步: ${value.next}`]
        if (Array.isArray(value.confirmed) && value.confirmed.length > 0) lines.push('确认记录:', ...value.confirmed.map((c) => `  · ${c}`))
        if (Array.isArray(value.downgrades) && value.downgrades.length > 0) lines.push('状态降级（上游已变化，人工确认自动失效）:', ...value.downgrades.map((d) => `  ! ${d}`))
        return text(lines.join('\n'))
      },
    },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    async execute(args) {
      const dir = await requireDir(requireString(args, 'dir', 'dir'))
      const scan = await scanEpisode(dir)
      // P1-2：真实验证状态（refreshDowngrades 在读取时自动执行）
      const stages = await artifactStages(dir)
      for (const artifact of scan.artifacts) {
        const record = stages[artifact.key]
        if (record !== undefined) artifact.stage = record.stage
      }
      const finalRecord = stages[FINAL_KEY]
      const finalStage = finalRecord?.stage
      if (Array.isArray(args?.confirm) && args.confirm.length > 0) {
        const confirmable = new Map([
          ['captions.srt', 'human_verified'],
          ['captions-words.json', 'human_verified'],
          ['film.json', 'human_verified'],
          ['render/index.html', 'human_verified'],
          ['render/preview.mp4', 'preview_verified'],
          ['render/video.mp4', 'human_verified'],
          [FINAL_KEY, 'encoded_output_verified'],
        ])
        const entries = []
        for (const key of args.confirm) {
          if (!confirmable.has(key)) continue
          const file = key === FINAL_KEY ? (scan.final?.name ?? '') : key
          entries.push({ key, file, stage: confirmable.get(key) })
        }
        const notes = await confirmArtifacts(dir, entries)
        // 无损 JSON 不接受显式 undefined 属性，空值一律省略或置 null
        return { ...scan, finalStage: finalStage ?? null, confirmed: notes }
      }
      return { ...scan, finalStage: finalStage ?? null }
    },
    presentCall: (args) => present('查进度', args),
  }

  /* ------------------------------------------------------------------ */
  /* 3. video_pipeline_check                                             */
  /* ------------------------------------------------------------------ */
  const checkTool = {
    name: 'video_pipeline_check',
    description:
      '检查流水线环境依赖：LibreOffice（soffice）、Python 3 与 python-pptx/PyMuPDF/faster-whisper、FFmpeg/FFprobe、'
      + 'Node 与 npx hyperframes、本地 TTS 端点连通性、数字人命令配置、kind 词汇表一致性自检（KIND_TYPES ↔ 渲染器注册表对账）、'
      + '动效库引用一致性机器闸（motion-atlas 悬空引用/非法 matchedKinds）、talkcraft 语义映射一致性（26 词 ↔ 词汇表）。'
      + '返回逐项状态与安装提示。首次使用流水线前应先运行。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => {
        const rows = value.checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}${c.hint === undefined ? '' : `\n  → ${c.hint}`}`)
        return text([...rows, '', value.ok ? '环境就绪，可以开始流水线。' : '存在缺失依赖，请先按提示安装/配置。'].join('\n'))
      },
    },
    timeoutMs: 180_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const checks = []
      const probe = async (name, command, args, parse, hint) => {
        try {
          const result = await run(command, args, { timeoutMs: 45_000, signal: exec.signal })
          if (result.code !== 0) return checkRow(name, false, `退出码 ${result.code}`, hint)
          return checkRow(name, true, parse(result))
        } catch (error) {
          if (error?.name === 'AbortError') throw error
          return checkRow(name, false, '无法执行', hint)
        }
      }
      const pathOf = async (name, configured, hint) => {
        if (path.isAbsolute(configured)) {
          return (await exists(configured))
            ? checkRow(name, true, configured)
            : checkRow(name, false, `配置路径不存在: ${configured}`, hint)
        }
        const found = await which(configured)
        return found === null
          ? checkRow(name, false, `未在 PATH 找到 ${configured}`, hint)
          : checkRow(name, true, found)
      }
      const [soffice, python, ffmpeg, ffprobe, hyperframes] = await Promise.all([
        pathOf('LibreOffice', config.sofficePath, '安装 LibreOffice 并把 soffice 加入 PATH，或在插件配置 sofficePath 指向 soffice.exe 全路径'),
        pathOf('Python 3', config.pythonPath, '安装 Python 3.10+ 并加入 PATH，或在插件配置 pythonPath'),
        pathOf('FFmpeg', config.ffmpegPath, '安装 FFmpeg 并把 bin 目录加入 PATH，或在插件配置 ffmpegPath'),
        pathOf('FFprobe', config.ffprobePath, '随 FFmpeg 一起安装，或在插件配置 ffprobePath'),
        (async () => {
          try {
            const hf = splitCommand(config.hyperframesCommand)
            const result = await run(hf.command, [...hf.args, '--version'], { timeoutMs: 90_000, signal: exec.signal })
            return result.code === 0
              ? checkRow('HyperFrames CLI', true, (result.stdout.trim().split('\n').pop() ?? 'OK').trim())
              : checkRow('HyperFrames CLI', false, `退出码 ${result.code}`, '需要 Node 22+；运行 npx --yes hyperframes --version 确认可用')
          } catch (error) {
            if (error?.name === 'AbortError') throw error
            return checkRow('HyperFrames CLI', false, '无法执行（首次 npx 解析较慢可重试）', '需要 Node 22+ 与可用的 npm；运行 npx --yes hyperframes --version 预热')
          }
        })(),
      ])
      // Python 包探测与 TTS/豆包探测彼此独立，全部并入同一轮并行（v2.22 执行效率）
      const pyPkgs = python.ok
        ? await Promise.all([
          probe('python-pptx', config.pythonPath, ['-c', 'import pptx'], () => '已安装', `运行: ${config.pythonPath} -m pip install python-pptx`),
          probe('PyMuPDF', config.pythonPath, ['-c', 'import fitz'], () => '已安装', `运行: ${config.pythonPath} -m pip install pymupdf`),
          probe('faster-whisper', config.pythonPath, ['-c', 'import faster_whisper'], () => '已安装', `运行: ${config.pythonPath} -m pip install faster-whisper`),
          config.ttsProvider === 'edge'
            ? probe('Edge-TTS（云端配音）', config.pythonPath, ['-c', 'import edge_tts'], () => `模块可用 · 默认音色 ${config.edgeVoice}（内容会上传微软云端，涉密切回 openai）`, `运行: ${config.pythonPath} -m pip install edge-tts`)
            : null,
        ])
        : []
      checks.push(soffice, python, ffmpeg, ffprobe, hyperframes)
      for (const r of pyPkgs) { if (r !== null) checks.push(r) }
      // TTS 检查（openai 模式）：端点连通性并入并行轮
      const ttsProbePromise = config.ttsProvider !== 'edge'
        ? (async () => {
          try {
            const response = await fetch(config.ttsEndpoint, {
              method: 'GET',
              headers: config.ttsHeaders,
              signal: AbortSignal.any([exec.signal, AbortSignal.timeout(8000)]),
            })
            return checkRow('TTS 端点', true, `可达（HTTP ${response.status}）: ${config.ttsEndpoint}`)
          } catch (error) {
            if (error?.name === 'AbortError' && exec.signal.aborted) throw error
            return checkRow(
              'TTS 端点',
              false,
              `不可达: ${config.ttsEndpoint}`,
              '启动本地 TTS 服务（CosyVoice / Qwen3-TTS 的 OpenAI 兼容服务），或在插件配置 ttsEndpoint',
            )
          }
        })()
        : null
      checks.push(config.avatarCommand === ''
        ? checkRow('数字人（可选）', true, '未配置 avatarCommand，跳过可选环节')
        : checkRow('数字人（可选）', true, '已配置 avatarCommand'))
      // 豆包 CLI（背景图环节）：命令在 PATH 且已登录才算就绪；未就绪给出提示不阻断
      const doubao = splitCommand(config.doubaoCommand)
      const doubaoFirstWord = (cmd) => String(cmd).trim().split(/\s+/)[0]
      const doubaoProbePromise = (async () => {
        const found = await which(doubaoFirstWord(config.doubaoCommand))
        let detail = found === null ? `未找到 ${config.doubaoCommand}（npm -g 安装或配置 doubaoCommand 全路径）` : `命令可用: ${found}`
        let hint = found === null ? '安装豆包 CLI（npm install -g @bytedance/doubao-cli）或在插件配置 doubaoCommand；不用背景图环节可忽略' : undefined
        if (found !== null) {
          try {
            const auth = await run(doubao.command, [...doubao.args, 'auth', 'status'], { timeoutMs: 60_000, signal: exec.signal })
            if (auth.code === 0 && /登录成功|已通过验证|已登录/.test(auth.stdout)) detail += ' · 已登录'
            else {
              detail += ' · 未登录或会话失效'
              hint = '运行 doubao login 登录后重试；不用背景图环节可忽略'
            }
          } catch (error) {
            if (error?.name === 'AbortError') throw error
            detail += ' · 状态检查失败'
          }
        }
        return checkRow('豆包 CLI（AI 背景图）', found !== null, detail, hint)
      })()
      // kind 词汇表一致性自检：KIND_TYPES（film.js）↔ 渲染器注册表（compose-template.js）对账，
      // 杜绝「词汇表有、渲染器无」的静默降级
      const kindsWithoutRenderer = KIND_TYPES.filter((k) => !RENDERED_KINDS.has(k))
      const renderersNotInVocab = [...RENDERED_KINDS].filter((k) => !KIND_TYPES.includes(k))
      checks.push(
        kindsWithoutRenderer.length === 0 && renderersNotInVocab.length === 0
          ? checkRow('kind 词汇表一致性', true, `KIND_TYPES 与渲染器注册表均覆盖 ${KIND_TYPES.length} 种 kind`)
          : checkRow(
            'kind 词汇表一致性',
            false,
            `词汇表有 ${kindsWithoutRenderer.length} 种无渲染器: ${kindsWithoutRenderer.join(', ') || '无'}；`
              + `渲染器有 ${renderersNotInVocab.length} 种不在词汇表: ${renderersNotInVocab.join(', ') || '无'}`,
            '同步 film.js KIND_TYPES 与 compose-template.js RENDERER_ENTRIES（二者必须互相覆盖）',
          ),
      )
      // v2.9 动效库一致性机器闸 + talkcraft 映射闸 + TTS 探测并行（v2.22 执行效率）
      const [atlasCheck, loadAtlasResult, tcCatalog, ttsProbe] = await Promise.all([
        checkAtlasConsistency(),
        loadAtlas(),
        searchTalkcraft({ limit: 1 }).then((c) => c.total).catch(() => null),
        ttsProbePromise,
      ])
      const tcProblems = []
      for (const [word, kinds] of Object.entries(TALKCRAFT_SEMANTIC_KIND_MAP)) {
        for (const k of kinds) if (!KIND_TYPES.includes(k)) tcProblems.push(`${word}→${k}`)
      }
      checks.push(
        atlasCheck.ok
          ? checkRow('动效库引用一致性', true, `motion-atlas 引用全部有效（${Object.keys(loadAtlasResult.semanticAtoms).length} 原子 / kindSemanticMap·accentSemanticMap·matchedKinds·kindStats 无悬空）`)
          : checkRow('动效库引用一致性', false, atlasCheck.problems.slice(0, 6).join('；'), '修复 lib/motion-atlas.json 的悬空引用与非法 matchedKinds（机器闸防漂移）'),
      )
      checks.push(
        tcProblems.length === 0 && tcCatalog !== null
          ? checkRow('talkcraft 映射一致性', true, `108 卡目录可读（实际 ${tcCatalog} 张），26 词语义映射全部指向合法 kind`)
          : checkRow('talkcraft 语义映射', false, [...(tcCatalog === null ? ['talkcraft-cards.json 不可读'] : []), ...tcProblems].join('；'), '检查 lib/talkcraft-cards.json 与 lib/talkcraft.js TALKCRAFT_SEMANTIC_KIND_MAP'),
      )
      if (ttsProbe !== null) checks.push(ttsProbe)
      const doubaoRow = await doubaoProbePromise
      checks.push(doubaoRow)
      const ok = checks.every((c) => c.ok)
      return { ok, checks }
    },
    presentCall: () => present('环境检查', {}),
  }

  /* ------------------------------------------------------------------ */
  /* 4. video_pipeline_ppt_parse                                         */
  /* ------------------------------------------------------------------ */
  const pptParseTool = {
    name: 'video_pipeline_ppt_parse',
    description:
      '环节 1 主轨：解析集目录中的 source.pptx。python-pptx 提取每页标题/正文/表格/备注到 ppt-outline.json；'
      + 'LibreOffice 无头转 PDF 后由 PyMuPDF 渲染每页 PNG 到 ppt-pages/。带字、带数、带清单的画面都使用这一轨的产物。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '集目录绝对路径。' },
        pptx: { type: 'string', description: 'PPT 文件路径，默认 <dir>/source.pptx。' },
        scale: { type: 'number', description: '页面图渲染倍率 0.5–4，默认 2（约 2560px 宽）。', default: 2 },
      },
      required: ['dir'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => text(
        `PPT 解析完成：${value.pages} 页（含备注 ${value.withNotes} 页），页面图 ${value.pageSize.width}×${value.pageSize.height}\n`
        + `产物: ${value.outlinePath}、${value.pagesDir}/page-01.png …\n`
        + '下一步: 依据 ppt-outline.json 写口播稿（600–900 字、口语化、每页 1–2 个要点），审校后运行 video_pipeline_script_lock。',
      ),
    },
    timeoutMs: 600_000,
    async execute(args, exec) {
      const dir = await requireDir(requireString(args, 'dir', 'dir'))
      const pptx = typeof args?.pptx === 'string' && args.pptx !== '' ? args.pptx : path.join(dir, 'source.pptx')
      await requireFile(pptx, '把原始讲稿放入集目录并命名为 source.pptx')
      const scale = Number.isFinite(args?.scale) ? Math.min(4, Math.max(0.5, Number(args.scale))) : 2
      const outlinePath = path.join(dir, 'ppt-outline.json')
      const extracted = await runChecked('PPT 文本提取', config.pythonPath, [scriptPath('ppt_extract.py'), pptx, outlinePath], {
        timeoutMs: 180_000, signal: exec.signal,
      })
      const outlineStatus = parseStatusJson(extracted.stdout, 'PPT 文本提取')
      const cacheDir = path.join(dir, '.cache')
      await ensureDir(cacheDir)
      const profileUrl = 'file:///' + path.join(cacheDir, 'lo-profile').split(path.sep).join('/')
      await runChecked('LibreOffice 转换', config.sofficePath, [
        '--headless', '--norestore', `-env:UserInstallation=${profileUrl}`,
        '--convert-to', 'pdf', '--outdir', cacheDir, pptx,
      ], { timeoutMs: 300_000, signal: exec.signal })
      const pdfPath = path.join(cacheDir, `${path.parse(pptx).name}.pdf`)
      await requireFile(pdfPath, 'LibreOffice 未产出 PDF')
      const pagesDir = path.join(dir, 'ppt-pages')
      const rendered = await runChecked('PDF 页面渲染', config.pythonPath, [
        scriptPath('pdf_pages.py'), pdfPath, pagesDir, String(scale),
      ], { timeoutMs: 300_000, signal: exec.signal })
      const status = parseStatusJson(rendered.stdout, 'PDF 页面渲染')
      const outline = JSON.parse(await readText(outlinePath))
      return {
        pages: status.pages ?? outline.slideCount ?? 0,
        withNotes: outlineStatus.withNotes ?? (Array.isArray(outline.slides) ? outline.slides.filter((s) => s.notes !== '').length : 0),
        outlinePath: 'ppt-outline.json',
        pagesDir: 'ppt-pages',
        pageSize: { width: status.width ?? 0, height: status.height ?? 0 },
      }
    },
    presentCall: (args) => present('PPT 解析', args),
  }

  /* ------------------------------------------------------------------ */
  /* 4.5 video_pipeline_assets（豆包 AI 背景图，画面来源环节）            */
  /* ------------------------------------------------------------------ */
  const assetsTool = {
    name: 'video_pipeline_assets',
    description:
      '环节 1.5 画面来源（AI 背景图）：按 film.json 逐场景调用豆包 CLI 生成 ai-assets 氛围背景图（封面 ref + 内容卡 bgRef），'
      + '生成后自动挂回 film.json 并更新素材清单。幂等：已存在且非占位桩（≥10KB）的图片默认跳过，force 覆盖；'
      + '占位桩（如 70 字节 1x1 图）自动视为待生成。提示词由场景 headline/口播要点 + 固定风格尾缀（配置 assetStyle）构造，'
      + '无字红线内置于风格尾缀——AI 配图只做氛围层，绝不带文字。'
      + '典型顺序：film build 出分镜 → 本工具生成背景 → render。需要豆包 CLI 已登录（doubao auth status 验证）。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '集目录绝对路径。' },
        force: { type: 'boolean', description: '覆盖已生成的非占位背景图（默认 false 跳过）。' },
        scenes: { type: 'array', items: { type: 'string' }, description: '只生成指定 scene id（如 ["s02"]）；省略则全部场景。' },
        skipCover: { type: 'boolean', description: '跳过封面图（默认 false，封面一并生成）。' },
      },
      required: ['dir'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => {
        const lines = []
        if (value.generated.length > 0) lines.push(`已生成 ${value.generated.length} 张:`, ...value.generated.map((g) => `  ✓ ${g.sceneId} → ${g.file}`))
        if (value.skipped.length > 0) lines.push(`跳过 ${value.skipped.length} 张:`, ...value.skipped.map((s) => `  ○ ${s.sceneId} → ${s.file}（${s.reason}）`))
        if (value.failed.length > 0) lines.push(`失败 ${value.failed.length} 张:`, ...value.failed.map((f) => `  ✗ ${f.sceneId} → ${f.file}：${f.reason}`))
        if (value.filmUpdated) lines.push('film.json 已挂载 ref/bgRef 并更新素材清单（旧版备份 .bak）')
        if (value.generated.length > 0 || value.filmUpdated) lines.push('下一步: video_pipeline_render step=generate（背景图进工程）→ step=render。')
        if (value.failed.length > 0) lines.push('提示: 失败可单独重跑（scenes 参数只传失败的 scene id）；豆包未登录先 doubao auth status / login。')
        return text(lines.join('\n'))
      },
    },
    timeoutMs: 3_600_000,
    async execute(args, exec) {
      const dir = await requireDir(requireString(args, 'dir', 'dir'))
      const rawFilm = await readFilm(dir).catch(() => fail('缺少 film.json；先运行 video_pipeline_film action=build'))
      const film = normalizeFilm(rawFilm, { episode: parseEpisodeName(dir).episode, title: parseEpisodeName(dir).title })
      const doubao = splitCommand(config.doubaoCommand)
      const plans = planAssets(film, config.assetStyle).filter((p) => {
        if (p.kind === 'cover' && args?.skipCover === true) return false
        if (Array.isArray(args?.scenes) && args.scenes.length > 0 && !args.scenes.includes(p.sceneId)) return false
        return true
      })
      if (plans.length === 0) fail('没有待处理的场景（检查 scenes 过滤或 skipCover）')
      const generated = []
      const skipped = []
      const failed = []
      // v2.22 并行生成：场景间无依赖，按并发上限开 worker（豆包 CLI 有限流风险，默认 3）
      const concurrency = Math.max(1, Math.min(6, Number(config.assetConcurrency) || 3))
      const queue = plans.filter((p) => {
        // 先同步分流「已存在可跳过」的，剩下的进并行队列
        return true
      })
      const pending = []
      for (const plan of plans) {
        const full = path.join(dir, plan.file)
        let size = 0
        try {
          size = (await fs.stat(full)).size
        } catch { size = 0 }
        if (size >= ASSET_MIN_BYTES && args?.force !== true) {
          skipped.push({ sceneId: plan.sceneId, file: plan.file, reason: `已存在（${(size / 1024).toFixed(0)}KB），force 可覆盖` })
          continue
        }
        pending.push({ plan, full, hint: size > 0 && size < ASSET_MIN_BYTES ? '（占位桩自动重新生成）' : '' })
      }
      await ensureDir(path.join(dir, 'ai-assets'))
      const workers = Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
        while (pending.length > 0) {
          const item = pending.shift()
          if (item === undefined) break
          const { plan, full, hint } = item
          await ensureDir(path.dirname(full))
          // 提示词走 stdin（doubao -p -）：命令行传参经 cmd 垫片会被空格/括号拆词
          const result = await run(doubao.command, [...doubao.args, '-C', dir, '-p', '-'], {
            timeoutMs: 420_000, signal: exec.signal, input: plan.prompt,
          })
          let outSize = 0
          try {
            outSize = (await fs.stat(full)).size
          } catch { outSize = 0 }
          if (result.code !== 0 || outSize < ASSET_MIN_BYTES) {
            const tail = (result.stderr.trim() || result.stdout.trim()).split('\n').slice(-2).join('；')
            failed.push({ sceneId: plan.sceneId, file: plan.file, reason: `豆包未产出有效图片${hint}（${outSize}B）${tail ? `：${tail.slice(0, 160)}` : ''}` })
            continue
          }
          generated.push({ sceneId: plan.sceneId, file: plan.file, bytes: outSize })
        }
      })
      await Promise.all(workers)
      const order = new Map(plans.map((p, i) => [p.sceneId, i]))
      generated.sort((a, b) => (order.get(a.sceneId) ?? 0) - (order.get(b.sceneId) ?? 0))
      failed.sort((a, b) => (order.get(a.sceneId) ?? 0) - (order.get(b.sceneId) ?? 0))
      // 自动挂载：把生成/已存在的目标挂回 film.json（无论本轮是否新生成，保持 ref/bgRef 与文件一致）
      let filmUpdated = false
      const targets = planAssets(film, config.assetStyle)
      const valid = new Set([...generated.map((g) => g.sceneId), ...skipped.map((s) => s.sceneId)])
      for (const t of targets) {
        if (!valid.has(t.sceneId)) continue
        const scene = film.scenes.find((s) => s.id === t.sceneId)
        if (scene !== undefined && scene[t.refField] !== t.file) {
          scene[t.refField] = t.file
          filmUpdated = true
        }
      }
      if (filmUpdated) {
        const { backedUp } = await writeFilm(dir, film)
        await recordArtifact(dir, 'film.json', path.join(dir, 'film.json'), 'generated')
        await writeAssetManifest(dir, film, { probeDurationMs: (f) => probeDurationMs(config, f, exec?.signal) })
        void backedUp
      }
      return { generated, skipped, failed, filmUpdated }
    },
    presentCall: (args) => present('AI 背景图', args),
  }

  /* ------------------------------------------------------------------ */
  /* 5. video_pipeline_script_lock                                       */
  /* ------------------------------------------------------------------ */
  const scriptLockTool = {
    name: 'video_pipeline_script_lock',
    description:
      '环节 2：锁定口播稿。校验字数（默认 600–900 字非空白字符，可用 min/max 覆盖）后把稿件冻结为 script.locked.md，'
      + '并写入 script.lock.json（字数/哈希/时间）。锁定后配音与分镜都以它为准；改稿需 force 重锁，受影响的环节才需重跑。'
      + '稿件来源：text 参数直接传入，或读取 <dir>/script.draft.md（可用 file 覆盖）。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '集目录绝对路径。' },
        text: { type: 'string', description: '口播稿全文；省略时读取 script.draft.md。' },
        file: { type: 'string', description: '草稿文件路径，默认 <dir>/script.draft.md。' },
        min: { type: 'integer', description: '最少字数，默认取插件配置（600）。' },
        max: { type: 'integer', description: '最多字数，默认取插件配置（900）。' },
        force: { type: 'boolean', description: '已锁定且内容不同时允许重新锁定（默认 false 拒绝）。' },
      },
      required: ['dir'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => text(
        `${value.already ? '锁定稿未变化（幂等）' : '口播稿已锁定'}: ${value.locked}\n`
        + `字数 ${value.chars}（要求 ${value.min}–${value.max}），约 ${value.estMinutes} 分钟，段落 ${value.paragraphs}，哈希 ${value.sha256}\n`
        + '下一步: 运行 video_pipeline_tts 整段合成 voice.wav（固定讲师音色，禁止云端 TTS）。',
      ),
    },
    timeoutMs: 60_000,
    async execute(args) {
      const dir = await requireDir(requireString(args, 'dir', 'dir'))
      const min = Number.isInteger(args?.min) ? args.min : config.scriptMinChars
      const max = Number.isInteger(args?.max) ? args.max : config.scriptMaxChars
      let draft
      if (typeof args?.text === 'string' && args.text.trim() !== '') {
        draft = args.text
      } else {
        const draftPath = typeof args?.file === 'string' && args.file !== '' ? args.file : path.join(dir, 'script.draft.md')
        await requireFile(draftPath, '先写口播稿到 script.draft.md，或用 text 参数直接传入')
        draft = await readText(draftPath)
      }
      const chars = countChars(draft)
      if (chars < min || chars > max) {
        fail(`字数 ${chars} 超出要求 ${min}–${max}（中文口播约 180–220 字/分钟，对应 3–5 分钟）；请调整稿件或传 min/max 覆盖`)
      }
      const lockPath = path.join(dir, 'script.locked.md')
      let already = false
      if (await exists(lockPath)) {
        const current = await readText(lockPath)
        if (current === draft || current.trim() === draft.trim()) {
          already = true
        } else if (args?.force !== true) {
          fail('锁定稿已存在且内容不同；如确认改稿，传 force=true 重新锁定（配音、film.json、字幕等受影响环节需重跑）')
        }
      }
      if (!already) {
        await fs.writeFile(lockPath, draft, 'utf8')
      }
      const sha256 = shortSha(draft)
      const paragraphs = draft.split(/\n+/).map((line) => line.trim()).filter(Boolean).length
      const meta = {
        chars,
        paragraphs,
        sha256,
        lockedAt: new Date().toISOString(),
        estMinutes: Math.round((chars / 200) * 10) / 10,
      }
      await fs.writeFile(path.join(dir, 'script.lock.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8')
      return { locked: 'script.locked.md', already, min, max, ...meta }
    },
    presentCall: (args) => present('锁定口播稿', args),
  }

  /* ------------------------------------------------------------------ */
  /* 6. video_pipeline_tts                                               */
  /* ------------------------------------------------------------------ */
  const ttsTool = {
    name: 'video_pipeline_tts',
    description:
      '环节 3：配音。两种提供方（config.ttsProvider 切换）：'
      + "（'edge'）微软 Edge-TTS 云端（默认音色 zh-CN-YunxiNeural，效果自然；**内容会上传微软云端——涉密内容必须切回（'openai'）本地端点**）；"
      + "（'openai'）自托管 OpenAI 兼容端点 /v1/audio/speech（整段合成，素材不出内网）。"
      + '输出统一为 voice.wav（下游字幕/分镜/合成/工作台共用），返回 ffprobe 实测时长供 film 排轴。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '集目录绝对路径。' },
        voice: { type: 'string', description: '音色名。edge 模式默认取 edgeVoice（如 zh-CN-YunxiNeural）；openai 模式默认取 ttsVoice。' },
        model: { type: 'string', description: 'openai 模式：模型名，默认取插件配置 ttsModel。' },
        speed: { type: 'number', description: '语速调整，edge 模式支持 --rate（如 +10%/−10%），openai 模式 0.5–2。' },
      },
      required: ['dir'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => text(
        `配音完成: ${value.file}（${(value.bytes / 1024).toFixed(0)} KB，${value.durationMs === null ? '时长未知' : `${(value.durationMs / 1000).toFixed(1)} 秒`}）\n`
        + `提供方 ${value.provider} · 音色 ${value.voice}${value.model ? ` · 模型 ${value.model}` : ''}\n`
        + (value.provider === 'edge' ? '⚠ edge 为微软云端服务——涉密内容必须切回 openai 本地端点（config.ttsProvider）\n' : '')
        + '下一步: 试听确认后运行 video_pipeline_film action=build 编排分镜（时长已可用于排轴）；可选环节 video_pipeline_avatar 生成数字人小窗。',
      ),
    },
    timeoutMs: 1_200_000,
    async execute(args, exec) {
      const dir = await requireDir(requireString(args, 'dir', 'dir'))
      const scriptFile = path.join(dir, 'script.locked.md')
      await requireFile(scriptFile, '先运行 video_pipeline_script_lock 锁定口播稿')
      const script = await readText(scriptFile)
      const wavPath = path.join(dir, 'voice.wav')

      // ---- edge 模式：微软 Edge-TTS 云端（内容上传微软，涉密禁用） ----
      if (config.ttsProvider === 'edge') {
        const voice = typeof args?.voice === 'string' && args.voice !== '' ? args.voice : config.edgeVoice
        const textFile = path.join(dir, '.tts-input.txt')
        const mp3File = path.join(dir, '.tts-out.mp3')
        await fs.writeFile(textFile, script, 'utf8')
        const edgeArgs = [scriptPath('edge_tts_run.py'), voice, textFile, mp3File]
        if (Number.isFinite(args?.speed)) {
          const pct = Math.round((Number(args.speed) - 1) * 100)
          edgeArgs.push(String(pct >= 0 ? `+${pct}%` : `${pct}%`))
        }
        const result = await runChecked('Edge-TTS 配音', config.pythonPath, edgeArgs, { timeoutMs: 600_000, signal: exec.signal })
        const status = parseStatusJson(result.stdout, 'Edge-TTS 配音')
        await requireFile(mp3File, 'edge-tts 完成但未产出音频')
        // mp3 → pcm wav（下游统一格式：captions/工作台/合成）
        await runChecked('音轨转码', config.ffmpegPath, ['-y', '-i', mp3File, '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '1', wavPath], { timeoutMs: 120_000, signal: exec.signal })
        await fs.rm(textFile, { force: true })
        await fs.rm(mp3File, { force: true })
        await requireFile(wavPath, '转码后未产出 voice.wav')
        const durationMs = await probeDurationMs(config, wavPath, exec.signal)
        return {
          file: 'voice.wav',
          bytes: (await fs.stat(wavPath)).size,
          durationMs,
          provider: 'edge',
          voice,
          ...(status?.characters ? { characters: status.characters } : {}),
        }
      }

      // ---- openai 模式：自托管 OpenAI 兼容端点（默认架构路线） ----
      const voice = typeof args?.voice === 'string' && args.voice !== '' ? args.voice : config.ttsVoice
      const model = typeof args?.model === 'string' && args.model !== '' ? args.model : config.ttsModel
      const body = { model, voice, input: script, response_format: 'wav' }
      if (Number.isFinite(args?.speed)) body.speed = Math.min(2, Math.max(0.5, Number(args.speed)))
      let response
      try {
        response = await fetch(config.ttsEndpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...config.ttsHeaders },
          body: JSON.stringify(body),
          signal: AbortSignal.any([exec.signal, AbortSignal.timeout(900_000)]),
        })
      } catch (error) {
        if (error?.name === 'AbortError' && exec.signal.aborted) throw error
        fail(`无法连接 TTS 端点 ${config.ttsEndpoint}；确认本地 TTS 服务已启动，或在插件配置 ttsEndpoint（${error.message}）`)
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 400)
        fail(`TTS 请求失败 HTTP ${response.status}${detail === '' ? '' : `: ${detail}`}`)
      }
      const audio = Buffer.from(await response.arrayBuffer())
      if (audio.length < 1000) {
        fail(`TTS 返回内容异常（${audio.length} 字节）；请检查服务端日志与音色/模型配置`)
      }
      const wavWarning = audio.subarray(0, 4).toString('latin1') === 'RIFF'
        ? null
        : '返回内容不是 RIFF/WAV 头，若下游环节读取失败请检查 TTS 服务输出格式'
      await fs.writeFile(wavPath, audio)
      const durationMs = await probeDurationMs(config, wavPath, exec.signal)
      return {
        file: 'voice.wav',
        bytes: audio.length,
        durationMs,
        voice,
        model,
        ...(wavWarning === null ? {} : { warning: wavWarning }),
      }
    },
    presentCall: (args) => present('本地配音', args),
  }

  /* ------------------------------------------------------------------ */
  /* 7. video_pipeline_avatar（可选环节）                                 */
  /* ------------------------------------------------------------------ */
  const avatarTool = {
    name: 'video_pipeline_avatar',
    description:
      '可选环节：数字人小窗。调用插件配置 avatarCommand 命令模板（占位符 {image} {audio} {output} {dir}），'
      + '由一张人像 + voice.wav 生成唇形同步的 avatar-corner.mp4，合成时叠加到竖屏角落；PPT 画面仍是主体。'
      + '红线：人像优先用 AI 生成虚拟脸；用真人脸与声音须有书面授权；成片须做 AIGC 标识。建议只拿第 1 集验证效果。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '集目录绝对路径。' },
        image: { type: 'string', description: '人像图片路径（优先 AI 虚拟脸）。' },
        audio: { type: 'string', description: '驱动音频，默认 <dir>/voice.wav。' },
      },
      required: ['dir', 'image'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => text(
        `数字人小窗已生成: ${value.file}（${(value.bytes / 1048576).toFixed(1)} MB，用时 ${(value.elapsedMs / 1000).toFixed(0)} 秒）\n`
        + '审片重点: 唇形错位、牙齿发糊、眨眼是否自然。下一步: video_pipeline_film action=build（avatar.enabled=true）。',
      ),
    },
    timeoutMs: 3_600_000,
    async execute(args, exec) {
      const dir = await requireDir(requireString(args, 'dir', 'dir'))
      if (config.avatarCommand.trim() === '') {
        fail('未配置 avatarCommand。在插件配置中写入数字人推理命令模板（MuseTalk 等），支持占位符 {image} {audio} {output} {dir}；此环节为可选，跳过不影响成片')
      }
      const image = await requireFile(requireString(args, 'image', 'image'), '人像图片不存在')
      const audio = typeof args?.audio === 'string' && args.audio !== '' ? args.audio : path.join(dir, 'voice.wav')
      await requireFile(audio, '先运行 video_pipeline_tts 生成 voice.wav')
      const output = path.join(dir, 'avatar-corner.mp4')
      const line = buildAvatarLine(config.avatarCommand, { image, audio, output, dir }, (v) => `"${String(v).replace(/"/g, '\\"')}"`)
      const started = Date.now()
      const result = await runLine(line, { cwd: dir, timeoutMs: 3_300_000, signal: exec.signal })
      if (result.timedOut) throw new ProcessError('数字人推理超时（55 分钟）', result)
      if (result.code !== 0) {
        const tail = (result.stderr.trim() || result.stdout.trim()).split('\n').slice(-10).join('\n')
        fail(`数字人推理失败（退出码 ${result.code}）${tail === '' ? '' : `:\n${tail}`}`)
      }
      await requireFile(output, `命令执行完成但未产出 ${output}；请检查 avatarCommand 模板`)
      const stat = await fs.stat(output)
      return { file: 'avatar-corner.mp4', bytes: stat.size, elapsedMs: Date.now() - started }
    },
    presentCall: (args) => present('数字人小窗', args),
  }

  /* ------------------------------------------------------------------ */
  /* 8. video_pipeline_film                                              */
  /* ------------------------------------------------------------------ */
  const filmTool = {
    name: 'video_pipeline_film',
    description:
      '环节 5：分镜事实源 film.json（字幕已在环节 4 落地，appearAt 可取 captions.srt 句首时间实现音画对齐）。'
      + 'action=build 根据传入的分镜数组构建并校验后写入（已有的 film.json 自动备份为 .bak，同时生成 asset-manifest.json 素材哈希清单）；'
      + 'action=validate 读取现有文件，先按 v2 规范化（v1 的 card 字段自动映射为 kind）再校验，并核对素材清单哈希与配音实测时长；'
      + 'action=resync 按字幕真实时钟重对齐：时间轴缩放到配音实测时长、appearAt 吸附/按文本匹配字幕句首（默认只预览差异，apply=true 才写回）。'
      + '校验包含：kind 必须取自词汇表、画面来源文件存在、时间轴单调不重叠、字数/密度/快闪/空白段/叠卡 lint 规则、与配音时长覆盖比对。'
      + '它是全集唯一事实源——画面、字幕、合成都从它生成。'
      + `kind 词汇表（${KIND_TYPES.length} 种，只能用这些，严禁发明新类型）: ${KIND_LIST_TEXT}。`
      + 'v1 card 字段（cover/ppt/points/compare/end）兼容，构建时自动映射为 kind。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '集目录绝对路径。' },
        action: { type: 'string', enum: ['build', 'validate', 'resync'], description: 'build 构建写入；validate 只校验；resync 按字幕时钟重对齐。默认 validate。', default: 'validate' },
        apply: { type: 'boolean', description: '仅 resync：true 把对齐结果写回 film.json（自动备份），false 只预览差异。默认 false。' },
        film: {
          type: 'object',
          additionalProperties: true,
          description:
            'build 时的分镜负载：{ title?, theme?, chapters?: [{ label, startMs }], scenes: [{ id?, kind, startMs, endMs, '
            + 'accent?, seg?, dimAt?, ref?, bgRef?, leftRef?, rightRef?, headline?, subline?, notes?, '
            + 'bullets?: (string | { text, appearAt?, highlight? })[], params?, lintOff? }] }。'
            + '时间以配音实测时长为准；bullets 的 appearAt 优先取 captions.srt 对应句子的开始时间（毫秒）；'
            + 'ref 相对集目录，如 "ppt-pages/page-01.png" 或 "ai-assets/cover.png"；'
            + 'cover 消费 ref，versus-card 消费 leftRef/rightRef，其余内容卡用 bgRef 作氛围背景。',
        },
      },
      required: ['dir'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => {
        const head = value.written === true
          ? `film.json 已写入并通过校验（${value.stats.scenes} 镜，时间轴 ${(value.stats.timelineMs / 1000).toFixed(1)} 秒）${value.backedUp ? '，旧版已备份 film.json.bak' : ''}${value.manifestWritten ? '；asset-manifest.json 已更新' : ''}${value.templateUsed ? '；套用模板 ' + value.templateUsed + '（占位 {{...}} 必须替换后重跑 build）' : ''}`
          : value.resynced === true
            ? `resync 完成${value.applied ? '，已写回 film.json' : '（预览模式，未写回；确认后 apply=true）'}`
            : value.ok ? 'film.json 校验通过' : 'film.json 校验未通过，未写入'
        const lines = [head]
        if (Array.isArray(value.changes) && value.changes.length > 0) lines.push('对齐内容:', ...value.changes.map((c) => `  · ${c}`))
        if (value.errors.length > 0) lines.push('错误:', ...value.errors.map((e) => `  ✗ ${e}`))
        if (value.warnings.length > 0) lines.push('提醒:', ...value.warnings.map((w) => `  ! ${w}`))
        lines.push(value.ok || value.resynced === true ? '下一步: video_pipeline_render step=generate 生成渲染工程。' : '修正后重新运行本工具。')
        return text(lines.join('\n'))
      },
    },
    timeoutMs: 120_000,
    async execute(args, exec) {
      const dir = await requireDir(requireString(args, 'dir', 'dir'))
      const action = ['build', 'validate', 'resync'].includes(args?.action) ? args.action : 'validate'
      const names = parseEpisodeName(dir)
      const wav = path.join(dir, 'voice.wav')
      const probedMs = (await exists(wav)) ? await probeDurationMs(config, wav, exec.signal) : null
      if (action === 'validate') {
        const file = path.join(dir, 'film.json')
        await requireFile(file, '先运行 video_pipeline_film action=build')
        let raw
        try {
          raw = JSON.parse(await readText(file))
        } catch (error) {
          fail(`film.json 不是合法 JSON: ${error.message}`)
        }
        // v1 card 字段在此规范化（LEGACY_CARD_MAP 映射为 kind），校验与渲染共用同一路径
        const film = normalizeFilm(raw, {
          episode: names.episode,
          title: names.title,
          ...(probedMs === null ? {} : { durationMs: probedMs }),
        })
        const result = await validateFilm(film, dir)
        const legacyCount = countLegacyCards(raw)
        if (legacyCount > 0) {
          result.warnings.push(
            `检测到 ${legacyCount} 个 scene 使用 v1 card 字段，已按 LEGACY_CARD_MAP 映射为 kind 校验/渲染；`
            + '建议重跑 video_pipeline_film action=build 把 film.json 迁移为 v2 kind 格式',
          )
        }
        // P1-1：素材哈希链核对（清单缺失/内容变化/时长漂移 → 显式 warning，不静默）
        const manifestCheck = await checkAssetManifest(dir, film, { probeDurationMs: (f) => probeDurationMs(config, f, exec.signal), signal: exec.signal })
        result.warnings.push(...manifestCheck.warnings)
        // P1-3：引用了未确认（unverified）素材 → 非阻断提醒
        result.warnings.push(...await unverifiedMediaWarnings(dir, film))
        return { ok: result.ok, written: false, errors: result.errors, warnings: result.warnings, stats: result.stats }
      }
      if (action === 'resync') {
        const file = path.join(dir, 'film.json')
        await requireFile(file, '先运行 video_pipeline_film action=build')
        const srtFile = path.join(dir, 'captions.srt')
        await requireFile(srtFile, '先运行 video_pipeline_captions 生成字幕（resync 依赖字幕真实时钟）')
        let raw
        try {
          raw = JSON.parse(await readText(file))
        } catch (error) {
          fail(`film.json 不是合法 JSON: ${error.message}`)
        }
        const film = normalizeFilm(raw, {
          episode: names.episode,
          title: names.title,
          ...(probedMs === null ? {} : { durationMs: probedMs }),
        })
        const segments = parseSrt(await readText(srtFile))
        if (segments.length === 0) fail('captions.srt 没有可解析的字幕段')
        const { film: resynced, changes } = resyncFilmWithSubtitles(film, segments, { audioMs: probedMs ?? undefined })
        const applied = args?.apply === true
        if (!applied) {
          return { resynced: true, applied: false, ok: true, written: false, changes, errors: [], warnings: ['预览模式：确认差异后 apply=true 写回'] }
        }
        const result = await validateFilm(resynced, dir)
        if (!result.ok) return { resynced: true, applied: false, ok: false, written: false, changes, errors: result.errors, warnings: result.warnings }
        const { backedUp } = await writeFilm(dir, resynced)
        await writeAssetManifest(dir, resynced, { probeDurationMs: (f) => probeDurationMs(config, f, exec.signal), signal: exec.signal })
        await recordArtifact(dir, 'film.json', path.join(dir, 'film.json'), 'generated')
        return { resynced: true, applied: true, ok: true, written: true, backedUp, changes, errors: [], warnings: result.warnings }
      }
      if (args?.film === undefined || args.film === null || typeof args.film !== 'object' || Array.isArray(args.film)) {
        // v2.21 分镜模板：film 缺省时可用 template 套用内置结构（占位 {{...}} 需替换后重跑 build）
        if (typeof args?.template === 'string' && args.template !== '') {
          const tplFile = path.join(PKG_DIR, 'templates', `${path.basename(args.template)}.json`)
          let tpl
          try {
            tpl = JSON.parse(await readText(tplFile))
          } catch {
            fail(`分镜模板不存在: ${args.template}（templates/ 目录下按文件名引用）`)
          }
          const { _meta, ...tplFilm } = tpl
          args.film = tplFilm
        } else {
          fail('action=build 需要 film 参数（分镜负载对象），或传 template 套用内置分镜模板')
        }
      }
      const legacyInput = countLegacyCards(args.film)
      const usedTemplate = typeof args?.template === 'string' && args.template !== '' ? args.template : null
      const film = normalizeFilm(args.film, {
        episode: names.episode,
        title: names.title,
        ...(probedMs === null ? {} : { durationMs: probedMs }),
      })
      const result = await validateFilm(film, dir)
      if (legacyInput > 0) {
        result.warnings.push(
          `已把 ${legacyInput} 个 v1 card 字段映射为 kind（ppt/points→bullet-reveal，compare→versus-card 等）；`
          + '写入的 film.json 为 v2 kind 格式',
        )
      }
      if (!result.ok) {
        return { ok: false, written: false, errors: result.errors, warnings: result.warnings, stats: result.stats, ...(usedTemplate ? { templateUsed: usedTemplate } : {}) }
      }
      const { backedUp } = await writeFilm(dir, film)
      // P1-1：构建即固证——素材哈希清单 + 状态链登记（上游 voice.wav 变化会触发下游降级）
      await writeAssetManifest(dir, film, { probeDurationMs: (f) => probeDurationMs(config, f, exec.signal), signal: exec.signal })
      await recordArtifact(dir, 'film.json', path.join(dir, 'film.json'), 'generated')
      return { ok: true, written: true, backedUp, manifestWritten: true, errors: [], warnings: result.warnings, stats: result.stats, ...(usedTemplate ? { templateUsed: usedTemplate } : {}) }
    },
    presentCall: (args) => present(`分镜 ${args?.action === 'build' ? '构建' : args?.action === 'resync' ? '对齐' : '校验'}`, args),
  }

  /* ------------------------------------------------------------------ */
  /* 9. video_pipeline_media（素材池管理）                                */
  /* ------------------------------------------------------------------ */
  const mediaTool = {
    name: 'video_pipeline_media',
    description:
      '素材池管理：用户把本地视频/图片放入 <集目录>/media-pool/，本工具自动索引、语义匹配并推荐到 film.json 分镜中。'
      + '素材状态机（P1-3）：unverified（默认，未人工确认）/ reuse_supplied（已确认复用，tag 即确认）/ unsupported / not_needed；'
      + 'not_needed·unsupported 不进匹配候选，validate 会对引用中的 unverified 素材做非阻断提醒。'
      + 'action=scan 扫描 media-pool/ 并生成 media-index.json（ffprobe 提取元数据，视频自动提取缩略图）；'
      + 'action=list 列出已索引素材（可按 type/tag/status/keyword 过滤）；'
      + 'action=match 对单段口播文案匹配最合适的素材；'
      + 'action=auto_assign 读取 script.locked.md，逐段语义分析后自动为每段推荐素材，输出带 ref/bgRef 的 film.json scenes 草稿；'
      + 'action=tag 打标签/写描述/设置 status（打标即确认复用）。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['scan', 'list', 'match', 'auto_assign', 'tag'],
          description: '操作类型。',
          default: 'list',
        },
        dir: { type: 'string', description: '集目录绝对路径。scan/auto_assign 必须；list/match/tag 若省略则只操作内存数据（需配合 indexData）。' },
        text: { type: 'string', description: 'match 时用的口播文案片段。' },
        type: { type: 'string', enum: ['image', 'video'], description: 'list/match 时过滤素材类型。' },
        tag: { type: 'string', description: 'list 时按标签过滤。' },
        status: { type: 'string', enum: MEDIA_STATUSES, description: 'list 时按状态过滤；tag 时设置素材状态（unverified/reuse_supplied/unsupported/not_needed）。' },
        keyword: { type: 'string', description: 'list 时关键词模糊过滤。' },
        id: { type: 'string', description: 'tag 时指定素材 ID。' },
        tags: { type: 'array', items: { type: 'string' }, description: 'tag 时设置的新标签数组。' },
        description: { type: 'string', description: 'tag 时设置的新描述。' },
        preferField: { type: 'string', enum: ['bgRef', 'ref'], description: 'auto_assign 时优先填入的字段（默认 bgRef）。', default: 'bgRef' },
      },
      required: ['action'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => {
        const action = _args?.action ?? 'list'
        if (action === 'scan') {
          return text(`素材池扫描完成: 新增 ${value.added} 个, 更新 ${value.updated} 个, 删除 ${value.removed} 个\n总计 ${value.total} 个素材已索引\n下一步: 可运行 action=list 查看, 或 action=auto_assign 自动匹配到分镜。`)
        }
        if (action === 'list') {
          const lines = value.items.map((it) => {
            const meta = it.type === 'video' ? `${(it.durationMs / 1000).toFixed(1)}s ${it.width ?? 0}x${it.height ?? 0}` : `${it.width ?? 0}x${it.height ?? 0}`
            const badge = it.status === 'reuse_supplied' ? '✓已确认' : it.status === 'unverified' ? '?未确认' : `×${it.status}`
            return `  [${it.type}] ${it.id} · ${meta} · ${badge} · "${it.description ?? ''}" · tags:[${(it.tags ?? []).join(', ')}]`
          })
          const unverified = value.items.filter((it) => (it.status ?? 'unverified') === 'unverified').length
          return text(`素材池共 ${value.total} 个（过滤后 ${value.items.length}，其中未确认 ${unverified}）\n${lines.join('\n')}\n状态机：tag 打标/写描述即确认复用（reuse_supplied）；not_needed/unsupported 不进匹配候选。`)
        }
        if (action === 'match') {
          const lines = value.results.map((r, i) => `  ${i + 1}. ${r.id} (${r.type}) score=${r.matchScore} matched=[${r.matchedKeywords.join(', ')}] · ${r.path}`)
          return text(`素材匹配结果（top ${value.results.length}）:\n${lines.join('\n')}`)
        }
        if (action === 'auto_assign') {
          const lines = value.assignments.map((a) => `  [${a.sceneId}] kind=${a.kind} · ${a.mediaPath ? `matched=${a.mediaPath}(${a.score}${a.status ? `,${a.status}` : ''})` : 'no-match'} · "${a.text.slice(0, 30)}${a.text.length > 30 ? '…' : ''}"`)
          const lintLines = []
          if (value.lint !== undefined) {
            if (value.lint.errors.length > 0) lintLines.push('草稿 lint 错误（build 前必须逐镜替换 {{...}} 占位并提炼 ≤24 字词块）:', ...value.lint.errors.slice(0, 12).map((e) => `  ✗ ${e}`))
            if (value.lint.warnings.length > 0) lintLines.push('草稿 lint 提醒:', ...value.lint.warnings.slice(0, 8).map((w) => `  ! ${w}`))
          }
          return text(`自动匹配完成（共 ${value.assignments.length} 段；unverified 素材填入后需确认：video_pipeline_media action=tag）:\n${lines.join('\n')}\n\nfilm.json scenes 草稿已生成，共 ${value.scenes.length} 镜（口播原文在各镜 notes，占位文案必须替换后才能通过 build 校验）。${lintLines.length > 0 ? `\n${lintLines.join('\n')}\n` : ''}请审核并提炼文案后运行 video_pipeline_film action=build 写入。`)
        }
        if (action === 'tag') {
          return text(`素材已更新: ${value.id}\nstatus: ${value.status ?? 'unverified'}\ntags: [${(value.tags ?? []).join(', ')}]\ndescription: ${value.description ?? ''}`)
        }
        return text(JSON.stringify(value, null, 2))
      },
    },
    timeoutMs: 300_000,
    async execute(args, exec) {
      const action = args?.action ?? 'list'

      if (action === 'scan') {
        const dir = await requireDir(requireString(args, 'dir', 'dir'))
        const result = await scanMediaPool(dir, { ffprobePath: config.ffprobePath, ffmpegPath: config.ffmpegPath })
        return { added: result.added, updated: result.updated, removed: result.removed, total: result.items.length }
      }

      if (action === 'list') {
        const dir = typeof args?.dir === 'string' ? args.dir : ''
        const poolDir = dir ? path.join(dir, 'media-pool') : ''
        const index = poolDir ? await readMediaIndex(poolDir) : { items: [] }
        const items = listMedia(index, {
          type: args?.type,
          tag: args?.tag,
          status: MEDIA_STATUSES.includes(args?.status) ? args.status : undefined,
          keyword: args?.keyword,
        })
        return { total: index.items.length, items }
      }

      if (action === 'match') {
        const text = requireString(args, 'text', 'text')
        const dir = typeof args?.dir === 'string' ? args.dir : ''
        const poolDir = dir ? path.join(dir, 'media-pool') : ''
        const index = poolDir ? await readMediaIndex(poolDir) : { items: [] }
        const { results } = matchMediaForSegment(text, index, { type: args?.type, limit: 5 })
        return { results }
      }

      if (action === 'auto_assign') {
        const dir = await requireDir(requireString(args, 'dir', 'dir'))
        const poolDir = path.join(dir, 'media-pool')
        const index = await readMediaIndex(poolDir)

        // 读取口播稿
        const scriptFile = path.join(dir, 'script.locked.md')
        await requireFile(scriptFile, '先运行 video_pipeline_script_lock 锁定口播稿')
        const script = await readText(scriptFile)

        // 语义分析口播稿
        const segments = await analyzeScript(script)

        // 语义动效推荐（复用现有能力）
        const motionSegments = segments.map((s) => ({
          text: s.text,
          kind: s.bestKind,
          accent: s.accent,
          startMs: s.startMs,
          endMs: s.endMs,
        }))

        // 素材匹配
        const matchResults = matchMediaForSegments(motionSegments, index)

        // 构建 scenes 草稿（含素材分配）。
        // P2-3：headline/bullets 不再用口播原句切片（违反「禁止整句上画面」+ 自我违反 lint），
        // 改为 {{...}} 可检测占位标记——lint 的 placeholderPatterns 会把它们报成 error，
        // 强制在 action=build 前完成提炼，杜绝占位文案混进成片。
        const baseScenes = motionSegments.map((seg, i) => {
          const id = `s${String(i + 1).padStart(2, '0')}`
          const scene = {
            id,
            kind: seg.kind,
            startMs: seg.startMs,
            endMs: seg.endMs,
            accent: seg.accent,
            headline: `{{s${i + 1}主标题待提炼}}`,
            bullets: [
              { text: `{{s${i + 1}要点1待提炼≤24字}}` },
              { text: `{{s${i + 1}要点2待提炼≤24字}}` },
              { text: `{{s${i + 1}要点3待提炼≤24字}}` },
            ],
            notes: seg.text,
          }
          return scene
        })

        const assignedScenes = autoAssignMediaToScenes(baseScenes, matchResults, {
          preferField: args?.preferField === 'ref' ? 'ref' : 'bgRef',
        })

        // 补充封面和结尾
        const coverScene = {
          id: 's00',
          kind: 'cover',
          startMs: 0,
          endMs: 3000,
          headline: '{{封面主标题待提炼}}',
          subline: '{{封面副标题待提炼}}',
        }
        // 尝试给封面也匹配素材
        const coverMatch = matchMediaForSegment(script.slice(0, 60), index, { limit: 1 })
        if (coverMatch.results[0]) coverScene.ref = coverMatch.results[0].path

        const endScene = {
          id: `s${String(assignedScenes.length + 1).padStart(2, '0')}`,
          kind: 'end',
          startMs: assignedScenes.length > 0 ? assignedScenes[assignedScenes.length - 1].endMs : 0,
          endMs: (assignedScenes.length > 0 ? assignedScenes[assignedScenes.length - 1].endMs : 0) + 3000,
          headline: '{{结尾行动号召待提炼}}',
          subline: '{{感谢语待提炼}}',
        }

        const allScenes = [coverScene, ...assignedScenes, endScene]

        const assignments = assignedScenes.map((s, i) => ({
          sceneId: s.id,
          kind: s.kind,
          text: motionSegments[i]?.text ?? '',
          mediaPath: s.ref ?? s.bgRef ?? null,
          score: s.mediaMatch?.score ?? 0,
          keywords: s.mediaMatch?.keywords ?? [],
          status: s.mediaMatch?.status ?? null,
        }))

        // P2-3：草稿必须过自己的 lint，结果随返回值透出（不静默）。
        // 口播原文整句放在 notes（不上画面）；占位标记会被 lint 报 error，
        // 提示 AI 在 build 前逐镜提炼 ≤24 字词块。
        const draftFilm = normalizeFilm({ scenes: allScenes })
        const draftLint = await lintFilm(draftFilm, dir)
        return {
          assignments,
          scenes: allScenes,
          lint: { ok: draftLint.ok, errors: draftLint.errors, warnings: draftLint.warnings },
        }
      }

      if (action === 'tag') {
        const dir = await requireDir(requireString(args, 'dir', 'dir'))
        const poolDir = path.join(dir, 'media-pool')
        const id = requireString(args, 'id', 'id')
        const item = await tagMedia(poolDir, id, {
          tags: Array.isArray(args?.tags) ? args.tags : undefined,
          description: typeof args?.description === 'string' ? args.description : undefined,
          status: MEDIA_STATUSES.includes(args?.status) ? args.status : undefined,
        })
        return item
      }

      fail(`未知 action: ${action}`)
    },
    presentCall: (args) => present(`素材池 ${args?.action ?? 'list'}`, args),
  }

  /* ------------------------------------------------------------------ */
  /* 10. video_pipeline_render                                           */
  /* ------------------------------------------------------------------ */
  const renderTool = {
    name: 'video_pipeline_render',
    description:
      '环节 6：代码渲染。step=generate 由 film.json 生成 HyperFrames 竖屏工程（render/index.html，WAAPI 动效：淡入/轻推/字卡弹出，并复制画面资产）；'
      + 'step=check 运行 hyperframes check 静态+运行时审计；'
      + 'step=preview 低成本预览（draft 质量渲到 render/preview.mp4，附 poster.png 封面帧与 contact.png 每镜一格联络表，给人工预览确认用，不作为成片）；'
      + 'step=render 渲染无声画面 render/video.mp4（正式渲染前应先预览确认）；'
      + 'step=all 顺序执行 generate+check+render。工程再生成判断基于哈希对账（render/.render-state.json）：film 未变则跳过，工程被手工修改则保留待 force 确认。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '集目录绝对路径。' },
        step: { type: 'string', enum: ['generate', 'check', 'preview', 'render', 'all'], description: '执行哪一步，默认 all。preview=低成本预览（draft+联络表）。', default: 'all' },
        quality: { type: 'string', enum: ['draft', 'high'], description: '渲染质量，默认取插件配置 renderQuality（high）；preview 恒为 draft。' },
        force: { type: 'boolean', description: '强制重新生成 render/index.html，覆盖手工修改。' },
      },
      required: ['dir'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => {
        const lines = []
        if (value.generated === true) lines.push(`渲染工程已生成: render/index.html（复制资产 ${value.assetsCopied} 个）`)
        if (value.generatedKept === true) lines.push('render/index.html 已存在但未记录为本工具生成（或已手工修改），保留现有工程；确认后 force=true 重新生成')
        if (value.checked === true) lines.push('hyperframes check 通过')
        if (value.previewPath !== undefined) {
          lines.push(`低成本预览已生成: ${value.previewPath}（draft${value.previewBytes !== undefined ? `，${(value.previewBytes / 1048576).toFixed(1)} MB` : ''}）`)
          lines.push(`预览凭据: ${value.posterPath ?? 'render/poster.png'}（封面帧）${value.contactPath !== undefined ? ` + ${value.contactPath}（每镜一格联络表）` : ''}`)
          lines.push('人工预览确认后: video_pipeline_status confirm=[render/preview.mp4] 标记 preview_verified；然后 step=render 正式渲染。')
        } else if (value.videoPath !== undefined) {
          lines.push(`无声画面已渲染: ${value.videoPath}（${(value.bytes / 1048576).toFixed(1)} MB${value.durationMs === null ? '' : `，${(value.durationMs / 1000).toFixed(1)} 秒`}）`)
          lines.push('下一步: 人工预览确认后 video_pipeline_compose 合成交付。')
        } else if (value.checked === true) {
          lines.push('下一步: 预览确认后运行 step=render。')
        } else {
          lines.push('下一步: 运行 step=check 审计，预览确认后 step=render。')
        }
        if (value.warnings !== undefined && value.warnings.length > 0) lines.push('提醒:', ...value.warnings.map((w) => `  ! ${w}`))
        return text(lines.join('\n'))
      },
    },
    timeoutMs: 2_700_000,
    async execute(args, exec) {
      const dir = await requireDir(requireString(args, 'dir', 'dir'))
      const step = ['generate', 'check', 'preview', 'render', 'all'].includes(args?.step) ? args.step : 'all'
      const quality = args?.quality === 'draft' ? 'draft' : config.renderQuality === 'draft' ? 'draft' : 'high'
      const rawFilm = await readFilm(dir).catch(() => fail('缺少 film.json；先运行 video_pipeline_film action=build'))
      // v1 card 字段在此规范化（LEGACY_CARD_MAP 映射为 kind）——校验与渲染共用同一路径，
      // 防止老格式静默落入 default 渲染分支
      const names = parseEpisodeName(dir)
      const wav = path.join(dir, 'voice.wav')
      const probedMs = (await exists(wav)) ? await probeDurationMs(config, wav, exec.signal) : null
      const film = normalizeFilm(rawFilm, {
        episode: names.episode,
        title: names.title,
        ...(probedMs === null ? {} : { durationMs: probedMs }),
      })
      const legacyCount = countLegacyCards(rawFilm)
      const renderDir = path.join(dir, 'render')
      const indexPath = path.join(renderDir, 'index.html')
      const stateFile = path.join(renderDir, '.render-state.json')
      const warnings = []
      if (legacyCount > 0) {
        warnings.push(
          `film.json 含 ${legacyCount} 个 v1 card 字段，已按 LEGACY_CARD_MAP 映射为 kind 渲染；`
          + '建议重跑 video_pipeline_film action=build 迁移为 v2 kind 格式',
        )
      }
      const validation = await validateFilm(film, dir)
      if (!validation.ok) fail(`film.json 校验未通过:\n${validation.errors.join('\n')}`)
      const out = { generated: false, generatedKept: false, checked: false, warnings }
      const filmHash = shortSha(JSON.stringify(film))
      const doGenerate = async () => {
        let generate = true
        if ((await exists(indexPath)) && args?.force !== true) {
          const current = await fs.readFile(indexPath, 'utf8').catch(() => null)
          let state = null
          try {
            state = JSON.parse(await fs.readFile(stateFile, 'utf8'))
          } catch { state = null }
          if (typeof current === 'string' && state !== null && typeof state === 'object'
            && typeof state.indexHash === 'string' && typeof state.filmHash === 'string') {
            const untouched = state.indexHash === shortSha(current)
            if (untouched) {
              // 工程未被手工修改：film 未变则跳过（幂等），变了才重新生成
              generate = state.filmHash !== filmHash
            } else {
              // 工程被手工修改：保留，等用户 force 确认
              generate = false
              out.generatedKept = true
            }
          } else {
            // 无生成状态记录（旧版本产出或来源不明）：不覆盖，待确认
            generate = false
            out.generatedKept = true
          }
        }
        if (generate) {
          const { copied } = await generateComposition({ film, dir, renderDir, warnings })
          out.generated = true
          out.assetsCopied = copied.length
          const fresh = await fs.readFile(indexPath, 'utf8').catch(() => '')
          await fs.writeFile(stateFile, JSON.stringify({
            filmHash,
            indexHash: shortSha(fresh),
            updatedAt: new Date().toISOString(),
          }, null, 2) + '\n', 'utf8').catch(() => {})
          // P1-2：状态链登记（工程依赖 film.json，film 变化会触发下游降级）
          await recordArtifact(dir, 'render/index.html', indexPath, 'generated')
        }
      }
      const hf = splitCommand(config.hyperframesCommand)
      const doCheck = async () => {
        await requireFile(indexPath, '先运行 step=generate')
        await runChecked('hyperframes check', hf.command, [...hf.args, 'check'], {
          cwd: renderDir, timeoutMs: 900_000, signal: exec.signal,
        })
        out.checked = true
      }
      const doRender = async () => {
        // v2.23 预览确认门禁：正式渲染前，draft 预览必须处于 preview_verified
        // （工作台「✅ 确认预览」或 status confirm=[render/preview.mp4]）。
        // 每次 film/预览重出后确认自动降级——保证「确认好内容后才进入下一环节」。
        const previewStages = await artifactStages(dir)
        const previewStage = previewStages['render/preview.mp4']?.stage
        if (previewStage !== 'preview_verified') {
          fail(
            '预览未确认，正式渲染被门禁拦截。\n'
            + `当前预览状态: ${previewStage ?? '无预览（先 step=preview 出预览）'}\n`
            + '确认方式二选一：\n'
            + '  ① 打开工作台（video_pipeline_workbench）核对内容后点「✅ 确认预览」；\n'
            + '  ② video_pipeline_status confirm=[render/preview.mp4]',
          )
        }
        const videoPath = path.join(renderDir, 'video.mp4')
        await runChecked('hyperframes render', hf.command, [...hf.args, 'render', '--quality', quality, '--output', 'video.mp4'], {
          cwd: renderDir, timeoutMs: 2_400_000, signal: exec.signal,
        })
        await requireFile(videoPath, 'hyperframes render 未产出 video.mp4')
        const stat = await fs.stat(videoPath)
        if (stat.size === 0) fail('渲染产出的 video.mp4 是空文件')
        // P1-2：状态链登记（无声画面依赖工程 + film.json）
        await recordArtifact(dir, 'render/video.mp4', videoPath, 'generated')
        out.videoPath = 'render/video.mp4'
        out.bytes = stat.size
        out.durationMs = await probeDurationMs(config, videoPath, exec.signal)
      }
      // P1-6：低成本预览——draft 渲染 + 封面帧 + 每镜一格联络表，preview_verified 的凭据物
      const doPreview = async () => {
        await doGenerate()
        const previewPath = path.join(renderDir, 'preview.mp4')
        await runChecked('hyperframes preview render', hf.command, [...hf.args, 'render', '--quality', 'draft', '--output', 'preview.mp4'], {
          cwd: renderDir, timeoutMs: 2_400_000, signal: exec.signal,
        })
        await requireFile(previewPath, 'hyperframes render 未产出 preview.mp4')
        const previewStat = await fs.stat(previewPath)
        if (previewStat.size === 0) fail('渲染产出的 preview.mp4 是空文件')
        const firstScene = Array.isArray(film.scenes) && film.scenes.length > 0 ? film.scenes[0] : null
        const posterT = firstScene ? ((firstScene.startMs + firstScene.endMs) / 2 / 1000).toFixed(3) : '0.200'
        const mids = (film.scenes ?? []).slice(0, 24).map((s) => Math.round(((s.startMs + s.endMs) / 2) / 1000 * 30))
        // 封面帧与联络表彼此独立（都只读 preview.mp4）→ 并行抽取（v2.22 执行效率）
        const contactTask = (async () => {
          if (mids.length === 0) return
          const cols = Math.min(4, mids.length)
          const rows = Math.ceil(mids.length / cols)
          const select = `select='eq(n,${mids.join(')+eq(n,')})',scale=216:384,tile=${cols}x${rows}`
          await runChecked('预览联络表', config.ffmpegPath, [
            '-y', '-i', 'preview.mp4', '-vf', select, '-frames:v', '1', '-update', '1', 'contact.png',
          ], { cwd: renderDir, timeoutMs: 180_000, signal: exec.signal })
          out.contactPath = 'render/contact.png'
        })()
        await runChecked('预览封面帧', config.ffmpegPath, [
          '-y', '-ss', posterT, '-i', 'preview.mp4', '-frames:v', '1', '-q:v', '3', 'poster.png',
        ], { cwd: renderDir, timeoutMs: 120_000, signal: exec.signal })
        await contactTask
        await requireFile(path.join(renderDir, 'poster.png'), '未产出 poster.png')
        out.previewPath = 'render/preview.mp4'
        out.previewBytes = previewStat.size
        out.posterPath = 'render/poster.png'
        await recordArtifact(dir, 'render/preview.mp4', previewPath, 'generated')
      }
      if (step === 'generate') await doGenerate()
      else if (step === 'check') await doCheck()
      else if (step === 'preview') await doPreview()
      else if (step === 'render') await doRender()
      else {
        await doGenerate()
        await doCheck()
        await doRender()
      }
      return out
    },
    presentCall: (args) => present(`代码渲染 ${args?.step ?? 'all'}`, args),
  }

  /* ------------------------------------------------------------------ */
  /* 10b. video_pipeline_workbench（预览工作台，环节 6.5）                */
  /* ------------------------------------------------------------------ */
  const workbenchTool = {
    name: 'video_pipeline_workbench',
    description:
      '环节 6.5 预览工作台：由 film.json + captions.srt + render/preview.mp4 生成交互式工作台，并启动本地回调服务（仅绑定 127.0.0.1 + 随机 token 路径），在浏览器打开服务 URL。'
      + '用户可逐镜预览动效与音轨（preview.mp4 与 voice.wav/BGM 同步播放）、七轨时间轴（字幕/要点/场景卡/背景图/配音/BGM/音效）点选跳转、'
      + '**「保存修改并重出预览」一键闭环**：点击后服务端校验并覆盖 film.json（自动备份 .bak）→ 重建渲染工程 → 渲染 draft 预览 → 重建工作台，页面自动刷新即见效果；'
      + '也可双击图层块就地模态编辑、右侧表单面板编辑、导出 film.json 手动备份。确认后 status confirm=[render/preview.mp4] → step=render 正式渲染。'
      + '动效音效层尚未实现（旁白/BGM/静音分层契约），音效事件可先标注进 scene.sfx 数据层，工作台支持口播与 BGM 两轨同步预览。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '集目录绝对路径。' },
        open: { type: 'boolean', description: '启动后在系统默认浏览器打开工作台 URL（默认 true）。' },
        force: { type: 'boolean', description: '重启工作台服务（默认复用仍在运行的实例）。' },
      },
      required: ['dir'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => text(
        `预览工作台: ${value.url}\n`
        + `场景 ${value.scenes} 个 · 字幕句 ${value.sentences} 条 · 预览视频${value.hasPreview ? '已挂载' : '缺失（先 render step=preview）'} · 口播${value.hasVoice ? '已同步' : '缺失'}${value.hasBgm ? ' · BGM 已同步' : ''}\n`
        + (value.reused ? '工作台服务复用中（未重启）。' : '工作台服务已启动（仅 127.0.0.1 本地监听）。')
        + '\n用户点「💾 保存修改并重出预览」即自动覆盖 film.json（备份 .bak）→ 重建工程 → 重出 draft 预览并自动刷新页面；服务端校验失败会拒绝写入并显示原因。\n'
        + '确认流程: 满意后 status confirm=[render/preview.mp4] → render step=render → compose。',
      ),
    },
    timeoutMs: 120_000,
    async execute(args) {
      const dir = await requireDir(requireString(args, 'dir', 'dir'))
      const result = await generateWorkbench(dir, { bgmPath: config.bgmPath, serveBase: '__WORKBENCH_SERVER__' })
      const stateFile = path.join(dir, 'render', '.workbench-server.json')
      let reused = false
      let state = null
      try {
        state = JSON.parse(await fs.readFile(stateFile, 'utf8'))
      } catch { state = null }
      if (state && state.pid && state.port && state.token && args?.force !== true) {
        const alive = await run('node', ['-e', `process.kill(${state.pid}, 0); console.log('alive')`], { timeoutMs: 5000 }).catch(() => null)
        if (alive !== null && alive.code === 0 && /alive/.test(alive.stdout)) {
          // 服务存活：通知其重建工作台页面缓存（同步最新 film.json/字幕）
          await run('node', ['-e', `fetch('http://127.0.0.1:${state.port}/wb-${state.token}/rebuild', { method: 'POST' }).then(() => console.log('rebuilt')).catch(() => process.exit(1))`], { timeoutMs: 15_000 }).catch(() => {})
          reused = true
        }
      }
      if (!reused) {
        if (state && state.pid && process.platform === 'win32') {
          await run('taskkill', ['/pid', String(state.pid), '/t', '/f'], { timeoutMs: 10_000 }).catch(() => {})
        } else if (state && state.pid) {
          try { process.kill(state.pid) } catch { /* already dead */ }
        }
        const serverScript = scriptPath('workbench-server.mjs')
        const cfg = JSON.stringify({ hyperframesCommand: config.hyperframesCommand, bgmPath: config.bgmPath })
        const token = 'wb' + shortSha(dir + String(Date.now()))
        const { spawn } = await import('node:child_process')
        const child = spawn(process.execPath, [serverScript, dir, token, cfg], { detached: true, stdio: 'ignore', windowsHide: true })
        child.unref()
        for (let i = 0; i < 25; i++) {
          await new Promise((r) => setTimeout(r, 400))
          try {
            state = JSON.parse(await fs.readFile(stateFile, 'utf8'))
            const ping = await run('node', ['-e', `fetch('http://127.0.0.1:${state.port}/wb-${state.token}/ping').then(r => r.json()).then(j => { if (!j.ok) process.exit(1) }).catch(() => process.exit(1))`], { timeoutMs: 4000 })
            if (ping.code === 0) break
          } catch { /* 未就绪继续等待 */ }
        }
      }
      if (!state || !state.port) fail('工作台服务启动失败（检查 node 可用性；可 force=true 重试）')
      const url = `http://127.0.0.1:${state.port}/wb-${state.token}/`
      if (args?.open !== false) {
        const { spawn: spawnOpen } = await import('node:child_process')
        if (process.platform === 'win32') spawnOpen('cmd', ['/d', '/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
        else if (process.platform === 'darwin') spawnOpen('open', [url], { detached: true, stdio: 'ignore' }).unref()
        else spawnOpen('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
      }
      return { ...result, url, reused }
    },
    presentCall: (args) => present('预览工作台', args),
  }

  /* ------------------------------------------------------------------ */
  /* 10. video_pipeline_captions                                         */
  /* ------------------------------------------------------------------ */
  const captionsTool = {
    name: 'video_pipeline_captions',
    description:
      '环节 4：字幕对齐（先于分镜）。用 faster-whisper 本地转录 voice.wav 生成 captions.srt（按真实音频对齐，不按脚本估算），'
      + '并输出词级时间戳 captions-words.json（word clock，借鉴 video-talkcraft 字级配音同步）——'
      + '渲染层据词级时钟做词级高亮（scene.wordHighlight=true 的 bullet-reveal 逐词脉冲）。'
      + '转录不依赖画面，所以排在分镜之前——环节 5 构建 film.json 时，bullets 的 appearAt 才有真实字幕句首可取；'
      + '配音重合成后重跑本环节，再用 video_pipeline_film action=resync 把分镜对齐新时钟。'
      + '生成后必须人工校对术语、数字与错别字——培训字幕错一个术语就是事故。校对后直接编辑 captions.srt 即可，合成时按现文件烧录。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '集目录绝对路径。' },
        model: { type: 'string', description: 'whisper 模型，默认取插件配置 whisperModel（small）。' },
        language: { type: 'string', description: '语言代码，默认取插件配置 whisperLanguage（zh）。' },
        words: { type: 'boolean', description: '是否输出词级时间戳 captions-words.json（默认 true；词级高亮的前提）。' },
      },
      required: ['dir'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => text(
        `字幕已生成: ${value.file}（${value.segments} 段，音频 ${(value.durationMs / 1000).toFixed(1)} 秒，用时 ${(value.elapsedMs / 1000).toFixed(0)} 秒）`
        + (value.wordCount > 0 ? `\n词级时钟: captions-words.json（${value.wordCount} 词）——scene.wordHighlight=true 时 bullet-reveal 逐词脉冲高亮` : '\n词级时钟: 未生成（wordClock 不可用，词级高亮自动跳过）')
        + '\n请人工校对术语、数字与错别字（直接编辑 captions.srt）；校对后先运行 video_pipeline_film action=build 或 resync（appearAt 取字幕句首），再 video_pipeline_render。',
      ),
    },
    timeoutMs: 2_700_000,
    async execute(args, exec) {
      const dir = await requireDir(requireString(args, 'dir', 'dir'))
      const wav = path.join(dir, 'voice.wav')
      await requireFile(wav, '先运行 video_pipeline_tts 生成 voice.wav')
      const srt = path.join(dir, 'captions.srt')
      const model = typeof args?.model === 'string' && args.model !== '' ? args.model : config.whisperModel
      const language = typeof args?.language === 'string' && args.language !== '' ? args.language : config.whisperLanguage
      const withWords = args?.words !== false
      const wordsPath = path.join(dir, 'captions-words.json')
      const started = Date.now()
      const runArgs = [scriptPath('whisper_srt.py'), wav, srt, '--model', model, '--language', language]
      if (withWords) runArgs.push('--words', wordsPath)
      const result = await runChecked('字幕转录', config.pythonPath, runArgs, {
        timeoutMs: 2_400_000, signal: exec.signal,
      })
      const status = parseStatusJson(result.stdout, '字幕转录')
      await requireFile(srt, '转录完成但未写出 captions.srt')
      // P1-2：状态链登记（captions.srt 依赖 voice.wav，配音重合成会触发降级）
      await recordArtifact(dir, 'captions.srt', srt, 'generated')
      if (withWords && (await exists(wordsPath))) {
        await recordArtifact(dir, 'captions-words.json', wordsPath, 'generated')
      }
      return {
        file: 'captions.srt',
        segments: status.segments ?? 0,
        durationMs: status.durationMs ?? 0,
        wordCount: status.words ?? 0,
        elapsedMs: Date.now() - started,
      }
    },
    presentCall: (args) => present('字幕对齐', args),
  }

  /* ------------------------------------------------------------------ */
  /* 11. video_pipeline_compose                                          */
  /* ------------------------------------------------------------------ */
  const composeTool = {
    name: 'video_pipeline_compose',
    description:
      '环节 7：合成与交付。FFmpeg 合成 render/video.mp4（无声画面）+ voice.wav：存在 avatar-corner.mp4 时叠加角落小窗，'
      + `烧录校对后的 captions.srt（样式全集统一），可选已授权 BGM 做 ducking，整体归一化到目标响度（默认 ${config.loudness} LUFS），`
      + '输出 1080×1920、30fps、H.264、yuv420p、+faststart 的 <集目录名>_9x16.mp4。成片归档本目录，不接任何外部分发通道。'
      + '合成后运行 video_pipeline_verify 做自动核验（响度实测/抽帧/字幕抽查）——本工具返回的 loudness 是目标值不是实测值。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '集目录绝对路径。' },
        bgm: { type: 'string', description: '已授权背景音乐文件；默认取插件配置 bgmPath，省略或为空则不加。' },
        burnSubtitles: { type: 'boolean', description: '是否烧录 captions.srt（默认 true，需文件已校对）。' },
        loudness: { type: 'number', description: `目标响度 LUFS，默认取插件配置（当前 ${config.loudness}）。` },
      },
      required: ['dir'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => text(
        `成片已交付: ${value.file}（${(value.bytes / 1048576).toFixed(1)} MB${value.durationMs === null ? '' : `，${(value.durationMs / 1000).toFixed(1)} 秒`}）\n`
        + `1080×1920 30fps H.264 · 响度目标 ${value.loudness} LUFS（实测请运行 video_pipeline_verify） · 字幕${value.burnedSubtitles ? '已烧录' : '未烧录'} · ${value.usedBgm ? '含 BGM（ducking）' : '无 BGM'} · ${value.usedAvatar ? '含数字人小窗' : '无数字人'}\n`
        + '下一步: video_pipeline_verify 自动核验 + 人工看片；如需返工，改对应环节产物后重跑该环节即可，不必整集重跑。',
      ),
    },
    timeoutMs: 2_700_000,
    async execute(args, exec) {
      const dir = await requireDir(requireString(args, 'dir', 'dir'))
      const video = path.join(dir, 'render', 'video.mp4')
      await requireFile(video, '先运行 video_pipeline_render 渲染无声画面')
      const voice = path.join(dir, 'voice.wav')
      await requireFile(voice, '缺少 voice.wav')
      // P2-4：终态时长一致性——失配超阈值直接拒绝合成（禁止静默产出冻结尾帧/黑场）
      const voiceMs = await probeDurationMs(config, voice, exec.signal)
      const videoMs = await probeDurationMs(config, video, exec.signal)
      if (voiceMs !== null && videoMs !== null && Math.abs(videoMs - voiceMs) > 1000) {
        let timelineHint = ''
        const filmFile = path.join(dir, 'film.json')
        if (await exists(filmFile)) {
          try {
            const f = normalizeFilm(JSON.parse(await readText(filmFile)), { episode: parseEpisodeName(dir).episode, title: parseEpisodeName(dir).title })
            const timelineMs = Math.max(0, ...(f.scenes ?? []).map((s) => s.endMs))
            if (Math.abs(timelineMs - voiceMs) > 500) {
              timelineHint = `film.json 时间轴终点 ${(timelineMs / 1000).toFixed(1)}s ≠ 配音 ${(voiceMs / 1000).toFixed(1)}s，先 video_pipeline_film action=resync；`
            }
          } catch { /* film.json 坏损时跳过该诊断 */ }
        }
        fail(
          `render/video.mp4 时长 ${(videoMs / 1000).toFixed(1)}s 与 voice.wav ${(voiceMs / 1000).toFixed(1)}s 失配超过 1s，拒绝合成`
          + `（视频短于配音会冻结尾帧、长于配音会黑场）。${timelineHint}否则确认 render/ 工程为最新后重跑 video_pipeline_render step=render`,
        )
      }
      const burn = args?.burnSubtitles === undefined ? config.burnSubtitles : args.burnSubtitles === true
      const srt = path.join(dir, 'captions.srt')
      if (burn) await requireFile(srt, '先运行 video_pipeline_captions 并人工校对；或传 burnSubtitles=false')
      const avatar = path.join(dir, 'avatar-corner.mp4')
      const usedAvatar = await exists(avatar)
      const bgmPath = typeof args?.bgm === 'string' && args.bgm !== '' ? args.bgm : config.bgmPath
      const usedBgm = bgmPath !== '' && (await exists(bgmPath))
      const loudness = Number.isFinite(args?.loudness) ? Number(args.loudness) : config.loudness

      // v2.19 音效混音：收集各 scene.sfx 事件 → 集目录 sfx/<name>.mp3 混入（adelay 对齐 + amix）
      // 音效文件缺失或 name 无文件时跳过并警告（不阻断合成）
      let filmScenes = []
      try {
        filmScenes = normalizeFilm(JSON.parse(await readText(path.join(dir, 'film.json')))).scenes ?? []
      } catch { /* 无 film.json 时跳过音效 */ }
      let sfxInputs = []
      const sfxWarnings = []
      for (const s of filmScenes) {
        for (const [qi, fx] of (s.sfx ?? []).entries()) {
          const name = typeof fx.name === 'string' && fx.name !== '' ? fx.name : 'pop'
          // 查找顺序：集目录 sfx/<name>.mp3（用户自备）→ 包内默认 CC0 音效包 sfx-default/<name>.mp3
          let file = path.join(dir, 'sfx', `${name}.mp3`)
          let fsize = 0
          try { fsize = (await fs.stat(file)).size } catch { fsize = 0 }
          if (fsize <= 1000) {
            file = path.join(PKG_DIR, 'sfx-default', `${name}.mp3`)
            try { fsize = (await fs.stat(file)).size } catch { fsize = 0 }
          }
          if (fsize > 1000) sfxInputs.push({ file: path.relative(dir, file), atMs: Number(fx.atMs) || 0, key: `${s.id}[${qi}]` })
          else if (!sfxWarnings.some((w) => w.includes(name))) sfxWarnings.push(`音效 "${name}" 无有效文件（集目录 sfx/ 或默认包均无），已跳过`)
        }
      }

      const inputs = ['-i', 'render/video.mp4', '-i', 'voice.wav']
      const filters = []
      /* 底部固定字幕黑条 100px，深色沉浸风格 */
      let vchain = '[0:v]scale=1080:1920:force_original_aspect_ratio=decrease,'
        + 'pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,'
        + 'drawbox=y=ih-100:color=black@1:width=iw:height=100:t=fill[base]'
      if (usedAvatar) {
        inputs.push('-i', 'avatar-corner.mp4')
        const avatarIndex = inputs.length / 2 - 1
        vchain += `;[${avatarIndex}:v]scale=${config.avatarWidth}:-2[avt];`
          + `[base][avt]overlay=W-w-${config.avatarMargin}:H-h-${config.avatarMargin}:eof_action=pass[baseav]`
      }
      let vout = usedAvatar ? '[baseav]' : '[base]'
      // proc.js 已改为直接 spawn（不走 cmd /S shell），不再需要 caret 转义——
      // 旧转义会把 ASS 颜色 &H… 弄成 ^&H…，libass 解析失败按黑色处理 → 黑字打在黑条上不可见
      const subtitleStyle = config.subtitleStyle
      if (burn) {
        filters.push(vchain)
        filters.push(`${vout}subtitles=captions.srt:force_style='${subtitleStyle}'[vout]`)
      } else {
        filters.push(`${vchain.replace(/\[(baseav|base)\]$/, '[vout]')}`)
      }
      // loudnorm 的 TP 参数合法范围是 [-9, 0]（新版 FFmpeg 强校验），兜底/配置越界时夹回
      const tpRaw = Number.isFinite(config.loudnessTP) ? config.loudnessTP : -9
      const tp = Math.min(0, Math.max(-9, tpRaw))
      const lra = Number.isFinite(config.loudnessLRA) ? config.loudnessLRA : 2
      // 音频链（v2.19）：口播(+BGM ducking) →（有音效时 amix）→ loudnorm → [aout]。
      // 无音效时保持原简单链（不引入 [voice] 标签，避免无源引用）
      const voiceParts = []
      if (usedBgm) {
        inputs.push('-i', path.isAbsolute(bgmPath) ? bgmPath : path.relative(dir, bgmPath))
        const bgmIndex = inputs.length / 2 - 1
        voiceParts.push(
          `[${bgmIndex}:a]volume=${Math.min(1, Math.max(0, Number(config.bgmVolume) || 0.18))}[bgmraw];`,
          '[bgmraw][1:a]sidechaincompress=threshold=0.02:ratio=8:attack=25:release=400[bgmduck];',
          '[1:a][bgmduck]amix=inputs=2:duration=first[voice]',
        )
      }
      if (sfxInputs.length > 0) {
        for (const fx of sfxInputs) {
          inputs.push('-i', fx.file)
        }
        const voiceIn = usedBgm ? '[voice]' : '[1:a]'
        const mixIns = [voiceIn]
        sfxInputs.forEach((fx, i) => {
          const idx = inputs.length / 2 - sfxInputs.length + i
          const delayMs = Math.max(0, Math.round(fx.atMs))
          // v2.25（借鉴 Overlay Studio export-sfx）：音效裁到 3.2s + 尾部淡出，
          // 防止长音效跨过后续事件节拍
          voiceParts.push(`[${idx}:a]atrim=0:3.2,afade=t=out:st=2.7:d=0.5,volume=0.8,adelay=${delayMs}:all=1[sfx${i}]`)
          mixIns.push(`[sfx${i}]`)
        })
        voiceParts.push(`${mixIns.join('')}amix=inputs=${mixIns.length}:duration=first:normalize=0[voice]`)
      }
      const voiceOut = sfxInputs.length > 0 ? '[voice]' : (usedBgm ? '[voice]' : '[1:a]')
      const achain = [...voiceParts, `${voiceOut}loudnorm=I=${loudness}:TP=${tp}:LRA=${lra}[aout]`].join(';')
      filters.push(achain)
      const finalName = `${path.basename(dir)}_9x16.mp4`
      const args2 = [
        '-y', ...inputs,
        '-filter_complex', filters.join(';'),
        '-map', '[vout]', '-map', '[aout]',
        '-c:v', 'libx264', '-preset', 'medium', '-crf', String(config.crf),
        '-r', '30', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '192k',
        '-movflags', '+faststart',
        finalName,
      ]
      await runChecked('FFmpeg 合成', config.ffmpegPath, args2, {
        cwd: dir, timeoutMs: 2_400_000, signal: exec.signal,
      })
      const finalPath = path.join(dir, finalName)
      await requireFile(finalPath, 'FFmpeg 未产出成片')
      const stat = await fs.stat(finalPath)
      if (stat.size === 0) fail('合成产出是空文件')
      // P1-2：状态链登记（成片依赖 render/video.mp4 + captions.srt；上游变化自动降级）
      await recordArtifact(dir, FINAL_KEY, finalPath, 'generated')
      return {
        file: finalName,
        bytes: stat.size,
        durationMs: await probeDurationMs(config, finalPath, exec.signal),
        loudness,
        burnedSubtitles: burn,
        usedBgm,
        usedAvatar,
        mixedSfx: sfxInputs.length,
        ...(sfxWarnings.length > 0 ? { warnings: sfxWarnings } : {}),
      }
    },
    presentCall: (args) => present('合成交付', args),
  }

  /* ------------------------------------------------------------------ */
  /* 11b. video_pipeline_verify（成片自动核验，环节 8）                    */
  /* ------------------------------------------------------------------ */
  const verifyTool = {
    name: 'video_pipeline_verify',
    description:
      '环节 8：成片自动核验。对最新的 *_9x16.mp4 做：ffprobe 容器/流事实（1080×1920、30fps、音轨）、'
      + `ebur128 实测响度 vs 目标（默认 ${config.loudness} LUFS）、按 film.json 时间轴逐镜三点抽帧（黑帧/动效活性/冻结怀疑）、`
      + '底部字幕条烧录抽查；报告落盘 verify-report.json。自动化核验与人工看片分开记录、不互相替代：'
      + 'action=inspect 自动检查；action=accept 在人工看片确认后把成片标记为 encoded_output_verified 归档。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '集目录绝对路径。' },
        action: { type: 'string', enum: ['inspect', 'accept'], description: 'inspect 自动核验（默认）；accept 人工看片确认后归档标记。', default: 'inspect' },
      },
      required: ['dir'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => {
        if (value.accepted === true) {
          return text(`成片已人工验收归档: ${value.file}\n状态链: encoded_output_verified（verify-report.json 保留自动核验证据）`)
        }
        const rows = value.checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}${c.hint === undefined ? '' : `\n  → ${c.hint}`}`)
        return text([
          `成片自动核验: ${value.file}（抽帧 ${value.framesSampled} 点，报告 verify-report.json）`,
          ...rows,
          '',
          value.ok
            ? '自动核验全部通过。注意：这只证明自动化检查项达标，人工看片仍是必做环节；看片确认后 action=accept 归档，然后 video_pipeline_evolve action=record 记录本轮经验（进化闭环）。'
            : '存在未通过项，请按明细人工确认或返工对应环节；返工解决后别忘了 video_pipeline_evolve action=record 把教训沉淀进知识库。',
        ].join('\n'))
      },
    },
    timeoutMs: 600_000,
    async execute(args, exec) {
      const dir = await requireDir(requireString(args, 'dir', 'dir'))
      const action = args?.action === 'accept' ? 'accept' : 'inspect'
      const entries = (await fs.readdir(dir)).filter((name) => name.endsWith('_9x16.mp4'))
      if (entries.length === 0) fail('未找到成片 *_9x16.mp4；先运行 video_pipeline_compose')
      if (action === 'accept') {
        let newest = { name: '', mtime: 0 }
        for (const name of entries) {
          const stat = await fs.stat(path.join(dir, name))
          if (stat.mtimeMs > newest.mtime) newest = { name, mtime: stat.mtimeMs }
        }
        const notes = await confirmArtifacts(dir, [{ key: FINAL_KEY, file: newest.name, stage: 'encoded_output_verified' }])
        return { accepted: true, file: newest.name, notes }
      }
      // inspect：有 film.json 就按时间轴抽帧，没有则均匀采样
      let film = null
      try {
        film = normalizeFilm(JSON.parse(await readText(path.join(dir, 'film.json'))), { episode: parseEpisodeName(dir).episode, title: parseEpisodeName(dir).title })
      } catch { film = null }
      const report = await verifyFinalVideo(dir, { config, signal: exec.signal, film, loudnessTarget: config.loudness })
      // 自动核验通过 → 状态链记录 auto_verified（与人工验收分开）
      if (report.ok) {
        await recordArtifact(dir, FINAL_KEY, path.join(dir, report.file), 'auto_verified')
      }
      return { ...report, accepted: false }
    },
    presentCall: (args) => present(`成片核验 ${args?.action ?? 'inspect'}`, args),
  }

  /* ------------------------------------------------------------------ */
  /* 12. video_pipeline_motion（语义动效库）                              */
  /* ------------------------------------------------------------------ */
  const motionTool = {
    name: 'video_pipeline_motion',
    description:
      '语义动效库：根据口播文案内容自动推荐 kind 动效卡，或管理/扩展动效库。'
      + 'action=analyze 分析口播稿每段语义并推荐 kind+accent（推荐命中会计入使用统计）；'
      + 'action=recommend 对单段文案推荐最佳 kind；'
      + 'action=list 列出现有语义动效条目（可按 family/kind/keyword 过滤，附 kind 使用统计）；'
      + 'action=stats 查看 kind 使用效果统计（used/hit/miss/hitRate，来自推荐命中与复盘回写）；'
      + 'action=add 添加新的语义动效条目到库中；'
      + 'action=update 按 id 修改现有条目（只覆盖传入字段，matchedKinds 必须取自词汇表）；'
      + 'action=remove 按 id 删除条目（自动清理 kindSemanticMap/accentSemanticMap 悬空引用）；'
      + 'action=import 用户文件导入入口：把条目写在 JSON 文件（默认系列根 motion-custom.json，数组或 {entries:[...]} 格式，每条与 add 同构），一键校验批量导入；'
      + 'action=talkcraft 口播动效配方卡目录（v2.8，源自 video-talkcraft 108 卡）：按 keyword/semantic(26 词封闭词表)/input(人/V/图/截图/文/界/场)/category 过滤检索，'
      + '每张卡带实现要点与建议 kind；analyze/recommend 也会自动附加匹配的参考配方卡。配方卡只作节奏与构图参考，画面仍由本流水线 kind 卡渲染，不照抄其 Remotion 源码；'
      + 'action=diagnose 对单句文案输出详细语义分析（调试用）；'
      + 'action=batch_add 从视频分析结果批量添加语义动效（提炼自参考视频）。'
      + '推荐排序带使用效果反馈加权：复盘验证有效（hit）的 kind 小幅加分、翻车（miss）的减分，语义匹配仍主导。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['analyze', 'recommend', 'list', 'stats', 'talkcraft', 'add', 'update', 'remove', 'import', 'diagnose', 'batch_add'],
          description: '操作类型。',
          default: 'list',
        },
        text: { type: 'string', description: 'analyze/recommend/diagnose 用的文案文本。' },
        dir: { type: 'string', description: 'analyze 时读取 script.locked.md 的集目录（与 text 二选一）。' },
        family: { type: 'string', description: 'list 过滤：家族名称。' },
        kind: { type: 'string', description: 'list/recommend 过滤：kind 类型。' },
        id: { type: 'string', description: 'update/remove 时指定的条目 id（如 mask-reveal、comic-panel）。' },
        file: { type: 'string', description: 'import：用户维护的 JSON 条目文件路径（绝对或相对当前目录）。省略时用 root（或 dir 的上级）下的 motion-custom.json。' },
        mode: { type: 'string', enum: ['skip', 'overwrite'], description: 'import：条目 id 已存在时 skip 跳过（默认）或 overwrite 覆盖传入字段。', default: 'skip' },
        keyword: { type: 'string', description: 'list/talkcraft 过滤：关键词模糊匹配。' },
        semantic: { type: 'string', description: 'talkcraft 过滤：26 词封闭语义词表之一（如 数据/对比/强调/金句）。' },
        input: { type: 'string', enum: ['人', 'V', '图', '截图', '文', '界', '场'], description: 'talkcraft 过滤：镜头输入类型（人=人物出镜，V=B-roll，图=图片，截图=界面截图，文=纯文字，界=界面自演，场=转场）。' },
        category: { type: 'string', description: 'talkcraft 过滤：分类（字幕花字/数据信息图/素材呈现/人物互动/转场结构/强调标注/运镜）。' },
        limit: { type: 'integer', description: 'talkcraft 返回条数上限，默认 20。' },
        entry: {
          type: 'object',
          description: 'add/update 时的条目。add：{ type: "atom"|"composite", id, name, family?, mechanism?, expression[], keywords[], matchedKinds[], priority? }（复合用 combination/for 代替 mechanism/expression/keywords）；update：只需 id + 要改的字段。',
        },
        entries: {
          type: 'array',
          description: 'batch_add 时的批量条目数组：[{ id, name, keywords[], matchedKinds[], sampleTexts[] }]',
        },
        excludeKinds: { type: 'array', items: { type: 'string' }, description: 'recommend 时排除的 kind 列表。' },
        defaultAccent: { type: 'string', description: 'recommend 默认 accent。', default: 'blue' },
      },
      required: ['action'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => {
        const action = _args?.action ?? 'list'
        if (action === 'analyze') {
          const lines = value.segments.map((s, i) => {
            const alts = s.alternatives.join('/')
            return `[${i + 1}] ${s.kind}(${s.accent}) · "${s.text.slice(0, 40)}${s.text.length > 40 ? '…' : ''}" · 备选: ${alts}`
          })
          const tcLines = Array.isArray(value.talkcraft) && value.talkcraft.length > 0
            ? ['参考配方卡（talkcraft，取其节奏/构图要点配 kind 参数，不照抄源码）:', ...value.talkcraft.map((c) => `  · ${c.slug}「${c.title}」[${c.category}] ${c.oneliner.slice(0, 60)}… → 建议 ${c.suggestedKinds.slice(0, 3).join('/')}`)]
            : []
          const annoLine = value.annotation !== undefined ? `语义标注已落盘: ${value.annotation.file}（${value.annotation.sentences} 句，film 构建前必读，可人工修正后以文件为准）` : ''
          return text(`语义分析完成（共 ${value.segments.length} 段，总时长 ${(value.totalMs / 1000).toFixed(1)} 秒）\n${lines.join('\n')}${tcLines.length > 0 ? `\n${tcLines.join('\n')}` : ''}${annoLine !== '' ? `\n${annoLine}` : ''}`)
        }
        if (action === 'recommend') {
          const tcLines = Array.isArray(value.talkcraft) && value.talkcraft.length > 0
            ? `\n参考配方卡: ${value.talkcraft.map((c) => `${c.slug}「${c.title}」→ ${c.suggestedKinds.slice(0, 2).join('/')}`).join('；')}`
            : ''
          return text(`推荐 kind: ${value.kind}(${value.accent})\n理由: ${value.reason}\n备选: ${value.alternatives.join(' / ')}${tcLines}`)
        }
        if (action === 'list') {
          const atoms = value.atoms.map((a) => `  · ${a.id}: ${a.name} [${a.family}] → ${a.matchedKinds.join(', ')}`).join('\n')
          const comps = value.composites.map((c) => `  · ${c.id}: ${c.name} → ${c.matchedKinds.join(', ')}`).join('\n')
          const stats = (value.kindStats !== undefined && Object.keys(value.kindStats).length > 0)
            ? `\nkind 使用统计（${Object.keys(value.kindStats).length} 种有用过，详情 action=stats）`
            : ''
          return text(`语义动效库 v${value.meta.version}\n原子语义（${value.atoms.length}）:\n${atoms}\n复合叙事（${value.composites.length}）:\n${comps}${stats}`)
        }
        if (action === 'stats') {
          if (value.entries.length === 0) {
            return text('暂无 kind 使用统计（推荐命中与复盘回写会自动累计；查看 action=stats）')
          }
          const lines = value.entries.map((s) => {
            const rate = s.hitRate === null ? '未评级' : `${(s.hitRate * 100).toFixed(0)}%`
            return `  · ${s.kind}: 用 ${s.used} 次 · 有效 ${s.hit} / 翻车 ${s.miss}（${rate}）`
          })
          return text(`kind 使用效果统计（按使用次数排序）:\n${lines.join('\n')}\n说明: hit 来自复盘 outcome=success 的回写，miss 来自 failure；推荐排序自动按（hit−miss）小幅加权。`)
        }
        if (action === 'talkcraft') {
          if (Array.isArray(value.words)) {
            // 文本匹配模式
            const lines = value.cards.map((c) => `  · ${c.slug}「${c.title}」[${c.category}] score=${c.matchScore} ${c.oneliner.slice(0, 70)}… → 建议 ${c.suggestedKinds.slice(0, 3).join('/') || '无'}`)
            return text(`口播语义命中: ${value.words.map((w) => `${w.word}(+${w.score})`).join('、') || '无'}\n参考配方卡 top ${value.cards.length}:\n${lines.join('\n') || '  无'}\n溯源: 各卡 source.demo 在线画廊`)
          }
          const lines = value.cards.map((c) => `  · ${c.slug}「${c.title}」[${c.category}/${c.priority}/${c.energy}] → ${c.suggestedKinds.slice(0, 3).join('/') || '无'}\n    ${c.oneliner}`)
          return text(`talkcraft 配方卡目录：共 ${value.total} 张，命中 ${value.matched} 张（过滤后展示 ${value.cards.length}）\n${lines.join('\n')}\n26 词语义: 钩子/论点/例证/数据/对比/列举/定义/步骤/转折/设问/金句/标题/引用/自我介绍/介绍他人/号召/时间地点/空间叙事/机制/选择/过程演示/章节/转场/强调/氛围/结尾；输入: 人/V/图/截图/文/界/场`)
        }
        if (action === 'update') {
          return text(`已修改: ${value.updatedId}（${value.type}）\n${JSON.stringify(value.entry, null, 2)}`)
        }
        if (action === 'remove') {
          return text(value.removed === null
            ? `未找到条目 ${_args?.id ?? ''}`
            : `已删除: ${value.removed.id}（${value.removed.type}）"${value.removed.name}"${value.cleaned.length > 0 ? `；同步清理引用: ${value.cleaned.join('、')}` : ''}`)
        }
        if (action === 'import') {
          const lines = [
            `导入完成: ${value.file}`,
            `新增 ${value.added.length} 条${value.added.length > 0 ? `（${value.added.join('、')}）` : ''}；覆盖 ${value.updated.length} 条${value.updated.length > 0 ? `（${value.updated.join('、')}）` : ''}；跳过 ${value.skipped.length} 条`,
          ]
          if (value.skipped.length > 0) lines.push('跳过明细:', ...value.skipped.map((s) => `  ○ ${s.id || '(无 id)'}: ${s.reason}`))
          lines.push('导入模板: [{ "type": "atom", "id": "my-motion", "name": "我的动效语义", "keywords": ["关键词"], "matchedKinds": ["bullet-reveal"] }]（复合用 type:"composite" + combination/for）。导入后可用 action=update/remove 继续维护。')
          return text(lines.join('\n'))
        }
        if (action === 'add') {
          return text(`已添加语义动效: ${value.addedId}\n库版本: ${value.meta.version}\n更新时间: ${value.meta.lastUpdated}`)
        }
        if (action === 'diagnose') {
          const atoms = value.topAtoms.map((a) => `  · ${a.name}(+${a.score})`).join('\n')
          const kinds = value.kindRecommendations.map((k) => `  · ${k.kind}(+${k.score}): ${k.reason}`).join('\n')
          return text(`语义诊断: "${value.text.slice(0, 40)}${value.text.length > 40 ? '…' : ''}"\naccent: ${value.accent}\n原子语义:\n${atoms}\n推荐 kind:\n${kinds}`)
        }
        if (action === 'batch_add') {
          return text(`批量添加完成:\n成功: ${value.added.join('、') || '无'}\n跳过: ${value.skipped.join('、') || '无'}`)
        }
        return text(JSON.stringify(value, null, 2))
      },
    },
    timeoutMs: 60_000,
    async execute(args) {
      const action = args?.action ?? 'list'

      if (action === 'analyze') {
        let script = ''
        if (typeof args?.text === 'string' && args.text.trim() !== '') {
          script = args.text
        } else if (typeof args?.dir === 'string' && args.dir !== '') {
          const dir = await requireDir(args.dir)
          const lockPath = path.join(dir, 'script.locked.md')
          await requireFile(lockPath, '先运行 video_pipeline_script_lock 锁定口播稿')
          script = await readText(lockPath)
        } else {
          fail('analyze 需要 text 或 dir 参数')
        }
        const segments = await analyzeScript(script)
        // v2.5 反馈闭环输入：推荐命中计入使用统计（仅计数不评级）
        await recordKindUsage(segments.map((s) => s.bestKind), 'used').catch(() => {})
        // v2.8 talkcraft：附加匹配的口播动效参考配方卡（实现要点/节奏参考）
        const talkcraft = await matchTalkcraftForText(script, 3).catch(() => ({ words: [], cards: [] }))
        // v2.9 语义标注落盘（借鉴 talkcraft SHOTBOOK 上游）：dir 模式下写 semantic-annotation.json，
        // 逐句语义词+建议 kind 可 diff 可人工修正，film 构建前必读
        let annotation = null
        if (typeof args?.dir === 'string' && args.dir !== '') {
          const perSentenceWords = await Promise.all(segments.map(async (s) => {
            const m = await matchTalkcraftForText(s.text, 1).catch(() => ({ words: [] }))
            return m.words
          }))
          annotation = await saveSemanticAnnotation(await requireDir(args.dir), segments, perSentenceWords).catch(() => null)
        }
        const totalMs = segments.length > 0 ? segments[segments.length - 1].endMs : 0
        return {
          segments: segments.map((s) => ({
            text: s.text,
            startMs: s.startMs,
            endMs: s.endMs,
            kind: s.bestKind,
            accent: s.accent,
            alternatives: s.kindRecommendations.slice(1, 4).map((r) => r.kind),
            topAtom: s.topAtoms[0]?.name ?? '',
          })),
          totalMs,
          talkcraft: talkcraft.cards,
          ...(annotation !== null ? { annotation } : {}),
        }
      }

      if (action === 'recommend') {
        const text = requireString(args, 'text', 'text')
        const result = await recommendKinds(text, {
          excludeKinds: Array.isArray(args?.excludeKinds) ? args.excludeKinds : [],
          defaultAccent: typeof args?.defaultAccent === 'string' ? args.defaultAccent : 'blue',
        })
        // v2.5 反馈闭环输入：推荐命中计入使用统计（仅计数不评级）
        await recordKindUsage([result.kind], 'used').catch(() => {})
        // v2.8 talkcraft：附加匹配的参考配方卡
        const talkcraft = await matchTalkcraftForText(text, 2).catch(() => ({ words: [], cards: [] }))
        return { ...result, talkcraft: talkcraft.cards }
      }

      if (action === 'stats') {
        return { entries: await kindStatsSummary() }
      }

      if (action === 'talkcraft') {
        if (typeof args?.text === 'string' && args.text.trim() !== '') {
          return await matchTalkcraftForText(args.text, Number.isInteger(args?.limit) ? args.limit : 3)
        }
        return await searchTalkcraft({
          keyword: typeof args?.keyword === 'string' ? args.keyword : undefined,
          semantic: typeof args?.semantic === 'string' ? args.semantic : undefined,
          input: typeof args?.input === 'string' ? args.input : undefined,
          category: typeof args?.category === 'string' ? args.category : undefined,
          limit: args?.limit,
        })
      }

      if (action === 'update') {
        if (!args?.entry || typeof args.entry !== 'object') fail('update 需要 entry 参数（必含 id + 要修改的字段）')
        return await updateAtlasEntry(args.entry)
      }

      if (action === 'remove') {
        return await removeAtlasEntry(requireString(args, 'id', 'id'))
      }

      if (action === 'import') {
        // 用户添加入口：条目写在 JSON 文件里，一键校验批量导入。
        // 文件定位优先级：file 显式路径 > root/motion-custom.json > dir 上级（系列根）/motion-custom.json
        let file = ''
        if (typeof args?.file === 'string' && args.file !== '') {
          file = path.isAbsolute(args.file) ? args.file : path.resolve(args.file)
        } else if (typeof args?.root === 'string' && args.root !== '') {
          file = path.join(args.root, MOTION_IMPORT_FILENAME)
        } else if (typeof args?.dir === 'string' && args.dir !== '') {
          file = path.join(path.dirname(path.resolve(args.dir)), MOTION_IMPORT_FILENAME)
        } else {
          fail('import 需要 file（JSON 文件路径）或 root/dir（取系列根下的 motion-custom.json）')
        }
        if (!(await exists(file))) {
          fail(`导入文件不存在: ${file}。用户添加入口：把动效条目写进该文件（数组或 { "entries": [...] }，每条 { type: "atom"|"composite", id, name, keywords[], matchedKinds[] }，matchedKinds 只能用词汇表 25 种），再运行 action=import`)
        }
        const mode = args?.mode === 'overwrite' ? 'overwrite' : 'skip'
        return await importAtlasFromFile(file, { mode })
      }

      if (action === 'list') {
        const result = await listAtlas({
          family: typeof args?.family === 'string' ? args.family : undefined,
          kind: typeof args?.kind === 'string' ? args.kind : undefined,
          keyword: typeof args?.keyword === 'string' ? args.keyword : undefined,
        })
        return result
      }

      if (action === 'add') {
        if (!args?.entry || typeof args.entry !== 'object') fail('add 需要 entry 参数')
        const atlas = await extendAtlas(args.entry)
        return { addedId: args.entry.id, meta: atlas._meta }
      }

      if (action === 'diagnose') {
        const text = requireString(args, 'text', 'text')
        return await diagnoseText(text)
      }

      if (action === 'batch_add') {
        if (!Array.isArray(args?.entries)) fail('batch_add 需要 entries 数组参数')
        const { added, skipped } = await batchExtendFromVideos(args.entries)
        return { added, skipped }
      }

      fail(`未知 action: ${action}`)
    },
    presentCall: (args) => present(`语义动效 ${args?.action ?? 'list'}`, args),
  }

  /* ------------------------------------------------------------------ */
  /* 13. video_pipeline_evolve（进化机制：复盘与知识库）                  */
  /* ------------------------------------------------------------------ */
  const evolveTool = {
    name: 'video_pipeline_evolve',
    description:
      '环节 9 · 进化机制：每轮生成视频后（无论成败）总结失败经验教训与最佳实践，沉淀为跨集知识库，持续进化流水线。'
      + 'action=record 记录本轮复盘：自动收割 pipeline-state.json / verify-report.json / film.json 等产物证据，'
      + '写入集目录 retrospective.json，并把 lessons（失败教训）/bestPractices（最佳实践）去重合并进系列根 .evolution/lessons.json——'
      + '重复出现的教训自动累计次数并升级 severity。action=report 汇报知识库当前内容（下一轮开工前必读）；'
      + 'action=forget 按 id 删除错误条目。新集 video_pipeline_init 时历史经验会自动透出。'
      + '记录时机：成片验收（action=accept）后、或某环节失败返工后，一轮一次。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['record', 'report', 'forget'],
          description: 'record 记录复盘；report 查看知识库；forget 删除条目。默认 report。',
          default: 'report',
        },
        dir: { type: 'string', description: '集目录绝对路径。record 必须；report/forget 可用 root 或 kb 指定知识库位置（默认由 dir 推导）。' },
        root: { type: 'string', description: 'report/forget 时的系列根目录（读取 <root>/.evolution/lessons.json）。' },
        kb: { type: 'string', description: 'report/forget 时直接指定 lessons.json 路径。' },
        outcome: { type: 'string', enum: OUTCOMES, description: 'record：本轮结果。success 成片交付 / partial 部分返工 / failure 失败中止。' },
        stage: { type: 'string', description: 'record：失败/返工发生的环节名（如 tts、film、compose）。' },
        errors: {
          type: 'array',
          items: { type: 'string' },
          description: 'record：本轮实际发生的错误/失败信息（工具报错原文、核验未通过项等）。',
        },
        lessons: {
          type: 'array',
          description: 'record：失败教训数组。字符串或 {text, category?, stage?, severity?(low|medium|high)}。写「下次怎么做才不踩坑」。',
        },
        bestPractices: {
          type: 'array',
          description: 'record：最佳实践数组。字符串或 {text, category?, stage?}。写「本轮验证有效、值得复用的做法」。',
        },
        notes: { type: 'string', description: 'record：补充说明（人工看片结论、返工路径等）。' },
        id: { type: 'string', description: 'forget：要删除的条目 id（如 L0001）。' },
        limit: { type: 'integer', description: 'report：lessons/practices 各自返回条数上限，默认 8。' },
      },
      required: ['action'],
    },
    output: {
      schema: ANY_OUTPUT,
      render: (_args, value) => {
        const action = _args?.action ?? 'report'
        if (action === 'record') {
          const lines = [
            `复盘已记录: retrospective.json（outcome=${value.retro.outcome}${value.retro.stage ? ` · 环节 ${value.retro.stage}` : ''}）`,
            `知识库: ${value.kbPath}（共 ${value.totalEntries} 条，本轮更新 ${value.merged.length} 条）`,
          ]
          const escalated = value.merged.filter((m) => m.count > 1)
          if (escalated.length > 0) lines.push('重复出现（已累计）:', ...escalated.map((m) => `  ! ${m.text}（${m.count} 次，severity=${m.severity}）`))
          if (Array.isArray(value.motionFeedback?.kinds) && value.motionFeedback.kinds.length > 0) {
            const effectText = { good: '验证有效（hit，推荐加权）', bad: '翻车（miss，推荐降权）', used: '仅计数' }
            lines.push(`动效库反馈已回写: ${value.motionFeedback.kinds.join('、')} → ${effectText[value.motionFeedback.effect] ?? value.motionFeedback.effect}`)
          }
          lines.push('进化闭环: 下一集 video_pipeline_init 时以上经验将自动透出；出现 ≥3 次的 high 教训应优先沉淀为流程规则。')
          return text(lines.join('\n'))
        }
        if (action === 'forget') {
          return text(value.removed === null
            ? `未找到条目 ${_args?.id ?? ''}（当前共 ${value.total} 条）`
            : `已删除: ${value.removed.id} "${value.removed.text}"（剩余 ${value.total} 条）`)
        }
        if (!value.exists) {
          return text('进化知识库为空（尚无复盘记录）。每轮视频完成后运行 video_pipeline_evolve action=record 沉淀经验。')
        }
        const lines = [`进化知识库: ${value.kbPath}（共 ${value.total} 条）`]
        if (value.lessons.length > 0) {
          lines.push('失败教训（按严重度/频次排序，下一轮必须规避）:')
          lines.push(...value.lessons.map((l) => `  ! [${l.severity}] ${l.text} · ${l.count} 次 · ${l.episodes.join('、')}`))
        }
        if (value.practices.length > 0) {
          lines.push('最佳实践（值得复用）:')
          lines.push(...value.practices.map((p) => `  ✓ ${p.text} · ${p.count} 次 · ${p.episodes.join('、')}`))
        }
        lines.push('用法: 下一集开工前重读本报告；成片验收或返工后 action=record 增量更新。')
        return text(lines.join('\n'))
      },
    },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    async execute(args) {
      const action = ['record', 'report', 'forget'].includes(args?.action) ? args.action : 'report'
      const resolveKb = async () => {
        if (typeof args?.kb === 'string' && args.kb !== '') return args.kb
        if (typeof args?.root === 'string' && args.root !== '') return path.join(args.root, '.evolution', 'lessons.json')
        const dir = await requireDir(requireString(args, 'dir', 'dir'))
        return kbPathFor(dir)
      }
      if (action === 'record') {
        const dir = await requireDir(requireString(args, 'dir', 'dir'))
        const retroPath = path.join(dir, 'retrospective.json')
        // 幂等：同集重复 record 时备份旧复盘（修订纪律：不删除旧产物）
        if (await exists(retroPath)) {
          await fs.copyFile(retroPath, `${retroPath}.bak`).catch(() => {})
        }
        const result = await recordRetrospective(dir, {
          outcome: args?.outcome,
          stage: args?.stage,
          errors: args?.errors,
          lessons: args?.lessons,
          bestPractices: args?.bestPractices,
          notes: args?.notes,
        })
        // v2.5 动效库反馈闭环：按本轮结果给 film.json 实际用过的 kind 回写效果
        // success → hit（验证有效，推荐加权）/ failure → miss（翻车，推荐降权）/ partial → 仅计数
        const kinds = result.retro.evidence?.film?.kinds
        let motionFeedback = null
        if (Array.isArray(kinds) && kinds.length > 0) {
          const effect = result.retro.outcome === 'success' ? 'good' : result.retro.outcome === 'failure' ? 'bad' : 'used'
          const usage = await recordKindUsage(kinds, effect).catch(() => ({ updated: [] }))
          motionFeedback = { kinds: usage.updated, effect }
        }
        return {
          retro: result.retro,
          kbPath: result.kbPath,
          merged: result.merged,
          totalEntries: result.totalEntries,
          ...(motionFeedback === null ? {} : { motionFeedback }),
        }
      }
      if (action === 'forget') {
        const kbPath = await resolveKb()
        return await forgetLesson(kbPath, requireString(args, 'id', 'id'))
      }
      const limit = Number.isInteger(args?.limit) && args.limit > 0 ? Math.min(50, args.limit) : 8
      const summary = await summarizeKnowledgeBase(await resolveKb(), limit)
      return summary
    },
    presentCall: (args) => present(`进化 ${args?.action ?? 'report'}`, args),
  }

  void logger
  return [
    initTool,
    statusTool,
    checkTool,
    pptParseTool,
    assetsTool,
    scriptLockTool,
    ttsTool,
    avatarTool,
    captionsTool,
    filmTool,
    mediaTool,
    renderTool,
    workbenchTool,
    composeTool,
    verifyTool,
    motionTool,
    evolveTool,
  ]
}
