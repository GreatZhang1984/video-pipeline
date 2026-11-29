/**
 * 预览工作台（v2.11）：由 film.json + 字幕 + 预览视频生成单文件交互式 HTML。
 * 用户在浏览器中：逐镜预览动效（preview.mp4 与 voice.wav/BGM 同步播放）、
 * 编辑场景与 bullets、导出修改后的 film.json——确认后再走最终渲染。
 *
 * 渲染契约只约束 render/index.html；工作台是给人用的工作工具，
 * 但同样遵循确定性输出（无墙钟时间注入）。
 */
import { parseSrt, readFilm, normalizeFilm } from './film.js'
import { exists, ensureDir } from './episodes.js'
import fs from 'node:fs/promises'
import path from 'node:path'

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const jsonForScript = (value) => JSON.stringify(value).replace(/</g, '\\u003c')

/** 读取工作台输入数据；缺失的产物降级（无字幕/无词钟照常可用）。
 *  同时做预览陈旧检测：preview.mp4 早于 film.json / 渲染工程 / 画面资产时明确警告。 */
export async function readWorkbenchInputs(dir, { bgmPath = '', serveBase = '' } = {}) {
  const rawFilm = await readFilm(dir).catch(() => null)
  if (rawFilm === null) throw new Error('缺少 film.json；先运行 video_pipeline_film action=build')
  const film = normalizeFilm(rawFilm)
  let sentences = []
  try {
    sentences = parseSrt(await fs.readFile(path.join(dir, 'captions.srt'), 'utf8'))
  } catch { /* 无字幕照常可用 */ }
  const previewFull = path.join(dir, 'render', 'preview.mp4')
  const hasPreview = await exists(previewFull)
  const hasVoice = await exists(path.join(dir, 'voice.wav'))
  const hasBgm = bgmPath !== '' && await exists(bgmPath)
  // 陈旧检测：preview.mp4 的 mtime 早于任何上游产物 → 预览缺新图层
  const staleReasons = []
  if (hasPreview) {
    const previewM = (await fs.stat(previewFull)).mtimeMs
    const upstream = [
      ['film.json', path.join(dir, 'film.json')],
      ['渲染工程 render/index.html', path.join(dir, 'render', 'index.html')],
      ['字幕 captions.srt', path.join(dir, 'captions.srt')],
    ]
    const assetsDir = path.join(dir, 'ai-assets')
    try {
      for (const name of await fs.readdir(assetsDir)) {
        upstream.push([`画面资产 ai-assets/${name}`, path.join(assetsDir, name)])
      }
    } catch { /* 无 ai-assets */ }
    for (const [label, file] of upstream) {
      try {
        if ((await fs.stat(file)).mtimeMs > previewM + 1500) staleReasons.push(label)
      } catch { /* 上游缺失不算陈旧原因 */ }
    }
  }
  return { film, sentences, hasPreview, hasVoice, hasBgm, bgmPath, staleReasons, serveBase }
}

/** 构造工作台页面（纯函数，便于测试）。serveBase 存在时走本地回调服务模式（保存/音轨直达）。 */
export function buildWorkbenchHtml({ film, sentences, hasPreview, hasVoice, hasBgm, bgmPath, staleReasons = [], serveBase = '' }) {
  const data = {
    film,
    sentences: sentences.map((s, i) => ({ i: i + 1, s: s.startMs, e: s.endMs, t: s.text })),
    media: {
      preview: hasPreview ? 'preview.mp4' : null,
      voice: hasVoice ? (serveBase ? 'voice.wav' : '../voice.wav') : null,
      bgm: hasBgm ? (serveBase ? 'bgm' : bgmPath) : null,
    },
    staleReasons,
    server: { enabled: serveBase !== '', base: serveBase },
  }
  const kinds = ['cover', 'transition', 'end', 'chapter-bar', 'bullet-reveal', 'pin-board', 'focus-card', 'focus-dim-spotlight', 'stat-proof', 'ring-metric', 'odometer', 'rank-bars', 'growth-curve', 'growth-bars', 'donut-split', 'versus-card', 'quote-lockup', 'punch-pill', 'blur-text', 'type-shift', 'step-timeline', 'checklist', 'term-card', 'ui-callout', 'terminal-3d']
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>视频流水线 · 预览工作台</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: "Microsoft YaHei", sans-serif; background: #0a0f1a; color: #e2e8f0; height: 100vh; display: flex; flex-direction: column; }
  header { padding: 10px 16px; background: #101828; display: flex; align-items: center; gap: 14px; border-bottom: 1px solid #1e293b; }
  header h1 { font-size: 16px; color: #93c5fd; }
  header .hint { font-size: 12px; color: #64748b; flex: 1; }
  header button { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 7px 14px; font-size: 13px; cursor: pointer; }
  header button:hover { background: #1d4ed8; }
  header .tip { font-size: 11px; color: #475569; }
  main { flex: 1; display: flex; min-height: 0; }
  /* 左：场景列表 */
  #list { width: 230px; overflow-y: auto; border-right: 1px solid #1e293b; background: #0c1322; }
  .scn { padding: 8px 12px; border-bottom: 1px solid #16213a; cursor: pointer; }
  .scn:hover { background: #12203c; }
  .scn.active { background: #1d4ed8; }
  .scn .k { font-size: 11px; color: #60a5fa; }
  .scn .t { font-size: 12px; color: #cbd5e1; margin-top: 2px; }
  .scn .m { font-size: 11px; color: #475569; }
  /* 中：预览 */
  #center { flex: 1; display: flex; flex-direction: column; min-width: 0; }
  #stale-warn { display: none; padding: 8px 16px; background: #451a03; color: #fbbf24; font-size: 12px; border-bottom: 1px solid #78350f; }
  #preview-row { flex: 1; display: flex; min-height: 0; }
  #stage { flex: 1; display: flex; align-items: center; justify-content: center; background: #050a14; min-height: 0; position: relative; }
  #preview { max-height: 100%; max-width: 100%; }
  #no-preview { color: #475569; font-size: 14px; }
  #sub-band { min-height: 42px; padding: 8px 16px; background: #0e1626; font-size: 15px; color: #f0f4f8; text-align: center; }
  #transport { display: flex; align-items: center; gap: 10px; padding: 8px 16px; background: #101828; }
  #transport button { background: #334155; color: #e2e8f0; border: 0; border-radius: 6px; padding: 6px 12px; cursor: pointer; }
  #clock { font-size: 12px; color: #94a3b8; font-variant-numeric: tabular-nums; }
  /* 多图层时间轴：字幕/要点/场景卡/背景图/配音/BGM/音效 七轨 */
  #timeline { display: grid; grid-template-columns: 84px 1fr; background: #0c1322; border-top: 1px solid #1e293b; user-select: none; }
  #trk-labels { padding: 6px 0; }
  .trk-label { height: 16px; margin-bottom: 4px; font-size: 10px; color: #64748b; line-height: 16px; text-align: right; padding-right: 8px; white-space: nowrap; overflow: hidden; }
  #trk-lanes { position: relative; padding: 6px 8px 6px 0; cursor: crosshair; }
  .trk { position: relative; height: 16px; margin-bottom: 4px; background: rgba(255,255,255,0.03); border-radius: 3px; overflow: hidden; }
  .blk { position: absolute; top: 1px; height: 14px; border-radius: 3px; font-size: 9px; line-height: 14px; padding: 0 4px; white-space: nowrap; overflow: hidden; cursor: pointer; }
  .blk-sub { background: #334155; color: #cbd5e1; }
  .blk-bullet { background: #166534; color: #86efac; }
  .blk-scene { background: #1d4ed8; color: #dbeafe; }
  .blk-scene.active { background: #f59e0b; color: #0a0f1a; }
  .blk-bg { background: #5b21b6; color: #ddd6fe; }
  .blk-voice { background: #0f766e; color: #99f6e4; }
  .blk-bgm { background: #b45309; color: #fde68a; }
  .blk-sfx { background: #ca8a04; color: #fef9c3; width: 14px; padding: 0; text-align: center; }
  .blk-ov { background: #6d28d9; color: #e9d5ff; }
  .blk-host { background: #0e7490; color: #cffafe; }
  .trk-empty { position: absolute; top: 1px; height: 14px; font-size: 9px; line-height: 14px; color: #475569; padding: 0 6px; }
  #trk-cursor { position: absolute; top: 0; width: 2px; height: 100%; background: #f59e0b; pointer-events: none; z-index: 5; }
  /* 右：编辑面板（表单式，与模态编辑并存） */
  #editor { width: 360px; overflow-y: auto; border-left: 1px solid #1e293b; background: #0c1322; padding: 12px; }
  #editor label { display: block; font-size: 11px; color: #64748b; margin: 10px 0 3px; }
  #editor input, #editor select, #editor textarea { width: 100%; background: #101828; color: #e2e8f0; border: 1px solid #334155; border-radius: 6px; padding: 6px 8px; font-size: 12px; font-family: inherit; }
  #editor textarea { resize: vertical; }
  #editor .row { display: flex; gap: 8px; }
  #editor .row > * { flex: 1; }
  #editor .bullet-row { display: flex; gap: 6px; margin-bottom: 6px; align-items: center; }
  #editor .bullet-row input { flex: 2; }
  #editor .bullet-row input.ap { flex: 1; }
  #editor .del-btn { background: #7f1d1d; color: #fca5a5; border: 0; border-radius: 4px; padding: 5px 8px; cursor: pointer; }
  #editor .add-btn { background: #14532d; color: #86efac; border: 0; border-radius: 4px; padding: 5px 10px; cursor: pointer; font-size: 12px; }
  #editor #validation { margin-top: 12px; font-size: 11px; color: #fbbf24; white-space: pre-wrap; }
  #editor #export-note { margin-top: 12px; font-size: 11px; color: #64748b; line-height: 1.7; }

  /* 就地编辑模态 */
  #modal-mask { display: none; position: fixed; inset: 0; background: rgba(2,6,16,0.72); z-index: 200; align-items: center; justify-content: center; }
  #modal-mask.show { display: flex; }
  #modal { width: 460px; max-height: 86vh; overflow-y: auto; background: #101828; border: 1px solid #334155; border-radius: 12px; padding: 16px; }
  #modal h3 { font-size: 14px; color: #93c5fd; margin-bottom: 10px; }
  #modal label { display: block; font-size: 11px; color: #64748b; margin: 10px 0 3px; }
  #modal input, #modal select, #modal textarea { width: 100%; background: #0a1220; color: #e2e8f0; border: 1px solid #334155; border-radius: 6px; padding: 6px 8px; font-size: 12px; font-family: inherit; }
  #modal textarea { resize: vertical; }
  #modal .row { display: flex; gap: 8px; }
  #modal .row > * { flex: 1; }
  #modal .modal-btns { display: flex; gap: 8px; margin-top: 14px; justify-content: flex-end; }
  #modal .modal-btns button { border: 0; border-radius: 6px; padding: 7px 16px; cursor: pointer; font-size: 12px; }
  #modal-save { background: #2563eb; color: #fff; }
  #modal-cancel { background: #334155; color: #cbd5e1; }
  .bullet-row { display: flex; gap: 6px; margin-bottom: 6px; align-items: center; }
  .bullet-row input { flex: 2; }
  .bullet-row input.ap { flex: 1; }
  .bullet-row button, .del-btn { background: #7f1d1d; color: #fca5a5; border: 0; border-radius: 4px; padding: 5px 8px; cursor: pointer; }
  .add-btn { background: #14532d; color: #86efac; border: 0; border-radius: 4px; padding: 5px 10px; cursor: pointer; font-size: 12px; }
  /* 顶部校验提示条 */
  #validation-bar { display: none; padding: 6px 16px; font-size: 12px; background: #1a1206; color: #fbbf24; border-bottom: 1px solid #78350f; white-space: pre-wrap; max-height: 90px; overflow-y: auto; }
  #validation-bar.ok { display: none; }
</style>
</head>
<body>
<header>
  <h1>预览工作台 · ${escapeHtml(film.title || '')}</h1>
  <span class="tip">单击块=跳转 · 双击块=编辑 · 背景块单击=选场景再双击改 bgRef</span>
  <span class="hint">编辑后导出 film.json → build → preview → confirm → render</span>
  ${data.server.enabled ? '<button id="save-rebuild">💾 保存修改并重出预览</button>' : ''}
  ${data.server.enabled ? '<button id="confirm-preview" style="background:#15803d">✅ 确认预览</button>' : ''}
  <span id="confirm-badge" style="font-size:11px;font-weight:700;padding:3px 10px;border-radius:999px;background:#334155;color:#cbd5e1">确认状态加载中…</span>
  <button id="export">导出 film.json</button>
</header>
<div id="validation-bar"></div>
<main>
  <div id="list"></div>
  <div id="center">
    <div id="stale-warn"></div>
    <div id="preview-row">
      <div id="stage">
        ${data.media.preview
        ? '<video id="preview" src="preview.mp4" preload="auto"></video>'
        : '<div id="no-preview">尚无预览视频——先运行 video_pipeline_render step=preview，再重新生成工作台</div>'}
      </div>
    </div>
    <div id="sub-band"></div>
    <div id="transport">
      <button id="play">▶ 播放（含音轨同步）</button>
      <span id="clock">0.0s / 0.0s</span>
      ${data.media.voice ? '<span style="font-size:11px;color:#22c55e">口播 voice.wav 已同步</span>' : '<span style="font-size:11px;color:#f59e0b">无 voice.wav</span>'}
      ${data.media.bgm ? '<span style="font-size:11px;color:#22c55e">BGM 已同步</span>' : ''}
      <span style="font-size:11px;color:#64748b">动效音效层尚未实现（旁白/BGM/静音分层契约）</span>
    </div>
    <div id="timeline"><div id="trk-labels"></div><div id="trk-lanes"></div></div>
  </div>
  <div id="editor"></div>
</main>
<div id="modal-mask"><div id="modal"></div></div>
<script>
var DATA = ${jsonForScript(data)};
var KINDS = ${jsonForScript(kinds)};
var film = DATA.film;
var sel = -1;
var video = document.getElementById('preview');
var voice = null, bgm = null;
var subtitles = DATA.sentences;

function el(id) { return document.getElementById(id); }
function ms(v) { return Number(v) || 0; }
function fmt(msv) { return (msv / 1000).toFixed(1) + 's'; }
function esc(s) { var d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }

// ---------- 陈旧警告 ----------
if (DATA.staleReasons && DATA.staleReasons.length > 0) {
  var warn = el('stale-warn');
  warn.style.display = 'block';
  warn.innerHTML = '⚠ 预览视频落后于最新分镜（早于：' + esc(DATA.staleReasons.join('、')) + '）——预览里可能缺少新加的背景等图层。请运行 video_pipeline_render step=preview 刷新预览后重新生成工作台。';
}

// ---------- 媒体同步 ----------
if (DATA.media.voice) { voice = new Audio(DATA.media.voice); }
if (DATA.media.bgm) { bgm = new Audio(DATA.media.bgm); }
function mediaSeek(t) {
  if (video && DATA.media.preview) { try { video.currentTime = t; } catch (e) {} }
  if (voice) { try { voice.currentTime = t; } catch (e) {} }
  if (bgm) { try { bgm.currentTime = Math.min(t, bgm.duration || t); } catch (e) {} }
}
function mediaPlay() {
  if (video && DATA.media.preview) video.play();
  if (voice) voice.play();
  if (bgm) bgm.play();
  el('play').textContent = '⏸ 暂停';
}
function mediaPause() {
  if (video) video.pause();
  if (voice) voice.pause();
  if (bgm) bgm.pause();
  el('play').textContent = '▶ 播放（含音轨同步）';
}
function mediaToggle() {
  var playing = (video && !video.paused) || (voice && !voice.paused);
  if (playing) mediaPause(); else mediaPlay();
}
if (el('play')) el('play').onclick = mediaToggle;
if (video) {
  video.addEventListener('timeupdate', function () {
    var t = video.currentTime;
    if (voice && Math.abs(voice.currentTime - t) > 0.25) { try { voice.currentTime = t; } catch (e) {} }
    if (bgm && Math.abs(bgm.currentTime - t) > 0.3) { try { bgm.currentTime = t; } catch (e) {} }
    el('clock').textContent = t.toFixed(1) + 's / ' + (video.duration || 0).toFixed(1) + 's';
    updateTimelineCursor(t);
    updateSubtitle(t);
  });
  video.addEventListener('ended', mediaPause);
}

// ---------- 字幕带 ----------
function updateSubtitle(t) {
  var cur = null;
  for (var i = 0; i < subtitles.length; i++) {
    if (t * 1000 >= subtitles[i].s && t * 1000 <= subtitles[i].e) { cur = subtitles[i]; break; }
  }
  el('sub-band').textContent = cur ? cur.t : '';
}

// ---------- 多图层时间轴（字幕/要点/场景卡/背景图/配音/BGM/音效 七轨） ----------
var TRACKS = [
  { key: 'sub', label: '字幕' },
  { key: 'bullet', label: '要点' },
  { key: 'overlay', label: '浮层卡' },
  { key: 'scene', label: '场景卡' },
  { key: 'bg', label: '背景图' },
  { key: 'host', label: '人物层' },
  { key: 'voice', label: '配音' },
  { key: 'bgm', label: 'BGM' },
  { key: 'sfx', label: '音效' },
];
function total() {
  var m = 0;
  for (var i = 0; i < film.scenes.length; i++) m = Math.max(m, ms(film.scenes[i].endMs));
  return Math.max(m, (video && video.duration ? video.duration * 1000 : 0), 1);
}
function blkHtml(cls, s, e, label, title, attrs) {
  var T = total();
  var left = (ms(s) / T * 100).toFixed(2);
  var w = Math.max(0.35, ((ms(e) - ms(s)) / T * 100)).toFixed(2);
  return '<div class="blk ' + cls + '" style="left:' + left + '%;width:' + w + '%"' + (title ? ' title="' + esc(title) + '"' : '') + (attrs || '') + '>' + esc(label) + '</div>';
}
function sceneBgLabel(s) {
  if (s.ref) return s.ref.split('/').pop();
  if (s.bgRef) return s.bgRef.split('/').pop();
  return '默认暗底';
}
function renderTimeline() {
  var T = total();
  var labels = '', lanes = '';
  for (var t = 0; t < TRACKS.length; t++) {
    labels += '<div class="trk-label" title="' + TRACKS[t].label + '轨道">' + TRACKS[t].label + '</div>';
    lanes += '<div class="trk" data-trk="' + TRACKS[t].key + '"></div>';
  }
  el('trk-labels').innerHTML = labels;
  el('trk-lanes').innerHTML = lanes;
  var lane = function (key) { return el('trk-lanes').querySelector('[data-trk="' + key + '"]'); };
  var html = { sub: '', bullet: '', overlay: '', scene: '', bg: '', host: '', voice: '', bgm: '', sfx: '' };
  // 人物层轨：host 视频全时长一块
  if (film.host && film.host.video) {
    html.host += blkHtml('blk-host', 0, total(), '人物实拍 · ' + film.host.video.split('/').pop() + '（双击编辑）', '人物主画面层：' + film.host.video + ' · layout=' + (film.host.layout || 'full'), ' data-host="1"');
  } else {
    html.host += '<div class="trk-empty">无人物层（film.host 未配置）——双击此处可添加</div>';
  }
  // 浮层卡轨：每卡 enterAt→exitAt（无 exitAt 到场景尾）
  for (var i = 0; i < film.scenes.length; i++) {
    var s = film.scenes[i];
    var ovs = s.overlay || [];
    for (var j = 0; j < ovs.length; j++) {
      var o = ovs[j];
      var oEnd = o.exitAt !== undefined ? ms(o.exitAt) : ms(s.endMs);
      html.overlay += blkHtml('blk-ov', o.enterAt, oEnd, (o.kicker || o.title || '卡') + ' ' + (o.side === 'right' ? '右' : '左'),
        s.id + ' 浮层卡[' + j + '] ' + (o.kicker || '') + (o.title ? '「' + o.title + '」' : '') + ' ' + fmt(o.enterAt) + '→' + fmt(oEnd) + '（双击编辑）',
        ' data-ovs="' + i + '" data-ovi="' + j + '" data-jump="' + (ms(o.enterAt) / 1000) + '"');
    }
  }
  for (var i = 0; i < film.scenes.length; i++) {
    var s = film.scenes[i];
    html.scene += blkHtml('blk-scene' + (i === sel ? ' active' : ''), s.startMs, s.endMs, s.id + ' ' + s.kind, s.id + ' ' + s.kind + ' · ' + fmt(s.startMs) + '→' + fmt(s.endMs), ' data-scn="' + i + '"');
    html.bg += blkHtml('blk-bg', s.startMs, s.endMs, sceneBgLabel(s), '背景图层：' + (s.bgRef || s.ref || '默认暗底') + '（点击选中场景编辑 bgRef）', ' data-scn="' + i + '"');
    var bs = s.bullets || [];
    for (var j = 0; j < bs.length; j++) {
      var b = typeof bs[j] === 'string' ? { text: bs[j] } : bs[j];
      if (b.appearAt === undefined || b.appearAt === null) continue;
      var bEnd = Math.min(ms(s.endMs), ms(b.appearAt) + 2200);
      html.bullet += blkHtml('blk-bullet', b.appearAt, bEnd, String(j + 1), 'bullet[' + j + '] ' + b.text + ' @' + fmt(b.appearAt), ' data-jump="' + (ms(b.appearAt) / 1000) + '"');
    }
    var sfxList = s.sfx || [];
    for (var q = 0; q < sfxList.length; q++) {
      var fx = sfxList[q];
      if (fx.atMs === undefined || fx.atMs === null) continue;
      html.sfx += blkHtml('blk-sfx', ms(fx.atMs), ms(fx.atMs) + Math.round(T * 0.008 + 60), '♪', (fx.name || 'sfx') + ' @' + fmt(fx.atMs) + '（' + s.id + '）', ' data-jump="' + (ms(fx.atMs) / 1000) + '"');
    }
  }
  for (var k = 0; k < subtitles.length; k++) {
    var s2 = subtitles[k];
    html.sub += blkHtml('blk-sub', s2.s, s2.e, s2.t.slice(0, 12), s2.t, ' data-jump="' + (s2.s / 1000) + '"');
    html.voice += blkHtml('blk-voice', s2.s, s2.e, '', '口播句 ' + s2.i, ' data-jump="' + (s2.s / 1000) + '"');
  }
  if (subtitles.length === 0 && DATA.media.voice) {
    html.voice += '<div class="trk-empty">全程口播（无字幕句分段）</div>';
  }
  if (DATA.media.bgm) {
    html.bgm += blkHtml('blk-bgm', 0, T, 'BGM · ducking（口播时自动压低）', 'BGM 全程 + ducking', '');
  } else {
    html.bgm += '<div class="trk-empty">未配置 BGM（compose 可传 bgm 参数）</div>';
  }
  if (html.sfx === '') html.sfx += '<div class="trk-empty">无音效事件——选中场景后在右侧「音效」添加（数据层就绪，compose 混音尚未实现）</div>';
  for (var key in html) { var ln = lane(key); if (ln) ln.innerHTML = html[key]; }
  updateTimelineCursor(lastCursorT);
}
function updateTimelineCursor(t) {
  lastCursorT = t;
  var T = total();
  var scenes = document.querySelectorAll('.blk-scene');
  var idx = -1;
  for (var i = 0; i < film.scenes.length; i++) {
    if (t * 1000 >= ms(film.scenes[i].startMs) && t * 1000 < ms(film.scenes[i].endMs)) { idx = i; break; }
  }
  scenes.forEach ? scenes.forEach(function (n, i2) { n.classList.toggle('active', i2 === idx); }) : null;
  var c = document.getElementById('trk-cursor');
  if (!c) {
    c = document.createElement('div');
    c.id = 'trk-cursor';
    el('trk-lanes').appendChild(c);
  }
  c.style.left = 'calc(' + (t / (T / 1000) * 100).toFixed(2) + '% )';
}
el('trk-lanes').ondblclick = function (ev) {
  var ovs = ev.target.getAttribute && ev.target.getAttribute('data-ovs');
  var ovi = ev.target.getAttribute && ev.target.getAttribute('data-ovi');
  if (ovs !== null && ovs !== undefined && ovi !== null && ovi !== undefined) { openOverlayModal(Number(ovs), Number(ovi)); return; }
  var scn = ev.target.getAttribute && ev.target.getAttribute('data-scn');
  if (scn !== null && scn !== undefined) { openSceneModal(Number(scn)); return; }
  var trk = ev.target.closest && ev.target.closest('.trk');
  if (!trk) return;
  var trkKey = trk.getAttribute('data-trk');
  var rect = el('trk-lanes').getBoundingClientRect();
  var tMs = Math.round((ev.clientX - rect.left) / rect.width * (total() / 1000) * 1000);
  var idx = currentSceneIndex(tMs);
  if (trkKey === 'host') { openHostModal(); return; }
  if (idx < 0) return;
  if (trkKey === 'bg') { openBgModal(idx); return; }
  if (trkKey === 'sfx') {
    var sL = film.scenes[idx];
    var listL = sL.sfx || (sL.sfx = []);
    listL.push({ atMs: tMs, name: 'pop' });
    renderTimeline();
    openSfxModal(idx, listL.length - 1);
    return;
  }
  if (trkKey === 'bullet') {
    var sB = film.scenes[idx];
    var bsB = sB.bullets || (sB.bullets = []);
    bsB.push({ text: '新要点', appearAt: tMs });
    renderTimeline();
    openBulletModal(idx, bsB.length - 1);
    return;
  }
  if (trkKey === 'overlay') {
    var sO = film.scenes[idx];
    var ovO = sO.overlay || (sO.overlay = []);
    ovO.push({ side: 'left', enterAt: tMs, exitAt: Math.min(ms(sO.endMs), tMs + 3000), title: '新浮层卡', variant: 'plain', lines: ['内容'] });
    renderTimeline();
    openOverlayModal(idx, ovO.length - 1);
    return;
  }
};
el('trk-lanes').onclick = function (ev) {
  var jump = ev.target.getAttribute && ev.target.getAttribute('data-jump');
  if (jump) { mediaSeek(Number(jump)); mediaPlay(); return; }
  var scn = ev.target.getAttribute && ev.target.getAttribute('data-scn');
  if (scn !== null && scn !== undefined) { select(Number(scn)); return; }
  var rect = el('trk-lanes').getBoundingClientRect();
  mediaSeek((ev.clientX - rect.left) / rect.width * (total() / 1000));
};
var lastCursorT = 0;

// ---------- 场景列表 ----------
function renderList() {
  var html = '';
  for (var i = 0; i < film.scenes.length; i++) {
    var s = film.scenes[i];
    html += '<div class="scn' + (i === sel ? ' active' : '') + '" data-i="' + i + '">'
      + '<div class="k">' + esc(s.id) + ' · ' + esc(s.kind) + (s.accent ? ' · ' + esc(s.accent) : '') + '</div>'
      + '<div class="t">' + esc(s.headline || s.bullets && s.bullets[0] && s.bullets[0].text || '') + '</div>'
      + '<div class="m">' + fmt(s.startMs) + ' → ' + fmt(s.endMs) + ' · ' + (s.bullets ? s.bullets.length + ' bullets' : 'no bullets') + '</div>'
      + '</div>';
  }
  el('list').innerHTML = html;
}
el('list').onclick = function (ev) {
  var n = ev.target.closest('.scn');
  if (!n) return;
  select(Number(n.getAttribute('data-i')));
};
el('list').ondblclick = function (ev) {
  var n = ev.target.closest('.scn');
  if (!n) return;
  openSceneModal(Number(n.getAttribute('data-i')));
};

// ---------- 就地编辑模态（单击块=跳转，双击块=编辑） ----------
var modalMask = el('modal-mask');
var modalBox = el('modal');
var modalSave = null;
function openModal(title, bodyHtml, onSave) {
  modalSave = onSave;
  modalBox.innerHTML = '<h3>' + esc(title) + '</h3>' + bodyHtml
    + '<div class="modal-btns"><button id="modal-cancel">取消</button><button id="modal-save">保存</button></div>';
  modalMask.classList.add('show');
  el('modal-cancel').onclick = closeModal;
  el('modal-save').onclick = function () { if (modalSave && modalSave() === false) return; closeModal(); renderList(); renderTimeline();  validate(); };
}
function closeModal() { modalMask.classList.remove('show'); modalSave = null; }
modalMask.addEventListener('click', function (ev) { if (ev.target === modalMask) closeModal(); });

function fieldRow(label, id, value) {
  return '<label>' + label + '</label><input id="' + id + '" value="' + esc(value) + '" />';
}
function bulletRowsFor(scene) {
  var bs = scene.bullets || [];
  var html = '';
  for (var j = 0; j < bs.length; j++) {
    var b = typeof bs[j] === 'string' ? { text: bs[j] } : bs[j];
    html += '<div class="bullet-row">'
      + '<input class="bt" data-j="' + j + '" value="' + esc(b.text) + '" />'
      + '<input class="ap" data-j="' + j + '" value="' + (b.appearAt === undefined ? '' : b.appearAt) + '" placeholder="appearAt(ms)" />'
      + '<button class="del-btn" data-del="' + j + '">删</button>'
      + '</div>';
  }
  if (bs.length === 0) html += '<div style="font-size:10px;color:#475569">无要点</div>';
  return html;
}
function sfxRowsFor(scene) {
  var list = scene.sfx || [];
  var html = '';
  var names = ['pop', 'whoosh', 'ding', 'switch', 'swipe', 'tick', 'impact'];
  for (var j = 0; j < list.length; j++) {
    html += '<div class="bullet-row">'
      + '<input class="sfx-at" data-j="' + j + '" value="' + (list[j].atMs === undefined ? '' : list[j].atMs) + '" placeholder="atMs" />'
      + '<select class="sfx-name" data-j="' + j + '">' + names.map(function (n) { return '<option' + (list[j].name === n ? ' selected' : '') + '>' + n + '</option>'; }).join('') + '</select>'
      + '<button class="del-btn" data-del="' + j + '">删</button>'
      + '</div>';
  }
  if (list.length === 0) html += '<div style="font-size:10px;color:#475569">无音效事件</div>';
  return html;
}
function readBulletRows(scene) {
  var box = document.getElementById('m-bullets');
  if (!box) return;
  var rows = box.querySelectorAll('.bullet-row');
  var out = [];
  rows.forEach(function (row) {
    var t = row.querySelector('.bt').value;
    var ap = row.querySelector('.ap').value;
    var item = { text: t };
    if (ap !== '') item.appearAt = ms(ap);
    out.push(item);
  });
  if (out.length > 0) scene.bullets = out; else delete scene.bullets;
}
function readSfxRows(scene) {
  var box = document.getElementById('m-sfx');
  if (!box) return;
  var rows = box.querySelectorAll('.bullet-row');
  var out = [];
  rows.forEach(function (row) {
    var at = row.querySelector('.sfx-at').value;
    var name = row.querySelector('.sfx-name').value;
    if (at !== '') out.push({ atMs: ms(at), name: name });
  });
  if (out.length > 0) scene.sfx = out; else delete scene.sfx;
}
function openSceneModal(i) {
  var s = film.scenes[i];
  openModal('编辑场景 ' + s.id,
    fieldRow('场景 id', 'm-id', s.id)
    + '<label>kind</label><select id="m-kind">' + KINDS.map(function (k) { return '<option' + (k === s.kind ? ' selected' : '') + '>' + k + '</option>'; }).join('') + '</select>'
    + '<div class="row"><div><label>startMs</label><input id="m-start" value="' + ms(s.startMs) + '" /></div><div><label>endMs</label><input id="m-end" value="' + ms(s.endMs) + '" /></div></div>'
    + '<div class="row"><div><label>accent</label><select id="m-accent"><option value=""></option><option' + (s.accent === 'blue' ? ' selected' : '') + ' value="blue">blue</option><option' + (s.accent === 'alert' ? ' selected' : '') + ' value="alert">alert</option><option' + (s.accent === 'orange' ? ' selected' : '') + ' value="orange">orange</option></select></div>'
    + '<div><label>dimAt</label><input id="m-dim" value="' + (s.dimAt === undefined ? '' : s.dimAt) + '" /></div></div>'
    + fieldRow('headline（≤30 字）', 'm-head', s.headline || '')
    + fieldRow('subline', 'm-sub', s.subline || '')
    + '<label>notes（口播原文，不上画面）</label><textarea id="m-notes" rows="2">' + esc(s.notes || '') + '</textarea>'
    + '<label>bullets（≤24 字/条）</label><div id="m-bullets">' + bulletRowsFor(s) + '</div><button class="add-btn" id="m-add-bullet">+ 添加 bullet</button>'
    + '<label style="margin-top:10px"><input type="checkbox" id="m-wh"' + (s.wordHighlight ? ' checked' : '') + ' style="width:auto" /> wordHighlight 词级高亮</label>'
    + fieldRow('ref（封面图）', 'm-ref', s.ref || '')
    + fieldRow('bgRef（氛围背景）', 'm-bg', s.bgRef || '')
    + '<label>params（JSON）</label><textarea id="m-params" rows="3">' + esc(s.params ? JSON.stringify(s.params) : '') + '</textarea>'
    + '<label>音效事件</label><div id="m-sfx">' + sfxRowsFor(s) + '</div><button class="add-btn" id="m-add-sfx">+ 添加音效</button>',
    function () {
      var paramsText = el('m-params').value;
      var paramsParsed = undefined;
      if (paramsText.trim() !== '') {
        try { paramsParsed = JSON.parse(paramsText); } catch (e) { alert('params JSON 解析失败：' + e.message); return false; }
      }
      var ns = film.scenes[i];
      ns.id = el('m-id').value.trim();
      ns.kind = el('m-kind').value;
      ns.startMs = ms(el('m-start').value);
      ns.endMs = ms(el('m-end').value);
      if (el('m-accent').value) ns.accent = el('m-accent').value; else delete ns.accent;
      if (el('m-dim').value === '') delete ns.dimAt; else ns.dimAt = ms(el('m-dim').value);
      if (el('m-head').value) ns.headline = el('m-head').value; else delete ns.headline;
      if (el('m-sub').value) ns.subline = el('m-sub').value; else delete ns.subline;
      if (el('m-notes').value) ns.notes = el('m-notes').value; else delete ns.notes;
      readBulletRows(ns);
      if (el('m-wh').checked) ns.wordHighlight = true; else delete ns.wordHighlight;
      if (el('m-ref').value) ns.ref = el('m-ref').value.trim(); else delete ns.ref;
      if (el('m-bg').value) ns.bgRef = el('m-bg').value.trim(); else delete ns.bgRef;
      if (paramsParsed !== undefined) ns.params = paramsParsed; else delete ns.params;
      readSfxRows(ns);
      return true;
    });
  var addB = el('m-add-bullet');
  addB.onclick = function () {
    var box = el('m-bullets');
    var count = box.querySelectorAll('.bullet-row').length;
    var div = document.createElement('div');
    div.className = 'bullet-row';
    div.innerHTML = '<input class="bt" data-j="' + count + '" value="新要点" /><input class="ap" data-j="' + count + '" placeholder="appearAt(ms)" /><button class="del-btn" data-del="' + count + '">删</button>';
    box.appendChild(div);
  };
  var addS = el('m-add-sfx');
  addS.onclick = function () {
    var box = el('m-sfx');
    var div = document.createElement('div');
    div.className = 'bullet-row';
    div.innerHTML = '<input class="sfx-at" value="' + ms(film.scenes[i].startMs) + '" /><select class="sfx-name"><option>pop</option><option>whoosh</option><option>ding</option><option>switch</option><option>swipe</option><option>tick</option><option>impact</option></select><button class="del-btn">删</button>';
    box.appendChild(div);
  };
  modalBox.addEventListener('click', function (ev) {
    var del = ev.target.getAttribute && ev.target.getAttribute('data-del');
    if (del !== null && del !== undefined && ev.target.classList.contains('del-btn')) {
      var row = ev.target.closest('.bullet-row');
      if (row) row.remove();
    }
  });
}
function openBulletModal(sceneIndex, bulletIndex) {
  var s = film.scenes[sceneIndex];
  var b = typeof s.bullets[bulletIndex] === 'string' ? { text: s.bullets[bulletIndex] } : s.bullets[bulletIndex];
  openModal('编辑要点 · ' + s.id + ' bullet[' + bulletIndex + ']',
    fieldRow('文案（≤24 字，否定/数字单位不丢）', 'm-text', b.text)
    + fieldRow('appearAt（ms，对齐字幕句首）', 'm-ap', b.appearAt === undefined ? '' : b.appearAt),
    function () {
      var t = el('m-text').value;
      if (t === '') return false;
      var item = { text: t };
      if (el('m-ap').value !== '') item.appearAt = ms(el('m-ap').value);
      s.bullets[bulletIndex] = item;
      return true;
    });
}
function openBgModal(sceneIndex) {
  var s = film.scenes[sceneIndex];
  openModal('编辑背景图层 · ' + s.id,
    fieldRow('bgRef（氛围背景，相对集目录，如 ai-assets/bg-data.png；留空=默认暗底）', 'm-bgref', s.bgRef || ''),
    function () {
      if (el('m-bgref').value) s.bgRef = el('m-bgref').value.trim(); else delete s.bgRef;
      return true;
    });
}
function openSfxModal(sceneIndex, sfxIndex) {
  var s = film.scenes[sceneIndex];
  var fx = s.sfx[sfxIndex];
  openModal('编辑音效 · ' + s.id + ' sfx[' + sfxIndex + ']',
    fieldRow('atMs（触发时刻）', 'm-at', fx.atMs === undefined ? '' : fx.atMs)
    + '<label>音效名</label><select id="m-name">' + ['pop', 'whoosh', 'ding', 'switch', 'swipe', 'tick', 'impact'].map(function (n) { return '<option' + (fx.name === n ? ' selected' : '') + '>' + n + '</option>'; }).join('') + '</select>',
    function () {
      fx.atMs = ms(el('m-at').value);
      fx.name = el('m-name').value;
      return true;
    });
}
function openOverlayModal(sceneIndex, cardIndex) {
  var s = film.scenes[sceneIndex];
  var o = s.overlay[cardIndex];
  openModal('编辑浮层卡 · ' + s.id + ' overlay[' + cardIndex + ']',
    '<div class="row"><div><label>side</label><select id="m-o-side"><option' + (o.side === 'left' ? ' selected' : '') + '>left</option><option' + (o.side === 'right' ? ' selected' : '') + '>right</option></select></div>'
    + '<div><label>variant</label><select id="m-o-var"><option' + (o.variant === 'plain' ? ' selected' : '') + '>plain</option><option' + (o.variant === 'steps' ? ' selected' : '') + '>steps</option><option' + (o.variant === 'check' ? ' selected' : '') + '>check</option></select></div></div>'
    + fieldRow('enterAt（ms）', 'm-o-enter', o.enterAt)
    + fieldRow('exitAt（ms，留空=场景尾）', 'm-o-exit', o.exitAt === undefined ? '' : o.exitAt)
    + fieldRow('kicker（小标签，可空）', 'm-o-kicker', o.kicker || '')
    + fieldRow('title（标题，可空）', 'm-o-title', o.title || '')
    + '<label>lines（每行一条）</label><textarea id="m-o-lines" rows="3">' + esc((o.lines || []).join('\\n')) + '</textarea>',
    function () {
      o.side = el('m-o-side').value;
      o.variant = el('m-o-var').value;
      o.enterAt = ms(el('m-o-enter').value);
      if (el('m-o-exit').value === '') delete o.exitAt; else o.exitAt = ms(el('m-o-exit').value);
      if (el('m-o-kicker').value) o.kicker = el('m-o-kicker').value; else delete o.kicker;
      if (el('m-o-title').value) o.title = el('m-o-title').value; else delete o.title;
      var lines = el('m-o-lines').value.split('\\n').map(function (x) { return x.trim(); }).filter(Boolean);
      if (lines.length > 0) o.lines = lines; else delete o.lines;
      if (o.title === undefined && o.lines === undefined) { alert('title 与 lines 至少填一项'); return false; }
      return true;
    });
}
function openHostModal() {
  openModal('编辑人物主画面层',
    fieldRow('host 视频路径（相对集目录，如 host.mp4；留空=无人物层）', 'm-h-video', film.host ? film.host.video : '')
    + '<label>layout</label><select id="m-h-layout"><option' + (!film.host || film.host.layout !== 'corner' ? ' selected' : '') + '>full</option><option' + (film.host && film.host.layout === 'corner' ? ' selected' : '') + '>corner</option></select>',
    function () {
      var v = el('m-h-video').value.trim();
      if (v === '') { delete film.host; return true; }
      film.host = { video: v, layout: el('m-h-layout').value };
      return true;
    });
}
function validate() {
  var out = [];
  for (var i = 0; i < film.scenes.length; i++) {
    var s = film.scenes[i];
    if (ms(s.endMs) <= ms(s.startMs)) out.push(s.id + ': endMs 必须大于 startMs');
    if (i > 0 && ms(s.startMs) < ms(film.scenes[i - 1].endMs)) out.push(s.id + ': 与上一镜时间重叠');
    var bs = s.bullets || [];
    for (var j = 0; j < bs.length; j++) {
      var b = typeof bs[j] === 'string' ? { text: bs[j] } : bs[j];
      if ([...String(b.text)].length > 24) out.push(s.id + ' bullet[' + j + '] 超 24 字');
      if (b.appearAt !== undefined && (b.appearAt < ms(s.startMs) || b.appearAt > ms(s.endMs))) out.push(s.id + ' bullet[' + j + '] appearAt 超出场景范围');
    }
    if (s.params !== undefined) { try { JSON.parse(JSON.stringify(s.params)); } catch (e) { out.push(s.id + ': params JSON 解析失败'); } }
    var sfx = s.sfx || [];
    for (var q = 0; q < sfx.length; q++) {
      if (sfx[q].atMs === undefined || Number.isNaN(Number(sfx[q].atMs))) out.push(s.id + ' 音效[' + q + '] atMs 非法');
    }
  }
  var vp = el('validation');
  if (vp) vp.textContent = out.length > 0 ? '⚠ 待修正：\\n' + out.join('\\n') : '✓ 结构校验通过（导出后仍需过 build 完整 lint）';
  var bar = el('validation-bar');
  if (out.length > 0) {
    bar.style.display = 'block';
    bar.classList.remove('ok');
    bar.textContent = '⚠ 待修正：' + out.join('；');
  } else {
    bar.style.display = 'none';
    bar.classList.add('ok');
  }
  return out.length === 0;
}

// ---------- 编辑面板（表单式；双击图层/时间轴块的模态编辑并存，二者写同一份数据） ----------
function bindField(id, apply) {
  var n = el(id);
  if (!n) return;
  n.addEventListener('change', function () { apply(n.value); renderList(); renderTimeline(); validate(); });
}
function bulletRows(s) {
  var bs = s.bullets || [];
  var html = '';
  for (var j = 0; j < bs.length; j++) {
    var b = typeof bs[j] === 'string' ? { text: bs[j] } : bs[j];
    html += '<div class="bullet-row">'
      + '<input class="bt" data-j="' + j + '" value="' + esc(b.text) + '" />'
      + '<input class="ap" data-j="' + j + '" value="' + (b.appearAt === undefined ? '' : b.appearAt) + '" placeholder="appearAt(ms)" />'
      + '<button class="del-btn" data-j="' + j + '">删</button>'
      + '</div>';
  }
  return html;
}
function sfxRows(s) {
  var list = s.sfx || [];
  var names = ['pop', 'whoosh', 'ding', 'switch', 'swipe', 'tick', 'impact'];
  var html = '';
  for (var j = 0; j < list.length; j++) {
    html += '<div class="bullet-row">'
      + '<input class="sfx-at" data-j="' + j + '" value="' + (list[j].atMs === undefined ? '' : list[j].atMs) + '" placeholder="atMs" />'
      + '<select class="sfx-name" data-j="' + j + '">' + names.map(function (n) { return '<option' + (list[j].name === n ? ' selected' : '') + '>' + n + '</option>'; }).join('') + '</select>'
      + '<button class="del-btn" data-j="' + j + '">删</button>'
      + '</div>';
  }
  return html;
}
function ovSummaryRows(s, sel) {
  var ovs = s.overlay || [];
  if (ovs.length === 0) return '<div style="font-size:10px;color:#475569">无浮层卡（双击时间轴浮层卡轨可添加）</div>';
  var html = '';
  for (var j = 0; j < ovs.length; j++) {
    var o = ovs[j];
    var end = o.exitAt !== undefined ? o.exitAt : s.endMs;
    html += '<div class="bullet-row">'
      + '<input class="ov-t" data-j="' + j + '" value="' + esc(o.title || o.kicker || '卡' + (j + 1)) + '" readonly style="cursor:pointer" />'
      + '<button class="edit-btn" data-j="' + j + '">编辑</button>'
      + '<button class="del-btn" data-del="' + j + '">删</button>'
      + '</div>';
  }
  return html;
}
function bindOvEditor(sel) {
  var box = el('ov-list');
  if (!box) return;
  box.addEventListener('click', function (ev) {
    var j = Number(ev.target.getAttribute('data-j'));
    if (Number.isNaN(j)) return;
    if (ev.target.classList.contains('edit-btn')) { openOverlayModal(sel, j); return; }
    if (ev.target.classList.contains('del-btn')) {
      film.scenes[sel].overlay.splice(j, 1);
      if (film.scenes[sel].overlay.length === 0) delete film.scenes[sel].overlay;
      renderEditor(); renderTimeline(); validate();
    }
  });
}
function renderEditor() {
  var ed = el('editor');
  if (sel < 0 || sel >= film.scenes.length) { ed.innerHTML = '<div style="color:#475569;font-size:12px">← 从左侧选择一个场景开始编辑（双击时间轴图层块也可就地编辑）</div>'; return; }
  var s = film.scenes[sel];
  ed.innerHTML =
    '<label>人物层 host 视频（相对集目录，留空=无人物层）</label><input id="f-host" value="' + esc(film.host ? film.host.video : '') + '" />'
    + '<label>人物层 layout</label><select id="f-host-layout"><option' + (!film.host || film.host.layout !== 'corner' ? ' selected' : '') + '>full</option><option' + (film.host && film.host.layout === 'corner' ? ' selected' : '') + '>corner</option></select>'
    + '<label>场景 id</label><input id="f-id" value="' + esc(s.id) + '" />'
    + '<label>kind</label><select id="f-kind">' + KINDS.map(function (k) { return '<option' + (k === s.kind ? ' selected' : '') + '>' + k + '</option>'; }).join('') + '</select>'
    + '<div class="row"><div><label>startMs</label><input id="f-start" value="' + ms(s.startMs) + '" /></div><div><label>endMs</label><input id="f-end" value="' + ms(s.endMs) + '" /></div></div>'
    + '<div class="row"><div><label>accent</label><select id="f-accent"><option value=""></option><option' + (s.accent === 'blue' ? ' selected' : '') + ' value="blue">blue</option><option' + (s.accent === 'alert' ? ' selected' : '') + ' value="alert">alert</option><option' + (s.accent === 'orange' ? ' selected' : '') + ' value="orange">orange</option></select></div>'
    + '<div><label>dimAt</label><input id="f-dim" value="' + (s.dimAt === undefined ? '' : s.dimAt) + '" /></div></div>'
    + '<label>headline（≤30 字）</label><input id="f-head" value="' + esc(s.headline || '') + '" />'
    + '<label>subline</label><input id="f-sub" value="' + esc(s.subline || '') + '" />'
    + '<label>notes（口播原文，不上画面）</label><textarea id="f-notes" rows="2">' + esc(s.notes || '') + '</textarea>'
    + '<label>bullets（≤24 字/条，appearAt 对齐字幕句首）</label><div id="bullets">' + bulletRows(s) + '</div><button class="add-btn" id="add-bullet">+ 添加 bullet</button>'
    + '<label style="margin-top:10px"><input type="checkbox" id="f-wh"' + (s.wordHighlight ? ' checked' : '') + ' style="width:auto" /> wordHighlight 词级高亮（bullet-reveal）</label>'
    + '<label>ref（封面图，相对集目录）</label><input id="f-ref" value="' + esc(s.ref || '') + '" />'
    + '<label>bgRef（氛围背景，相对集目录）</label><input id="f-bg" value="' + esc(s.bgRef || '') + '" />'
    + '<label>params（JSON，如 versus-card 的 aKicker/bTitle/winner）</label><textarea id="f-params" rows="3">' + esc(s.params ? JSON.stringify(s.params) : '') + '</textarea>'
    + '<div class="row"><div><label>hostFx posX（人物位置）</label><select id="f-hx"><option value="center"' + (!s.hostFx || s.hostFx.posX === 'center' ? ' selected' : '') + '>center</option><option value="left"' + (s.hostFx && s.hostFx.posX === 'left' ? ' selected' : '') + '>left</option><option value="right"' + (s.hostFx && s.hostFx.posX === 'right' ? ' selected' : '') + '>right</option></select></div>'
    + '<div><label>hostFx scale（≥1）</label><input id="f-hs" value="' + (s.hostFx && s.hostFx.scale ? s.hostFx.scale : 1.12) + '" /></div></div>'
    + '<label>浮层卡（' + (s.overlay ? s.overlay.length : 0) + ' 张；双击时间轴「浮层卡」轨的块可逐卡编辑）</label><div id="ov-list">' + ovSummaryRows(s, sel) + '</div><button class="add-btn" id="add-ov">+ 添加浮层卡</button>'
    + '<label>音效事件（数据层就绪，compose 混音尚未实现；写入 scene.sfx）</label><div id="sfx-rows">' + sfxRows(s) + '</div><button class="add-btn" id="add-sfx">+ 添加音效事件</button>'
    + '<div id="validation"></div>'
    + '<div id="export-note">导出后的三步：<br>1. video_pipeline_film action=build（校验并写入）<br>2. video_pipeline_render step=preview（重新预览）<br>3. 满意后 video_pipeline_status confirm=[render/preview.mp4] 标记确认，再 step=render 正式渲染。</div>';
  bindField('f-id', function (v) { film.scenes[sel].id = v.trim(); });
  bindField('f-kind', function (v) { film.scenes[sel].kind = v; });
  bindField('f-start', function (v) { film.scenes[sel].startMs = ms(v); });
  bindField('f-end', function (v) { film.scenes[sel].endMs = ms(v); });
  bindField('f-accent', function (v) { if (v) film.scenes[sel].accent = v; else delete film.scenes[sel].accent; });
  bindField('f-dim', function (v) { if (v === '') delete film.scenes[sel].dimAt; else film.scenes[sel].dimAt = ms(v); });
  bindField('f-head', function (v) { if (v) film.scenes[sel].headline = v; else delete film.scenes[sel].headline; });
  bindField('f-sub', function (v) { if (v) film.scenes[sel].subline = v; else delete film.scenes[sel].subline; });
  bindField('f-notes', function (v) { if (v) film.scenes[sel].notes = v; else delete film.scenes[sel].notes; });
  bindField('f-ref', function (v) { if (v) film.scenes[sel].ref = v.trim(); else delete film.scenes[sel].ref; });
  bindField('f-bg', function (v) { if (v) film.scenes[sel].bgRef = v.trim(); else delete film.scenes[sel].bgRef; });
  bindField('f-wh', function (v) { if (el('f-wh').checked) film.scenes[sel].wordHighlight = true; else delete film.scenes[sel].wordHighlight; });
  bindField('f-params', function (v) {
    if (v.trim() === '') { delete film.scenes[sel].params; return; }
    try { film.scenes[sel].params = JSON.parse(v); } catch (e) { /* 导出前校验再报 */ }
  });
  bindField('f-host', function (v) {
    var vv = v.trim();
    if (vv === '') { delete film.host; return; }
    if (!film.host) film.host = { video: vv, layout: 'full' };
    else film.host.video = vv;
  });
  bindField('f-host-layout', function (v) {
    if (!film.host) film.host = { video: '', layout: v };
    else film.host.layout = v;
  });
  bindField('f-hx', function (v) {
    var fx = film.scenes[sel].hostFx || (film.scenes[sel].hostFx = {});
    fx.posX = v;
    if (fx.posX === 'center' && !fx.scale) { /* center 也可带 scale，保留 */ }
  });
  bindField('f-hs', function (v) {
    var fx = film.scenes[sel].hostFx || (film.scenes[sel].hostFx = {});
    var sc = Number(v);
    if (Number.isFinite(sc) && sc >= 1) fx.scale = sc;
  });
  var bulletsBox = el('bullets');
  bulletsBox.addEventListener('change', function (ev) {
    var j = Number(ev.target.getAttribute('data-j'));
    if (Number.isNaN(j)) return;
    var s2 = film.scenes[sel];
    var bs = s2.bullets || (s2.bullets = []);
    while (bs.length <= j) bs.push({ text: '' });
    if (typeof bs[j] === 'string') bs[j] = { text: bs[j] };
    if (ev.target.classList.contains('bt')) bs[j].text = ev.target.value;
    if (ev.target.classList.contains('ap')) { if (ev.target.value === '') delete bs[j].appearAt; else bs[j].appearAt = ms(ev.target.value); }
    renderList(); renderTimeline(); validate();
  });
  bulletsBox.addEventListener('click', function (ev) {
    if (!ev.target.classList.contains('del-btn')) return;
    film.scenes[sel].bullets.splice(Number(ev.target.getAttribute('data-j')), 1);
    renderEditor(); renderList(); renderTimeline(); validate();
  });
  el('add-bullet').onclick = function () {
    var s3 = film.scenes[sel];
    var bs3 = s3.bullets || (s3.bullets = []);
    var last = bs3.length > 0 ? (bs3[bs3.length - 1].appearAt || s3.startMs) : s3.startMs;
    bs3.push({ text: '新要点', appearAt: Math.round(last + 2000) });
    renderEditor(); renderList(); renderTimeline(); validate();
  };
  var sfxBox = el('sfx-rows');
  sfxBox.addEventListener('change', function (ev) {
    var j = Number(ev.target.getAttribute('data-j'));
    if (Number.isNaN(j)) return;
    var s4 = film.scenes[sel];
    var list = s4.sfx || (s4.sfx = []);
    while (list.length <= j) list.push({ atMs: s4.startMs, name: 'pop' });
    if (ev.target.classList.contains('sfx-at')) list[j].atMs = ms(ev.target.value);
    if (ev.target.classList.contains('sfx-name')) list[j].name = ev.target.value;
    renderTimeline(); validate();
  });
  sfxBox.addEventListener('click', function (ev) {
    if (!ev.target.classList.contains('del-btn')) return;
    var s5 = film.scenes[sel];
    if (s5.sfx) {
      s5.sfx.splice(Number(ev.target.getAttribute('data-j')), 1);
      if (s5.sfx.length === 0) delete s5.sfx;
    }
    renderEditor(); renderTimeline(); validate();
  });
  el('add-sfx').onclick = function () {
    var s6 = film.scenes[sel];
    var l6 = s6.sfx || (s6.sfx = []);
    l6.push({ atMs: Math.round(s6.startMs + 300), name: 'pop' });
    renderEditor(); renderTimeline(); validate();
  };
  el('add-ov').onclick = function () {
    var s7 = film.scenes[sel];
    var l7 = s7.overlay || (s7.overlay = []);
    l7.push({ side: 'left', enterAt: Math.round(s7.startMs + 500), exitAt: Math.round(s7.startMs + 3500), title: '新浮层卡', variant: 'plain', lines: ['内容'] });
    renderEditor(); renderTimeline(); validate();
  };
  bindOvEditor(sel);
  validate();
}

// ---------- 保存并重出预览（本地回调服务模式） ----------
function collectPayload() {
  return { version: film.version, episode: film.episode, title: film.title, theme: film.theme, canvas: film.canvas, audio: film.audio, avatar: film.avatar, chapters: film.chapters, scenes: film.scenes };
}
if (DATA.server && DATA.server.enabled) {
  el('save-rebuild').onclick = async function () {
    if (!validate()) { if (!confirm('存在结构问题，仍要保存吗？（服务端 build 会做完整校验并拒绝非法数据）')) return; }
    var btn = el('save-rebuild');
    btn.disabled = true;
    btn.textContent = '⏳ 保存中…';
    var warn = el('stale-warn');
    warn.style.display = 'block';
    warn.style.background = '#0c2d48';
    warn.style.color = '#7dd3fc';
    try {
      var resp = await fetch(DATA.server.base + 'save', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(collectPayload()) });
      var result = await resp.json();
      if (!result.ok) {
        warn.innerHTML = '✗ 保存被拒绝：' + esc((result.errors || []).join('；'));
        btn.disabled = false;
        btn.textContent = '💾 保存修改并重出预览';
        return;
      }
    } catch (e) {
      warn.innerHTML = '✗ 无法连接本地工作台服务：' + esc(e.message);
      btn.disabled = false;
      btn.textContent = '💾 保存修改并重出预览';
      return;
    }
    // 轮询任务链进度
    var poll = setInterval(async function () {
      try {
        var pj = await (await fetch(DATA.server.base + 'progress')).json();
        warn.innerHTML = '⏳ ' + esc(pj.message || pj.stage);
        if (pj.stage === 'done') {
          clearInterval(poll);
          warn.style.background = '#052e16';
          warn.style.color = '#86efac';
          warn.innerHTML = '✓ ' + esc(pj.message) + '——3 秒后自动刷新工作台…';
          setTimeout(function () { location.reload(); }, 3000);
        } else if (pj.stage === 'error') {
          clearInterval(poll);
          warn.style.background = '#451a03';
          warn.style.color = '#fbbf24';
          warn.innerHTML = '✗ ' + esc(pj.message);
          btn.disabled = false;
          btn.textContent = '💾 保存修改并重出预览';
        }
      } catch (e) { /* 网络抖动继续轮询 */ }
    }, 3000);
  };
}

// ---------- 预览确认（门禁：正式渲染前必须 preview_verified） ----------
if (DATA.server && DATA.server.enabled) {
  var setBadge = function (confirmed) {
    var b = el('confirm-badge');
    if (confirmed) {
      b.textContent = '✓ 已确认 · 可正式渲染';
      b.style.background = '#052e16';
      b.style.color = '#86efac';
    } else {
      b.textContent = '待确认 · 确认后才能正式渲染';
      b.style.background = '#78350f';
      b.style.color = '#fbbf24';
    }
  };
  var refreshConfirm = async function () {
    try {
      var st = await (await fetch(DATA.server.base + 'preview-state')).json();
      setBadge(st.confirmed);
      return st.confirmed;
    } catch (e) { return null; }
  };
  el('confirm-preview').onclick = async function () {
    var btn = el('confirm-preview');
    try {
      var r = await fetch(DATA.server.base + 'confirm-preview', { method: 'POST' });
      var j = await r.json();
      if (j.ok) {
        setBadge(true);
        btn.textContent = '✓ 已确认';
        btn.style.background = '#166534';
        setTimeout(function () { btn.textContent = '✅ 确认预览'; btn.style.background = '#15803d'; }, 2500);
      }
    } catch (e) { /* 服务失联 */ }
  };
  refreshConfirm();
}

// ---------- 导出 ----------
el('export').onclick = async function () {
  if (!validate()) { if (!confirm('存在结构问题，仍要导出吗？（build 会做完整校验）')) return; }
  var payload = JSON.stringify(collectPayload(), null, 2) + '\\n';
  var saved = false;
  if (window.showSaveFilePicker) {
    try {
      var handle = await window.showSaveFilePicker({ suggestedName: 'film.json', types: [{ description: 'film.json', accept: { 'application/json': ['.json'] } }] });
      var w = await handle.createWritable();
      await w.write(payload);
      await w.close();
      saved = true;
      el('export').textContent = '✓ 已保存';
      setTimeout(function () { el('export').textContent = '导出 film.json'; }, 2500);
    } catch (e) { /* 用户取消则回退下载 */ }
  }
  if (!saved) {
    var blob = new Blob([payload], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'film.json';
    a.click();
  }
  var warn = el('stale-warn');
  warn.style.display = 'block';
  warn.style.background = saved ? '#052e16' : '#451a03';
  warn.style.color = saved ? '#86efac' : '#fbbf24';
  warn.innerHTML = (saved ? '✓ film.json 已保存（' + esc(handle.name) + '）' : '✓ film.json 已下载（' + esc(a.download) + '）——请把它移动/覆盖到集目录 ' + esc(film.episode ? '' : '') + '下')
    + '，然后运行 video_pipeline_film action=build → video_pipeline_render step=preview → 重新生成工作台查看效果；确认后 status confirm=[render/preview.mp4] → step=render。';
};

// ---------- 场景跳转 ----------
function select(i) {
  sel = i;
  renderList();
  renderEditor();
  var s = film.scenes[i];
  if (s) mediaSeek(ms(s.startMs) / 1000 + 0.05);
}
renderList();
renderTimeline();
select(0);
</script>
</body>
</html>`
}

/** 生成工作台页面并写入 render/workbench.html。 */
export async function generateWorkbench(dir, { bgmPath = '' } = {}) {
  const inputs = await readWorkbenchInputs(dir, { bgmPath })
  const renderDir = path.join(dir, 'render')
  await ensureDir(renderDir)
  const html = buildWorkbenchHtml(inputs)
  const file = path.join(renderDir, 'workbench.html')
  await fs.writeFile(file, html, 'utf8')
  return {
    file: 'render/workbench.html',
    scenes: inputs.film.scenes?.length ?? 0,
    sentences: inputs.sentences.length,
    hasPreview: inputs.hasPreview,
    hasVoice: inputs.hasVoice,
    hasBgm: inputs.hasBgm,
  }
}
