// test/smoke.mjs —— 采购发票管家冒烟测试（离线：不联网、不开浏览器）
// 用法：node test/smoke.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const here = new URL('.', import.meta.url)
process.env.PROC_INVOICE_WS = mkdtempSync(join(tmpdir(), 'proc-inv-'))

const track = await import(new URL('../lib/track.mjs', here))
const compare = await import(new URL('../lib/compare.mjs', here))
const paths = await import(new URL('../lib/paths.mjs', here))
const plugin = await import(new URL('../index.js', here))

// 1) 工具注册：8 个工具、parameters 与 execute 齐全
const registered = []
plugin.apply({ tools: { register: (t) => { registered.push(t); return t } } })
const names = registered.map((t) => t.name).sort()
assert.deepEqual(names, [
  'proc_compare', 'proc_config', 'proc_env', 'proc_invoices',
  'proc_orders', 'proc_report', 'proc_track', 'proc_verify'
])
for (const t of registered) {
  assert.equal(t.parameters?.type, 'object', t.name + ' 缺少 parameters')
  assert.equal(typeof t.execute, 'function', t.name + ' 缺少 execute')
}

// 2) 开票跟踪：状态归一 -> 级别判定 -> 汇总 -> CSV
const now = '2026-11-30T12:00:00.000Z'
const t = track.loadTrack()
track.upsertFromOrders(t, [{
  orderId: 'A1', date: '2026-10-14 10:10:45', title: '三人位直排沙发',
  amount: 306, status: '补开中', url: 'https://example.invalid/A1'
}], { now })
track.recordApplied(t, ['A1'], { now })
const rows = track.buildRows(t, { now })
assert.equal(rows.length, 1)
assert.equal(rows[0].stage, '补开中')
assert.ok(typeof rows[0].level === 'string' && rows[0].level.length > 0)
const sum = track.summarize(rows)
assert.equal(sum.total, 1)
assert.equal(sum.pending, 1)
assert.equal(typeof sum.amountPending, 'number')

const csv = join(process.env.PROC_INVOICE_WS, 'track.csv')
track.writeCsv(rows, csv)
const head = readFileSync(csv, 'utf8').split(/\r?\n/)[0]
assert.ok(head.includes('订单号') && head.includes('级别'), 'CSV 表头异常: ' + head)

// 3) 比价判定：买高/买低/持平
const items = [
  { sku: 1, name: '三人位直排沙发', price: 1299, shop: '甲店', self: false },
  { sku: 2, name: '三人位直排沙发 科技布', price: 1549, shop: '乙店', self: true }
]
const ORDER = { title: '三人位直排沙发 科技布', amount: 1804 }
const hi = compare.analyzeItems(ORDER, items, { threshold: 0.34 })
assert.equal(hi.min, 1299)
assert.equal(hi.diff, 505)
assert.ok(hi.verdict.includes('价保'), hi.verdict)
const lo = compare.analyzeItems({ ...ORDER, amount: 1200 }, items, { threshold: 0.34 })
assert.ok(lo.verdict.includes('划算'), lo.verdict)
const flat = compare.analyzeItems({ ...ORDER, amount: 1300 }, items, { threshold: 0.34 })
assert.ok(flat.verdict.includes('持平'), flat.verdict)
const clean = compare.cleanQuery('【顺丰包邮】蔚然花屋 花园装饰 庭院布置创意 限时抢购')
assert.ok(typeof clean === 'string' && clean.length > 0 && !clean.includes('【'), clean)

// 4) 配置读写：落在临时工作区，不污染真实 .proc-invoice
const cfg = paths.loadConfig()
assert.equal(typeof cfg.ecommerce.orderUrl, 'string')
paths.patchConfig({ buyer: { name: '冒烟测试抬头', taxNo: 'TEST123' } })
const cfg2 = paths.loadConfig()
assert.equal(cfg2.buyer.name, '冒烟测试抬头')
assert.equal(cfg2.buyer.taxNo, 'TEST123')
assert.ok(existsSync(paths.configPath()))

console.log('OK 工具(' + names.length + '): ' + names.join(','))
console.log('OK 跟踪: stage=' + rows[0].stage + ' level=' + rows[0].level + ' amountPending=' + sum.amountPending)
console.log('OK 比价: ' + hi.verdict + ' | ' + lo.verdict + ' | ' + flat.verdict)
console.log('OK 配置: ' + paths.configPath())
