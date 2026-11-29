/** Pipeline workflow guidance registered as one compact prompt section. */

export const PIPELINE_SECTION = `# 视频流水线（video_pipeline_* 工具）

本地培训短视频流水线，每集一个文件夹（EP01_标题/），按环节顺序调用工具，每环产物落盘、可 Git 管理：

1. video_pipeline_init 建集目录 → 放入 source.pptx（信息源/脚本源）、ai-assets/（AI 氛围背景图）、media-pool/（用户本地视频/图片素材）
1.5 video_pipeline_assets（豆包 AI 背景图）：film build 出分镜后运行，按场景自动生成 ai-assets 氛围背景（封面 ref + 内容卡 bgRef）并挂回 film.json——幂等跳过已有图，占位桩自动重新生成；需豆包 CLI 已登录（video_pipeline_check 会探测）。无字红线内置于提示词：AI 配图只做氛围层，绝不带文字。
2. video_pipeline_ppt_parse 解析 PPT：提取 ppt-outline.json 结构化文本（含备注讲稿）→ PPT 是信息源，不是画面层
3. video_pipeline_script_lock 锁定口播稿（默认 600–900 字，口语化，每页 1–2 个要点）→ script.locked.md
4. video_pipeline_tts 配音（ttsProvider 双模式：edge=微软云端 Edge-TTS，默认音色 zh-CN-YunxiNeural；openai=自托管本地端点）。**涉密内容必须用 openai 本地端点，禁止云端**；可选 video_pipeline_avatar 数字人小窗（需配置 avatarCommand，仅角落叠加，真人脸须书面授权，成片须 AIGC 标识）
5. video_pipeline_captions 用 faster-whisper 转录 voice.wav 生成 captions.srt 并**人工校对术语**——字幕先于分镜落地，下一步的 appearAt 才有真实时钟可对齐（配音重合成后重跑本环节 + film action=resync）
6. video_pipeline_film action=build 构建 film.json（全集唯一事实源；bullets 的 appearAt 优先取 captions.srt 对应句子的开始时间）。

## v2.1 kind 动效卡系统 + 语义动效库

AI 不再每次「重新抽卡」，而是从预制的 kind 库中挑选，只负责「哪段话配哪张卡、几秒进几秒出」。
**v2.1 新增语义动效库**：根据口播文案的语义自动推荐 kind，不按「好看」选，按「什么意思」选。

### kind 列表（只能用这些，严禁发明新类型）

结构层：cover（封面）, transition（转场）, end（结尾）, chapter-bar（章节导航条，常驻）
要点呈现：bullet-reveal（要点逐条弹出，默认）, pin-board（要点钉板，讲过不撤）, focus-card（全屏聚焦运镜）, focus-dim-spotlight（聚焦压暗切换：聚光窗口逐行压暗+发光描边，适合表格/清单逐行讲解）
数据/证据：stat-proof（大数字滚动）, ring-metric（指标环）, odometer（翻牌计数）, rank-bars（排名条）, growth-curve（增长曲线）, growth-bars（增长柱状）, donut-split（环形分块）
对比取舍：versus-card（左右 VS 对比）
金句观点：quote-lockup（金句定格）, punch-pill（金句药丸）, blur-text（模糊浮现）, type-shift（排版流）
步骤流程：step-timeline（步骤时间线）, checklist（步骤打勾）
教程标注：term-card（术语解释）, ui-callout（界面标注）
场景/B-roll：terminal-3d（终端打字机）

### 语义动效库（29 原子 + 14 复合）

**原子语义**（底层运动机制，按口播语义匹配）：
- 遮罩揭示(mask-reveal)：证据揭示、答案公布、重点聚焦 → focus-card / blur-text / quote-lockup
- **聚焦压暗(spotlight-focus)**：逐行讲解、圈出重点、视线引导 → focus-dim-spotlight（bullets=目标行，appearAt=聚光跳转时刻）
- 路径跟随(path-follow)：用户旅程、业务流程、信息传递 → step-timeline / bullet-reveal
- 缩放脉冲(scale-pulse)：核心观点、影响扩大、优先级变化 → stat-proof / ring-metric / focus-card / punch-pill
- 轨道旋转(orbit-rotate)：生态系统、角色协同、围绕核心 → pin-board / bullet-reveal
- 形态变换(morph-transform)：前后状态、产品升级、角色转变 → versus-card / type-shift / blur-text
- 分裂合并(split-merge)：模块拆解、团队分工、结构重组 → step-timeline / versus-card / checklist
- 聚集扩散(gather-diffuse)：流量汇聚、资源分发、影响扩散 → stat-proof / growth-curve / growth-bars
- 级联序列(cascade)：步骤、因果链、审批流 → step-timeline / checklist / bullet-reveal
- 分支回流(branch-merge)：多代理、并行任务、渠道汇总 → versus-card / bullet-reveal
- 闭环循环(closed-loop)：增长飞轮、反馈闭环、学习迭代 → ring-metric / growth-curve / step-timeline
- 对齐比较(align-compare)：A/B对比、差距展示 → versus-card / rank-bars / stat-proof
- 阈值筛选(threshold-filter)：合规筛选、入选淘汰 → checklist / stat-proof / term-card
- 碰撞回弹(collision-bounce)：观点冲突、供需博弈 → versus-card / punch-pill / quote-lockup
- 粒子场(particle-field)：趋势形成、舆论聚集 → growth-curve / growth-bars / donut-split
- 镜头纵深(camera-depth)：从宏观到细节、层级钻取 → focus-card / term-card / terminal-3d
- 动态文字(dynamic-text)：观点强调、反差、金句、情绪转折 → quote-lockup / punch-pill / blur-text / type-shift
- **数据图表(data-chart)**：业绩对比、趋势分析、排名展示 → stat-proof / growth-curve / rank-bars / donut-split / odometer / ring-metric
- **步骤卡片(step-card)**：操作步骤、SOP流程、教程指南 → step-timeline / checklist / bullet-reveal / pin-board
- **对比框架(versus-compare)**：优劣对比、SWOT分析、方案对比 → versus-card / stat-proof / rank-bars
- **文字排版(text-typography)**：大标题、金句、关键词高亮 → quote-lockup / punch-pill / blur-text / type-shift / focus-card
- **终端模拟(terminal-mock)**：代码演示、界面截图、API调用 → terminal-3d / ui-callout / term-card
- **转场效果(transition-effect)**：场景切换、画面过渡、特效切换 → transition / blur-text
- **手绘贴纸(hand-drawn)**：趣味表达、气泡手势、涂鸦标注 → pin-board / bullet-reveal / ui-callout
- **封面主视觉(cover-hero)**：3D漂浮、轮播展示、品牌封面 → cover / focus-card
- **音乐节拍(music-beat)**：波形可视化、歌词同步、节拍卡点 → stat-proof / ring-metric
- **文档表单(document-form)**：档案展示、合同签署、证据墙 → term-card / bullet-reveal / stat-proof
- **B-roll素材(broll-footage)**：场景补充、画面素材、画廊展示 → focus-card / bullet-reveal / blur-text
- **信息卡片(info-card)**：指标脉冲、概念卡片、引用标注 → stat-proof / quote-lockup / punch-pill / pin-board

**复合叙事**（多原子组合，适合复杂段落）：
- 漫画分格(comic-panel)：多角色/多模块并行 → bullet-reveal / pin-board
- 速度隧道(speed-tunnel)：效率差/边际收益/机会成本 → stat-proof / focus-card
- 磁力汇聚(magnet-gather)：能力交叉/资源整合 → growth-curve / donut-split
- 压力堆叠(pressure-stack)：信息过载/需求拥堵 → checklist / stat-proof / term-card
- 路径分叉(path-fork)：机会成本/策略选择/A/B路线 → versus-card / step-timeline
- 波纹反馈(ripple-feedback)：连锁反应/反馈闭环 → ring-metric / growth-curve
- 网络级联(network-cascade)：组织协同/传播网络 → step-timeline / bullet-reveal
- 拆解重组(deconstruct-rebuild)：流程改造/产品重构 → versus-card / checklist / step-timeline
- **数据叙事(data-story)**：数据报告/业绩复盘/产品分析 → stat-proof / growth-curve / step-timeline / bullet-reveal
- **教程 walkthrough(tutorial-walkthrough)**：软件教程/操作指南/功能演示 → terminal-3d / step-timeline / checklist / ui-callout
- **品牌 reveal(brand-reveal)**：品牌发布/产品上线/开场片头 → cover / focus-card / quote-lockup / transition
- **证据墙(evidence-wall)**：调查报告/新闻纪实/案例分析 → bullet-reveal / pin-board / stat-proof / term-card
- **对比辩论(compare-debate)**：产品对比/观点辩论/方案选型 → versus-card / stat-proof / rank-bars / quote-lockup
- **音乐可视化(music-visual)**：MV片段/节奏卡点/歌词视频 → stat-proof / ring-metric / transition / focus-card

**来源**：ai-xunjian semantic-atlas、fy-code-animation、motion-prompts（github.com/maning636/motion-prompts，1047个可运行模板+600个提示词）。

**使用方式**：编排 film.json 前，调用 video_pipeline_motion action=analyze 分析口播稿，获取每段推荐的 kind 和 accent。AI 编排时优先采用语义推荐，人工可覆盖。动效库可管理：action=add 新增、action=update 修改（id+字段）、action=remove 删除（自动清理悬空引用）、action=stats 查看 kind 使用效果统计——推荐命中自动计数，复盘 record 按 outcome 回写 good/bad，推荐排序据此小幅加权（语义匹配仍主导）。**用户添加入口**：用户不经过对话也可维护动效库——把条目写进系列根 \`motion-custom.json\`（数组或 {entries:[...]}，每条与 add 的 entry 同构），让 Agent 运行 \`video_pipeline_motion action=import\`（mode=overwrite 可覆盖已有条目）即可批量导入。
**talkcraft 口播动效配方卡（v2.8）**：内置 video-talkcraft 108 张配方卡目录（26 词语义/7 类输入），\`action=talkcraft\` 可按语义词/输入类型/分类/关键词检索，analyze/recommend 自动附匹配的参考卡。用法边界：配方卡的 oneliner 是**节奏与构图要点**，用于指导本流水线 kind 卡的参数与时间设置；画面一律由 25 种 kind 渲染器呈现，不把它的 Remotion 源码搬进工程、不手写「神似」简化版。

### 编排核心规则

1. 先分段，再配卡，**语义优先**：
   - 把整篇稿子拆成「章 → 段 → 元素」三级。
   - 章 3–6 个（给 chapter-bar）；段 = 10–30s 恰好一个论点；元素 = 段内的数字/截图/结论。
   - **每段先用 video_pipeline_motion action=analyze 做语义分析，获取推荐的 kind 和 accent**；AI 优先按语义推荐配卡，人工可覆盖。
   - 每段标注：起止秒 / 中文标题 / 语义色（accent）/ 语义标签（semanticTag，可选）。

2. 图形优先（防 PPT 化），**语义匹配**：
   - 有数字/比例 → 用 stat-proof / ring-metric / odometer，不要写成文字 bullet。
   - 有对比/取舍 → 用 versus-card。
   - 有步骤/流程 → 用 step-timeline / checklist。
   - 有金句/反转 → 用 quote-lockup / punch-pill / blur-text。
   - 纯概念解释 → 才用 bullet-reveal。
   - **关键：kind 选择先看语义（mask-reveal→focus-card，cascade→step-timeline，align-compare→versus-card），不是按「好看」选**。
   - 禁止把口播原句整句搬上画面，必须提炼成 ≤24 字的词块；提炼时保真优先（否定/数字单位/条件/因果/专名不丢，详见生产契约第 1 条）。

3. 卡内节奏必须卡点：
   - bullets 支持 {text, appearAt} 对象格式。
   - appearAt 优先取 captions.srt 对应句子的开始时间（毫秒），实现像素级音画对齐。
   - 若未提供 appearAt，自动按 scene 时长均匀分布：interval ≈ dur / (bullets.length + 1)。
   - 逐条卡（bullet-reveal / step-timeline / checklist / quote-lockup 等）的节奏参数由模板自动计算，不许用固定默认值。

4. 一段一色（accent）：
   - 同一段内所有卡使用同一种 accent，整段统一。
   - blue = 数据/证据/肯定；alert = 否定/痛点/错误；orange = 转变/对比/行动。

5. 讲过变浅（dimAt）：
   - 每张证据/论点卡都填 dimAt = 下一个话题开始的秒数。
   - 到点后整卡压暗 55%，但不退场，旧信息在场但让位。

6. 段落分组（seg）：
   - 同一段的卡填同一个 seg，自动在左侧共线顺排。
   - 段界统一清场：段落结束时同段所有卡共用 end 退场。

7. 常驻层：
   - chapter-bar 贴顶全程在场，标出本期分几节、现在讲到哪。
   - 让画面「没有一帧是空的」。

8. 多样性硬指标：
   - 相邻两张内容卡不许同 kind（常驻层除外）。
   - 全片 kind 种类数建议 ≥3。
   - 同屏叠卡不超过 4 张（常驻层不计入）。

9. 密度与节奏：
   - 开头 0–5s 必须有一张钩子卡。
   - 每个「总结/反转/金句/数字」时刻都配卡。
   - 留白只给真正的叙述过渡，>3s 无新动作会触发 lint 警告。
   - 单卡时长不要 <1.5s（快闪警告）。

### film.json 字段规范

- kind: 必须取自上方 kind 列表。
- accent: "blue" | "alert" | "orange"（可选，默认 blue）。
- seg: 段落分组标识字符串（同 seg 的卡共线顺排）。
- dimAt: 毫秒绝对时间（可选，讲过变浅时刻）。
- offsetX / offsetY: 位置微调像素（可选）。
- scale / speed: 单卡大小/速度倍数（可选，默认 1）。
- lintOff: true 或 ["规则名"]（用户在 Studio 里手动忽略的 lint 规则）。
- bullets: 支持字符串 或 {text, appearAt, highlight?} 对象。
- params: kind 专用参数对象（如 versus-card 的 aKicker/aTitle/bKicker/bTitle/winner）。
- chapters: 全局章节数组 [{label, startMs}, ...]（用于 chapter-bar）。

### 素材池（media-pool/）使用规则（v2.1 新增）

用户可把本地视频/图片素材放入 \`media-pool/\`，流水线自动索引并按口播语义匹配使用：

1. **放入素材**：将 \`.mp4/.mov/.png/.jpg/.webp\` 等文件直接放入 \`<集目录>/media-pool/\`（不递归子目录）。建议用中文语义命名，如 \`数据增长曲线.mp4\`、\`团队讨论.jpg\`、\`蓝色科技背景.png\`。
2. **建立索引**：运行 \`video_pipeline_media action=scan\` —— ffprobe 提取时长/分辨率/格式，视频自动提取缩略图，生成 \`media-index.json\`。
3. **人工标注（可选）**：\`video_pipeline_media action=tag id=xxx tags=["数据","增长"] description="..."\` 可提升匹配准确度。
4. **自动匹配**：编排 film.json 前，运行 \`video_pipeline_media action=auto_assign dir=<集目录>\` —— 逐段分析口播语义，从素材池挑选最匹配的素材自动填入 \`ref\`/\`bgRef\`。
5. **素材优先级**：
   - cover → 优先匹配含「封面/开场」标签的素材，填入 \`ref\`
   - 其他 kind → 优先填入 \`bgRef\`（作为 AI 插图暗色背景的替代/补充）
   - 若素材池无匹配，回退到 \`ai-assets/\` 的 AI 配图
   - 若用户同时提供 PPT 页面图和素材池素材，素材池视频/图片作为氛围背景层（bgRef），PPT 页面图作为信息层（ref）需人工决定
6. **匹配逻辑**：基于口播关键词与素材文件名/标签/描述做关键词匹配，含「视频/动画」关键词时优先推荐视频素材，含「图片/截图」时优先推荐图片素材。
7. **素材状态机**（借鉴 MotionGit）：每个素材在编排时标注状态——\`reuse_supplied\`（复用已有，最优先）/ \`unverified\`（索引存在但未人工确认）/ \`unsupported\`（格式或轨道不支持）/ \`not_needed\`（本段不需要）。用户给的素材优先复用；不确定的素材标注 unverified 并让用户确认，不默默当作已绑定。

### 生产契约（借鉴 MotionGit template-01 生产规范，v2.2）

从商业模板「现代图文 · 口播讲解 · 竖屏」的生产契约中借鉴的硬规则，全部适用于本流水线：

1. **文案保真（copy preservation）**：
   - 把口播提炼成 ≤24 字词块时，**保真优先于压缩**。以下六类信息一个都不能丢：否定词（不/别/禁止/无需）、条件（如果/仅当/除非）、频率与限定（每天/最多/至少）、数字与单位（35%、120ms）、因果（因此/导致/取决于）、专名（产品名/人名/术语）。
   - 「不超过 24 字」装不下时的处理顺序：按短语拆行 → 缩小字号到样式范围内 → 拆到多张卡/多条 bullet → 向用户提交改写建议待确认。
   - **严禁为塞进卡片悄悄删词**——删掉一个「不」字就是语义反转事故。

2. **时轴适配（timing adaptation）**：
   - 分镜时间轴以配音实测时长（voice.wav 的 ffprobe 时长）为准，而不是反过来。
   - 口播变长时（如 18s 预案拿到 26s 配音）：拆分或扩展场景去适配配音；**禁止裁剪、加速或替换配音去凑分镜**。
   - 只在用户明确指定了固定时长、或画面容量确实装不下时才询问。

3. **动效核验（animation verification）**：
   - 校验动效时检查每个转场/入场/退场的**起、中、终三点**加静持段，用最终成片时钟，不用预览帧凑数。
   - 「渲染成功、帧数正确、首帧海报存在」≠「动效已生效」——必须实际观看成片或按时间轴抽查相邻帧。
   - 被跳过的动效要记录原因（用户要求/语义不合/时长不够），不许无声省略。

4. **修订纪律（revision discipline）**：
   - 改稿只重跑受影响环节；新旧产物**另存**（film.json 自动备份 .bak，成片带版本号），不删除旧产物。
   - 未实际检查新结果之前，不重置任何人工确认过的状态。

5. **验证状态链（verification stages）**：
   - 每个产物按证据推进：\`planned → generated → bound（已绑定到 film.json）→ preview_verified（人工预览确认）→ encoded_output_verified（成片核验通过）\`。
   - 只报告实际达到的状态；工具返回成功只代表 generated，**不等于**人工核验完成。

6. **单问合并（one combined question）**：
   - 缺项只问**一个**合并的问题，且只问影响成片结果的缺项；用户已说清的内容不重复询问。
   - 不把建议变成上传清单，不要求每类素材都齐全——没有素材就走 ai-assets 回退，没有数字就出概念卡。

7. **声音分层（sound separation）**：
   - 旁白、BGM、动效音效、完全静音是四种不同状态，互相独立、不混为一谈。
   - BGM 永远低于人声（compose 已做 ducking）；保留口播完整结尾，不为画面提前掐断。

### 构建原则

- 画面信息必须与口播稿同步，每个场景的 bullets 要覆盖该时段口播的全部核心论点、解释和金句。
- 单镜 bullets 建议 3–8 条，总字数不少于 60 字。
- 单条 bullet ≤24 字，headline ≤30 字；超长按「拆行 → 缩字号 → 拆卡 → 请示改写」顺序处理，严禁删词保字数。
- 分镜时间轴以配音实测时长为准，禁止裁剪/加速配音凑分镜（详见生产契约第 2 条）。
- 音画同步硬规则：bullets 的 appearAt 取字幕（captions.srt）中对应句子的开始时间（毫秒），实现像素级音画对齐；Uniform 分布仅作为 fallback。

7. video_pipeline_render 生成 HyperFrames 竖屏工程并渲染无声画面（先 check；正式渲染前请用户预览确认）
7.5 video_pipeline_workbench 预览工作台（render step=preview 之后）：生成 render/workbench.html 供用户在浏览器逐镜预览动效与音轨（preview.mp4 与 voice.wav/BGM 同步）、七轨时间轴（字幕/要点/场景卡/背景图/配音/BGM/音效）、编辑场景与 bullets 及音效事件（scene.sfx，数据层）、导出 film.json——用户确认后的修改走「导出 → film action=build → render step=preview → status confirm=[render/preview.mp4] → step=render」闭环。**硬门禁：render step=render 前必须 preview_verified（工作台「✅ 确认预览」或 status confirm），未确认直接拒绝**——每次 film/预览重出后确认自动失效，须重新确认
8. video_pipeline_compose FFmpeg 合成 1080×1920、30fps、H.264、−22 LUFS 成片 *_9x16.mp4
9. video_pipeline_verify 成片自动核验（ebur128 响度实测 / 逐镜三点抽帧动效活性 / 字幕烧录抽查 → verify-report.json），人工看片确认后 action=accept 归档——自动化核验与人工看片分开记录，不互相替代

### 画面架构（借鉴 Overlay Studio：原片一帧不压）

\`\`\`
AI 插图暗色背景（底层，0.35 透明度 + 渐变遮罩）
  → kind 动效卡片（中层，承载全部信息）
  → chapter-bar 常驻 + 底部字幕黑条（顶层）
\`\`\`

- **PPT 退化为信息源**：source.pptx 仅用于提取口播稿和知识点，ppt-pages 不再作为画面层。
- **AI 插图是氛围背景**：只负责暗色沉浸感，不承载信息。
- **kind 卡片承载全部信息**：bullet-reveal / step-timeline / checklist / quote-lockup / versus-card 等动态呈现所有知识点。
- **严禁内容叠加**：不允许同时展示 PPT 全页文字 + kind 卡片文字。

硬规则：改稿只重跑受影响环节；video_pipeline_status 查进度，video_pipeline_check 查环境依赖。

## 进化机制（v2.4：复盘 → 知识库 → 下一轮开工）

每轮生成视频后（无论成片交付还是中途失败返工），必须运行 video_pipeline_evolve 把经验沉淀下来，让流水线持续进化：

1. **记录时机**：成片 video_pipeline_verify action=accept 验收之后，或某环节失败导致返工之后，一轮一次。
2. **record 内容**：
   - outcome（success/partial/failure）+ 失败环节 stage + errors（工具报错原文/核验未通过项）；
   - lessons（失败教训）：写「下次怎么做才不踩坑」，不是复述错误本身；
   - bestPractices（最佳实践）：写「本轮验证有效、值得复用的做法」；
   - 工具会自动收割 pipeline-state.json / verify-report.json / film.json 等产物证据，无需人工抄录。
3. **知识库**：lessons 与 bestPractices 去重合并进系列根 \`.evolution/lessons.json\`；同一教训重复出现自动累计次数并升级 severity（高频教训应优先固化为流程规则）。
4. **下一轮开工**：video_pipeline_init 会自动透出历史 top 经验/最佳实践，编排前必须先读并遵守；开工前也可 video_pipeline_evolve action=report 查看全量知识库。
5. **纠错**：知识库写错了用 action=forget id=xxx 删除；同集重复 record 会备份旧 retrospective.json 为 .bak。
6. **动效库联动反馈**：record 会把本轮 film.json 实际用过的 kind 按结果回写动效库（success→hit / failure→miss / partial→仅计数）；动效推荐排序自动偏向验证过的 kind、降权翻车过的 kind（幅度 ±3，语义匹配仍主导）。可用 video_pipeline_motion action=stats 查看各 kind 的使用与有效统计。

## 借鉴 video-talkcraft 的五项工程实践（v2.9）

1. **词级音画对齐（字级配音同步）**：captions 环节同时产出词级时钟 captions-words.json；scene 设 \`wordHighlight: true\`（bullet-reveal）时，bullet 词块按真实配音词窗逐词脉冲高亮（scale+accent 色）。词窗与 bullet 文本是模糊匹配（bigram 滑窗）——bullet 是提炼词块非口播原句，匹配失败自动回退整条节奏，不阻断。
2. **语义标注落盘（SHOTBOOK 上游）**：motion action=analyze 传 dir 时写 \`semantic-annotation.json\`（逐句语义词/建议 kind/时间），可 diff、可人工修正；film 构建前必读，以修正后的文件为准，AI 只挑卡不猜语义。
3. **机器闸防漂移**：video_pipeline_check 新增动效库引用一致性闸（motion-atlas 悬空引用/非法 matchedKinds/kindStats）与 talkcraft 映射闸（26 词 ↔ 词汇表）——手改索引无效，结构校验说了算。
4. **能量档**：每种 kind 有低/中/高能量标签（KIND_ENERGY）；lint 规则 energyFatigue——连续 ≥3 张高能量卡（stat-proof/odometer/versus-card/quote-lockup/punch-pill）警告，建议插入低能量卡缓冲。
5. **节拍空窗 lint（beat gap）**：集目录存在 captions.srt 时，lint 逐句校验「说了没演」——每句口播内必须有卡入场或 bullet 弹出，否则 warning（<2s 短句容忍）。`
