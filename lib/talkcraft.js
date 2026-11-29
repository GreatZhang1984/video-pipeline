/**
 * video-talkcraft 口播动效配方卡接入（v2.8）。
 *
 * 来源：github.com/Vincentwei1021/video-talkcraft 的 references/cards-index.json
 * （108 张配方卡的机器生成索引：意图 oneliner / 能量档 / 输入类型 / 26 词封闭语义词表）。
 * PolyForm Noncommercial——个人/教育/研究免费；本流水线只蒸馏元数据做
 * 「口播语义 → 参考配方卡 → 本流水线 kind」的推荐层，不复制其 Remotion 源码。
 *
 * 用法边界（保真铁律的本地化）：配方卡的 oneliner 是实现要点与节奏参考，
 * 画面仍由本流水线的 25 种 kind 卡（WAAPI 渲染器）呈现——不照抄 Remotion
 * 源码、不手写「神似」简化版；拿不准的卡只取其节奏/构图结论去设置 kind 参数。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND_TYPES } from './film.js'

const PKG_DIR = fileURLToPath(new URL('..', import.meta.url))
const CARDS_PATH = path.join(PKG_DIR, 'lib', 'talkcraft-cards.json')

let _cache = null

/** 加载配方卡目录（带缓存）。 */
export async function loadTalkcraft() {
  if (_cache) return _cache
  _cache = JSON.parse(await fs.readFile(CARDS_PATH, 'utf8'))
  return _cache
}

/**
 * talkcraft 26 语义词 → 本流水线 kind 的映射（推荐层核心）。
 * 一词可映射多个 kind；按序为优先级。语义定义见 cards-index vocab。
 */
export const TALKCRAFT_SEMANTIC_KIND_MAP = {
  '钩子': ['stat-proof', 'focus-card'],
  '论点': ['quote-lockup', 'bullet-reveal'],
  '例证': ['focus-card', 'bullet-reveal'],
  '数据': ['stat-proof', 'growth-curve', 'rank-bars'],
  '对比': ['versus-card', 'rank-bars'],
  '列举': ['bullet-reveal', 'pin-board'],
  '定义': ['term-card'],
  '步骤': ['step-timeline', 'checklist'],
  '转折': ['blur-text', 'versus-card'],
  '设问': ['focus-card', 'quote-lockup'],
  '金句': ['quote-lockup', 'punch-pill'],
  '标题': ['type-shift', 'focus-card'],
  '引用': ['quote-lockup', 'term-card'],
  '自我介绍': ['focus-card', 'punch-pill'],
  '介绍他人': ['focus-card', 'term-card'],
  '号召': ['punch-pill', 'end'],
  '时间地点': ['step-timeline', 'term-card'],
  '空间叙事': ['focus-card', 'terminal-3d'],
  '机制': ['step-timeline', 'bullet-reveal'],
  '选择': ['versus-card', 'checklist'],
  '过程演示': ['terminal-3d', 'ui-callout'],
  '章节': ['chapter-bar', 'transition'],
  '转场': ['transition', 'blur-text'],
  '强调': ['focus-dim-spotlight', 'ui-callout'],
  '氛围': ['focus-card', 'blur-text'],
  '结尾': ['end', 'punch-pill'],
}

/** 语义词的口播触发词（从 vocab 定义提炼，用于文本 → 语义词匹配）。 */
const SEMANTIC_KEYWORDS = {
  '钩子': ['开场', '抓注意力', '反差', '震撼', '你没想', '万万没想到'],
  '论点': ['我认为', '核心是', '关键在于', '结论是', '主张'],
  '例证': ['例如', '举个例子', '实例', '证据', '案例', '研究表明', '实测'],
  '数据': ['数据', '数字', '比例', '增长', '金额', '百分比', '同比', '亿元', '万'],
  '对比': ['对比', '相比', 'vs', ' versus ', '前后', '优劣', '差异', '差距'],
  '列举': ['清单', '要点', '盘点', '三项', '四点', '几个方面', '分别是'],
  '定义': ['什么是', '定义为', '指的是', '术语', '概念', '意思是'],
  '步骤': ['第一步', '第二步', '首先', '然后', '接着', '流程', '步骤', 'SOP'],
  '转折': ['但是', '然而', '其实', '不过', '反转', '真相是'],
  '设问': ['为什么', '怎么办', '怎么', '？', '如果'],
  '金句': ['记住', '一句话', '名言', '总结', '说的就是', '送给你'],
  '标题': ['本期', '这一集', '主题', '标题', '今天讲'],
  '引用': ['引用', '说过', '据', '来源', '出处', '报告指出'],
  '自我介绍': ['我是', '大家好', '自我介绍', '我是谁'],
  '介绍他人': ['这位是', '嘉宾', '他是', '她的账号', '博主'],
  '号召': ['关注', '点赞', '订阅', '转发', '去试试', '行动起来'],
  '时间地点': ['年', '月', '日', '在', '时间', '地点', '发布会'],
  '空间叙事': ['沿着', '这张地图', '长卷', '一路', '从上到下'],
  '机制': ['原理', '机制', '怎么运作', '因果', '导致了', '飞轮', '闭环'],
  '选择': ['二选一', '三选一', '选择', '决策', '排除', '取舍'],
  '过程演示': ['操作', '界面', '点击', '输入', '命令', '演示一遍'],
  '章节': ['第一部分', '第二节', '分章', '接下来这部分', '翻页'],
  '转场': ['说完这些', '接下来', '换个话题', '下一点'],
  '强调': ['注意', '重点', '看这里', '聚焦', '盯住', '圈出来', '逐行'],
  '氛围': ['背景', '氛围', '底床', '衬托'],
  '结尾': ['最后', '总结一下', '谢谢', '下期见', '收尾'],
}

/** 文本 → 命中的语义词（按命中次数排序）。 */
export function matchSemanticWords(text) {
  const t = String(text)
  const hits = []
  for (const [word, keywords] of Object.entries(SEMANTIC_KEYWORDS)) {
    let score = 0
    for (const kw of keywords) {
      if (t.includes(kw)) score += kw.length >= 3 ? 2 : 1
    }
    if (word === '设问' && t.includes('？')) score += 1
    if (score > 0) hits.push({ word, score })
  }
  return hits.sort((a, b) => b.score - a.score)
}

/**
 * 检索配方卡目录。
 * @param {{keyword?: string, semantic?: string, input?: string, category?: string, limit?: number}} filter
 */
export async function searchTalkcraft(filter = {}) {
  const { keyword, semantic, input, category } = filter
  const limit = Number.isInteger(filter.limit) && filter.limit > 0 ? Math.min(50, filter.limit) : 20
  const catalog = await loadTalkcraft()
  const cards = catalog.cards.filter((c) => {
    if (semantic && !c.semantics.includes(semantic)) return false
    if (input && !c.inputs.includes(input)) return false
    if (category && c.category !== category) return false
    if (keyword) {
      const hay = `${c.slug}${c.title}${c.oneliner}${c.semantics.join('')}${c.category}`
      if (!hay.toLowerCase().includes(String(keyword).toLowerCase())) return false
    }
    return true
  }).slice(0, limit).map((c) => ({
    ...c,
    oneliner: c.oneliner.length > 120 ? `${c.oneliner.slice(0, 120)}…` : c.oneliner,
    suggestedKinds: (c.semantics ?? []).flatMap((s) => TALKCRAFT_SEMANTIC_KIND_MAP[s] ?? [])
      .filter((k, i, arr) => KIND_TYPES.includes(k) && arr.indexOf(k) === i),
  }))
  return { total: catalog.cards.length, matched: cards.length, cards }
}

/**
 * 对一段口播文本匹配参考配方卡（语义词命中打分）。
 * @returns {{words: {word, score}[], cards: object[]}} cards 为 top N 带建议 kind
 */
export async function matchTalkcraftForText(text, limit = 3) {
  const words = matchSemanticWords(text)
  const catalog = await loadTalkcraft()
  const wordSet = new Map(words.map((w) => [w.word, w.score]))
  const scored = []
  for (const card of catalog.cards) {
    let score = 0
    for (const sem of card.semantics ?? []) {
      if (wordSet.has(sem)) score += wordSet.get(sem)
    }
    if (score > 0) scored.push({ card, score })
  }
  scored.sort((a, b) => b.score - a.score)
  const cards = scored.slice(0, limit).map(({ card, score }) => ({
    slug: card.slug,
    title: card.title,
    category: card.category,
    semantics: card.semantics,
    oneliner: card.oneliner.length > 100 ? `${card.oneliner.slice(0, 100)}…` : card.oneliner,
    suggestedKinds: (card.semantics ?? []).flatMap((s) => TALKCRAFT_SEMANTIC_KIND_MAP[s] ?? [])
      .filter((k, i, arr) => KIND_TYPES.includes(k) && arr.indexOf(k) === i),
    matchScore: score,
    source: card.source,
  }))
  return { words, cards }
}

/** 语义词 → 本流水线 kind 列表（映射健在性由测试保证）。 */
export function kindsForSemanticWord(word) {
  return (TALKCRAFT_SEMANTIC_KIND_MAP[word] ?? []).filter((k) => KIND_TYPES.includes(k))
}
