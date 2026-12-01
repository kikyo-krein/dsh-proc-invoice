// 开票跟踪：把每张订单的开票状态按时间沉淀成台账，算等待天数、提醒级别，导出 CSV。
// 数据文件：<workspace>/.proc-invoice/track.json
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { dataDir, loadJSON, saveJSON } from './paths.mjs'

const DAY = 86400000

export const STAGES = ['已开票', '已换开', '补开中', '待开票', '驳回', '无入口', '未探明']

export function trackPath() { return join(dataDir(), 'track.json') }

export function loadTrack() {
  const t = loadJSON(trackPath(), null)
  if (!t || typeof t !== 'object') return { updatedAt: null, items: {} }
  if (!t.items) t.items = {}
  return t
}

// 平台文案 → 统一阶段
export function stageOf(statusRaw) {
  const s = String(statusRaw || '')
  if (/已换开|换开完成/.test(s)) return '已换开'
  if (/已开票|已开具|开票完成/.test(s)) return '已开票'
  if (/补开中|开票中|处理中/.test(s)) return '补开中'
  if (/待开票|未开票|可开票/.test(s)) return '待开票'
  if (/驳回|拒绝|不支持/.test(s)) return '驳回'
  if (/无发票入口|无入口|无发票/.test(s)) return '无入口'
  return '未探明'
}

export function daysSince(iso, now) {
  const t = Date.parse(String(iso || ''))
  if (!Number.isFinite(t)) return null
  return Math.max(0, Math.floor((now - t) / DAY))
}

function num(n) {
  const v = Number(String(n == null ? '' : n).replace(/,/g, ''))
  return Number.isFinite(v) ? v : null
}

// 把最新一次状态合并进台账（保留历史轨迹、首次发现时间、申请时间）
export function upsertFromOrders(track, orders, { now = new Date().toISOString() } = {}) {
  for (const o of orders) {
    const id = String(o.orderId || '')
    if (!id) continue
    const prev = track.items[id] || {}
    const status = String(o.status || prev.status || '')
    const stage = stageOf(status)
    const changed = !!prev.status && prev.status !== status
    const item = {
      orderId: id,
      date: o.date || prev.date || '',
      title: o.title || prev.title || '',
      store: o.store || prev.store || '',
      amount: num(o.amount) != null ? num(o.amount) : (prev.amount == null ? null : prev.amount),
      url: o.url || prev.url || '',
      status,
      stage,
      invoiceNos: (o.nums && o.nums.length ? o.nums : (prev.invoiceNos || [])),
      firstSeenAt: prev.firstSeenAt || now,
      lastStatusAt: changed ? now : (prev.lastStatusAt || now),
      lastSeenAt: now,
      appliedAt: prev.appliedAt || null,
      closedAt: /已开票|已换开/.test(stage) ? (prev.closedAt || (changed ? now : (prev.lastStatusAt || now))) : null,
      note: prev.note || '',
      history: Array.isArray(prev.history) ? prev.history.slice(-40) : []
    }
    if (changed) item.history.push({ at: now, event: '状态变更', from: prev.status || '', to: status })
    else if (!prev.status && status) item.history.push({ at: now, event: '首次采集', to: status })
    track.items[id] = item
  }
  track.updatedAt = now
  return track
}

// 记录“我们代申请开票”的时间点，用于统计申请后多久还没出票
export function recordApplied(track, orderIds, { now = new Date().toISOString(), note = '' } = {}) {
  for (const raw of orderIds || []) {
    const id = String(raw || '')
    if (!id) continue
    const item = track.items[id] || { orderId: id, history: [] }
    item.stage = item.stage || stageOf(item.status)
    item.appliedAt = now
    if (note) item.note = note
    if (!Array.isArray(item.history)) item.history = []
    item.history.push({ at: now, event: '代申请开票', note })
    track.items[id] = item
  }
  track.updatedAt = now
  return track
}

// 计算提醒级别与建议动作
export function levelOf(item, { now = Date.now(), staleDays = 7 } = {}) {
  const stage = item.stage || stageOf(item.status)
  const sinceOrder = daysSince(item.date, now) // date 形如 2026-11-26 15:04:04
  const sinceApply = daysSince(item.appliedAt, now)
  const sinceSeen = daysSince(item.lastSeenAt, now)
  if (stage === '已开票' || stage === '已换开') {
    return { level: '完成', action: '—', sinceOrder, sinceApply, sinceSeen }
  }
  if (stage === '无入口') return { level: '不适用', action: '取消单/虚拟商品，无需开票', sinceOrder, sinceApply, sinceSeen }
  if (stage === '驳回') return { level: '需处理', action: '看驳回原因：协商合并开票的找商家重开，无需开票的留档', sinceOrder, sinceApply, sinceSeen }
  if (stage === '待开票') {
    if (item.appliedAt) return { level: '等出票', action: '已提交申请，等商家开票', sinceOrder, sinceApply, sinceSeen }
    return { level: '待申请', action: '页面可申请开票：proc_invoices action=apply', sinceOrder, sinceApply, sinceSeen }
  }
  if (stage === '补开中') {
    const overdue = (sinceApply != null && sinceApply >= 30) || (sinceOrder != null && sinceOrder >= 60)
    return { level: overdue ? '催办' : '等出票', action: overdue ? '申请已超期，联系商家催票' : '商家开票中，等出票', sinceOrder, sinceApply, sinceSeen }
  }
  return {
    level: sinceSeen != null && sinceSeen > staleDays ? '待刷新' : '未探明',
    action: sinceSeen != null && sinceSeen > staleDays ? '状态已 ' + sinceSeen + ' 天未刷新，跑 proc_track action=refresh' : '状态未知，先刷新',
    sinceOrder, sinceApply, sinceSeen
  }
}

export function buildRows(track, { now = Date.now(), staleDays = 7, stages = null } = {}) {
  const rows = []
  for (const item of Object.values(track.items || {})) {
    const stage = item.stage || stageOf(item.status) || '未探明'
    const lv = levelOf({ ...item, stage }, { now, staleDays })
    if (stages && stages.length && stages.indexOf(stage) < 0) continue
    rows.push({
      orderId: item.orderId, date: item.date, title: item.title, store: item.store,
      amount: item.amount, status: item.status, stage,
      invoices: (item.invoiceNos || []).length,
      appliedAt: item.appliedAt, lastSeenAt: item.lastSeenAt,
      sinceOrder: lv.sinceOrder, sinceApply: lv.sinceApply, sinceSeen: lv.sinceSeen,
      level: lv.level, action: lv.action
    })
  }
  rows.sort((a, b) => String(b.date).localeCompare(String(a.date)))
  return rows
}

export function summarize(rows) {
  const byStage = {}
  const byLevel = {}
  let amountPending = 0
  for (const r of rows) {
    byStage[r.stage] = (byStage[r.stage] || 0) + 1
    byLevel[r.level] = (byLevel[r.level] || 0) + 1
    if (r.level !== '完成' && r.level !== '不适用' && r.amount) amountPending += Number(r.amount)
  }
  return {
    total: rows.length,
    byStage, byLevel,
    done: (byStage['已开票'] || 0) + (byStage['已换开'] || 0),
    pending: rows.length - (byStage['已开票'] || 0) - (byStage['已换开'] || 0) - (byStage['无入口'] || 0),
    amountPending: Math.round(amountPending * 100) / 100
  }
}

const esc = (v) => {
  const s = v == null ? '' : String(v)
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}

export function writeCsv(rows, file) {
  const head = ['订单号', '下单时间', '商品', '店铺', '金额', '平台状态', '阶段', '发票数', '申请时间', '最近刷新', '距下单天', '申请后等票天', '提醒级别', '建议动作']
  const lines = [head.join(',')]
  for (const r of rows) {
    lines.push([r.orderId, r.date, r.title, r.store, r.amount == null ? '' : r.amount, r.status, r.stage, r.invoices,
      r.appliedAt || '', r.lastSeenAt || '', r.sinceOrder == null ? '' : r.sinceOrder,
      r.sinceApply == null ? '' : r.sinceApply, r.level, r.action].map(esc).join(','))
  }
  writeFileSync(file, '\ufeff' + lines.join('\r\n'), 'utf8')
  return file
}

export function saveTrack(track) { return saveJSON(trackPath(), track) }
