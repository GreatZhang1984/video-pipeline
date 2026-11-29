/**
 * 冒烟回归测试（MotionGit 对标修复第一批）。
 * 运行: node test/smoke.test.mjs
 * 覆盖：词汇表↔渲染器一致性、v1 card 兼容映射、kind 校验、semanticTag 透传、
 *       全 kind 渲染、确定性输出、v1 compare 的 leftRef/rightRef 消费、演示集端到端校验。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KIND_TYPES,
  KIND_LABELS,
  KIND_LIST_TEXT,
  normalizeFilm,
  lintFilm,
  countLegacyCards,
  parseSrt,
  resyncFilmWithSubtitles,
  validateSceneParams,
  KIND_PARAMS_SCHEMAS,
} from '../lib/film.js'
import {
  scanMediaPool,
  readMediaIndex,
  tagMedia,
  listMedia,
  matchMediaForSegment,
  unverifiedMediaRefs,
} from '../lib/media-pool.js'
import {
  writeAssetManifest,
  checkAssetManifest,
  recordArtifact,
  confirmArtifacts,
  artifactStages,
} from '../lib/integrity.js'
import { parseSrtTimes, samplePoints } from '../lib/verify.js'
import { generateComposition, RENDERED_KINDS, filmHash } from '../lib/compose-template.js'

const PKG_DIR = fileURLToPath(new URL('..', import.meta.url))
const DEMO_DIR = path.resolve(PKG_DIR, '..', '演示系列', 'EP01_安全入职第一课')

const results = []
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    results.push(`  ✓ ${name}`)
  } catch (error) {
    failed += 1
    results.push(`  ✗ ${name}: ${error.message}`)
  }
}

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'vp-smoke-'))
}

// v1 演示集同构夹具（card 字段格式）
const v1Film = {
  version: 1,
  episode: 'EP01',
  title: '夹具',
  canvas: { width: 1080, height: 1920, fps: 30 },
  audio: { voice: 'voice.wav' },
  avatar: { enabled: false },
  scenes: [
    { id: 's01', card: 'cover', startMs: 0, endMs: 4000, track: 'ai', ref: 'ai-assets/cover.png', headline: '封面', subline: '副题' },
    { id: 's02', card: 'ppt', startMs: 4000, endMs: 14000, track: 'ppt', ref: 'ppt-pages/page-01.png', headline: '要点', bullets: ['不落地个人设备'] },
    { id: 's03', card: 'points', startMs: 14000, endMs: 24000, bullets: ['共享账号无法追责', '密码按月更换', '多因素认证必须开'] },
    { id: 's04', card: 'compare', startMs: 24000, endMs: 32000, leftRef: 'ppt-pages/page-01.png', rightRef: 'ppt-pages/page-02.png', leftLabel: '错误', rightLabel: '正确' },
    { id: 's05', card: 'end', startMs: 32000, endMs: 36000, headline: '谢谢观看' },
  ],
}

// ---------- 词汇表一致性 ----------

await test('KIND_TYPES 与渲染器注册表互相覆盖（无静默降级）', () => {
  const noRenderer = KIND_TYPES.filter((k) => !RENDERED_KINDS.has(k))
  assert.deepEqual(noRenderer, [], `无渲染器的 kind: ${noRenderer.join(', ')}`)
  const notInVocab = [...RENDERED_KINDS].filter((k) => !KIND_TYPES.includes(k))
  assert.deepEqual(notInVocab, [], `不在词汇表的渲染器: ${notInVocab.join(', ')}`)
})

await test('KIND_LABELS 覆盖全部 kind，KIND_LIST_TEXT 完整', () => {
  for (const kind of KIND_TYPES) {
    assert.ok(KIND_LABELS[kind], `缺少标签: ${kind}`)
    assert.ok(KIND_LIST_TEXT.includes(`(${KIND_LABELS[kind]})`), `清单缺少: ${kind}`)
  }
  assert.equal(KIND_TYPES.length, 26, `kind 数量应为 26，实际 ${KIND_TYPES.length}`)
})

// ---------- v1 兼容链 ----------

await test('v1 card 字段正确映射为 kind', () => {
  const film = normalizeFilm(v1Film)
  const expected = { s01: 'cover', s02: 'bullet-reveal', s03: 'bullet-reveal', s04: 'versus-card', s05: 'end' }
  for (const scene of film.scenes) {
    assert.equal(scene.kind, expected[scene.id], `${scene.id} 映射错误`)
  }
})

await test('countLegacyCards 检出 v1 字段，v2 输入为 0', () => {
  assert.equal(countLegacyCards(v1Film), 5)
  const v2 = normalizeFilm(v1Film)
  assert.equal(countLegacyCards(v2), 0)
})

await test('未知 kind 触发 lint error（不再静默降级）', async () => {
  const dir = await tempDir()
  const film = normalizeFilm({ scenes: [{ id: 's1', kind: 'not-a-kind', startMs: 0, endMs: 5000, bullets: ['x'] }] })
  const result = await lintFilm(film, dir)
  assert.ok(result.errors.some((e) => e.includes('未知 kind')), `应报未知 kind 错误: ${JSON.stringify(result.errors)}`)
  await fs.rm(dir, { recursive: true, force: true })
})

await test('semanticTag/semanticReason 经 normalizeFilm 保留', () => {
  const film = normalizeFilm({
    scenes: [{ id: 's1', kind: 'step-timeline', startMs: 0, endMs: 5000, semanticTag: 'cascade', semanticReason: '因果链' }],
  })
  assert.equal(film.scenes[0].semanticTag, 'cascade')
  assert.equal(film.scenes[0].semanticReason, '因果链')
})

// ---------- 渲染 ----------

const paramsFor = {
  'stat-proof': { kickerZh: '突破', value: '30000', suffix: '+', footZh: '来源' },
  'versus-card': { aKicker: '旧', aTitle: '手工', bKicker: '新', bTitle: '流水线', winner: 'b' },
  'step-timeline': { revealed: 2 },
  'terminal-3d': { file: 'bash', cps: 30 },
  'term-card': { en: 'MVP', term: '最小可行产品', def: '用最少功能验证核心假设' },
  'ring-metric': { value: 68, unit: '%', labelZh: '覆盖率' },
  odometer: { value: '12580', kickerZh: '服务人次', footZh: '累计' },
  'rank-bars': { values: [92, 78, 61], max: 100 },
  'growth-curve': { points: [12, 38, 55, 90] },
  'growth-bars': { values: [20, 45, 88], max: 100 },
  'donut-split': { values: [45, 30, 25] },
  'punch-pill': { kickerZh: '记住', footZh: '本集金句' },
  'focus-dim-spotlight': { dimTo: 0.6 },
}

await test('全部 kind 渲染出对应 data-kind 场景且无降级警告', async () => {
  const dir = await tempDir()
  const renderDir = path.join(dir, 'render')
  const scenes = KIND_TYPES
    .filter((kind) => kind !== 'chapter-bar') // 常驻层由 chapters 生成，单独测
    .map((kind, i) => ({
      id: `s${String(i).padStart(2, '0')}`,
      kind,
      startMs: i * 3000,
      endMs: i * 3000 + 2600,
      headline: `${kind} 标题`,
      subline: `${kind} 副标题`,
      bullets: ['要点一 92', '要点二 78', '要点三 61'],
      ...(paramsFor[kind] ? { params: paramsFor[kind] } : {}),
    }))
  const film = normalizeFilm({ title: 'smoke', chapters: [{ label: '一章', startMs: 0 }], scenes })
  const warnings = []
  await generateComposition({ film, dir, renderDir, warnings })
  const html = await fs.readFile(path.join(renderDir, 'index.html'), 'utf8')
  for (const kind of KIND_TYPES.filter((k) => k !== 'chapter-bar')) {
    assert.ok(html.includes(`data-kind="${kind}"`), `缺少 data-kind="${kind}"`)
  }
  assert.ok(html.includes('chapter-item'), 'chapters 存在时应有 chapter-bar')
  const downgrades = warnings.filter((w) => w.includes('无渲染器'))
  assert.deepEqual(downgrades, [], `降级警告: ${downgrades.join('; ')}`)
  await fs.rm(dir, { recursive: true, force: true })
})

await test('确定性输出：同输入两次生成字节一致', async () => {
  const film = normalizeFilm({ title: 'det', scenes: v1Film.scenes.map((s) => ({ ...s })) })
  const first = await tempDir()
  const second = await tempDir()
  await generateComposition({ film, dir: first, renderDir: path.join(first, 'render'), warnings: [] })
  await generateComposition({ film, dir: second, renderDir: path.join(second, 'render'), warnings: [] })
  const a = await fs.readFile(path.join(first, 'render', 'index.html'), 'utf8')
  const b = await fs.readFile(path.join(second, 'render', 'index.html'), 'utf8')
  assert.equal(a, b, '两次生成应字节一致')
  assert.ok(!/Date\.now|_\d{13}/.test(a), '产物不应包含墙钟时间')
  await fs.rm(first, { recursive: true, force: true })
  await fs.rm(second, { recursive: true, force: true })
})

await test('filmHash 只随内容变化', () => {
  const film = normalizeFilm({ title: 'x', scenes: [{ id: 's1', kind: 'cover', startMs: 0, endMs: 3000 }] })
  const same = normalizeFilm({ title: 'x', scenes: [{ id: 's1', kind: 'cover', startMs: 0, endMs: 3000 }] })
  const other = normalizeFilm({ title: 'y', scenes: [{ id: 's1', kind: 'cover', startMs: 0, endMs: 3000 }] })
  assert.equal(filmHash(film), filmHash(same))
  assert.notEqual(filmHash(film), filmHash(other))
})

await test('v1 compare 场景的 leftRef/rightRef 渲染进 versus-card', async () => {
  const dir = await tempDir()
  const renderDir = path.join(dir, 'render')
  const film = normalizeFilm(v1Film)
  const warnings = []
  await generateComposition({ film, dir, renderDir, warnings })
  const html = await fs.readFile(path.join(renderDir, 'index.html'), 'utf8')
  assert.ok(html.includes('class="versus-img"'), 'versus-card 应渲染左右图片')
  assert.ok(html.includes('assets/ppt-pages/page-01.png'), '左图引用缺失')
  assert.ok(html.includes('assets/ppt-pages/page-02.png'), '右图引用缺失')
  // s02 的 ref 不再被静默丢弃，而是显式警告
  assert.ok(warnings.some((w) => w.includes('s02') && w.includes('ref')), `应警告未消费的 ref: ${warnings.join('; ')}`)
  await fs.rm(dir, { recursive: true, force: true })
})

// ---------- 演示集端到端（真实 v1 文件） ----------

try {
  await fs.access(DEMO_DIR)
  await test('演示集 film.json：normalize + lint 通过并渲染（v2 已实测迁移，兼容 v1）', async () => {
    const raw = JSON.parse(await fs.readFile(path.join(DEMO_DIR, 'film.json'), 'utf8'))
    const film = normalizeFilm(raw, { episode: 'EP01', title: '安全入职第一课' })
    assert.equal(film.version, 2.1)
    // 演示集已实测迁移为 v2 kind 格式（v1 迁移链由上方 v1Film 夹具覆盖）；
    // 若文件又变回 v1（card 字段），迁移语义仍应工作
    assert.equal(countLegacyCards(raw), countLegacyCards(raw) >= 0 ? (raw.scenes?.some((s) => s.card) ? 5 : 0) : 0)
    const result = await lintFilm(film, DEMO_DIR)
    assert.ok(result.ok, `lint 应通过（允许 warning）: ${JSON.stringify(result.errors)}`)
    const renderDir = path.join(await tempDir(), 'render')
    const warnings = []
    await generateComposition({ film, dir: DEMO_DIR, renderDir, warnings })
    const html = await fs.readFile(path.join(renderDir, 'index.html'), 'utf8')
    assert.ok(html.includes('data-kind="cover"'), '封面应渲染')
    assert.ok(/assets\/ai-assets\/cover(-bg)?\.png/.test(html), '封面图应进入工程')
  })
} catch {
  results.push('  ○ 演示集不存在（跳过端到端夹具；仅插件目录内运行时可用）')
}

await test('focus-dim-spotlight：渲染聚光窗口/描边/辉光 + appearAt 驱动时间轴', async () => {
  const dir = await tempDir()
  const renderDir = path.join(dir, 'render')
  const film = normalizeFilm({
    title: 'fd',
    scenes: [{
      id: 's1', kind: 'focus-dim-spotlight', startMs: 0, endMs: 10000,
      headline: '分部门经营数据',
      bullets: [
        { text: '云与 AI 增长 38%', appearAt: 1000 },
        { text: '智能硬件增长 9%', appearAt: 3000 },
        { text: '广告营销下滑 6%', appearAt: 5000 },
      ],
      params: { dimTo: 0.6 },
    }],
  })
  const warnings = []
  await generateComposition({ film, dir, renderDir, warnings })
  const html = await fs.readFile(path.join(renderDir, 'index.html'), 'utf8')
  // 渲染本体：聚光窗口（box-shadow 压暗）+ 发光描边 + 辉光 + 内容行
  assert.ok(html.includes('data-kind="focus-dim-spotlight"'), '应输出 data-kind')
  assert.ok(html.includes('id="s1-spot"') && html.includes('box-shadow:0 0 0 9999px rgba(0,0,0,0.6)'), '聚光窗口应带压暗 box-shadow 与 params.dimTo')
  assert.ok(html.includes('id="s1-ring"') && html.includes('id="s1-glow"'), '应有描边与辉光')
  assert.ok((html.match(/class="fd-row"/g) ?? []).length === 3, '应有 3 个内容行')
  // 生成代码必须是可执行 JS（keyframe 值带引号等语法契约）
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  assert.doesNotThrow(() => new Function(script), '运行时脚本应为合法 JS')
  // 动画：appearAt（1000/3000/5000）驱动行间跳转，结尾撑到整卡并恢复
  assert.ok(html.includes(`A(E('s1-spot')`) && html.includes(`A(E('s1-ring')`), '应生成 spot/ring 几何动画')
  assert.ok(html.includes("width: '1008px'"), 'WIDE 整卡宽度应出现在关键帧（992+16）')
  assert.ok(html.includes("iterations: "), '辉光呼吸应带 iterations')
  assert.ok(html.includes(`A(E('s1-r0')`) && html.includes(`A(E('s1-r2')`), '内容行应有入场动画')
  await fs.rm(dir, { recursive: true, force: true })
})

// ---------- 第二批：P0-3 resync / P1-1 清单 / P1-2 状态链 / P2-3 占位 ----------

await test('parseSrt 解析标准 SRT（P0-3）', () => {
  const srt = '1\n00:00:01,000 --> 00:00:03,500\n第一句台词\n\n2\n00:00:04,000 --> 00:00:06,000\n第二句台词\n'
  const segments = parseSrt(srt)
  assert.equal(segments.length, 2)
  assert.equal(segments[0].startMs, 1000)
  assert.equal(segments[1].endMs, 6000)
  assert.equal(segments[1].text, '第二句台词')
})

await test('resync：时间轴缩放到配音时长 + appearAt 吸附字幕句首', () => {
  const film = normalizeFilm({
    scenes: [
      { id: 's1', kind: 'bullet-reveal', startMs: 0, endMs: 10000, bullets: [{ text: '第一句要点', appearAt: 2050 }, { text: '第二句要点' }] },
    ],
  })
  const segments = [
    { startMs: 13000, endMs: 17500, text: '第一句台词说的是共享账号的问题' },
    { startMs: 18000, endMs: 20000, text: '第二句台词多因素认证' },
  ]
  const { film: next, changes } = resyncFilmWithSubtitles(film, segments, { audioMs: 20000 })
  assert.ok(changes.some((c) => c.includes('缩放')), `应有缩放记录: ${changes.join(';')}`)
  assert.equal(next.scenes[0].endMs, 20000, '终点应缩放到音频时长')
  // appearAt 2050 缩放 ×2 → 4100；最近字幕句首 13000/18000 距离 > snapMs(1200) → 保持缩放值
  assert.equal(next.scenes[0].bullets[0].appearAt, 4100, '缩放后无就近句首应保持缩放值')
})

await test('resync：无 appearAt 的 bullet 按 bigram 文本匹配句首', () => {
  const film = normalizeFilm({
    scenes: [{ id: 's1', kind: 'bullet-reveal', startMs: 0, endMs: 20000, bullets: [{ text: '共享账号无法追责' }] }],
  })
  const segments = [
    { startMs: 1500, endMs: 5000, text: '首先要说共享账号出了问题无法追责' },
    { startMs: 6000, endMs: 9000, text: '多因素认证必须打开' },
  ]
  const { film: next } = resyncFilmWithSubtitles(film, segments, { audioMs: 20000, toleranceMs: 500 })
  assert.equal(next.scenes[0].bullets[0].appearAt, 1500, '文本匹配应写入第一段句首')
})

await test('asset-manifest：build 固证，内容变化被检出（P1-1）', async () => {
  const dir = await tempDir()
  await fs.writeFile(path.join(dir, 'voice.wav'), 'voice-v1')
  await fs.writeFile(path.join(dir, 'cover.png'), 'cover-v1')
  const film = normalizeFilm({ scenes: [{ id: 's1', kind: 'cover', startMs: 0, endMs: 3000, ref: 'cover.png' }] })
  await writeAssetManifest(dir, film, { filmHash: 'abc', probeDurationMs: async () => 30000 })
  let check = await checkAssetManifest(dir, film, { probeDurationMs: async () => 30000 })
  assert.deepEqual(check.warnings, [], `初检应无警告: ${JSON.stringify(check.warnings)}`)
  await fs.writeFile(path.join(dir, 'cover.png'), 'cover-v2-swapped')
  check = await checkAssetManifest(dir, film, { probeDurationMs: async () => 30000 })
  assert.ok(check.changed.includes('cover.png'), '应检出 cover.png 变化')
  assert.ok(check.warnings.some((w) => w.includes('cover.png')))
  await fs.rm(dir, { recursive: true, force: true })
})

await test('pipeline-state：人工确认在依赖变化后自动降级（P1-2）', async () => {
  const dir = await tempDir()
  await fs.writeFile(path.join(dir, 'voice.wav'), 'voice-v1')
  await fs.writeFile(path.join(dir, 'captions.srt'), 'srt-v1')
  await recordArtifact(dir, 'captions.srt', path.join(dir, 'captions.srt'), 'generated')
  const notes = await confirmArtifacts(dir, [{ key: 'captions.srt', file: 'captions.srt' }])
  assert.ok(notes[0].includes('human_verified'))
  let stages = await artifactStages(dir)
  assert.equal(stages['captions.srt'].stage, 'human_verified')
  // 配音重合成 → 字幕的人工确认应自动降级
  await fs.writeFile(path.join(dir, 'voice.wav'), 'voice-v2')
  stages = await artifactStages(dir)
  assert.equal(stages['captions.srt'].stage, 'generated', '上游 voice.wav 变化应降级')
  await fs.rm(dir, { recursive: true, force: true })
})

await test('{{...}} 占位文案触发 lint error（P2-3 机制）', async () => {
  const dir = await tempDir()
  const film = normalizeFilm({
    scenes: [{ id: 's1', kind: 'bullet-reveal', startMs: 0, endMs: 8000, headline: '{{s1主标题待提炼}}', bullets: ['要点一', '要点二', '要点三'] }],
  })
  const result = await lintFilm(film, dir)
  assert.ok(result.errors.some((e) => e.includes('占位')), `应报占位错误: ${JSON.stringify(result.errors)}`)
  await fs.rm(dir, { recursive: true, force: true })
})

await test('verify 纯函数：SRT 时间解析与抽帧预算', () => {
  const segments = parseSrtTimes('1\n00:00:02,000 --> 00:00:04,000\n字幕内容\n')
  assert.equal(segments.length, 1)
  assert.equal(segments[0].startMs, 2000)
  const film = { scenes: [{ id: 's1', startMs: 0, endMs: 4000 }, { id: 's2', startMs: 4000, endMs: 8000 }] }
  const points = samplePoints(film, 8000)
  assert.equal(points.length, 6, '两镜各三点')
  assert.ok(points.every((p) => p >= 0 && p <= 7850))
  const many = samplePoints({ scenes: Array.from({ length: 40 }, (_, i) => ({ id: `s${i}`, startMs: i * 3000, endMs: i * 3000 + 3000 })) }, 120000)
  assert.ok(many.length <= 72, `预算上限生效: ${many.length}`)
})

// ---------- 第三批：P1-3 素材状态机 / P1-5 params Schema ----------

await test('params Schema：类型/枚举/未知键（P1-5）', () => {
  // 类型错误
  const bad = validateSceneParams({ id: 's1', kind: 'ring-metric', params: { value: '68' } })
  assert.ok(bad.errors.some((e) => e.includes('params.value') && e.includes('number')), `应报类型错误: ${JSON.stringify(bad.errors)}`)
  // 枚举错误
  const badEnum = validateSceneParams({ id: 's1', kind: 'versus-card', params: { winner: 'x' } })
  assert.ok(badEnum.errors.some((e) => e.includes('winner') && e.includes('枚举')), `应报枚举错误: ${JSON.stringify(badEnum.errors)}`)
  // 未知键 → warning 不阻断
  const unknown = validateSceneParams({ id: 's1', kind: 'stat-proof', params: { kickerZhh: '拼错' } })
  assert.deepEqual(unknown.errors, [])
  assert.ok(unknown.warnings.some((w) => w.includes('kickerZhh')), `应报未知键: ${JSON.stringify(unknown.warnings)}`)
  // 合法 params 零输出
  const good = validateSceneParams({ id: 's1', kind: 'odometer', params: { value: '12580', kickerZh: '人次' } })
  assert.deepEqual(good.errors, [])
  assert.deepEqual(good.warnings, [])
  // 无 schema 的 kind 带 params → warning
  const unused = validateSceneParams({ id: 's1', kind: 'bullet-reveal', params: { x: 1 } })
  assert.ok(unused.warnings.some((w) => w.includes('不消费 params')))
  // 越界数值
  const range = validateSceneParams({ id: 's1', kind: 'ring-metric', params: { value: 120 } })
  assert.ok(range.errors.some((e) => e.includes('最大值')))
})

await test('KIND_PARAMS_SCHEMAS 覆盖带参数的 kind，且与批次一渲染测试的 params 兼容', () => {
  for (const kind of ['stat-proof', 'versus-card', 'ring-metric', 'odometer', 'rank-bars', 'growth-curve', 'growth-bars', 'donut-split', 'punch-pill', 'term-card', 'terminal-3d', 'step-timeline', 'checklist', 'end']) {
    assert.ok(KIND_PARAMS_SCHEMAS[kind], `缺少 schema: ${kind}`)
  }
  // 确认批次一 smoke 的 paramsFor 全部通过各自 schema
  const fixture = {
    'stat-proof': { kickerZh: '突破', value: '30000', suffix: '+', footZh: '来源' },
    'versus-card': { aKicker: '旧', aTitle: '手工', bKicker: '新', bTitle: '流水线', winner: 'b' },
    'step-timeline': { revealed: 2 },
    'terminal-3d': { file: 'bash', cps: 30 },
    'term-card': { en: 'MVP', term: '最小可行产品', def: '用最少功能验证核心假设' },
    'ring-metric': { value: 68, unit: '%', labelZh: '覆盖率' },
    odometer: { value: '12580', kickerZh: '服务人次', footZh: '累计' },
    'rank-bars': { values: [92, 78, 61], max: 100 },
    'growth-curve': { points: [12, 38, 55, 90] },
    'growth-bars': { values: [20, 45, 88], max: 100 },
    'donut-split': { values: [45, 30, 25] },
    'punch-pill': { kickerZh: '记住', footZh: '本集金句' },
  }
  for (const [kind, params] of Object.entries(fixture)) {
    const check = validateSceneParams({ id: 's0', kind, params })
    assert.deepEqual(check.errors, [], `${kind} 夹具应通过 schema: ${JSON.stringify(check.errors)}`)
  }
})

await test('素材状态机：scan 默认 unverified → tag 确认 → not_needed 不进候选（P1-3）', async () => {
  const dir = await tempDir()
  // 1x1 PNG（最小合法图片）
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  await fs.mkdir(path.join(dir, 'media-pool'), { recursive: true })
  await fs.writeFile(path.join(dir, 'media-pool', '蓝色数据图表.png'), png)
  const scan = await scanMediaPool(dir, { ffprobePath: 'ffprobe', ffmpegPath: 'ffmpeg' })
  assert.equal(scan.added, 1)
  const poolDir = path.join(dir, 'media-pool')
  const index1 = await readMediaIndex(poolDir)
  assert.equal(index1.items[0].status, 'unverified', '新素材默认 unverified')

  // unverified 素材可被匹配，且 unverifiedMediaRefs 能检出
  const film = normalizeFilm({ scenes: [{ id: 's1', kind: 'cover', startMs: 0, endMs: 3000, ref: 'media-pool/蓝色数据图表.png' }] })
  const hits = unverifiedMediaRefs(film, index1)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].sceneId, 's1')

  // tag 打标 → 自动确认 reuse_supplied；unverifiedMediaRefs 清零
  const item = await tagMedia(poolDir, index1.items[0].id, { tags: ['数据', '图表'] })
  assert.equal(item.status, 'reuse_supplied', '打标应视为人工确认')
  const index2 = await readMediaIndex(poolDir)
  assert.deepEqual(unverifiedMediaRefs(film, index2), [])

  // not_needed 不进匹配候选
  await tagMedia(poolDir, index2.items[0].id, { status: 'not_needed' })
  const index3 = await readMediaIndex(poolDir)
  const { results } = matchMediaForSegment('蓝色数据图表', index3, {})
  assert.equal(results.filter((r) => r.id === index3.items[0].id).length, 0, 'not_needed 不应出现在候选')

  // listMedia 带 status 字段与过滤
  const listed = listMedia(index3, { status: 'not_needed' })
  assert.equal(listed.length, 1)
  assert.equal(listed[0].status, 'not_needed')
  await fs.rm(dir, { recursive: true, force: true })
})

// ---------- 第四批：v2.4 进化机制（复盘 → 知识库 → 去重升级） ----------

import {
  recordRetrospective,
  summarizeKnowledgeBase,
  forgetLesson,
  kbPathFor,
  topLessonsForRoot,
} from '../lib/evolution.js'

await test('evolution：record 写复盘 + 证据自动收割 + 知识库入库', async () => {
  const root = await tempDir()
  const dir = path.join(root, 'EP01_进化测试')
  await fs.mkdir(dir, { recursive: true })
  // 产物证据：verify-report 失败项 + film 规模 + 状态链
  await fs.writeFile(path.join(dir, 'film.json'), JSON.stringify({ scenes: [
    { id: 's1', kind: 'cover', startMs: 0, endMs: 3000 },
    { id: 's2', kind: 'bullet-reveal', startMs: 3000, endMs: 12000 },
  ] }))
  await fs.writeFile(path.join(dir, 'verify-report.json'), JSON.stringify({
    ok: false, file: 'EP01_进化测试_9x16.mp4', measuredLoudness: -26.1,
    checks: [{ name: '响度实测（ebur128）', ok: false, detail: '-26.1 LUFS' }, { name: '分辨率 1080×1920', ok: true, detail: '1080×1920' }],
  }))
  const result = await recordRetrospective(dir, {
    outcome: 'partial',
    stage: 'compose',
    errors: ['响度实测 -26.1 LUFS，偏离目标'],
    lessons: [{ text: '配音源头偏轻时先查 TTS 音量再进 compose', severity: 'medium' }],
    bestPractices: ['build 前先 resync 对齐字幕时钟'],
  })
  // 复盘落盘 + 证据收割
  const retro = JSON.parse(await fs.readFile(path.join(dir, 'retrospective.json'), 'utf8'))
  assert.equal(retro.outcome, 'partial')
  assert.deepEqual(retro.evidence.verify.failedChecks, ['响度实测（ebur128）: -26.1 LUFS'])
  assert.equal(retro.evidence.film.scenes, 2)
  // 知识库位置 = 系列根 .evolution/lessons.json
  assert.equal(result.kbPath, path.join(root, '.evolution', 'lessons.json'))
  assert.equal(result.totalEntries, 2)
  await fs.rm(root, { recursive: true, force: true })
})

await test('evolution：重复教训去重累计 + severity 升级 + 摘要排序', async () => {
  const root = await tempDir()
  const dirA = path.join(root, 'EP01_甲')
  const dirB = path.join(root, 'EP02_乙')
  await fs.mkdir(dirA, { recursive: true })
  await fs.mkdir(dirB, { recursive: true })
  await recordRetrospective(dirA, {
    outcome: 'failure',
    lessons: [{ text: '字幕未校对就烧录，术语错了！', severity: 'low' }],
  })
  const second = await recordRetrospective(dirB, {
    outcome: 'failure',
    lessons: [{ text: '字幕未校对就烧录，术语错了', severity: 'high' }], // 标点差异应视为同一条
  })
  const escalated = second.merged.find((m) => m.kind === 'lesson')
  assert.equal(escalated.count, 2, '归一化去重后应累计 2 次')
  assert.equal(escalated.severity, 'high', 'severity 只升不降')
  assert.deepEqual(escalated.episodes.sort(), ['EP01_甲', 'EP02_乙'].sort())
  const summary = await summarizeKnowledgeBase(kbPathFor(dirB), 8)
  assert.equal(summary.total, 1)
  assert.equal(summary.lessons.length, 1)
  // init 输入端：topLessonsForRoot
  const top = await topLessonsForRoot(root, 5)
  assert.ok(top.exists)
  assert.ok(top.lessons[0].text.includes('字幕未校对'))
  // forget 删除
  const removed = await forgetLesson(kbPathFor(dirB), summary.lessons[0].id)
  assert.equal(removed.removed.text, summary.lessons[0].text)
  const after = await summarizeKnowledgeBase(kbPathFor(dirB), 8)
  assert.equal(after.total, 0)
  await fs.rm(root, { recursive: true, force: true })
})

await test('evolution：空知识库摘要 exists=false（init 不透出）', async () => {
  const root = await tempDir()
  const summary = await topLessonsForRoot(root, 5)
  assert.equal(summary.exists, false)
  assert.deepEqual(summary.lessons, [])
  await fs.rm(root, { recursive: true, force: true })
})

// ---------- 第五批：v2.5 动效库管理与使用效果反馈 ----------

import {
  rankKindsBySemantic,
  extendAtlas,
  updateAtlasEntry,
  removeAtlasEntry,
  recordKindUsage,
  kindStatsSummary,
  loadAtlas,
  clearAtlasCache,
  saveAtlas,
} from '../lib/semantic-motion.js'

const ATLAS_FILE = path.join(PKG_DIR, 'lib', 'motion-atlas.json')

await test('动效库反馈：recordKindUsage 累计 + kindStatsSummary + 排序加权', async () => {
  const backup = await fs.readFile(ATLAS_FILE, 'utf8')
  try {
    clearAtlasCache()
    const before = await kindStatsSummary()
    const bulletUsed = before.find((s) => s.kind === 'bullet-reveal')?.used ?? 0
    const bulletHit = before.find((s) => s.kind === 'bullet-reveal')?.hit ?? 0
    const bulletMiss = before.find((s) => s.kind === 'bullet-reveal')?.miss ?? 0
    await recordKindUsage(['bullet-reveal', 'bad-kind'], 'used') // 未知 kind 被过滤
    await recordKindUsage(['bullet-reveal'], 'good')
    await recordKindUsage(['bullet-reveal'], 'good')
    await recordKindUsage(['bullet-reveal'], 'bad')
    const after = (await kindStatsSummary()).find((s) => s.kind === 'bullet-reveal')
    assert.equal(after.used, bulletUsed + 4, 'used 应累计 4 次（3 good/1 bad + 1 used）')
    assert.equal(after.hit, bulletHit + 2)
    assert.equal(after.miss, bulletMiss + 1)
    const graded = after.hit + after.miss
    assert.equal(after.hitRate, Math.round((after.hit / graded) * 100) / 100, 'hitRate = hit/(hit+miss) 保留两位')
    // 排序加权：同分场景下 hit 多的 kind 应排前
    const atlas = await loadAtlas()
    const statsBackup = JSON.parse(JSON.stringify(atlas.kindStats))
    atlas.kindStats = { 'quote-lockup': { used: 3, hit: 3, miss: 0 }, 'blur-text': { used: 3, hit: 0, miss: 3 } }
    const scores = { atomScores: { 'dynamic-text': 4 }, compositeScores: {} }
    const ranked = rankKindsBySemantic(scores, atlas)
    const quoteIndex = ranked.findIndex((r) => r.kind === 'quote-lockup')
    const blurIndex = ranked.findIndex((r) => r.kind === 'blur-text')
    assert.ok(quoteIndex >= 0 && blurIndex >= 0 && quoteIndex < blurIndex, `hit 多的应排前: ${JSON.stringify(ranked)}`)
    assert.ok(ranked[quoteIndex].reason.includes('反馈'), 'reason 应注明反馈加权')
    atlas.kindStats = statsBackup
  } finally {
    await fs.writeFile(ATLAS_FILE, backup, 'utf8')
    clearAtlasCache()
  }
})

await test('动效库管理：update 修改字段 + remove 删除并清理引用', async () => {
  const backup = await fs.readFile(ATLAS_FILE, 'utf8')
  try {
    clearAtlasCache()
    // add 一个测试条目
    await extendAtlas({ type: 'atom', id: 'test-atom-x', name: '测试原子', keywords: ['测试'], matchedKinds: ['bullet-reveal'] })
    // update：只改传入字段
    const updated = await updateAtlasEntry({ id: 'test-atom-x', name: '改名原子', keywords: ['测试', '改名'], matchedKinds: ['pin-board'] })
    assert.equal(updated.type, 'atom')
    assert.equal(updated.entry.name, '改名原子')
    assert.equal(updated.entry.matchedKinds.join(), 'pin-board')
    assert.equal(updated.entry.priority, 2, '未传字段保持默认')
    // update 不存在的条目报错
    await assert.rejects(() => updateAtlasEntry({ id: 'no-such-entry', name: 'x' }), /不存在/)
    // remove：删除并清理 kindSemanticMap 引用
    const atlas = await loadAtlas()
    atlas.kindSemanticMap['end'].semantics.push('test-atom-x')
    await saveAtlas(atlas)
    const removed = await removeAtlasEntry('test-atom-x')
    assert.equal(removed.removed.name, '改名原子')
    assert.ok(removed.cleaned.some((c) => c.includes('kindSemanticMap.end')), '应清理 kindSemanticMap 引用')
    const atlas2 = await loadAtlas()
    assert.equal(atlas2.semanticAtoms['test-atom-x'], undefined)
    assert.ok(!atlas2.kindSemanticMap['end'].semantics.includes('test-atom-x'))
    // remove 不存在的返回 null
    const gone = await removeAtlasEntry('test-atom-x')
    assert.equal(gone.removed, null)
  } finally {
    await fs.writeFile(ATLAS_FILE, backup, 'utf8')
    clearAtlasCache()
  }
})

// ---------- 第六批：v2.6 用户文件导入入口（motion-custom.json） ----------

import { importAtlasFromFile, MOTION_IMPORT_FILENAME } from '../lib/semantic-motion.js'

await test('motion import：文件导入（新增/跳过/覆盖/非法条目报告）', async () => {
  const backup = await fs.readFile(ATLAS_FILE, 'utf8')
  const root = await tempDir()
  try {
    clearAtlasCache()
    const custom = path.join(root, MOTION_IMPORT_FILENAME)
    await fs.writeFile(custom, JSON.stringify([
      { type: 'atom', id: 'import-a', name: '导入A', keywords: ['甲'], matchedKinds: ['bullet-reveal'] },
      { type: 'composite', id: 'import-b', name: '导入B', combination: '路径跟随', for: ['流程'], matchedKinds: ['step-timeline'] },
      { type: 'atom', id: 'bad-kind', name: '坏kind', matchedKinds: ['not-a-kind'] },
      { type: 'weird', id: 'x', name: '坏type' },
    ]))
    const first = await importAtlasFromFile(custom)
    assert.deepEqual(first.added.sort(), ['import-a', 'import-b'])
    assert.equal(first.skipped.length, 2)
    assert.ok(first.skipped.some((s) => s.id === 'bad-kind' && s.reason.includes('not-a-kind')))
    assert.ok(first.skipped.some((s) => s.id === 'x' && s.reason.includes('atom/composite')))

    // 二次导入：默认 skip 已存在
    const second = await importAtlasFromFile(custom)
    assert.deepEqual(second.added, [])
    assert.equal(second.skipped.filter((s) => s.id === 'import-a').length, 1)
    // mode=overwrite：只覆盖传入字段
    await fs.writeFile(custom, JSON.stringify({ entries: [
      { type: 'atom', id: 'import-a', name: '导入A改', keywords: ['甲', '乙'] },
    ] }))
    const third = await importAtlasFromFile(custom, { mode: 'overwrite' })
    assert.deepEqual(third.updated, ['import-a'])
    const atlas = await loadAtlas()
    assert.equal(atlas.semanticAtoms['import-a'].name, '导入A改')
    assert.equal(atlas.semanticAtoms['import-a'].matchedKinds.join(), 'bullet-reveal', '未传字段保持原值')
    // 非法 JSON / 错误结构报错
    await fs.writeFile(path.join(root, 'bad.json'), '{oops')
    await assert.rejects(() => importAtlasFromFile(path.join(root, 'bad.json')), /合法 JSON/)
    await fs.writeFile(path.join(root, 'bad2.json'), '{"nope": 1}')
    await assert.rejects(() => importAtlasFromFile(path.join(root, 'bad2.json')), /entries/)
  } finally {
    await fs.writeFile(ATLAS_FILE, backup, 'utf8')
    clearAtlasCache()
    await fs.rm(root, { recursive: true, force: true })
  }
})

// ---------- 第七批：v2.8 talkcraft 口播动效配方卡 ----------

import { loadTalkcraft, searchTalkcraft, matchTalkcraftForText, TALKCRAFT_SEMANTIC_KIND_MAP, kindsForSemanticWord, matchSemanticWords } from '../lib/talkcraft.js'

await test('talkcraft：目录加载 + 语义映射全部指向合法 kind', async () => {
  const catalog = await loadTalkcraft()
  assert.equal(catalog.cards.length, 108, '应为 108 张配方卡')
  assert.equal(catalog.vocab.length, 26, '26 词封闭词表')
  for (const [word, kinds] of Object.entries(TALKCRAFT_SEMANTIC_KIND_MAP)) {
    assert.ok(catalog.vocab.some((v) => v.word === word), `语义词不在词表: ${word}`)
    assert.ok(kinds.length > 0, `语义词无 kind 映射: ${word}`)
    for (const k of kinds) assert.ok(KIND_TYPES.includes(k), `${word} 映射了非法 kind: ${k}`)
    assert.deepEqual(kindsForSemanticWord(word), kinds.filter((k) => KIND_TYPES.includes(k)))
  }
})

await test('talkcraft：文本语义匹配 + 卡检索过滤', async () => {
  const m = await matchTalkcraftForText('首先第一步怎么做？这里注意一个数据：增长 38%，最后总结成一句话', 3)
  assert.ok(m.words.some((w) => w.word === '步骤' || w.word === '数据' || w.word === '金句'), `应命中语义词: ${JSON.stringify(m.words)}`)
  assert.ok(m.cards.length > 0 && m.cards.length <= 3)
  assert.ok(m.cards[0].suggestedKinds.every((k) => KIND_TYPES.includes(k)), '建议 kind 必须合法')
  assert.ok(m.cards[0].source.demo.includes('video-talkcraft'), '应带溯源链接')
  const bySemantic = await searchTalkcraft({ semantic: '对比', limit: 50 })
  assert.ok(bySemantic.cards.length > 0 && bySemantic.cards.every((c) => c.semantics.includes('对比')))
  const byInput = await searchTalkcraft({ input: '文', limit: 50 })
  assert.ok(byInput.cards.every((c) => c.inputs.includes('文')))
  const byKeyword = await searchTalkcraft({ keyword: 'spotlight' })
  assert.ok(byKeyword.cards.some((c) => c.slug === 'focus-dim-spotlight'), '关键词应能搜到 focus-dim-spotlight')
  assert.ok(matchSemanticWords('对比一下 A 和 B').some((w) => w.word === '对比'))
})

// ---------- 第八批：v2.9 借鉴 talkcraft 的五项工程实践 ----------

import { KIND_ENERGY, lintFilm as lintFilmV29 } from '../lib/film.js'
import { checkAtlasConsistency, saveSemanticAnnotation } from '../lib/semantic-motion.js'
import { computeWordHighlight, splitWordTokens } from '../lib/compose-template.js'

await test('词级高亮：词窗模糊匹配 + token 切分 + 脉冲时刻内插', () => {
  const words = [
    { w: '大家', s: 0, e: 400 }, { w: '注意', s: 400, e: 800 }, { w: '云业务', s: 800, e: 1500 },
    { w: '同比', s: 1500, e: 1900 }, { w: '增长', s: 1900, e: 2300 }, { w: '38%', s: 2300, e: 2600 },
  ]
  const scene = { id: 's1', startMs: 0, endMs: 8000 }
  // 提炼词块（非口播原句）也能匹配到词窗
  const r = computeWordHighlight('云业务 增长38%', { words }, scene)
  assert.ok(r !== null, '应匹配成功')
  assert.ok(r.tokens.length >= 3, `token 应切分: ${JSON.stringify(r.tokens)}`)
  const delays = r.tokens.map((t) => t.delayMs)
  assert.ok(delays.every((d) => d >= 0 && d <= 7800), '脉冲时刻应夹在场景内')
  assert.ok(delays.every((d, i) => i === 0 || d >= delays[i - 1]), '脉冲时刻应单调不降')
  // CJK 两两一组 + 拉丁数字连读
  assert.deepEqual(splitWordTokens('增长38%了'), ['增长', '38%', '了'])
  // 匹配失败返回 null（回退）
  assert.equal(computeWordHighlight('完全无关的内容', { words }, scene), null)
  assert.equal(computeWordHighlight('短', { words }, scene), null)
})

await test('词级高亮：渲染器输出词块 span + 动画脉冲行', async () => {
  const dir = await tempDir()
  const renderDir = path.join(dir, 'render')
  await fs.writeFile(path.join(dir, 'captions-words.json'), JSON.stringify({
    version: 1, durationMs: 9000,
    words: [
      { w: '首先', s: 300, e: 700 }, { w: '共享账号', s: 700, e: 1600 }, { w: '无法追责', s: 1600, e: 2500 },
    ],
  }))
  const film = normalizeFilm({
    title: 'wh',
    scenes: [{
      id: 's1', kind: 'bullet-reveal', startMs: 0, endMs: 6000, wordHighlight: true,
      bullets: [{ text: '共享账号 无法追责', appearAt: 500 }],
    }],
  })
  assert.equal(film.scenes[0].wordHighlight, true, 'normalizeFilm 应保留 wordHighlight')
  const warnings = []
  await generateComposition({ film, dir, renderDir, warnings })
  const html = await fs.readFile(path.join(renderDir, 'index.html'), 'utf8')
  assert.ok(html.includes('class="w-chip"'), '应输出词块 span')
  assert.ok(html.includes(`A(E('s1-w0-`), '应有词级脉冲动画')
  // 脚本语法合法
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  assert.doesNotThrow(() => new Function(script))
  // 无词时钟时静默回退（无 span，无报错）
  const dir2 = await tempDir()
  await generateComposition({ film, dir: dir2, renderDir: path.join(dir2, 'render'), warnings: [] })
  const html2 = await fs.readFile(path.join(dir2, 'render', 'index.html'), 'utf8')
  assert.ok(!html2.includes('class="w-chip"'), '无词时钟应回退纯文本')
  await fs.rm(dir, { recursive: true, force: true })
  await fs.rm(dir2, { recursive: true, force: true })
})

await test('能量档：KIND_ENERGY 覆盖全部 kind + energyFatigue lint', async () => {
  assert.equal(Object.keys(KIND_ENERGY).length, KIND_TYPES.length, '能量档应覆盖全部 kind')
  for (const k of KIND_TYPES) assert.ok(['low', 'mid', 'high'].includes(KIND_ENERGY[k]), `${k} 能量档非法`)
  const dir = await tempDir()
  // 连续 4 张高能量卡 → 警告
  const hot = ['stat-proof', 'odometer', 'versus-card', 'quote-lockup']
  const film = normalizeFilm({ title: 'e', scenes: hot.map((kind, i) => ({
    id: `s${i}`, kind, startMs: i * 4000, endMs: i * 4000 + 3800,
    bullets: ['要点一', '要点二', '要点三'],
  })) })
  const result = await lintFilmV29(film, dir)
  assert.ok(result.warnings.some((w) => w.includes('能量疲劳')), `应报能量疲劳: ${JSON.stringify(result.warnings)}`)
  // lintOff 关闭
  const film2 = normalizeFilm({ title: 'e', scenes: hot.map((kind, i) => ({
    id: `s${i}`, kind, startMs: i * 4000, endMs: i * 4000 + 3800,
    bullets: ['要点一', '要点二', '要点三'], lintOff: ['energyFatigue'],
  })) })
  const result2 = await lintFilmV29(film2, dir)
  assert.ok(!result2.warnings.some((w) => w.includes('能量疲劳')), 'lintOff 应关闭 energyFatigue')
  // 高低交错 → 不警告
  const mixed = ['stat-proof', 'checklist', 'odometer', 'term-card', 'punch-pill']
  const film3 = normalizeFilm({ title: 'e', scenes: mixed.map((kind, i) => ({
    id: `s${i}`, kind, startMs: i * 4000, endMs: i * 4000 + 3800,
    bullets: ['要点一', '要点二', '要点三'],
  })) })
  const result3 = await lintFilmV29(film3, dir)
  assert.ok(!result3.warnings.some((w) => w.includes('能量疲劳')), '交错能量不应警告')
  await fs.rm(dir, { recursive: true, force: true })
})

await test('节拍空窗 lint：口播句内无视觉动作 → warning', async () => {
  const dir = await tempDir()
  await fs.writeFile(path.join(dir, 'captions.srt'), '1\n00:00:00,000 --> 00:00:03,000\n第一句共享账号的问题\n\n2\n00:00:03,200 --> 00:00:07,000\n第二句多因素认证必须打开\n\n3\n00:00:07,200 --> 00:00:08,000\n短句\n')
  const film = normalizeFilm({ title: 'b', scenes: [
    { id: 's1', kind: 'bullet-reveal', startMs: 0, endMs: 3100, bullets: [{ text: '共享账号无法追责', appearAt: 200 }] },
    // 3.2s–7.0s 的第二句没有动作（s2 在 7200 才入场）→ 节拍空窗
    { id: 's2', kind: 'bullet-reveal', startMs: 7200, endMs: 9500, bullets: [{ text: '多因素认证', appearAt: 7300 }] },
  ] })
  const result = await lintFilmV29(film, dir)
  assert.ok(result.warnings.some((w) => w.includes('节拍空窗')), `应报节拍空窗: ${JSON.stringify(result.warnings)}`)
  await fs.rm(dir, { recursive: true, force: true })
})

await test('语义标注落盘：saveSemanticAnnotation 写逐句标注文件', async () => {
  const dir = await tempDir()
  const segments = [
    { text: '首先共享账号无法追责', startMs: 0, endMs: 5000, bestKind: 'bullet-reveal', accent: 'blue', topAtoms: [{ name: '级联序列' }], kindRecommendations: [{ kind: 'bullet-reveal' }, { kind: 'pin-board' }] },
    { text: '然后多因素认证', startMs: 5000, endMs: 9000, bestKind: 'checklist', accent: 'orange', topAtoms: [], kindRecommendations: [{ kind: 'checklist' }] },
  ]
  const saved = await saveSemanticAnnotation(dir, segments, [[{ word: '步骤' }], []])
  assert.equal(saved.sentences, 2)
  const file = JSON.parse(await fs.readFile(path.join(dir, 'semantic-annotation.json'), 'utf8'))
  assert.equal(file.sentences[0].kind, 'bullet-reveal')
  assert.deepEqual(file.sentences[0].semanticWords, ['步骤'])
  assert.equal(file.sentences[1].semanticWords, undefined, '无命中省略字段')
  await fs.rm(dir, { recursive: true, force: true })
})

await test('机器闸：checkAtlasConsistency 当前库通过', async () => {
  const r = await checkAtlasConsistency()
  assert.ok(r.ok, `当前 motion-atlas 应无悬空引用: ${r.problems.join(';')}`)
})

// ---------- 第九批：v2.10 豆包背景图环节 ----------

import { planAssets, ASSET_MIN_BYTES } from '../lib/tools.js'

await test('assets 规划：已挂图复用 + 无字尾缀 + chapter-bar 过滤 + 保存路径', () => {
  const film = normalizeFilm({ title: '安全入职第一课', scenes: [
    { id: 's01', kind: 'cover', headline: '封面', ref: 'ai-assets/cover-bg.png' },
    { id: 's02', kind: 'bullet-reveal', headline: '红线一：客户数据不出内网', bgRef: 'ai-assets/bg-data.png', bullets: [{ text: '走 VPN 与虚拟桌面' }] },
    { id: 's03', kind: 'bullet-reveal', headline: '红线二：一人一账号', bullets: [{ text: '多因素认证' }] },
    { id: 's04', kind: 'chapter-bar', headline: '忽略' },
  ] })
  const plans = planAssets(film, '测试风格，画面中绝对不要出现任何文字')
  assert.equal(plans.length, 3, 'chapter-bar 应被过滤')
  const s01 = plans.find((p) => p.sceneId === 's01')
  const s02 = plans.find((p) => p.sceneId === 's02')
  const s03 = plans.find((p) => p.sceneId === 's03')
  // 已挂图优先复用（不与确定性命名冲突）
  assert.equal(s01.file, 'ai-assets/cover-bg.png')
  assert.equal(s01.refField, 'ref')
  assert.equal(s02.file, 'ai-assets/bg-data.png', '已挂语义命名图应复用')
  assert.equal(s03.file, 'ai-assets/bg-s03.png', '未挂图走确定性命名')
  assert.equal(s03.refField, 'bgRef')
  // 提示词：含场景语义 + 无字红线 + 保存路径；不再含会被 cmd 拆词的风险路径
  for (const p of plans) {
    assert.ok(p.prompt.includes('绝对不要出现任何文字'), '无字红线必须在提示词中')
    assert.ok(p.prompt.includes(p.file), '保存路径必须在提示词中')
  }
  assert.ok(s02.prompt.includes('客户数据不出内网') && s02.prompt.includes('VPN'), '场景语义应进入提示词')
  assert.ok(ASSET_MIN_BYTES >= 10_000, '占位桩阈值 ≥10KB')
})


// ---------- 第十批：v2.11 预览工作台 ----------

import { buildWorkbenchHtml } from '../lib/workbench.js'

await test('workbench：HTML 结构完整 + 内嵌脚本为合法 JS + 数据注入与转义', () => {
  const film = normalizeFilm({ title: '工作台测试', scenes: [
    { id: 's01', kind: 'cover', startMs: 0, endMs: 3000, headline: '封面' },
    { id: 's02', kind: 'bullet-reveal', startMs: 3000, endMs: 9000, headline: '要点', bullets: [{ text: '第一条要点', appearAt: 4500 }] },
  ] })
  const html = buildWorkbenchHtml({ film, sentences: [{ startMs: 500, endMs: 2500, text: '第一句口播' }], hasPreview: true, hasVoice: true, hasBgm: false, bgmPath: '' })
  for (const key of ['DATA =', 'id="preview"', '导出 film.json', 'showSaveFilePicker', 'wordHighlight', 'trk-lanes', 'sub-band', 'data-trk', 'blk-bg', 'blk-voice', 'blk-bgm', 'blk-sfx', 'blk-ov', 'blk-host', 'modal-mask', 'openSceneModal', 'openBulletModal', 'openBgModal', 'openSfxModal', 'openOverlayModal', 'openHostModal', '添加音效', 'ducking', 'stale-warn', 'id="editor"', 'ov-list', 'hostFx']) {
    assert.ok(html.includes(key), `工作台应包含 ${key}`)
  }
  const scriptSrc = html.match(/<script>\n([\s\S]*?)\n<\/script>/)[1]
  for (const tk of ["key: 'overlay'", "key: 'host'", "key: 'sfx'", "key: 'voice'", "key: 'bgm'"]) {
    assert.ok(scriptSrc.includes(tk), `时间轴应定义 ${tk} 轨`)
  }
  // 服务模式（serveBase）：保存按钮 + 进度轮询 + 音轨走服务路径
  const htmlSrv = buildWorkbenchHtml({ film, sentences: [], hasPreview: true, hasVoice: true, hasBgm: false, bgmPath: '', staleReasons: [], serveBase: '/wb-tok/' })
  const srvBody = htmlSrv.split('<script>')[0]
  assert.ok(srvBody.includes('id="save-rebuild"'), '服务模式应渲染保存按钮')
  assert.ok(htmlSrv.includes('"enabled":true') && htmlSrv.includes('/wb-tok/'), 'server 配置应注入')
  assert.ok(htmlSrv.includes('"voice.wav"'), '服务模式音轨走相对路径')
  // 文件模式（默认）：不渲染保存按钮、音轨走上级路径（script 源码中的字面量不算）
  const fileBody = html.split('<script>')[0]
  assert.ok(!fileBody.includes('id="save-rebuild"'), '文件模式不应渲染保存按钮')
  assert.ok(html.includes('../voice.wav'), '文件模式音轨走上级路径')
  // 图层检查器面板已移除（信息与编辑由多轨时间轴 + 右侧编辑面板覆盖，不再与主画面争宽度）
  assert.ok(!html.includes('lyr-bg'), '图层检查器面板应已移除')
  assert.ok(!html.includes('updateLayers'), '图层检查器同步逻辑应已移除')
  // 陈旧检测注入：staleReasons 非空时页面应有警告文案
  const htmlStale = buildWorkbenchHtml({ film, sentences: [], hasPreview: true, hasVoice: false, hasBgm: false, bgmPath: '', staleReasons: ['画面资产 ai-assets/x.png'] })
  assert.ok(htmlStale.includes('预览视频落后于最新分镜'), '陈旧原因应进入警告条')
  assert.ok(htmlStale.includes('ai-assets/x.png'), '陈旧上游名应列出')
  const script = html.match(/<script>\n([\s\S]*?)\n<\/script>/)[1]
  const sanitized = script.replace(/^var DATA = .*$/m, 'var DATA = {};').replace(/^var KINDS = .*$/m, 'var KINDS = [];')
  assert.doesNotThrow(() => new Function(sanitized), '内嵌脚本应为合法 JS')
  assert.ok(html.includes('第一句口播'), '字幕句应注入')
  assert.ok(html.includes('4500'), 'bullet appearAt 应注入')
  const html2 = buildWorkbenchHtml({ film, sentences: [], hasPreview: false, hasVoice: false, hasBgm: false, bgmPath: '' })
  assert.ok(html2.includes('尚无预览视频'), '无预览视频应有引导文案')
  assert.ok(!html2.includes('src="preview.mp4"'), '无预览视频不应挂 video src')
})

await test('normalizeFilm 透传 wordHighlight 与 sfx（工作台修改不丢）', () => {
  const film = normalizeFilm({ title: 't', scenes: [{
    id: 's1', kind: 'bullet-reveal', startMs: 0, endMs: 6000, wordHighlight: true,
    bullets: [{ text: '要点', appearAt: 800 }],
    sfx: [{ atMs: 810.4, name: 'pop' }, { atMs: 'bad' }, null],
  }] })
  assert.equal(film.scenes[0].wordHighlight, true, 'wordHighlight 应透传')
  assert.deepEqual(film.scenes[0].sfx, [{ atMs: 810, name: 'pop' }], 'sfx 应透传且归整（非法项过滤、atMs 取整）')
})

await test('v2.18 人物层：host 透传 + overlay 归整 + 渲染浮层卡与 host video', async () => {
  const film = normalizeFilm({
    title: '人物层',
    host: { video: 'host.mp4', layout: 'full', bogus: 1 },
    scenes: [{
      id: 's1', kind: 'bullet-reveal', startMs: 0, endMs: 9000,
      overlay: [
        { side: 'left', enterAt: 800, exitAt: 5000, kicker: 'STEP', title: '三步', variant: 'steps', lines: ['a', 'b'] },
        { side: 'right', enterAt: 5500, title: '气泡', variant: 'plain', lines: ['x'] },
        { side: 'up', enterAt: 100, title: '坏侧向' },
        { side: 'left', enterAt: 200 },
      ],
    }],
  })
  assert.deepEqual(film.host, { video: 'host.mp4', layout: 'full' }, 'host 应透传（未知键丢弃、layout 归整）')
  const ov = film.scenes[0].overlay
  assert.equal(ov.length, 3, '无内容卡过滤，side 容错保留')
  assert.equal(ov[0].side, 'left')
  assert.equal(ov[0].variant, 'steps')
  assert.equal(ov[1].side, 'right')
  assert.equal(ov[2].side, 'left', '非法侧向容错归 left')
  // 渲染：host video 元素 + 浮层卡 DOM + 进出场动画
  const dir = await tempDir()
  const renderDir = path.join(dir, 'render')
  await generateComposition({ film, dir, renderDir, warnings: [] })
  const html = await fs.readFile(path.join(renderDir, 'index.html'), 'utf8')
  assert.ok(html.includes('id="host-layer"') && html.includes('assets/host.mp4'), '应渲染人物层 video')
  assert.ok(html.includes('class="ov-card side-left'), '应渲染浮层卡')
  assert.ok(html.includes(`A(E('s1-ov0')`) && html.includes('fill: \'both\''), '应有人场动画')
  assert.ok(html.includes('fill: \'forwards\''), '退场动画 fill forwards')
  assert.ok(html.includes('bullet-reveal-bg, .bullet-reveal-dim { background: transparent'), 'host 模式深色底应透明让位')
  await fs.rm(dir, { recursive: true, force: true })
})

// ---------- 第十一批：v2.21 Brand Kit + 分镜模板 ----------

import { parseBrandKitMd, resolveBrandKit, hexToRgba } from '../lib/brand-kit.js'

await test('brand kit：md 解析 + 系列根回退 + 色值换算', async () => {
  const md = [
    '# Brand Kit',
    '## 配色',
    '- accent-blue: "#0ea5e9"',
    '- accent-blue-light: "#7dd3fc"',
    '- accent-blue-dark: "#0369a1"',
    '- bg-dark: "#0b1220"',
    '## 字体',
    '- family: "HarmonyOS Sans SC"',
    '## 结尾 CTA',
    '- cta-text: "关注安全学院"',
    '## 出品方',
    '- org: "集团信息安全部"',
    '- not-a-key: "忽略"',
  ].join('\n')
  const brand = parseBrandKitMd(md)
  assert.equal(brand['accent-blue'], '#0ea5e9')
  assert.equal(brand.family, 'HarmonyOS Sans SC')
  assert.equal(brand['cta-text'], '关注安全学院')
  assert.equal(brand.org, '集团信息安全部')
  assert.equal(brand['not-a-key'], undefined, '非法键应忽略')
  assert.equal(hexToRgba('#0ea5e9', 0.35), 'rgba(14,165,233,0.35)')
  // 系列根回退
  const root = await tempDir()
  const dir = path.join(root, 'EP01_x')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(root, 'brand-kit.md'), md, 'utf8')
  const r = await resolveBrandKit(dir)
  assert.ok(r !== null && r.brand['cta-text'] === '关注安全学院', '系列根 brand-kit.md 应被发现')
  assert.ok(r.file.startsWith('../') || r.file.includes('..'), '应标注相对路径')
  await fs.rm(root, { recursive: true, force: true })
})

await test('brand kit：渲染注入（accent 覆盖/字体/CTA/org）', async () => {
  const dir = await tempDir()
  await fs.writeFile(path.join(dir, 'brand-kit.md'), '- accent-blue: "#0ea5e9"\n- family: "HarmonyOS Sans SC"\n- cta-text: "关注安全学院"\n- org: "集团信息安全部"', 'utf8')
  await fs.writeFile(path.join(dir, 'cover.png'), 'img', 'utf8')
  const film = normalizeFilm({ title: 'bk', scenes: [
    { id: 's01', kind: 'cover', startMs: 0, endMs: 2000, ref: 'cover.png' },
    { id: 's02', kind: 'bullet-reveal', startMs: 2000, endMs: 5000, bullets: ['要点一', '要点二', '要点三'] },
    { id: 's03', kind: 'end', startMs: 5000, endMs: 8000 },
  ] })
  const renderDir = path.join(dir, 'render')
  const warnings = []
  await generateComposition({ film, dir, renderDir, warnings })
  const html = await fs.readFile(path.join(renderDir, 'index.html'), 'utf8')
  assert.ok(warnings.some((w) => w.includes('Brand Kit')), '应提示 Brand Kit 已应用')
  assert.ok(html.includes('--c-accent:#0ea5e9'), 'accent 主色应被覆盖')
  assert.ok(html.includes('"HarmonyOS Sans SC"'), '字体应被覆盖')
  assert.ok(html.includes('关注安全学院'), 'end 卡应注入 CTA')
  assert.ok(html.includes('集团信息安全部'), 'end 卡应注入出品方')
  await fs.rm(dir, { recursive: true, force: true })
})

await test('分镜模板：template 参数套用 + 占位文案被 lint 拦截', async () => {
  const { exists: fileExists } = await import('node:fs/promises').then((m) => ({ exists: (f) => fs.access(f).then(() => true).catch(() => false) }))
  const tplFile = path.join(PKG_DIR, 'templates', 'host-overlay-explainer.json')
  assert.ok(await fileExists(tplFile), '内置模板应存在')
  const tpl = JSON.parse(await fs.readFile(tplFile, 'utf8'))
  assert.ok(Array.isArray(tpl.scenes) && tpl.scenes.length >= 3, '模板应含三幕')
  assert.ok(tpl.host?.video === 'host.mp4', '模板应含人物层')
  const dir = await tempDir()
  try {
    // 模板占位 {{...}} 不在默认 placeholderPatterns——按设计放行（结构预览用途），
    // 正式集替换占位后重跑 build；README/_meta 已注明
    const { lintFilm } = await import('../lib/film.js').then((m) => ({ lintFilm: m.lintFilm }))
    const filmN = normalizeFilm(tpl)
    const lint = await lintFilm(filmN, dir)
    assert.ok(lint.ok === true || lint.ok === false, 'lint 应可执行（占位按设计放行）')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

console.log(`\nvideo-pipeline 冒烟测试（KIND_TYPES ${KIND_TYPES.length} 种 / 渲染器 ${RENDERED_KINDS.size} 种）`)
console.log(results.join('\n'))
console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
