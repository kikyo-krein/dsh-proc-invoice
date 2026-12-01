// 报表桥：把工作区状态文件交给 Python 生成台账 / 单票 PDF / 月度汇编。
import { join } from 'node:path'
import { runPython, pluginDir, loadJSON } from './paths.mjs'

export async function buildReport(opts) {
  const py = join(pluginDir(), 'lib', 'report.py')
  const args = [
    py, opts.kind,
    '--orders', opts.ordersFile,
    '--invoices', opts.invoicesFile,
    '--verify-dir', opts.verifyDir,
    '--shots-dir', opts.shotsDir,
    '--invoice-dir', opts.invoiceDir,
    '--out', opts.outDir
  ]
  if (opts.month) args.push('--month', opts.month)
  if (opts.title) args.push('--title', opts.title)
  args.push('--buyer-name', opts.cfg.buyer.name || '')
  args.push('--buyer-tax', opts.cfg.buyer.taxNo || '')
  args.push('--company', opts.cfg.report.company || opts.cfg.buyer.name || '')
  const r = await runPython(args, { timeoutMs: 1800000 })
  const lines = String(r.stdout || '').trim().split('\n').filter(Boolean)
  let payload = null
  for (let i = lines.length - 1; i >= 0; i--) {
    try { payload = JSON.parse(lines[i]); break } catch { /* 继续往前找 */ }
  }
  if (!payload) return { ok: false, error: (r.stderr || r.stdout || '报表生成失败').slice(-1200) }
  return payload
}
