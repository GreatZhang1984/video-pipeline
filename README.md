# 视频流水线（@local/video-pipeline）

本地、可审计的培训短视频生产流水线 DSH 插件。每集一个文件夹，Agent 按环节调用工具执行：画面来源（PPT 解析 + AI 配图氛围背景）→ 锁定口播稿 → 本地 TTS →（可选）数字人小窗 → **字幕对齐（先于分镜）** → film.json 分镜事实源 → HyperFrames 代码渲染 → FFmpeg 合成交付 → 成片自动核验。全程本地运行，素材不出内网。

## 工具一览

| 工具 | 环节 | 作用 |
| --- | --- | --- |
| `video_pipeline_init` | 0 | 创建集目录（EP01_标题/ 与规范子目录、PIPELINE.md） |
| `video_pipeline_status` | — | 进度 + 验证状态链（pipeline-state.json 真实阶段）；confirm 参数标记人工确认（预览/字幕/成片） |
| `video_pipeline_check` | — | 环境依赖体检（soffice / python / ffmpeg / hyperframes / TTS / kind 词汇表一致性） |
| `video_pipeline_ppt_parse` | 1 | LibreOffice + python-pptx：页面图 ppt-pages/ 与大纲 ppt-outline.json |
| `video_pipeline_assets` | 1.5 | **豆包 AI 背景图**：按 film.json 逐场景生成 ai-assets 氛围背景并自动挂载 ref/bgRef（幂等、占位桩自动重生成、无字红线内置提示词） |
| `video_pipeline_script_lock` | 2 | 校验字数（默认 600–900）后冻结 script.locked.md |
| `video_pipeline_tts` | 3 | 自托管 TTS 端点整段合成 voice.wav |
| `video_pipeline_avatar` | 可选 | 调用配置的命令生成数字人小窗 avatar-corner.mp4 |
| `video_pipeline_captions` | 4 | faster-whisper 按真实音频对齐 captions.srt（先于分镜，appearAt 的时钟来源） |
| `video_pipeline_film` | 5 | 构建/校验 film.json；params 按 KIND_PARAMS_SCHEMAS 校验；action=resync 按字幕时钟重对齐；build 生成 asset-manifest.json |
| `video_pipeline_render` | 6 | HyperFrames 工程；step=preview 出低成本预览（draft+联络表）；哈希对账决定再生成 |
| `video_pipeline_workbench` | 6.5 | **预览工作台**：启动本地回调服务并打开工作台——逐镜预览动效与音轨（preview.mp4 与 voice.wav/BGM 同步）、七轨时间轴、编辑场景/bullets/params/音效事件；**「保存修改并重出预览」一键闭环**（服务端校验覆盖 film.json → 重建工程 → 重出 draft 预览 → 页面自动刷新）；确认后 status confirm → render（**v2.23 硬门禁：正式渲染前 render/preview.mp4 必须 preview_verified，未确认会被拒绝；每次 film/预览重出后需重新确认**） |
| `video_pipeline_compose` | 7 | FFmpeg：字幕、BGM ducking、−22 LUFS（取配置）、1080×1920 成片 |
| `video_pipeline_verify` | 8 | 成片自动核验：ffprobe 事实 + ebur128 实测响度 + 逐镜三点抽帧 + 字幕烧录抽查 |
| `video_pipeline_motion` | — | **语义动效库**：分析口播稿语义自动推荐 kind/accent；管理/扩展动效库（list/stats/add/update/remove/diagnose/batch_add）；推荐排序带使用效果反馈加权 |
| `video_pipeline_media` | — | **素材池管理**：素材状态机（unverified/reuse_supplied/unsupported/not_needed）+ 语义匹配（scan/list/match/auto_assign/tag） |
| `video_pipeline_evolve` | 9 | **进化机制**：复盘本轮（record：自动收割产物证据 + 教训/最佳实践入库）/ 汇报知识库（report）/ 删除条目（forget） |

## 目录约定（每集一份，可版本管理）

```
EP01_集标题/
├─ source.pptx          原始讲稿（内网存档）
├─ ppt-outline.json     PPT 结构化文本（页码/标题/要点/备注）
├─ ppt-pages/           PPT 页面图（信息源）
├─ ai-assets/           AI 配图（氛围背景：封面/转场/无字插图）
├─ media-pool/          用户本地素材（可选，video_pipeline_media 索引）
├─ script.draft.md      口播草稿（人工审校）
├─ script.locked.md     锁定口播稿（冻结版）
├─ script.lock.json     锁定元数据（字数/哈希/时间）
├─ voice.wav            本地 TTS 整段合成
├─ avatar-corner.mp4    数字人小窗（可选，无则跳过）
├─ captions.srt         按音频对齐并人工校对后的字幕（环节 4，先于分镜）
├─ film.json            分镜事实源（画面、字幕、合成皆以它为准）
├─ asset-manifest.json  素材哈希清单（build 自动生成，validate 核对）
├─ pipeline-state.json  验证状态链（各环节工具自动写入）
├─ render/              HyperFrames 工程与无声画面 video.mp4
├─ verify-report.json   成片自动核验报告（verify 工具产出）
├─ retrospective.json   本轮复盘（evolve record 产出；重记备份 .bak）
└─ EP01_集标题_9x16.mp4  1080×1920 成片

系列根目录另有跨集进化知识库：`.evolution/lessons.json`（去重合并的教训/最佳实践，重复出现自动累计次数并升级 severity；`video_pipeline_init` 建新集时自动透出 top 经验）。
```

## 进化机制（v2.4 新增）

每轮生成视频后总结失败经验教训与最佳实践，让流水线持续进化：

1. **记录**（`video_pipeline_evolve action=record dir=<集目录>`）：在成片验收后或失败返工后运行。传入 outcome（success/partial/failure）、失败环节 stage、errors、lessons（失败教训）、bestPractices（最佳实践）、notes；工具自动收割 `pipeline-state.json` / `verify-report.json` / `film.json` / `script.lock.json` 的产物证据，写入集目录 `retrospective.json`，并把教训与实践去重合并进系列根 `.evolution/lessons.json`。
2. **去重与升级**：同一教训（归一化文本一致）重复出现会累计 count、追加集名，severity 只升不降——出现 ≥3 次的 high 教训应固化为流程规则。
3. **下一轮开工**：`video_pipeline_init` 建新集时自动透出历史 top 教训/最佳实践；也可 `action=report`（或 `root=` 指定系列根）查看全量知识库排序摘要。
4. **纠错**：`action=forget id=L0001` 删除写错的条目；同集重复 record 会把旧 `retrospective.json` 备份为 `.bak`（修订纪律：不删除旧产物）。
5. **动效库联动**：record 时把本轮 film.json 实际用过的 kind 按 outcome 回写动效库使用统计（success→hit / failure→miss），动效推荐排序自动偏向验证过的 kind（详见「动效库管理与使用效果反馈」）。

## 环境依赖

- **LibreOffice**（soffice）：PPT → PDF 高保真转换
- **Python 3.10+** 及包：`python-pptx`、`pymupdf`、`faster-whisper`、`edge-tts`（云端配音模式）
- **FFmpeg / FFmpeg**：合成与时长探测
- **Node 22+** 与 `npx hyperframes`：代码渲染（`video_pipeline_render`）
- **配音提供方**（`ttsProvider` 二选一）：
  - `edge`（当前默认）：微软 Edge-TTS 云端，默认音色 `zh-CN-YunxiNeural`，效果自然。⚠ **口播内容会上传微软云端——涉密内容必须切回 `openai` 本地端点**
  - `openai`：自托管 OpenAI 兼容端点（CosyVoice 3 / Qwen3-TTS），素材不出内网
- **豆包 CLI**（背景图环节）

首次使用前运行 `video_pipeline_check` 体检，缺失项会给出安装提示。

## 配置（cordis.patch.yml 中该插件行的 config）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `sofficePath` | `soffice` | LibreOffice 可执行文件（Windows 建议全路径） |
| `pythonPath` | `python` | Python 3 解释器 |
| `ffmpegPath` / `ffprobePath` | `ffmpeg` / `ffprobe` | FFmpeg 工具 |
| `hyperframesCommand` | `npx --yes hyperframes` | HyperFrames CLI 调用前缀 |
| `doubaoCommand` | `doubao` | 豆包 CLI 调用前缀（背景图环节 1.5 用，需已登录） |
| `assetStyle` | 3D 等轴测玻璃拟态…（含无字红线） | AI 背景图固定风格尾缀，可整体覆盖 |
| `ttsEndpoint` | `http://127.0.0.1:9880/v1/audio/speech` | 本地 TTS（OpenAI 兼容） |
| `ttsModel` / `ttsVoice` | `cosyvoice3` / `lecturer` | 模型与固定讲师音色 |
| `ttsHeaders` | `{}` | 附加请求头（如鉴权） |
| `scriptMinChars` / `scriptMaxChars` | `600` / `900` | 锁定稿字数范围 |
| `whisperModel` / `whisperLanguage` | `small` / `zh` | 字幕转录参数 |
| `avatarCommand` | 空 | 数字人命令模板，占位符 `{image}` `{audio}` `{output}` `{dir}`；为空则该环节报明确错误（环节本身可选） |
| `avatarWidth` / `avatarMargin` | `300` / `60` | 小窗宽度与边距（合成时叠加） |
| `bgmPath` | 空 | 默认已授权背景音乐（compose 参数可覆盖） |
| `renderQuality` | `high` | 渲染质量（draft/high） |
| `crf` / `loudness` | `19` / `-22` | 编码质量与目标响度 |
| `burnSubtitles` / `subtitleStyle` | `true` / 统一白字描边 | 字幕烧录开关与 ASS 样式 |
| `promptSection` | `true` | 是否注册流水线提示段落 |

示例：

```yaml
- insert:
    - id: video-pipeline
      name: '@local/video-pipeline'
      config:
        sofficePath: C:\Program Files\LibreOffice\program\soffice.exe
        ttsEndpoint: http://127.0.0.1:9880/v1/audio/speech
        ttsVoice: lecturer-wang
        avatarCommand: python C:\tools\MuseTalk\inference.py --video {image} --audio {audio} --output {output}
```

## 语义动效库（v2.1 新增）

参考 [ai-xunjian](https://github.com/fxl1209739475-fxl/ai-xunjian) 与 [fy-code-animation](https://github.com/Akillll-DuoHe/fy-code-animation) 的语义动画体系，流水线内置「语义动效库」——**按口播文案的语义自动选择 kind 动效卡，不按「好看」选，按「什么意思」选**。

### 核心能力

- **29 种原子语义**：遮罩揭示、路径跟随、缩放脉冲、轨道旋转、形态变换、分裂合并、聚集扩散、级联序列、分支回流、闭环循环、对齐比较、阈值筛选、碰撞回弹、粒子场、镜头纵深、动态文字，以及数据图表、步骤卡片、对比框架、文字排版、终端模拟、转场效果、手绘贴纸、封面主视觉、音乐节拍、文档表单、B-roll素材、信息卡片，以及聚焦压暗（focus-dim-spotlight 专属）。
- **14 种复合叙事**：漫画分格、速度隧道、磁力汇聚、压力堆叠、路径分叉、波纹反馈、网络级联、拆解重组、数据叙事、教程 walkthrough、品牌 reveal、证据墙、对比辩论、音乐可视化。
- **关键词自动匹配**：每段口播文案经关键词打分，自动推荐最佳 kind + accent（语义色）。
- **可扩展**：用户可通过 `video_pipeline_motion action=add` 添加自定义语义动效，或通过 `action=batch_add` 从参考视频批量提炼。

### 使用方式

1. **编排前分析**：`video_pipeline_motion action=analyze dir=<集目录>` 自动读取 `script.locked.md`，输出每段推荐的 kind/accent/语义标签。
2. **单段试推**：`video_pipeline_motion action=recommend text="我们要对比 A 和 B 两种方案"` 即时测试。
3. **查看库内容**：`video_pipeline_motion action=list` 列出全部语义条目；支持 `family=` / `kind=` / `keyword=` 过滤。
4. **扩展库**：`video_pipeline_motion action=add entry={...}` 添加新语义；`action=batch_add entries=[...]` 批量从视频分析结果导入。

### 动效库管理与使用效果反馈（v2.5 新增）

- **单条修改**：`video_pipeline_motion action=update entry={id: "mask-reveal", keywords: [...], matchedKinds: [...]}`——按 id 定位（type 可省略），只覆盖传入字段；matchedKinds 必须取自 kind 词汇表。
- **单条删除**：`video_pipeline_motion action=remove id=xxx`——删除原子或复合条目，并自动清理 kindSemanticMap / accentSemanticMap 中的悬空引用。
- **使用统计**：`video_pipeline_motion action=stats`——各 kind 的 used / hit / miss / hitRate。推荐命中（analyze/recommend）自动计数；`video_pipeline_evolve action=record` 按本轮 outcome 把 film.json 实际用过的 kind 回写为 hit（success）/ miss（failure）/ 仅计数（partial）。
- **反馈加权**：动效推荐排序按（hit−miss）×0.6 小幅加权（幅度夹 ±3）——验证过的 kind 同分优先，翻车过的降权；语义匹配分数仍主导排序。

### 用户添加入口（v2.6 新增：不经对话、文件式维护）

不通过对话也能往动效库加条目：把条目写进系列根目录的 `motion-custom.json`（与 `.evolution/` 平级），然后让 Agent 运行 `video_pipeline_motion action=import`（或直接指定 `file=<路径>`）。

文件格式（条目数组或 `{ "entries": [...] }`，每条与 `action=add` 的 entry 同构）：

```json
[
  {
    "type": "atom",
    "id": "onboarding-risk",
    "family": "自定义",
    "name": "入职风险警示",
    "keywords": ["红线", "禁止", "违规", "事故"],
    "matchedKinds": ["checklist", "term-card"]
  },
  {
    "type": "composite",
    "id": "risk-drill",
    "name": "风险演练",
    "combination": "碰撞回弹 + 级联序列",
    "for": ["违规后果", "案例复盘"],
    "matchedKinds": ["versus-card", "step-timeline"]
  }
]
```

导入语义：
- 逐条校验（type 必须是 atom/composite、matchedKinds 只能用词汇表 25 种），非法条目跳过并在结果中给出原因，合法条目照常入库；
- 条目 id 已存在时默认跳过，传 `mode=overwrite` 则按 update 语义只覆盖文件中给出的字段；
- 导入后用 `action=update` / `action=remove` 继续单条维护，`action=list` 查看结果。

### talkcraft 口播动效配方卡目录（v2.8 新增，源自 video-talkcraft）

把 [video-talkcraft](https://github.com/Vincentwei1021/video-talkcraft) 的 **108 张口播动效配方卡**索引（`references/cards-index.json`，机器生成）蒸馏为本地目录 `lib/talkcraft-cards.json`，接入 `video_pipeline_motion` 作为**口播语义 → 参考配方卡 → 本流水线 kind** 的推荐层：

- **`action=talkcraft`** 检索：`keyword=`（名称/要点模糊）、`semantic=`（26 词封闭语义词表：钩子/论点/例证/数据/对比/列举/定义/步骤/转折/设问/金句/标题/引用/自我介绍/介绍他人/号召/时间地点/空间叙事/机制/选择/过程演示/章节/转场/强调/氛围/结尾）、`input=`（人/V/图/截图/文/界/场）、`category=`（字幕花字/数据信息图/素材呈现/人物互动/转场结构/强调标注/运镜）。传 `text=` 则按口播文本语义匹配 top 卡。
- **自动附加**：`action=analyze` / `action=recommend` 的结果会带匹配的参考配方卡（slug + 实现要点 oneliner + 建议 kind）。
- **kind 映射**：26 个语义词各映射到本流水线 kind（如 对比→versus-card、数据→stat-proof、步骤→step-timeline、强调→focus-dim-spotlight/ui-callout），映射表在 `lib/talkcraft.js` 的 `TALKCRAFT_SEMANTIC_KIND_MAP`。
- **用法边界（保真铁律本地化）**：配方卡只作**节奏与构图要点参考**（如何时弹、密度多少、取景怎么框），用于指导 kind 卡参数与时间设置；画面一律由本流水线 25 种 kind 渲染器呈现——不把它的 Remotion 源码搬进工程，不手写「神似」简化版。许可证为 PolyForm Noncommercial（个人/教育/研究免费，与内部培训用途相容），仅蒸馏元数据，未复制其代码。

### 语义 → kind 映射示例

| 语义 | 口播关键词 | 推荐 kind |
|---|---|---|
| 遮罩揭示 | 揭示、真相、答案、原来 | focus-card / blur-text / quote-lockup |
| **聚焦压暗** | 聚焦、逐行、看这里、圈出来、盯住 | focus-dim-spotlight |
| 路径跟随 | 过程、步骤、流程、经过 | step-timeline / bullet-reveal |
| 缩放脉冲 | 核心、关键、最重要、飙升 | stat-proof / ring-metric / punch-pill |
| 形态变换 | 变成、升级、转型、蜕变 | versus-card / type-shift / blur-text |
| 级联序列 | 首先、然后、接着、导致 | step-timeline / checklist / bullet-reveal |
| 对齐比较 | 对比、相比、优于、差距 | versus-card / rank-bars / stat-proof |
| 动态文字 | 记住、千万不要、一定要 | quote-lockup / punch-pill / blur-text |
| **数据图表** | 图表、增长、排名、比例、趋势 | stat-proof / growth-curve / rank-bars / donut-split |
| **步骤卡片** | 第一步、操作、教程、SOP、勾选 | step-timeline / checklist / bullet-reveal |
| **对比框架** | VS、SWOT、优劣、A和B、前后 | versus-card / stat-proof / rank-bars |
| **文字排版** | 标题、金句、关键词、口号 | quote-lockup / punch-pill / type-shift |
| **终端模拟** | 代码、命令行、API、浏览器 | terminal-3d / ui-callout / term-card |
| **封面主视觉** | 封面、开场、3D、漂浮、品牌 | cover / focus-card |
| **音乐节拍** | 波形、频谱、歌词、节拍 | stat-proof / ring-metric |
| **文档表单** | 档案、合同、证据、签名 | term-card / bullet-reveal / stat-proof |
| **B-roll素材** | 场景、 footage、画廊、照片墙 | focus-card / bullet-reveal / blur-text |
| **信息卡片** | 指标、概念、引用、来源 | stat-proof / quote-lockup / punch-pill |

**来源**：ai-xunjian semantic-atlas、fy-code-animation、[motion-prompts](https://github.com/maning636/motion-prompts)（1047个可运行模板+600个提示词）。

数据文件：`lib/motion-atlas.json`（JSON，可版本管理）。

## 素材池（media-pool/）—— 用户本地素材自动匹配（v2.1 新增）

用户可把本地视频/图片素材放入集目录的 `media-pool/` 文件夹，流水线自动建立索引并按口播语义匹配使用。

### 支持格式

- **视频**：`.mp4` `.mov` `.webm` `.mkv` `.avi`
- **图片**：`.png` `.jpg` `.jpeg` `.webp` `.gif` `.bmp`

### 工作流程

1. **放入素材**：将素材文件直接放入 `<集目录>/media-pool/`（不递归子目录）。建议用中文语义命名，如 `数据增长曲线.mp4`、`团队讨论.jpg`、`蓝色科技背景.png`。
2. **建立索引**：`video_pipeline_media action=scan dir=<集目录>` —— ffprobe 提取时长/分辨率/格式，视频自动提取缩略图到 `.thumbs/`，生成 `media-index.json`。
3. **人工标注（可选）**：`video_pipeline_media action=tag dir=<集目录> id=xxx tags=["数据","增长"]` 提升匹配准确度。
4. **自动匹配**：`video_pipeline_media action=auto_assign dir=<集目录>` —— 读取 `script.locked.md` 逐段语义分析，为每段口播自动挑选最匹配的素材，输出带 `ref`/`bgRef` 的 film.json scenes 草稿。
5. **审核与写入**：人工审核自动分配的素材，确认后运行 `video_pipeline_film action=build` 写入 `film.json`。

### 豆包 AI 背景图环节（v2.10 新增：video_pipeline_assets）

把「豆包 CLI 生成背景」固化为流水线正式环节（环节 1.5，画面来源的一部分）。**每次生成视频的标准步骤**：film build 出分镜 → `video_pipeline_assets` → render。

- **自动规划**：按 film.json 逐场景规划目标图——封面 `ai-assets/cover-bg.png`（挂 `ref`）、内容卡 `ai-assets/bg-<sceneId>.png`（挂 `bgRef`）；场景已挂 `ai-assets/` 图（如手动生成的语义命名图）优先复用该路径。
- **自动提示词**：场景 headline + 口播要点（notes/bullets）+ 固定风格尾缀（`assetStyle` 配置，含「竖版 9:16、画面中绝对不要出现任何文字」无字红线）。
- **传输方式**：提示词走 stdin（`doubao -p -`）——命令行传参经 cmd 垫片会被空格/括号拆词（实测教训已固化）。
- **幂等**：已存在且 ≥10KB 的图跳过（force 覆盖）；占位桩（如 70 字节 1×1 图）自动视为待生成。
- **自动挂载**：生成后把 ref/bgRef 写回 film.json（自动备份 .bak）并更新 asset-manifest.json。
- **体检**：`video_pipeline_check` 探测豆包 CLI 命令与登录状态（未就绪提示但不阻断）。
- 单场景重跑：`scenes=["s02"]`；跳过封面：`skipCover=true`。

### 聚焦压暗切换 focus-dim-spotlight（v2.7 新增，移植自 Remotion）

表格/清单逐行讲解的聚光灯动效，动效本体移植自 Remotion `focus-dim-spotlight`（原始源码存档于 [docs/focus-dim-spotlight.remotion.tsx](docs/focus-dim-spotlight.remotion.tsx)）：

- **画面**：一张卡片内逐行列出 bullets（headline 为表头、subline/notes 为脚注）；聚光窗口用超大 box-shadow 把窗口外整屏压暗，目标行套 accent 色发光描边并带辉光呼吸。
- **时间轴**：聚光跳转时刻 = 各 bullet 的 `appearAt`（优先取字幕句首，音画对齐）；行间跳转 200ms 缓动滑移；结尾窗口撑到整卡（morph 450ms）后蒙层退场恢复。
- **params**：`dimTo`（0.2–0.9，非目标区压暗强度，默认 0.55）、`wideHoldMs`（整卡聚焦停留，默认 1500）。
- **语义入口**：口播含「聚焦 / 逐行 / 看这里 / 圈出来 / 盯住」等关键词时，`video_pipeline_motion` 自动推荐本 kind。
- 该 kind 为全屏独占（与 focus-card 同级），几何在生成期定值（`fdGeometry` 与 CSS 常量共用），确定性渲染不受运行时测量影响。

### 人物主画面层与 talkcraft 级运镜动效（v2.18–v2.19 新增）

对标「真人出镜 + 浮层信息卡」口播风格（参考抖音实拍样本逐帧拆解）落地的五项能力：

1. **人物主画面层**：`film.host = { video, layout: "full" | "corner" }`——实拍口播视频作全幅底层（timed media clip，独立轨道，框架接管播放），深色底/压暗层自动让位。
2. **浮层卡 `scene.overlay[]`**：`{ side: left|right, enterAt, exitAt, kicker?, title?, lines?, variant: steps|check|plain }`——人物左右两侧的信息卡，**talkcraft 级入场动效**：毛玻璃底板弹入 → kicker/标题淡入 → 列表逐条 stagger → 勾选行脉冲 → exitAt 反向滑出。
3. **人物分段重布局 `scene.hostFx`**：`{ posX: left|center|right|偏移px, scale }`——幕间数字运镜（人物让位/跳切观感），过渡从上一幕终态软过渡（350ms 提前量、650ms 缓动）。
4. **`screencast-full` kind**（词汇表第 26 种）：全屏录屏/截图段——`ref` 铺满（fit: cover/contain + dimTop 压暗）+ 全屏缓推 + 浮层文字卡，硬切进出。
5. **音效混音**：`scene.sfx` 事件在 compose 时消费——音效文件放集目录 `sfx/<name>.mp3`（pop/whoosh/ding/switch/swipe/tick/impact 自定名均可），`adelay` 对齐触发时刻 `amix` 混入口播；缺文件自动跳过并警告。

典型分镜结构（对标样本）：`人物段（hostFx 布局 + overlay 卡组）→ screencast-full 全屏界面段 → 人物段…` 硬切交替，章节 tab 条常驻顶部。

## Brand Kit 与分镜模板（v2.21 新增，借鉴 OpenMotion）

- **Brand Kit**：系列根（或集目录）放 `brand-kit.md`，人可维护的 `key: value` 行格式——`accent-blue/-light/-dark`、`accent-alert*`、`accent-orange*`、`bg-dark`、`family`（字体）、`cta-text`/`cta-sub`（结尾 CTA）、`org`（出品方）。渲染时自动注入：accent 三色覆盖（glow 由主色计算）、画面底色、全局字体、end 卡 CTA/出品方行。未配置的键回退默认值。集目录文件优先于系列根。
- **分镜模板**：`film` build 时传 `template: "host-overlay-explainer"` 套用内置结构模板（`templates/` 目录，JSON 与 film.json 同构）。模板占位 `{{...}}` 文案替换后即为正式分镜；已验证结构可不断沉淀为新模板（templates/ 目录按文件名引用）。

## 借鉴 video-talkcraft 的五项工程实践（v2.9 新增）

从 [video-talkcraft](https://github.com/Vincentwei1021/video-talkcraft) 借鉴并本地化五项工程实践：

1. **词级音画对齐**（字级配音同步）：`video_pipeline_captions` 额外输出词级时钟 `captions-words.json`（faster-whisper word_timestamps）；scene 设 `wordHighlight: true`（bullet-reveal）时，bullet 词块按真实配音词窗**逐词脉冲高亮**（scale + accent 色）。匹配用 bigram 滑窗模糊匹配（bullet 是提炼词块非口播原句），失败自动回退，不阻断。
2. **语义标注落盘**（SHOTBOOK 上游）：`video_pipeline_motion action=analyze dir=<集目录>` 写 `semantic-annotation.json`（逐句 26 词语义词/建议 kind/时间），可 diff、可人工修正；film 构建前必读，修正后的文件为准。
3. **机器闸防漂移**（cards_index --check 思路）：`video_pipeline_check` 新增**动效库引用一致性闸**（kindSemanticMap/accentSemanticMap 悬空引用、matchedKinds/kindStats 合法性）与 **talkcraft 映射闸**（26 词映射全部指向合法 kind）。上线即抓到两个存量悬空引用并修复。
4. **能量档**：`KIND_ENERGY`（film.js）给 25 种 kind 标低/中/高能量；lint 新规则 `energyFatigue`——连续 ≥3 张高能量卡警告（观众疲劳），可用 `lintOff: ['energyFatigue']` 关闭。
5. **节拍空窗 lint**（beat_gap_check 思路）：集目录存在 `captions.srt` 时，lint 逐句校验「说了没演」——每句口播（≥2s）内必须有卡入场或 bullet 弹出，否则 warning。

## 匹配逻辑

- 基于口播段落关键词与素材的「文件名 + 标签 + 描述」做关键词匹配打分
- 口播含「视频/动画/动态」关键词时优先推荐视频素材
- 口播含「图片/截图/静态」关键词时优先推荐图片素材
- cover 场景优先匹配含「封面/开场」标签的素材（填入 `ref`）
- 其他场景素材默认填入 `bgRef`，作为氛围背景层

### 工具命令速查

| action | 用途 |
|---|---|
| `scan` | 扫描 media-pool/ 并更新索引 |
| `list` | 列出已索引素材（支持 type/tag/keyword 过滤） |
| `match` | 对单段文案匹配素材（调试） |
| `auto_assign` | 自动为整篇口播稿匹配素材并生成 film.json 草稿 |
| `tag` | 给素材打标签/写描述 |

## 生产契约（v2.2 新增，借鉴 MotionGit）

借鉴商业模板「[MotionGit · 现代图文 · 口播讲解 · 竖屏](https://motiongit.cn)」（template-01-integrated-portrait v2.7.18）随包公开的**生产契约（production contract）**方法论。其动效设计本体为受保护的加密内容，未提取、未使用；借鉴的是其公开的助手生产规范，已固化进系统提示（`lib/prompt.js`）与每集的 `PIPELINE.md`：

| 契约 | 规则 |
|---|---|
| **文案保真** | 提炼词块时否定词/数字单位/条件/因果/专名一个不丢；装不下按「拆行→缩字号→拆卡→请示改写」顺序处理，严禁悄悄删词 |
| **时轴适配** | 分镜时间轴服从配音实测时长；禁止裁剪/加速配音凑画面 |
| **动效核验** | 转场查起/中/终三点+静持段；渲染成功≠动效生效，跳过的动效要记录原因 |
| **修订纪律** | 修订另存新版本不删旧产物；未检查新结果不重置确认状态 |
| **验证状态链** | `planned → generated → bound → preview_verified → encoded_output_verified`，按证据推进，不凭工具返回成功推断完成 |
| **单问合并** | 缺项只问一个合并问题，只问影响成片的；不要求每类素材都齐 |
| **素材状态机** | `reuse_supplied / unverified / unsupported / not_needed`，用户素材优先复用，不确认不当已绑定 |
| **声音分层** | 旁白/BGM/音效/静音四态独立；BGM 永远低于人声 |

人工校验点（锁稿前/配音后/分镜后/渲染前/字幕后）已写入 `video_pipeline_init` 生成的每集 `PIPELINE.md`。

## 画面来源规则（v2：PPT 退化为信息源）

- **PPT 是信息源，不是画面层**：source.pptx 只用于提取口播稿与知识点结构；`ppt-pages/` 不再直接作为画面层，信息由 kind 动效卡承载。
- **AI 配图只做氛围**：封面用 cover 的 `ref`，氛围背景用内容卡的 `bgRef`；生成时只给画面描述，不喂涉密素材。
- **lint 实际校验项**：kind 必须取自词汇表（未知 kind 为 error）、`ref`/`bgRef`/`leftRef`/`rightRef` 指向的文件必须存在、时间轴单调不重叠与覆盖配音、字数/密度/快闪/空白段规则；未被该 kind 消费的媒体字段（如 bullet-reveal 带 `ref`）会显式警告而非静默丢弃。
- **v1 兼容**：旧 `card` 字段（cover/ppt/points/compare/end）经 LEGACY_CARD_MAP 映射为 kind 渲染，并给出迁移提示；compare 的 leftRef/rightRef 由 versus-card 消费。

## 合规红线

- 声音克隆须取得讲师书面授权（用途、期限、范围）。
- 数字人：人像优先用 AI 生成虚拟脸；真人脸+声音须书面授权；成片按《人工智能生成合成内容标识办法》做 AIGC 标识。
- 字幕必须人工校对术语与数字后合成。
- 音乐用自备已授权曲目；成片走内网人工上传，不接外部分发通道。

## 停用影响

停用本插件会移除全部 `video_pipeline_*` 工具与提示段落；已生成的文件不受影响。
