# 知识视频默认风格预设（Knowledge Video Default Style）

本文件固化 EP01「Spec驱动开发入门」验证通过的风格参数，后续知识短视频制作以此为准，无需逐集重新约定。

**当前版本：v3（MotionGit 对标修复）**

---

## 1. 画面规格

| 项 | 值 |
|---|---|
| 分辨率 | 1080 × 1920（9:16 竖屏） |
| 帧率 | 30 fps |
| 色彩空间 | yuv420p, bt709 |
| 容器 | MP4 + faststart |

---

## 2. 色彩与背景

- **主背景色**：`#0a0f1a`（深蓝黑，沉浸式暗色）
- **画面底层**：AI 生成插图暗色背景（Doubao / 即梦）+ 暗化渐变叠层
  - 插图不透明度：`0.35`
  - 渐变叠层：`linear-gradient(180deg, rgba(10,15,26,0.55) 0%, rgba(10,15,26,0.75) 50%, rgba(10,15,26,0.90) 100%)`
- **信息层**：kind 动效卡片（bullet-reveal / step-timeline / checklist / quote-lockup / versus-card 等）承载全部信息
- **底部字幕区**：固定 100 px 高纯黑条 `drawbox=y=ih-100:color=black@1:height=100:t=fill`
- **禁止**：PPT 页面与 kind 卡片同时叠加、静态无意义底图、纯白/高饱和背景

### PPT 定位（v2.5 核心变更）

- **PPT 退化为信息源**：`source.pptx` 仅用于提取口播稿和知识点结构
- `ppt-pages/*.png` **不再作为画面层**
- 所有知识点由 kind 卡片动态呈现
- AI 插图（`ai-assets`）仅负责暗色沉浸氛围，不承载信息

### 2.1 强调色系统（accent）

同一段内所有卡片共用同一种 accent，整段统一：

| accent | 语义 | 色值 |
|---|---|---|
| `blue` | 数据、证据、肯定 | `#3b82f6` |
| `alert` | 否定、痛点、错误 | `#ef4444` |
| `orange` | 转变、对比、行动 | `#f59e0b` |

---

## 3. 字体与排版

- **中文字体**：Microsoft YaHei（回退 sans-serif）
- **标题字号**：52 px（场景标题）/ 68 px（大标题）/ 140 px（stat-proof 大数字）
- **要点字号**：36 px（headline 卡片）/ 26 px（普通 bullet）/ 24 px（subline 卡片）
- **字幕字号**：15 px（FontSize=15, MarginV=4）
- **字重**：标题 800、正文 600
- **要点样式**：深蓝灰卡片 `rgba(15,23,42,0.88)` + 左侧 3 px 强调色边
- **要点位置**：垂直居中 `top: 50%; transform: translateY(-50%)`
- **字数红线**：单条 bullet ≤24 字，headline ≤30 字

---

## 4. 音画同步规范（硬规则）

### 4.1 时间轴对齐
- **Scene 起止时间**必须按 `captions.srt` 字幕时间确定：`startMs` = 该段落第一句字幕开始时间，`endMs` = 最后一句字幕结束时间（取整到秒）。
- **反例**：口播开场白到 15.9s 才结束，cover 只给 0-6s → 口播还在讲开场，画面已切走。

### 4.2 Bullet 精确时间绑定（appearAt）
- **推荐格式**：`bullets: [{ "text": "...", "appearAt": 54600 }, ...]`
- **appearAt 取值**：对应该 bullet 所覆盖的口播句子在 `captions.srt` 中的**开始时间**（毫秒）。
- **强制使用场景**：口播节奏快、多句连读时，必须用 appearAt，不能用 Uniform 分布。
- **Uniform 分布**：仅作为 fallback，当 bullet 无 appearAt 时，按 `interval = scene 时长 / (bullets.length + 1)` 均匀分布。
- **卡内节奏自动计算**：模板自动按 `staggerMs ≈ dur / (items + 1) × 0.9` 计算。

### 4.3 信息密度
- **画面必须与口播同步**：每个场景的 bullets 必须覆盖该时段口播的全部核心论点、解释和金句，不能只写标题或关键词。
- **单镜 bullets 数量**：建议 **3–8 条**，过少会 warning。
- **单镜画面文字总量**（headline + subline + bullets）建议 **不少于 60 字**，过低会 warning。
- **反例**：口播讲了三层论证，画面只放一句「先对齐，再生成」→ 不合格。
- **正例**：把口播中的对比、案例、结论都拆成独立 bullet，如「说『做个登录』，它顺手建张不搭的用户表」。

---

## 5. 动效规范

### 5.1 动效卡 kind 系统（v2 核心）

AI 不再每次「重新抽卡」，而是从预制 kind 库中挑选，只负责「哪段话配哪张卡、几秒进几秒出」。

| 分组 | kind | 用途 | 触发场景 |
|---|---|---|---|
| 结构层 | `cover` | 封面 | 片头 0-5s |
| | `transition` | 转场 | 段落切换 |
| | `end` | 结尾 | 片尾 CTA |
| | `chapter-bar` | 章节导航条 | 常驻全程（自动） |
| 要点呈现 | `bullet-reveal` | 要点逐条弹出 | 默认/概念讲解 |
| | `pin-board` | 要点钉板 | 讲过不撤的要点 |
| | `focus-card` | 全屏聚焦运镜 | 抛出 2-3 个核心要点 |
| 数据/证据 | `stat-proof` | 大数字滚动 | 里程碑/成绩/金额 |
| | `ring-metric` | 指标环 | 单个比例指标 |
| | `odometer` | 翻牌计数器 | 单个整数里程 |
| | `rank-bars` | 排名条 | 多项数据对比 |
| | `growth-curve` | 增长曲线 | 越攒越多的复利叙事 |
| | `growth-bars` | 增长柱状 | 多期数值逐柱拔高 |
| | `donut-split` | 环形分块 | 占比构成拆解 |
| 对比取舍 | `versus-card` | 左右 VS 对比 | 二选一/旧 vs 新 |
| 金句观点 | `quote-lockup` | 金句定格 | 多行金句逐行揭示 |
| | `punch-pill` | 金句药丸 | 短金句/设问定格 |
| | `blur-text` | 模糊浮现 | 情绪/走心句 |
| | `type-shift` | 排版流 | 大小字错落的节奏强调 |
| 步骤流程 | `step-timeline` | 步骤时间线 | 流程/章节大纲 |
| | `checklist` | 步骤打勾 | 流程逐项完成 |
| 教程标注 | `term-card` | 术语解释 | 出现术语要解释 |
| | `ui-callout` | 界面标注 | 模拟界面+要点气泡 |
| 场景/B-roll | `terminal-3d` | 终端打字机 | 命令行/代码演示 |

**严禁发明新 kind。** 词汇表以 `lib/film.js` `KIND_TYPES`（25 种）为单一事实源，渲染器注册表 `lib/compose-template.js` `RENDERER_ENTRIES` 必须与之互相覆盖（`video_pipeline_check` 自检）。

### 5.2 图形优先（防 PPT 化）

按优先级选卡：
1. **证据优先**：有数字/比例 → `stat-proof` / `ring-metric` / `odometer`
2. **对比**：`versus-card`
3. **步骤**：`step-timeline` / `checklist`
4. **金句**：`quote-lockup` / `punch-pill` / `blur-text`
5. **纯概念**：才用 `bullet-reveal`

**禁止**把口播原句整句搬上画面，必须提炼成词块。

### 5.3 通用动效表

| 元素 | 动效 | 备注 |
|---|---|---|
| 封面/转场/结尾 | 淡入 + 上滑 | `translateY(30–40px) → 0` |
| bullet-reveal | **逐条 stagger 弹出** | `translateY(20px) → 0` |
| stat-proof | 缩放弹出 + 数字发光 | `scale(0.92) → 1` |
| quote-lockup | 逐行揭示 | `translateY(12px) → 0` |
| step-timeline | 左侧滑入 | `translateX(-30px) → 0` |
| versus-card | 左右对撞 + VS 圆标 | `translateX(±50px) → 0` |
| checklist | 左侧滑入 + 打勾 | `translateX(-20px) → 0` |
| terminal-3d | 终端淡入 + 逐行打字 | 逐行 opacity 0→1 |
| 进度条 | 线性缩放 | 贯穿全片 |
| **dimAt 讲过变浅** | 压暗 55% | 旧信息在场但让位 |
| **禁止** | 扫光过渡、粒子、外发光脉冲 | 已全数移除 |

### 5.4 编排节奏硬规则

- **开头 0-5s 必须有钩子卡**（cover 或 blur-text）。
- **相邻两张内容卡不许同 kind**（常驻层除外）。
- **同屏叠卡不超过 4 张**（常驻层不计入）。
- **单卡时长 ≥1.5s**，<1.5s 视为快闪 warning。
- **>3s 无新动作**视为空白段 warning。
- **段界统一清场**：段落结束时同段所有卡共用 `end` 退场。

---

## 6. kind 专用字段

### 6.1 通用字段（所有 kind 支持）

```json
{
  "id": "s01",
  "kind": "bullet-reveal",
  "startMs": 0,
  "endMs": 16000,
  "accent": "blue",
  "seg": "seg-1",
  "dimAt": 12000,
  "offsetX": 0,
  "offsetY": 0,
  "scale": 1,
  "speed": 1,
  "lintOff": ["bulletLength"]
}
```

### 6.2 kind-specific params

单一事实源：`lib/film.js` `KIND_PARAMS_SCHEMAS`（build/validate 时按它校验类型/枚举/范围，未知键 warning）。渲染器实际读取的字段即下表。

| kind | params |
|---|---|
| `stat-proof` | `{ "kickerZh": "粉丝突破", "value": "30000", "prefix": "", "suffix": "+", "footZh": "SOURCE·B站后台·2026.6" }` |
| `versus-card` | `{ "aKicker": "你以为", "aTitle": "收藏=学习", "bKicker": "其实", "bTitle": "收藏≠内化", "winner": "b" }`（winner 枚举 a/b/none） |
| `step-timeline` | `{ "revealed": 2 }`（预揭示步数，整数 ≥0） |
| `checklist` | `{ "checked": 2 }`（预打勾数，整数 ≥0） |
| `terminal-3d` | `{ "file": "bash", "cps": 30 }`（打字速度，≥1） |
| `term-card` | `{ "en": "MVP", "term": "最小可行产品", "def": "用最少功能验证核心假设" }` |
| `ring-metric` | `{ "value": 68, "unit": "%", "labelZh": "内网覆盖率" }`（value 0–100） |
| `odometer` | `{ "value": "12580", "kickerZh": "服务人次", "footZh": "累计" }`（纯数字串） |
| `rank-bars` | `{ "values": [92, 78, 61], "max": 100, "unit": "" }` |
| `growth-curve` | `{ "points": [12, 38, 55, 90] }`（≥2 个数值点） |
| `growth-bars` | `{ "values": [20, 45, 88], "max": 100, "unit": "" }` |
| `donut-split` | `{ "values": [45, 30, 25] }`（占比数组，不强制和为 100） |
| `punch-pill` | `{ "kickerZh": "记住", "footZh": "本集金句" }` |
| `end` | `{ "kickerZh": "", "footZh": "" }` |
| 其余 kind | 无 params（bullet/headline/subline 承载全部信息；带 params 会被 warning 提示忽略） |

### 6.3 常驻 chapter-bar

在 `film.json` 顶层添加 `chapters`：

```json
{
  "chapters": [
    { "label": "问题", "startMs": 0 },
    { "label": "解法", "startMs": 16000 },
    { "label": "工具", "startMs": 42000 },
    { "label": "实践", "startMs": 84000 }
  ]
}
```

---

## 7. 音频规范

| 项 | 值 |
|---|---|
| 配音 | 本地 TTS（CosyVoice / Qwen3-TTS），整段合成，固定讲师音色 |
| 响度归一化 | **−22 LUFS**，TP −9 dB，LRA 2 |
| BGM | 可选已授权轻音乐，base volume **0.18**，带 sidechain ducking |
| 音频编码 | AAC 192 kbps |

---

## 8. 场景卡片轨道规则

| kind | 轨道 | 画面来源 | 背景处理 |
|---|---|---|---|
| `cover` | AI | `ai-assets/cover.png` | 全屏图 + 渐变遮罩 |
| `transition` | AI | 纯色/文字 | 无图 |
| `bullet-reveal` | PPT | `ppt-pages/page-XX.png` | AI 插图背景 `bgRef` |
| `stat-proof` | PPT/AI | 数字字卡 | 可选 `bgRef` |
| `versus-card` | PPT | 左右分屏图 | 暗色背景 |
| `quote-lockup` | AI | 毛玻璃字卡 | 暗色背景 |
| `end` | AI | 纯色/文字 | 无图 |

> 硬规则：**带字、带数、带清单的画面一律走 PPT 主轨**；AI 生图绝不碰信息层。

---

## 9. 工程结构约定

```
EP01_标题/
├── source.pptx          # 原始讲稿（带备注）
├── ai-assets/           # AI 配图：仅限封面、转场、无字插图
│   ├── cover.png
│   └── *.png
├── ppt-pages/           # PPT 主轨页面图（自动产出）
├── render/              # HyperFrames 工程（自动产出）
│   └── video.mp4        # 无声画面
├── voice.wav            # 本地 TTS 配音
├── captions.srt         # faster-whisper 字幕（需人工校对）
├── film.json            # 分镜唯一事实源（v2 kind 系统）
└── *_9x16.mp4           # 最终成片
```

---

## 10. 配置速查（config.js 默认值）

```js
{
  loudness: -22,
  loudnessTP: -9,
  loudnessLRA: 2,
  bgmVolume: 0.18,
  burnSubtitles: true,
  subtitleStyle: 'FontName=Microsoft YaHei,FontSize=15,...',
  renderQuality: 'high',
  crf: 19,
  // Lint 阈值
  lintMinCardDurationMs: 1500,
  lintMaxBlankGapMs: 3000,
  lintMaxCardsOnScreen: 4,
  lintMaxBulletChars: 24,
  lintMaxHeadlineChars: 30,
  autoChapterBar: true,
}
```

---

## 11. Lint 编排体检器规则

运行时机：`video_pipeline_film action=build` 后自动执行。

| 级别 | 规则 | 说明 |
|---|---|---|
| **Error** | 占位文案残留 | 含「示例/placeholder/请替换/TODO/FIXME」 |
| **Error** | 时间越界 | `endMs` 超出配音总时长 |
| **Error** | 画面文件缺失 | `ref`/`bgRef` 指向的文件不存在 |
| **Warning** | 快闪 | 单卡时长 <1.5s |
| **Warning** | 空白段 | >3s 无新动作（enter/bullet） |
| **Warning** | 同屏叠卡过多 | 同屏 >4 张内容卡 |
| **Warning** | 相邻同 kind | 相邻两张内容卡 kind 相同 |
| **Warning** | bullet 过长 | 单条 >24 字 |
| **Warning** | headline 过长 | >30 字 |
| **Warning** | bullets 过少/过多 | <3 或 >8 条 |
| **Warning** | 信息密度偏低 | 单镜文字总计 <60 字 |
| **Warning** | 多样性不足 | 全片 kind 种类 <3 |
| **Warning** | 配音覆盖不足 | 分镜只覆盖配音 <90% |

每张卡可设 `"lintOff": true` 或 `"lintOff": ["规则名"]` 主动忽略。

---

## 12. 变更日志

- **2026-11-27 v3** MotionGit 对标修复：
  - 第一批：v1 兼容链修复（render/validate 统一 normalizeFilm）；补齐 9 种 kind 渲染器并注册表化（RENDERER_ENTRIES + check 一致性自检）；确定性输出（film 内容哈希替代 Date.now，.render-state.json 哈希对账）；semanticTag 透传；口径统一（响度 −22 / 词汇表 KIND_TYPES 单源）；versus-card 支持 leftRef/rightRef 图片
  - 第二批：**字幕环节前置**（6a→环节 4，先于分镜落地，appearAt 音画对齐真正可执行）+ film `action=resync`（时间轴缩放到配音实测时长、appearAt 吸附/文本匹配字幕句首）；**asset-manifest.json 素材哈希链**（build 固证、validate 核对哈希与配音时长漂移）；**pipeline-state.json 验证状态链**（generated/human_verified/auto_verified/encoded_output_verified 落盘，上游变化自动降级下游确认，status 显示真实阶段并支持 confirm 标记）；**video_pipeline_verify 成片核验**（ffprobe 事实 + ebur128 实测响度 + 逐镜三点抽帧活性/黑帧 + 字幕烧录抽查 → verify-report.json，accept 人工归档）；auto_assign 草稿改 {{占位}} 标记并强制过 lint（口播整句不再上画面）；**修复 proc.js Windows 子进程全线损坏**（cmd /S 引号剥壳 → 直接 spawn + .cmd 垫片回退）与 loudnorm TP 越界兜底（新版 FFmpeg 合法范围 [-9,0]）
  - 第三批：**素材状态机**（P1-3，unverified/reuse_supplied/unsupported/not_needed，tag 即确认，not_needed·unsupported 不进候选，validate 对引用中的 unverified 素材非阻断提醒）；**params Schema**（P1-5，KIND_PARAMS_SCHEMAS 14 种带参数 kind，build/validate 校验类型/枚举/范围/未知键）；**低成本预览**（P1-6，render step=preview 出 draft preview.mp4 + poster.png + 每镜一格 contact.png，confirm 标记 preview_verified）；**compose 终态时长门**（P2-4，视频/配音失配 >1s 拒绝合成并诊断 film 时间轴偏差，指向 resync 修复）
- **2026-11-26 v2** Overlay-Studio 借鉴升级：
  - 引入 `kind` 动效卡系统（20+ 预制卡片）
  - 新增 `accent` 强调色系统（blue/alert/orange）
  - 新增 `dimAt` 讲过变浅机制
  - 新增 `seg` 段落分组
  - 新增 `chapter-bar` 常驻章节导航
  - 新增 `params` kind 专用参数
  - 新增 Lint 编排体检器（13 条规则）
  - 卡内节奏自动计算（staggerMs）
  - 保留 v1 `card` 字段兼容映射
- **2026-11-26 v1** EP01 验证完成，固化为默认预设。移除粒子/扫光/外发光；新增 AI 背景 `bgRef`、bullet stagger、底部黑条字幕样式。
