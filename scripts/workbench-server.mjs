#!/usr/bin/env node
/**
 * 预览工作台本地回调服务（v2.17）。
 * 用法: node workbench-server.mjs <集目录> <token> <configJson>
 *   configJson: { hyperframesCommand, bgmPath, whisperLanguage? }
 *
 * 路由（全部挂在前缀 /wb-<token>/ 下，仅绑定 127.0.0.1）：
 *   GET  /ping                  就绪探测
 *   GET  /                      workbench.html（内存缓存，重建后更新）
 *   GET  /preview.mp4           render/preview.mp4（支持 Range）
 *   GET  /voice.wav | /bgm      音轨文件
 *   POST /save                  body=film JSON → 校验 → 覆盖 film.json →
 *                               异步执行 build+generate+preview 链 → 重出工作台
 *   GET  /progress              任务链阶段 { stage, message }
 *
 * 实际端口写入 <集目录>/render/.workbench-server.json（{ pid, port, token }）。
 */
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeFilm, lintFilm, parseSrt, writeFilm } from '../lib/film.js'
import { filmHash } from '../lib/compose-template.js'
import { generateComposition } from '../lib/compose-template.js'
import { writeAssetManifest, recordArtifact, confirmArtifacts, artifactStages } from '../lib/integrity.js'
import { exists, ensureDir } from '../lib/episodes.js'
import { buildWorkbenchHtml, readWorkbenchInputs } from '../lib/workbench.js'
import { run, splitCommand } from '../lib/proc.js'

const [, , dirArg, tokenArg, configArg] = process.argv
const dir = path.resolve(dirArg)
const token = String(tokenArg ?? '')
const config = JSON.parse(configArg ?? '{}')
const PREFIX = `/wb-${token}`
const renderDir = path.join(dir, 'render')
const stateFile = path.join(renderDir, '.workbench-server.json')

const job = { stage: 'idle', message: '空闲' }
let htmlCache = null
const log = (...a) => console.log('[wb-server]', ...a)

async function rebuildHtml() {
  const inputs = await readWorkbenchInputs(dir, { bgmPath: config.bgmPath ?? '', serveBase: PREFIX + '/' })
  const html = buildWorkbenchHtml(inputs)
  htmlCache = html
  return html
}

async function sendFile(res, file, type, headRange) {
  let stat
  try {
    stat = await fs.stat(file)
  } catch {
    res.writeHead(404).end('not found')
    return
  }
  // 文件均为 MB 量级（预览/音轨），整读后切片返回；Range 分支必须显式 end，
  // 否则 video 元素等待未知长度响应 → 永久缓冲无法播放
  const buf = await fs.readFile(file)
  const range = headRange && /^bytes=(\d*)-(\d*)$/.exec(headRange)
  if (range) {
    let start = range[1] !== '' ? Number(range[1]) : 0
    let end = range[2] !== '' ? Number(range[2]) : buf.length - 1
    if (!Number.isFinite(start) || start < 0) start = 0
    if (!Number.isFinite(end) || end >= buf.length) end = buf.length - 1
    if (start > end) {
      res.writeHead(416, { 'content-range': `bytes */${buf.length}` }).end()
      return
    }
    res.writeHead(206, {
      'content-type': type,
      'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${buf.length}`,
      'accept-ranges': 'bytes',
    })
    res.end(buf.subarray(start, end + 1))
    return
  }
  res.writeHead(200, { 'content-type': type, 'content-length': buf.length, 'accept-ranges': 'bytes' })
  res.end(buf)
}

/** 保存 + 异步 build/preview 任务链（不阻塞 HTTP 响应）。 */
async function applySave(payload) {
  job.stage = 'validating'
  job.message = '校验分镜数据…'
  const film = normalizeFilm(payload)
  const names = { episode: film.episode, title: film.title }
  const lint = await lintFilm(film, dir)
  if (!lint.ok) {
    job.stage = 'error'
    job.message = '校验未通过，未写入：' + lint.errors.slice(0, 4).join('；')
    return { ok: false, errors: lint.errors }
  }
  job.stage = 'saving'
  job.message = '写入 film.json…'
  const { backedUp } = await writeFilm(dir, film)
  await recordArtifact(dir, 'film.json', path.join(dir, 'film.json'), 'generated')
  await writeAssetManifest(dir, film, { probeDurationMs: async () => null })

  job.stage = 'generating'
  job.message = '重新生成渲染工程…'
  const warnings = []
  await generateComposition({ film, dir, renderDir, warnings })
  const fresh = await fs.readFile(path.join(renderDir, 'index.html'), 'utf8').catch(() => '')
  await fs.writeFile(path.join(renderDir, '.render-state.json'), JSON.stringify({
    filmHash: filmHash(film),
    indexHash: (await import('node:crypto')).createHash('sha256').update(fresh, 'utf8').digest('hex').slice(0, 12),
    updatedAt: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8').catch(() => {})
  await recordArtifact(dir, 'render/index.html', path.join(renderDir, 'index.html'), 'generated')

  job.stage = 'previewing'
  job.message = '渲染 draft 预览（约 1–3 分钟）…'
  const hf = splitCommand(config.hyperframesCommand ?? 'npx --yes hyperframes')
  const previewPath = path.join(renderDir, 'preview.mp4')
  const hfResult = await run(hf.command, [...hf.args, 'render', '--quality', 'draft', '--output', 'preview.mp4'], {
    cwd: renderDir, timeoutMs: 2_400_000,
  })
  if (hfResult.code !== 0 || !(await exists(previewPath))) {
    job.stage = 'error'
    job.message = '预览渲染失败（退出码 ' + hfResult.code + '）：' + (hfResult.stderr || hfResult.stdout || '').split('\n').slice(-2).join('；').slice(0, 300)
    return { ok: false, errors: [job.message], backedUp }
  }
  const ffmpeg = 'ffmpeg'
  const first = film.scenes?.[0]
  const posterT = first ? ((first.startMs + first.endMs) / 2000).toFixed(3) : '0.200'
  await run(ffmpeg, ['-y', '-ss', posterT, '-i', 'preview.mp4', '-frames:v', '1', '-q:v', '3', 'poster.png'], { cwd: renderDir, timeoutMs: 120_000 }).catch(() => {})
  await recordArtifact(dir, 'render/preview.mp4', previewPath, 'generated')

  job.stage = 'rebuilding'
  job.message = '重建工作台…'
  await rebuildHtml()
  job.stage = 'done'
  job.message = '完成——预览已更新' + (backedUp ? '（旧 film.json 已备份 .bak）' : '')
  log('save chain done; warnings:', warnings.length)
  return { ok: true, warnings }
}

async function main() {
  await ensureDir(renderDir)
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (!url.pathname.startsWith(PREFIX)) {
        res.writeHead(404).end()
        return
      }
      const route = url.pathname.slice(PREFIX.length) || '/'
      if (route === '/ping') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, stage: job.stage }))
        return
      }
      if (route === '/preview-state') {
        const stages = await artifactStages(dir)
        const stage = stages['render/preview.mp4']?.stage ?? 'generated'
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, stage, confirmed: stage === 'preview_verified' }))
        return
      }
      if (route === '/confirm-preview' && req.method === 'POST') {
        const notes = await confirmArtifacts(dir, [{ key: 'render/preview.mp4', file: 'render/preview.mp4', stage: 'preview_verified' }])
        log('preview confirmed by user')
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, stage: 'preview_verified', notes }))
        return
      }
      if (route === '/rebuild') {
        await rebuildHtml()
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
        return
      }
      if (route === '/progress') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(job))
        return
      }
      if (route === '/' || route === '/workbench.html') {
        if (htmlCache === null) await rebuildHtml()
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(htmlCache)
        return
      }
      if (route === '/preview.mp4') {
        await sendFile(res, path.join(renderDir, 'preview.mp4'), 'video/mp4', req.headers.range)
        return
      }
      if (route === '/voice.wav') {
        await sendFile(res, path.join(dir, 'voice.wav'), 'audio/wav', req.headers.range)
        return
      }
      if (route === '/bgm' && config.bgmPath) {
        await sendFile(res, config.bgmPath, 'audio/mpeg', req.headers.range)
        return
      }
      if (route === '/save' && req.method === 'POST') {
        if (job.stage === 'previewing' || job.stage === 'generating' || job.stage === 'saving') {
          res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, errors: ['上一个保存任务仍在进行：' + job.message] }))
          return
        }
        let chunks = []
        let size = 0
        req.on('data', (c) => { size += c.length; if (size <= 4 * 1024 * 1024) chunks.push(c) })
        req.on('end', async () => {
          let payload
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (!Array.isArray(payload.scenes)) throw new Error('payload.scenes 必须是数组')
          } catch (e) {
            job.stage = 'error'
            job.message = '保存失败：' + e.message
            res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, errors: [e.message] }))
            return
          }
          res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, accepted: true }))
          try {
            await applySave(payload)
          } catch (e) {
            job.stage = 'error'
            job.message = '保存链失败：' + (e?.message ?? String(e))
            log('save chain error:', e)
          }
        })
        return
      }
      res.writeHead(404).end()
    } catch (e) {
      log('request error:', e?.message ?? e)
      try { res.writeHead(500).end('internal error') } catch { /* already sent */ }
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await fs.writeFile(stateFile, JSON.stringify({ pid: process.pid, port, token, startedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8')
  log('listening on http://127.0.0.1:' + port + PREFIX + '/  (dir=' + dir + ')')
}

main().catch((e) => {
  console.error('[wb-server] fatal:', e)
  process.exit(1)
})
