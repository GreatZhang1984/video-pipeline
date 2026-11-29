/** Episode directory convention and progress scanning. */
import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * The artifact contract, one folder per episode (mirrors the pipeline doc):
 *   EP01_标题/
 *   ├─ source.pptx          原始讲稿
 *   ├─ ppt-outline.json     PPT 结构化文本（页码/标题/要点/备注）
 *   ├─ ppt-pages/           PPT 页面图（信息源）
 *   ├─ ai-assets/           AI 配图（氛围背景：封面/转场/无字插图）
 *   ├─ media-pool/          用户本地素材（可选）
 *   ├─ script.locked.md     锁定口播稿
 *   ├─ script.lock.json     锁定元数据（字数/哈希/时间）
 *   ├─ voice.wav            本地 TTS 整段合成
 *   ├─ avatar-corner.mp4    数字人小窗（可选）
 *   ├─ captions.srt         按音频对齐的字幕（环节 4，先于分镜）
 *   ├─ film.json            分镜事实源（环节 5）
 *   ├─ asset-manifest.json  素材哈希清单（build 自动生成）
 *   ├─ pipeline-state.json  验证状态链（各环节工具自动写入）
 *   ├─ render/              HyperFrames 工程与无声画面（环节 6）
 *   ├─ verify-report.json   成片自动核验报告（环节 8）
 *   └─ <目录名>_9x16.mp4     1080×1920 成片
 */
export const ARTIFACTS = [
  { key: 'source.pptx', stage: 1, label: '原始讲稿 source.pptx', hint: '把原始 PPT 讲稿放入集目录并命名为 source.pptx' },
  { key: 'ppt-outline.json', stage: 1, label: 'PPT 结构化文本', hint: '运行 video_pipeline_ppt_parse' },
  { key: 'ppt-pages', stage: 1, label: 'PPT 页面图（信息源）', dir: true, hint: '运行 video_pipeline_ppt_parse' },
  { key: 'ai-assets', stage: 1, label: 'AI 配图（氛围背景）', dir: true, optional: true, hint: '封面/转场/无字插图放入 ai-assets/' },
  { key: 'media-pool', stage: 1, label: '用户素材池（视频/图片）', dir: true, optional: true, hint: '用户本地素材放入 media-pool/，运行 video_pipeline_media action=scan 建立索引' },
  { key: 'script.locked.md', stage: 2, label: '锁定口播稿', hint: '运行 video_pipeline_script_lock' },
  { key: 'voice.wav', stage: 3, label: '本地配音 voice.wav', hint: '运行 video_pipeline_tts' },
  { key: 'avatar-corner.mp4', stage: 3.5, label: '数字人小窗（可选）', optional: true, hint: '配置 avatarCommand 后运行 video_pipeline_avatar' },
  { key: 'captions.srt', stage: 4, label: '字幕 captions.srt（先于分镜）', hint: '运行 video_pipeline_captions 并人工校对术语' },
  { key: 'film.json', stage: 5, label: '分镜事实源 film.json', hint: '运行 video_pipeline_film action=build（appearAt 可取字幕句首）' },
  { key: 'asset-manifest.json', stage: 5, label: '资产完整性清单（可选）', optional: true, hint: 'build 自动生成；validate 时核对素材哈希' },
  { key: 'render/index.html', stage: 6, label: 'HyperFrames 工程', hint: '运行 video_pipeline_render step=generate' },
  { key: 'render/preview.mp4', stage: 6, label: '低成本预览（可选）', optional: true, hint: '运行 video_pipeline_render step=preview（draft + 联络表）' },
  { key: 'render/video.mp4', stage: 6, label: '无声画面 render/video.mp4', hint: '运行 video_pipeline_render step=render' },
  { key: 'pipeline-state.json', stage: 7, label: '验证状态链（自动）', optional: true, hint: '各环节工具自动写入；status 读取真实阶段' },
]

export const STAGE_NAMES = {
  1: '环节 1 画面来源（PPT 解析）',
  2: '环节 2 锁定口播稿',
  3: '环节 3 本地配音',
  3.5: '可选环节 数字人小窗',
  4: '环节 4 字幕对齐（先于分镜）',
  5: '环节 5 分镜事实源',
  6: '环节 6 代码渲染',
  7: '环节 7 合成与交付',
  8: '环节 8 成片核验',
}

/** Characters forbidden in Windows directory names. */
export function sanitizeName(name) {
  return String(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim() || '未命名'
}

export function episodePath(root, episode, title) {
  return path.join(root, `${sanitizeName(episode)}_${sanitizeName(title)}`)
}

async function statOrNull(file) {
  try {
    return await fs.stat(file)
  } catch {
    return null
  }
}

export async function exists(file) {
  return (await statOrNull(file)) !== null
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true })
}

/**
 * Scan an episode folder and report artifact presence plus the next stage.
 * @param {string} dir - episode directory.
 */
export async function scanEpisode(dir) {
  const artifacts = []
  for (const artifact of ARTIFACTS) {
    const full = path.join(dir, artifact.key)
    const stat = await statOrNull(full)
    const present = stat !== null && (artifact.dir ? stat.isDirectory() : stat.isFile())
    artifacts.push({
      key: artifact.key,
      stage: artifact.stage,
      label: artifact.label,
      present,
      optional: artifact.optional === true,
      ...(present && stat.isFile() ? { bytes: stat.size } : {}),
      ...(present ? {} : { hint: artifact.hint }),
    })
  }
  let final = null
  let verified = false
  try {
    const entries = await fs.readdir(dir)
    const found = entries.filter((entry) => entry.endsWith('_9x16.mp4'))
    if (found.length > 0) {
      const stat = await statOrNull(path.join(dir, found[0]))
      final = { name: found[0], ...(stat ? { bytes: stat.size } : {}) }
    }
    verified = entries.includes('verify-report.json')
  } catch {}
  const pending = artifacts.filter((a) => !a.present && !a.optional)
  const nextStage = final === null
    ? pending.length === 0
      ? '运行 video_pipeline_compose 合成交付'
      : `${STAGE_NAMES[pending[0].stage] ?? '下一环节'}：${pending[0].hint}`
    : verified
      ? '已有自动核验报告：video_pipeline_verify action=accept 人工确认后本集归档'
      : `运行 video_pipeline_verify 做成片自动核验（成片 ${final.name} 已生成）`
  return { dir, artifacts, final, done: final !== null, verified, next: nextStage }
}

/** Create the episode scaffold; never overwrites existing files. */
export async function scaffoldEpisode(dir, meta) {
  const created = []
  const kept = []
  for (const sub of ['ai-assets', 'ppt-pages', 'render']) {
    const full = path.join(dir, sub)
    if (await exists(full)) kept.push(`${sub}/`)
    else {
      await ensureDir(full)
      created.push(`${sub}/`)
    }
  }
  const guide = path.join(dir, 'PIPELINE.md')
  if (await exists(guide)) {
    kept.push('PIPELINE.md')
  } else {
    await fs.writeFile(guide, pipelineGuide(meta), 'utf8')
    created.push('PIPELINE.md')
  }
  return { created, kept }
}

function pipelineGuide({ episode, title }) {
  return `# ${episode} ${title} · 视频流水线

每集一个文件夹，按环节顺序执行；各环节工具见 DSH 的 video_pipeline_* 工具。

## 环节与产物

1. **画面来源** — 原始讲稿放为 \`source.pptx\`；运行 \`video_pipeline_ppt_parse\` 生成 \`ppt-pages/\`（页面图）与 \`ppt-outline.json\`（结构化文本）。AI 配图（仅封面/转场/无字插图）放入 \`ai-assets/\`，或分镜确定后运行 \`video_pipeline_assets\`（豆包 CLI）按场景自动生成氛围背景并挂载；用户本地素材放入 \`media-pool/\`。
2. **锁定口播稿** — 写稿到 \`script.draft.md\`（600–900 字，口语化，每页 1–2 个要点），审校后运行 \`video_pipeline_script_lock\` 冻结为 \`script.locked.md\`。
3. **本地配音** — \`video_pipeline_tts\` 整段合成 \`voice.wav\`（固定讲师音色，禁止云端 TTS）。
4. **（可选）数字人小窗** — \`video_pipeline_avatar\` 生成 \`avatar-corner.mp4\`，仅角落叠加。
5. **字幕对齐（先于分镜）** — \`video_pipeline_captions\` 用 faster-whisper 转录 \`voice.wav\` 生成 \`captions.srt\`，并**人工校对术语/数字/错别字**。字幕先落地，分镜与 bullets 的 appearAt 才有真实时钟可对齐。
6. **分镜事实源** — \`video_pipeline_film\` action=build 生成并校验 \`film.json\`（画面、字幕、合成都以它为唯一事实源）；bullets 的 appearAt 优先取 captions.srt 对应句子的开始时间；音频重合成后用 action=resync 按新字幕时钟重对齐。
7. **代码渲染** — \`video_pipeline_render\` 生成 HyperFrames 竖屏工程（可先 step=preview 出低成本预览：draft 视频 + 封面帧 + 每镜一格联络表），再渲染无声画面 \`render/video.mp4\`（渲染前先 check；预览确认后正式渲染）。**预览确认推荐用 \`video_pipeline_workbench\` 预览工作台**：浏览器中逐镜预览动效与音轨、编辑场景/bullets、导出 film.json，确认后再正式渲染。
8. **合成与交付** — \`video_pipeline_compose\` 输出 \`*_9x16.mp4\`（1080×1920、30fps、H.264、−22 LUFS）。
9. **成片核验** — \`video_pipeline_verify\` 自动核验（分辨率/响度实测/逐镜三点抽帧/字幕烧录抽查，报告落盘 \`verify-report.json\`）；人工看片确认后 action=accept 归档。
10. **复盘进化** — \`video_pipeline_evolve\` action=record 记录本轮经验（outcome/errors/lessons/bestPractices，产物证据自动收割），写入本目录 \`retrospective.json\` 并合并进系列根 \`.evolution/lessons.json\`——下一集开工时历史经验自动透出。

## 画面来源规则（v2：PPT 退化为信息源）

- PPT 是信息源不是画面层，信息由 kind 动效卡承载；AI 配图只做氛围背景。
- 词汇表以 \`KIND_TYPES\`（25 种）为单一事实源，严禁发明新 kind。

## 人工校验点（借鉴 MotionGit 生产契约）

产物按验证状态链 \`planned → generated → bound → preview_verified → encoded_output_verified\` 推进（\`pipeline-state.json\` 自动落盘），只认实际证据：

| # | 节点 | 校验什么 |
|---|---|---|
| ① | 锁稿前（script.draft.md） | 字数 600–900、口语化、术语与数字无误 |
| ② | 配音后（voice.wav） | 试听：语速、多音字、音色一致性 |
| ③ | 字幕后（captions.srt，环节 5） | 术语、数字、人名、错别字逐条校对 |
| ④ | 建分镜后（film.json） | kind 语义匹配、素材绑定、appearAt 对齐字幕、时间轴覆盖配音 |
| ⑤ | 渲染前（render/video.mp4 预览） | 动效节奏、转场起/中/终三点、构图 |
| ⑥ | 交付前（成片） | \`video_pipeline_verify\` 自动核验 + 人工看片（两者分开记录，不互相替代） |

核验纪律：
- 渲染成功/帧数正确/首帧海报 ≠ 动效已生效，必须实际观看。
- 时间轴适配配音实测时长，禁止裁剪或加速配音凑画面；上游产物变化时，下游人工确认状态自动降级（pipeline-state.json）。
- 修订另存新版本，不删旧产物；未检查新结果不重置确认状态。
- 缺项只问一个合并问题，只问影响成片的。

## 进度查询

随时运行 \`video_pipeline_status\` 查看本集各环节完成度、验证状态与下一步；\`confirm\` 参数可把人工校对过的产物（如 captions.srt）标记为 human_verified。
`
}
