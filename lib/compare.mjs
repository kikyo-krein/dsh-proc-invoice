// 比价：在电商搜索页按商品标题找同款/同规格，算实付价与当前市场价的差额。
// 数据文件：<workspace>/.proc-invoice/prices.json（每次比价的历史快照）
import { join } from 'node:path'
import { dataDir, loadJSON, saveJSON } from './paths.mjs'

const NOISE = /(包邮|旗舰店|官方|正品|新品|现货|秒杀|限时|特惠|买一送一|【[^】]*】|\[[^\]]*\]|\([^)]*\)|（[^）]*）)/g

export function cleanQuery(title, n = 22) {
  const s = String(title || '')
    .replace(NOISE, ' ')
    .replace(/[\s\u3000]+/g, ' ')
    .trim()
  return s.slice(0, n)
}

// 中文按 2 字滑窗、英文数字按词切成集合，用于算相似度
export function tokens(s) {
  const text = String(s || '').toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]+/g, ' ')
  const set = new Set()
  for (const chunk of text.split(' ')) {
    if (!chunk) continue
    if (/^[a-z0-9]+$/.test(chunk)) { if (chunk.length > 1) set.add(chunk); continue }
    for (let i = 0; i + 2 <= chunk.length; i++) set.add(chunk.slice(i, i + 2))
  }
  return set
}

export function similarity(a, b) {
  const A = tokens(a), B = tokens(b)
  if (!A.size || !B.size) return 0
  let hit = 0
  for (const t of A) if (B.has(t)) hit++
  return (2 * hit) / (A.size + B.size)
}

const SEARCH_SCRIPT = `(() => {
  const out = [];
  const els = [].slice.call(document.querySelectorAll('.gl-item'));
  for (const el of els) {
    const sku = el.getAttribute('data-sku') || '';
    const name = ((el.querySelector('.p-name em') || el.querySelector('.p-name') || {}).innerText || '').replace(/\s+/g, ' ').trim();
    const priceText = ((el.querySelector('.p-price i') || el.querySelector('.p-price') || {}).innerText || '').replace(/[^0-9.]/g, '');
    const shop = ((el.querySelector('.p-shop a') || el.querySelector('.p-shop') || {}).innerText || '').trim();
    const icons = ((el.querySelector('.p-icons') || {}).innerText || '').replace(/\s+/g, '');
    if (!sku || !priceText) continue;
    out.push({ sku: sku, name: name, price: Number(priceText), shop: shop, self: /自营/.test(icons) });
  }
  return JSON.stringify(out);
})()`

export async function searchPrices(session, keyword, { limit = 20, waitMs = 5200 } = {}) {
  const url = 'https://search.jd.com/Search?keyword=' + encodeURIComponent(String(keyword || '')) + '&enc=utf-8'
  await session.navigate(url, waitMs)
  let list = []
  try { list = JSON.parse(String(await session.evaluate(SEARCH_SCRIPT)) || '[]') } catch { list = [] }
  return list.filter((x) => x.price > 0).slice(0, limit)
}

function median(nums) {
  if (!nums.length) return null
  const a = nums.slice().sort((x, y) => x - y)
  const m = Math.floor(a.length / 2)
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
}

const r2 = (n) => (n == null ? null : Math.round(n * 100) / 100)

// 在一堆搜索结果里挑与本单商品最像的若干个，给出最低价/中位价
export function analyzeItems(order, items, { threshold = 0.34 } = {}) {
  const paid = Number(order.amount || 0) || null
  const scored = items
    .map((it) => ({ ...it, score: r2(similarity(order.title, it.name)) }))
    .filter((it) => it.score >= threshold)
    .sort((a, b) => b.score - a.score)
  const pool = scored.slice(0, 8)
  const prices = pool.map((x) => x.price)
  const best = pool.slice().sort((a, b) => a.price - b.price)[0] || null
  const min = prices.length ? Math.min.apply(null, prices) : null
  const med = median(prices)
  const diff = paid != null && min != null ? r2(paid - min) : null
  const pct = paid && min != null ? r2((paid - min) / paid) : null
  let verdict = '无同款可比'
  if (diff != null) {
    if (diff >= 5 && pct >= 0.03) verdict = '实付高于当前最低价，可申请价保/补差'
    else if (diff <= -5 && pct <= -0.03) verdict = '实付低于当前市场价（买得划算）'
    else verdict = '与市场价基本持平'
  }
  return {
    orderId: order.orderId, date: order.date, title: order.title, paid,
    samples: pool.length, min: r2(min), median: r2(med), diff, pct, verdict,
    best: best ? { sku: best.sku, price: r2(best.price), shop: best.shop, self: best.self, url: 'https://item.jd.com/' + best.sku + '.html' } : null,
    candidates: pool.slice(0, 5).map((x) => ({ sku: x.sku, name: String(x.name).slice(0, 40), price: r2(x.price), shop: x.shop, score: x.score }))
  }
}

export function pricesPath() { return join(dataDir(), 'prices.json') }
export function loadPrices() {
  const p = loadJSON(pricesPath(), null)
  return p && typeof p === 'object' ? { updatedAt: null, items: {}, ...p } : { updatedAt: null, items: {} }
}

// 逐单比价；orders 需含 title/amount/orderId
export async function compareOrders(session, orders, { maxOrders = 10, threshold = 0.34, delayMs = 3800, onProgress } = {}) {
  const rows = []
  for (const order of orders.slice(0, maxOrders)) {
    const keyword = cleanQuery(order.title)
    if (!keyword) { rows.push({ orderId: order.orderId, title: order.title, paid: Number(order.amount) || null, verdict: '标题为空，跳过', samples: 0 }); continue }
    let items = []
    try { items = await searchPrices(session, keyword) } catch (e) { rows.push({ orderId: order.orderId, title: order.title, paid: Number(order.amount) || null, verdict: '搜索失败：' + String(e.message || e).slice(0, 60), samples: 0 }); continue }
    if (!items.length) {
      let href = ''
      try { href = String(await session.evaluate('location.href')) } catch { href = '' }
      if (/passport\./.test(href)) {
        const row0 = { orderId: order.orderId, title: order.title, paid: Number(order.amount) || null, samples: 0, min: null, median: null, diff: null, pct: null, verdict: '需先登录电商账号后再比价', login: true, keyword }
        rows.push(row0)
        if (onProgress) onProgress(row0)
        continue
      }
    }
    const row = analyzeItems(order, items, { threshold })
    row.keyword = keyword
    rows.push(row)
    if (onProgress) onProgress(row)
    await session.sleep(delayMs)
  }
  return rows
}

export function savePrices(rows, { now = new Date().toISOString() } = {}) {
  const store = loadPrices()
  for (const r of rows) {
    if (!r || !r.orderId) continue
    const prev = store.items[r.orderId] || {}
    const hist = Array.isArray(prev.history) ? prev.history.slice(-20) : []
    hist.push({ at: now, paid: r.paid, min: r.min, median: r.median, verdict: r.verdict })
    store.items[r.orderId] = { orderId: r.orderId, title: r.title, date: r.date, paid: r.paid, min: r.min, median: r.median, diff: r.diff, pct: r.pct, verdict: r.verdict, best: r.best || null, at: now, history: hist }
  }
  store.updatedAt = now
  saveJSON(pricesPath(), store)
  return store
}

export function summarizeCompare(rows) {
  const withPrice = rows.filter((r) => r.diff != null)
  return {
    checked: rows.length,
    compared: withPrice.length,
    priceProtectable: rows.filter((r) => /价保/.test(String(r.verdict))).length,
    boughtHigh: rows.filter((r) => /买贵/.test(String(r.verdict))).length,
    flat: rows.filter((r) => /持平/.test(String(r.verdict))).length,
    unknown: rows.filter((r) => /无同款|失败|跳过|登录/.test(String(r.verdict))).length,
    needLogin: rows.filter((r) => r.login).length,
    maxSaving: withPrice.length ? Math.max.apply(null, withPrice.map((r) => r.diff || 0)) : 0
  }
}
