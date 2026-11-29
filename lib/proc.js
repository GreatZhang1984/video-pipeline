/**
 * Cross-platform child-process helpers. Commands run as direct process spawns
 * (no shell) so arguments never need re-quoting and Unicode paths survive;
 * runLine keeps a shell for configured command templates. Cancellation and
 * timeouts kill the tree.
 */
import { spawn } from 'node:child_process'

const WINDOWS = process.platform === 'win32'
const OUTPUT_CAP = 256 * 1024

/** Quote one argument for cmd.exe (MSVC rules inside double quotes). */
export function quoteWindows(arg) {
  const text = String(arg)
  return '"' + text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"'
}

/** Quote one argument for POSIX sh. */
export function quoteSh(arg) {
  return "'" + String(arg).replace(/'/g, "'\\''") + "'"
}

/** Split a configured command prefix such as "npx --yes hyperframes". */
export function splitCommand(line) {
  const parts = String(line).trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) throw new Error('empty command')
  return { command: parts[0], args: parts.slice(1) }
}

export class ProcessError extends Error {
  constructor(message, result) {
    super(message)
    this.name = 'ProcessError'
    this.result = result
  }
}

function appendCapped(buffer, chunk) {
  const next = buffer + chunk
  return next.length > OUTPUT_CAP ? next.slice(next.length - OUTPUT_CAP) : next
}

/**
 * Run one command to completion.
 * @param {string} command - executable or shell-visible name.
 * @param {string[]} args - arguments; quoted here, never pre-quoted.
 * @param {object} [options]
 * @param {string} [options.cwd] - working directory.
 * @param {number} [options.timeoutMs] - kill the tree after this long.
 * @param {AbortSignal} [options.signal] - cooperative cancellation.
 * @param {Record<string, string>} [options.env] - extra environment.
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string, timedOut: boolean, durationMs: number }>}
 */
export function run(command, args, options = {}) {
  const { cwd, timeoutMs, signal, env, input } = options
  const argv = args.map(String)
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      return
    }
    // 优先直接 spawn 可执行文件（不经 cmd /S）——cmd /d /s /c 会剥掉整行首尾引号，
    // 把 "exe" "arg1" "arg2" 拼成一个畸形命令名（Windows 全线子进程调用失败）。
    // EINVAL/ENOENT 时回退 shell：Windows 上 npx/npm 是 .cmd 垫片，无 shell 直接
    // spawn 会被 Node 拒绝（EINVAL）或找不到（ENOENT）。回退用整行单层引号 + /d /c
    //（不带 /S）：恰好两个引号时 cmd 保留原样解析（新版 cmd 对 4+ 引号不剥壳，
    // per-token 引号会整体失败）；.cmd 垫片的参数（npx/npm）实际都是简单词。
    const childEnv = { ...process.env, ...env }
    const shellLine = `"${[command, ...argv].join(' ')}"`
    let settled = false
    let killTimer = null
    let child = null
    let usingFallback = false
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let timedOut = false

    const spawnDirect = () => WINDOWS
      ? spawn(command, argv, { cwd, env: childEnv, windowsHide: true })
      : spawn(command, argv, { cwd, env: childEnv, windowsHide: true, detached: true })
    const spawnShell = () => WINDOWS
      ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', shellLine], {
          cwd, env: childEnv, windowsHide: true, windowsVerbatimArguments: true,
        })
      : spawn('/bin/sh', ['-c', shellLine.slice(1, -1)], { cwd, env: childEnv, detached: true })

    const finish = (code) => {
      if (settled) return
      settled = true
      if (killTimer !== null) clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout, stderr, timedOut, durationMs: Date.now() - started })
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      if (killTimer !== null) clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    }
    const killTree = () => {
      if (WINDOWS) {
        // Kill the whole tree below the cmd.exe wrapper; ignore taskkill errors.
        const killer = spawn('taskkill', ['/pid', String(child?.pid ?? 0), '/t', '/f'], { windowsHide: true })
        killer.on('error', () => {})
      } else {
        try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch {} }
        setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 3000).unref()
      }
    }
    const onAbort = () => {
      killTree()
      fail(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }
    const attach = (target) => {
      // stdin 输入（如 doubao -p -）：写完即关；EPIPE（子进程提前退出）静默容忍
      if (input !== undefined && target.stdin) {
        target.stdin.on('error', () => {})
        target.stdin.write(String(input))
        target.stdin.end()
      }
      target.stdout.on('data', (chunk) => { stdout = appendCapped(stdout, chunk.toString('utf8')) })
      target.stderr.on('data', (chunk) => { stderr = appendCapped(stderr, chunk.toString('utf8')) })
      target.on('error', (error) => {
        const recoverable = WINDOWS && !usingFallback && (error.code === 'EINVAL' || error.code === 'ENOENT')
        if (!recoverable) return fail(error)
        // .cmd/.bat 垫片（npx/npm 等）：回退经 shell 执行。
        // 注意 spawn 失败时 Node 会先发 error 再发 close(-4058)，下方 close
        // 处理按 target === child 忽略被替换的直接 spawn，避免竞态提前 settle。
        usingFallback = true
        child = spawnShell()
        attach(child)
      })
      target.on('close', (code) => {
        if (child !== target) return // 已回退到 shell，忽略被替换 spawn 的收尾事件
        finish(code)
      })
    }
    child = spawnDirect()
    attach(child)
    if (timeoutMs !== undefined && timeoutMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true
        killTree()
      }, timeoutMs)
      if (typeof killTimer.unref === 'function') killTimer.unref()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Run one pre-built command line (already quoted by the caller), used for
 * configured command templates such as the avatar inference command.
 */
export function runLine(line, options = {}) {
  const { cwd, timeoutMs, signal, env } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      return
    }
    const child = WINDOWS
      // 单层引号包裹 + /d /c（无 /S）：恰好两个引号时 cmd 保留原样解析执行；
      // /S 会把多引号行拼成畸形命令名（实测新版 cmd 对 4+ 引号不再剥壳）
      ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', `"${line}"`], {
          cwd, env: { ...process.env, ...env }, windowsHide: true, windowsVerbatimArguments: true,
        })
      : spawn('/bin/sh', ['-c', line], {
          cwd, env: { ...process.env, ...env }, detached: true,
        })
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let killTimer = null
    const finish = (code) => {
      if (settled) return
      settled = true
      if (killTimer !== null) clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout, stderr, timedOut, durationMs: Date.now() - started })
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      if (killTimer !== null) clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    }
    const killTree = () => {
      if (WINDOWS) {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true })
        killer.on('error', () => {})
      } else {
        try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch {} }
        setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 3000).unref()
      }
    }
    const onAbort = () => {
      killTree()
      fail(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }
    if (timeoutMs !== undefined && timeoutMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true
        killTree()
      }, timeoutMs)
      if (typeof killTimer.unref === 'function') killTimer.unref()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk) => { stdout = appendCapped(stdout, chunk.toString('utf8')) })
    child.stderr.on('data', (chunk) => { stderr = appendCapped(stderr, chunk.toString('utf8')) })
    child.on('error', fail)
    child.on('close', (code) => finish(code))
  })
}

/**
 * Run and require exit code 0; on failure throw with a readable tail of output.
 * @param {string} label - human-readable step name for the error.
 */
export async function runChecked(label, command, args, options = {}) {
  const result = await run(command, args, options)
  if (result.timedOut) {
    throw new ProcessError(`${label} timed out after ${options.timeoutMs} ms`, result)
  }
  if (result.code !== 0) {
    const tail = (result.stderr.trim() || result.stdout.trim()).split('\n').slice(-12).join('\n')
    throw new ProcessError(`${label} failed with exit code ${result.code}${tail ? `:\n${tail}` : ''}`, result)
  }
  return result
}

/** Resolve an executable name to a path, or null when absent. */
export async function which(name) {
  try {
    const result = WINDOWS
      ? await run('where', [name], { timeoutMs: 15000 })
      : await run('/bin/sh', ['-c', `command -v ${quoteSh(name)}`], { timeoutMs: 15000 })
    if (result.code !== 0) return null
    const first = result.stdout.split('\n').map((line) => line.trim()).find(Boolean)
    return first ?? null
  } catch {
    return null
  }
}
