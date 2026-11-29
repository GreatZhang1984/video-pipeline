# Changelog

本地培训短视频生产流水线 DSH 插件（@local/video-pipeline）。所有版本均在本地运行，素材不出内网。

从 v2.21.0 起以 Git 管理并发布 Release；此前的版本演进记录于下方（代码快照以当前主线为准）。

## [2.21.0] - 2026-11-29

### 新增（借鉴 OpenMotion，Apache-2.0 项目的方法论）
- **Brand Kit**：系列根/集目录 `brand-kit.md`（`key: value` 行格式）→ 渲染自动注入 accent 三色覆盖、画面底色、全局字体、end 卡 CTA/出品方（未配置键回退默认）
- **分镜模板**：`film` build 支持 `template` 参数套用内置结构模板；首个内置模板 `host-overlay-explainer`（人物三幕 + 浮层卡组 + screencast 段，源自 EP90 实测原型）

### 变更
- screencast-full 无 ref 时渲染深色占位底（素材后补不阻断）
- end 渲染器注册表补传 project（修复 Brand Kit CTA 不生效）
- 模板占位 `{{...}}` 按设计放行（结构预览用途，正式集替换后重跑 build）

## [2.20.0] - 2026-11-28

### 新增（预览工作台适配人物层新架构）
- 时间轴 7 轨 → **9 轨**：新增「浮层卡」「人物层」轨道（块单击跳转/双击编辑）
- 编辑面板新增：人物层 host/layout、`scene.hostFx`（posX/scale）、浮层卡列表（添加/删除/打开模态）
- 新模态：`openOverlayModal`（side/variant/enterAt/exitAt/kicker/title/lines 逐行）、`openHostModal`

### 修复
- 内嵌脚本两处转义断裂（join/split 的 `\n` 被外层模板解析为真实换行）——「内嵌脚本合法 JS」断言固化防护

## [2.19.0] - 2026-11-28

### 新增（对标抖音实拍样本逐帧拆解的五项运镜/动效改造）
- **卡片动效升级**：毛玻璃底板弹入（blur+scale）→ kicker/标题延迟淡入 → 列表逐条 stagger → check 行勾选脉冲 → exitAt 反向模糊退场
- **人物分段重布局** `scene.hostFx`：posX（left/center/right/偏移px）+ scale，幕间 350ms 提前量软过渡 650ms，过渡起点=上一幕终态（无跳变）
- **`screencast-full` kind**（第 26 种）：全屏录屏/截图段，ref 铺满（cover/contain + dimTop）+ 全程缓推 + 浮层文字卡，硬切进出
- **章节 tab 条**：chapter-bar 升级为 tab 块样式（当前章 accent 填充 + 白字标签内嵌）
- **音效混音**：compose 消费 `scene.sfx`——集目录 `sfx/<name>.mp3` 按 atMs adelay 对齐 amix 混入口播（BGM ducking 兼容），缺文件跳过警告；音频滤镜链重构为「口播→音效 amix→loudnorm」三段式

### 修复
- HyperFrames 契约修正：host 视频改为 timed media clip（class="clip" + data-start/duration/track 9，独立轨道），场景 clip 建立更高堆叠上下文（此前 video 帧覆盖全部 DOM）
- 音频滤镜链两处拼接 bug（无标签衔接、正则字符组误用 `[aout]`）

## [2.18.0] - 2026-11-28

### 新增（人物出镜模式基础，对标「真人出镜 + 浮层信息卡」风格）
- **人物主画面层** `film.host = { video, layout: full|corner }`——实拍口播作全幅底层，深色底/压暗层自动让位
- **浮层卡** `scene.overlay[]`：side（left/right）/enterAt/exitAt/kicker/title/lines/variant（steps|check|plain），入场滑入 + exitAt 退场
- `normalizeFilm` 透传 host/overlay（非法项过滤、side 容错）

### 发布
- EP90_人物层原型（10 秒实拍素材端到端验证：三幕结构 + 浮层卡进出场）

## [2.17.1] - 2026-11-28

### 修复
- 工作台本地服务 Range 分支无 `res.end()` → video 元素永久缓冲无法播放（重写 sendFile 为整读切片）
- 服务端 serveBase 未传通 → 服务模式下保存按钮不渲染、口播音轨 404

## [2.17.0] - 2026-11-28

### 新增（预览工作台保存闭环）
- **本地回调服务**（scripts/workbench-server.mjs，仅 127.0.0.1 + 随机 token）：`/save` 接收 film 数据 → 校验 → 覆盖 film.json（.bak）→ 重建工程 → hyperframes draft 重出预览 → 重建工作台；`/progress` 进度轮询；页面自动刷新
- 工作台「💾 保存修改并重出预览」按钮（服务模式）；「导出 film.json」保留为手动备份
- 服务生命周期：`render/.workbench-server.json` 记录 pid/port/token，探活复用 / 失联重启 / force 强制

## [2.16.0] - 2026-11-28

### 修复
- `normalizeFilm` 场景白名单补透传 `sfx`（此前工作台标注的音效在 build 时被静默丢弃）
- 工作台导出后显示保存确认与下一步操作提示

## [2.15.1] - 2026-11-28

### 修复
- 工作台本地服务 Range 请求挂起（响应无边界 → video 永久缓冲）

## [2.15.0] - 2026-11-28

### 变更（渲染风格 + 工作台布局迭代）
- 渲染层去除内容卡片外围 1px 描边（11 处，背景直接透出）；保留 accent 左条/winner 光圈/聚光灯等强调线
- 工作台布局多轮迭代：图层检查器（后移除，信息由多轨时间轴覆盖）→ 右侧表单编辑面板恢复（与模态编辑并存）

## [2.14.0] - 2026-11-28

### 新增
- 工作台就地编辑：双击时间轴/图层块弹模态对话框（场景/要点/背景/音效/浮层卡各自编辑器），单击仍跳转
- 结构校验移顶部提示条

## [2.13.0] - 2026-11-28

### 新增
- 预览陈旧检测（preview.mp4 mtime 落后于 film.json/工程/资产 → 页面警告条）
- 图层检查器面板（v2.15 移除，多轨时间轴覆盖其功能）

## [2.12.0] - 2026-11-28

### 新增
- 工作台时间轴升级为七轨（字幕/要点/场景卡/背景图/配音/BGM/音效），跨轨游标，块单击跳转/双击编辑
- `scene.sfx` 音效事件数据层（编辑 + 渲染占位）

## [2.11.0] - 2026-11-28

### 新增
- **预览工作台**（`video_pipeline_workbench`）：单文件交互式 HTML——场景列表、内嵌预览视频 + 口播/BGM 音轨同步、字幕带、时间轴跳转、场景/bullets 表单编辑、轻校验、导出 film.json（File System Access API）

## [2.10.0] - 2026-11-28

### 新增（豆包背景图环节）
- `video_pipeline_assets`（环节 1.5）：按 film.json 逐场景调用豆包 CLI 生成 ai-assets 氛围背景（封面 ref + 内容卡 bgRef）并自动挂载；幂等跳过、占位桩（<10KB）自动重生成、无字红线内置提示词
- 配置：`doubaoCommand`、`assetStyle`
- check 新增豆包 CLI 探测（命令 + 登录状态）

## [2.9.0] - 2026-11-28

### 新增（借鉴 video-talkcraft 五项工程实践）
1. **词级音画对齐**：captions 产出词级时钟 `captions-words.json`；`wordHighlight: true` 场景 bullet 词块逐词脉冲（bigram 滑窗模糊匹配，失败回退）
2. **语义标注落盘**：analyze 写 `semantic-annotation.json`（逐句 26 词语义/kind/时间，可人工修正）
3. **机器闸防漂移**：check 新增动效库引用一致性 + talkcraft 映射一致性两道闸（上线即抓到 2 个存量悬空引用并修复）
4. **能量档**：`KIND_ENERGY` 低/中/高 + lint `energyFatigue`（连续 ≥3 高能量卡警告）
5. **节拍空窗 lint**：逐句校验「说了没演」（captions.srt 存在时）

## [2.8.0] - 2026-11-28

### 新增（talkcraft 口播动效配方卡）
- 蒸馏 video-talkcraft 108 张配方卡索引为 `lib/talkcraft-cards.json`（26 词封闭语义词表 + 7 类输入）
- `motion action=talkcraft`：keyword/semantic/input/category 四路检索 + text 语义匹配；analyze/recommend 自动附加参考配方卡
- 26 语义词 → kind 映射（TALKCRAFT_SEMANTIC_KIND_MAP，测试保证合法性）

## [2.7.0] - 2026-11-28

### 新增
- **`focus-dim-spotlight` kind**（第 25 种）：聚光窗口压暗 + 发光描边 + 行间跳转 + 撑到整卡（移植自 Remotion focus-dim-spotlight，原始源码存档 docs/）；行时刻由 bullets appearAt 驱动（音画对齐）；`params.dimTop/dimTo/wideHoldMs`
- 语义动效库新增 `spotlight-focus` 原子；`fdGeometry` 生成期定值几何（确定性渲染契约）

## [2.6.0] - 2026-11-28

### 新增（动效库用户添加入口）
- `motion action=import`：用户把条目写进系列根 `motion-custom.json`（数组或 {entries}），一键校验批量导入；id 已存在默认跳过 / `mode=overwrite` 覆盖传入字段
- 严格校验（matchedKinds 非法/空即跳过并报告原因，不静默回退）

## [2.5.0] - 2026-11-28

### 新增（动效库使用效果反馈）
- `atlas.kindStats`：推荐命中自动计数；evolve record 按 outcome 回写 hit/miss
- 推荐排序按（hit−miss）×0.6 反馈加权（幅度 ±3，语义匹配主导）
- `action=stats` 查看各 kind used/hit/miss/hitRate

## [2.4.0] - 2026-11-28

### 新增（进化机制）
- `video_pipeline_evolve`：record（自动收割 pipeline-state/verify-report/film 证据 + 教训/最佳实践去重入库，重复出现累计次数并升级 severity）/ report（排序摘要）/ forget（纠错）
- 知识库：系列根 `.evolution/lessons.json`；新集 init 自动透出历史 top 经验
- verify 输出在验收/返工后提示 record

## [2.3.0] - 2026-11-27

### 基线功能
- 环节工具链：init / status（验证状态链）/ check / ppt_parse / script_lock / tts / avatar / captions / film（25 种前身词汇表 + lint + resync）/ media（素材池）/ render / compose / verify / motion（语义动效库 28 原子）
- 豆包背景、talkcraft、进化、工作台等能力自 2.4 起陆续叠加（见上方各版本）
