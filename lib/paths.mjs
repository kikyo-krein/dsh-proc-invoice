// 工作区 / 配置 / 依赖定位：插件所有产物落在 <workspace>/.proc-invoice 下。
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const DEFAULT_CONFIG = {
  buyer: {
    name: '',
    taxNo: '',
    address: '',
    phone: '',
    bank: '',
    account: '',
    email: '',
    mobile: ''
  },
  ecommerce: {
    orderUrl: 'https://order.jd.com/center/list.action?d=1&s=4096',
    port: 9600,
    profile: '.proc-invoice/browser-shop',
    invoiceDir: 'output/发票原件'
  },
  tax: {
    url: 'https://inv-veri.chinatax.gov.cn/fpcygzfw/national-invoice-check',
    port: 9601,
    profile: '.proc-invoice/browser-tax',
    maxTries: 6
  },
  report: {
    company: '',
    titlePattern: '{year}年{month}月{platform}采购订单发票查验汇编'
  }
}

const WS_ENV = ['PROC_INVOICE_WS', 'DSH_SESSION_CWD', 'DSH_WORKSPACE', 'DSH_WORKSPACE_ROOT', 'INIT_CWD', 'PWD']
const PROFILE_DIR = /[\\/]\.dsh[\\/]profiles[\\/]/i

// DSH 宿主进程的 cwd 常常是 profile 目录，不是会话工作区；这里按候选环境变量纠正。
export function workspaceRoot() {
  for (const key of WS_ENV) {
    const v = process.env[key]
    if (v && existsSync(v) && !PROFILE_DIR.test(v)) return v
  }
  const cwd = process.cwd()
  if (!PROFILE_DIR.test(cwd)) return cwd
  const cfg = loadJSON(join(cwd, '.proc-invoice', 'ws.json'), null)
  if (cfg && cfg.workspace && existsSync(cfg.workspace)) return cfg.workspace
  return cwd
}

export function wsDebug() {
  const envs = {}
  for (const key of WS_ENV) if (process.env[key]) envs[key] = process.env[key]
  return { cwd: process.cwd(), resolved: workspaceRoot(), env: envs }
}

export function dataDir(...segments) {
  const dir = join(workspaceRoot(), '.proc-invoice', ...segments)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function abs(p) {
  if (!p) return p
  if (/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('/')) return p
  return join(workspaceRoot(), p)
}

export function loadJSON(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback }
}

export function saveJSON(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 1), 'utf8')
  return file
}

export function configPath() { return join(dataDir(), 'config.json') }

export function loadConfig() {
  const raw = loadJSON(configPath(), {})
  return {
    buyer: { ...DEFAULT_CONFIG.buyer, ...(raw.buyer || {}) },
    ecommerce: { ...DEFAULT_CONFIG.ecommerce, ...(raw.ecommerce || {}) },
    tax: { ...DEFAULT_CONFIG.tax, ...(raw.tax || {}) },
    report: { ...DEFAULT_CONFIG.report, ...(raw.report || {}) }
  }
}

export function patchConfig(patch) {
  const cur = loadConfig()
  const next = {
    buyer: { ...cur.buyer, ...(patch.buyer || {}) },
    ecommerce: { ...cur.ecommerce, ...(patch.ecommerce || {}) },
    tax: { ...cur.tax, ...(patch.tax || {}) },
    report: { ...cur.report, ...(patch.report || {}) }
  }
  saveJSON(configPath(), next)
  return next
}

function runtimeRoots() {
  const roots = []
  const dshHome = join(homedir(), '.dsh')
  const runtimeDir = join(dshHome, 'dsh-runtimes')
  try {
    for (const name of readdirSync(runtimeDir)) roots.push(join(runtimeDir, name, 'dependencies'))
  } catch { /* 无 runtime 目录 */ }
  return roots
}

export function findPython() {
  if (process.env.PROC_PYTHON && existsSync(process.env.PROC_PYTHON)) return process.env.PROC_PYTHON
  const candidates = []
  for (const root of runtimeRoots()) {
    candidates.push(join(root, 'python', 'python.exe'))
    candidates.push(join(root, 'python', 'bin', 'python3'))
  }
  for (const c of candidates) if (existsSync(c)) return c
  return process.platform === 'win32' ? 'python' : 'python3'
}

export function findNode() {
  if (process.env.PROC_NODE && existsSync(process.env.PROC_NODE)) return process.env.PROC_NODE
  for (const root of runtimeRoots()) {
    const c = join(root, 'node', 'bin', process.platform === 'win32' ? 'node.exe' : 'node')
    if (existsSync(c)) return c
  }
  return process.execPath
}

export function runPython(args, { input, timeoutMs = 600000, python } = {}) {
  const bin = python || findPython()
  return new Promise((resolve) => {
    const child = execFile(bin, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err && err.code ? err.code : 0, stdout: String(stdout || ''), stderr: String(stderr || err ? String((err && err.message) || '') : '') })
    })
    if (input != null) { child.stdin.write(input); child.stdin.end() }
  })
}

export function pluginDir() {
  return new URL('..', import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, '$1')
}
