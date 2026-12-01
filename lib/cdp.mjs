// 零依赖 CDP 客户端：启动/接管 Chromium 系浏览器（Edge/Chrome），发命令、取页面、截图。
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

export const UA_CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36'
export const UA_EDGE = UA_CHROME.replace('Chrome/157.0.0.0 Safari/537.36', 'Chrome/157.0.0.0 Safari/537.36 Edg/157.0.0.0')

const BROWSER_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/usr/bin/microsoft-edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
]

export function findBrowser(explicit) {
  const list = [explicit, process.env.PROC_BROWSER, ...BROWSER_CANDIDATES].filter(Boolean)
  for (const p of list) {
    try { if (existsSync(p)) return p } catch { /* ignore */ }
  }
  return null
}

export async function probe(port, timeout = 1200) {
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/json/version', { signal: AbortSignal.timeout(timeout) })
    if (!res.ok) return null
    return await res.json()
  } catch { return null }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function launch({ port = 9600, profileDir, visible = false, exe, width = 1500, height = 1000 } = {}) {
  const existing = await probe(port)
  if (existing) return { port, reused: true, exe: null, version: existing }
  const bin = findBrowser(exe)
  if (!bin) throw new Error('找不到 Edge/Chrome，可设置环境变量 PROC_BROWSER 指向浏览器可执行文件')
  if (profileDir) mkdirSync(profileDir, { recursive: true })
  const args = [
    '--remote-debugging-port=' + port,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--window-size=' + width + ',' + height
  ]
  if (profileDir) args.push('--user-data-dir=' + profileDir)
  if (!visible) args.push('--headless=new', '--disable-gpu')
  args.push('about:blank')
  const child = spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: !visible })
  child.unref()
  const deadline = Date.now() + 45000
  while (Date.now() < deadline) {
    const v = await probe(port)
    if (v) return { port, reused: false, exe: bin, version: v, pid: child.pid }
    await sleep(400)
  }
  throw new Error('浏览器调试端口 ' + port + ' 未就绪（45 秒超时）')
}

// 浏览器起来了但一个标签页都没有（Edge 常见）：用 /json/new 开一个 about:blank
async function openNewPage(port) {
  const url = 'http://127.0.0.1:' + port + '/json/new?about:blank'
  try {
    const res = await fetch(url, { method: 'PUT', signal: AbortSignal.timeout(4000) })
    if (res.ok) return true
  } catch { /* try GET below */ }
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) })
    if (res.ok) return true
  } catch { /* ignore */ }
  return false
}

export async function connect(port, { preferUrl = null, timeout = 20000 } = {}) {
  const deadline = Date.now() + timeout
  let list = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(2000) })
      list = await res.json()
      break
    } catch { await sleep(300) }
  }
  if (!Array.isArray(list) || !list.length) {
    if (await openNewPage(port)) {
      try {
        const res = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(2000) })
        list = await res.json()
      } catch { /* ignore */ }
    }
  }
  if (!Array.isArray(list) || !list.length) throw new Error('CDP 端口 ' + port + ' 无可用页面（浏览器没开窗口）')
  let page = null
  if (preferUrl) page = list.find((t) => t.type === 'page' && String(t.url).includes(preferUrl))
  if (!page) page = list.find((t) => t.type === 'page' && /^https?:/.test(String(t.url)))
  if (!page) page = list.find((t) => t.type === 'page')
  if (!page) throw new Error('CDP 端口 ' + port + ' 没有 page 目标')

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  let seq = 0
  const pend = new Map()
  const listeners = []
  ws.onmessage = (ev) => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }
    if (msg.id && pend.has(msg.id)) {
      const p = pend.get(msg.id)
      pend.delete(msg.id)
      msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result)
      return
    }
    if (msg.method) for (const fn of listeners) { try { fn(msg) } catch { /* ignore */ } }
  }
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = (e) => rej(new Error('WebSocket 连接失败')) })

  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq
    pend.set(id, { res, rej })
    ws.send(JSON.stringify({ id, method, params }))
  })

  const evaluate = async (expression, { awaitPromise = true } = {}) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails.exception && (r.exceptionDetails.exception.description || r.exceptionDetails.exception.value)
      throw new Error('页面脚本异常: ' + String(d || r.exceptionDetails.text).slice(0, 400))
    }
    return r ? r.result.value : undefined
  }

  const navigate = async (url, waitMs = 4000) => {
    await send('Page.navigate', { url })
    if (waitMs) await sleep(waitMs)
  }

  const screenshot = async (clip, { scale = 1 } = {}) => {
    const params = { format: 'png', captureBeyondViewport: true }
    if (clip) params.clip = { width: clip.width, height: clip.height, x: clip.x, y: clip.y, scale: scale }
    const r = await send('Page.captureScreenshot', params)
    return Buffer.from(r.data, 'base64')
  }

  await send('Page.enable').catch(() => {})
  await send('Runtime.enable').catch(() => {})

  return {
    port,
    targetId: page.id,
    send,
    evaluate,
    ev: evaluate,
    navigate,
    screenshot,
    sleep,
    on: (fn) => listeners.push(fn),
    off: (fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1) },
    async setUA(userAgent = UA_EDGE, acceptLanguage = 'zh-CN,zh;q=0.9') {
      await send('Network.setUserAgentOverride', { userAgent, acceptLanguage })
    },
    async viewport(width = 1500, height = 1000) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    },
    async cookies(domainRe) {
      const ck = await send('Network.getAllCookies')
      const all = (ck && ck.cookies) || []
      return domainRe ? all.filter((c) => domainRe.test(c.domain)) : all
    },
    async close() { try { ws.close() } catch { /* ignore */ } }
  }
}

export function cookieHeader(cookies) {
  return cookies.map((c) => c.name + '=' + c.value).join('; ')
}
