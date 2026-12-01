// 电商（京东）自动化：抓订单、探发票状态、下发票 PDF、批量申请开票、订单卡片截图。
import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { connect, launch, cookieHeader, UA_EDGE } from './cdp.mjs'
import { abs } from './paths.mjs'

const SANITIZE = /[\\/:*?"<>|]/g

export function safeName(s, n = 50) {
  return String(s || '').replace(SANITIZE, ' ').replace(/\s+/g, ' ').trim().slice(0, n) || 'untitled'
}

export async function openShop(cfg, { visible = false } = {}) {
  const ec = cfg.ecommerce
  const started = await launch({ port: ec.port, profileDir: abs(ec.profile), visible })
  const session = await connect(ec.port, { preferUrl: 'jd.com' })
  await session.setUA(UA_EDGE)
  await session.viewport(1500, 1000)
  return { session, started }
}

const FILTER_LABEL = (scope) => {
  const s = String(scope || 'year')
  if (/^\d{4}$/.test(s)) return s + '年订单'
  if (s === 'recent' || s === '3m') return '近3个月订单'
  if (s === 'all') return ''
  return '今年内订单'
}

const CARD_SCRIPT = (maxPages) => `(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const NL = String.fromCharCode(10);
  if (!window.__hooked) {
    window.__hooked = true;
    window.__caught = [];
    window.open = function (u) { try { window.__caught.push(String(u)); } catch (e) {} return { closed: false, focus() {}, location: {} }; };
  }
  const pages = [];
  const seen = new Set();
  for (let page = 1; page <= ${maxPages}; page++) {
    window.__caught = [];
    const cards = [].slice.call(document.querySelectorAll('div')).filter(function (e) { return /orderCard-/.test(String(e.className)); });
    const out = [];
    for (const card of cards) {
      const lines = (card.innerText || '').split(NL).map(function (s) { return s.trim(); }).filter(Boolean);
      const date = (lines.find(function (l) { return /^[0-9]{4}-[0-9]{2}-[0-9]{2}/.test(l); }) || '').slice(0, 19);
      const idx = lines.findIndex(function (l) { return /^(订单号|子单号)/.test(l); });
      let orderId = '';
      if (idx >= 0) orderId = (lines[idx].match(/([0-9]{10,})/) || [])[1] || (lines[idx + 1] || '').trim();
      if (!orderId) orderId = (lines.join(' ').match(/订单号[：:]?\s*([0-9]{10,})/) || [])[1] || '';
      const amountM = (card.innerText || '').match(/¥\s*([0-9,]+\.\d{2})/);
      const amount = amountM ? amountM[1].replace(/,/g, '') : '';
      const status = (lines.find(function (l) { return /^(已完成|等待收货|待付款|已取消|退款完成|等待付款)$/.test(l); }) || '');
      const store = idx >= 0 && lines[idx + 1] && !/^[0-9]{4}-/.test(lines[idx + 1]) && lines[idx + 1].length <= 24 && !/已完成|等待收货|待付款|已取消/.test(lines[idx + 1]) ? lines[idx + 1] : '';
      let title = '';
      const h3 = card.querySelector('[class*="productTitle"]');
      if (h3) title = (h3.innerText || '').trim();
      if (!title) {
        const skip = /^([0-9]{4}-|订单号|子单号|¥|在线支付|已完成|等待收货|待付款|已取消|退款|申请售后|卖了换钱|京东|共\s*\d+\s*件|查看发票|删除订单|订单详情|确认收货|评价|更多|立即购买|选购服务|取消订单)/;
        const cands = lines.filter(function (l) { return !skip.test(l) && !/^[0-9]+$/.test(l) && l.length > 4; });
        cands.sort(function (a, b) { return b.length - a.length; });
        title = cands[0] || '';
      }
      const more = [].slice.call(card.querySelectorAll('div')).find(function (d) { return d.children.length === 0 && d.textContent.trim() === '更多'; });
      if (more) { more.click(); await sleep(120); }
      const inv = [].slice.call(card.querySelectorAll('div')).find(function (d) { return d.children.length === 0 && d.textContent.trim() === '查看发票'; });
      let url = '';
      if (inv) { const before = window.__caught.length; inv.click(); await sleep(160); url = window.__caught[before] || ''; if (url.indexOf('//') === 0) url = 'https:' + url; }
      out.push({ orderId: orderId, date: date, title: title, store: store, amount: amount, status: status, url: url });
      if (more) { try { more.click(); } catch (e) {} }
      await sleep(25);
    }
    let added = 0;
    for (const o of out) { if (o.orderId && !seen.has(o.orderId)) { seen.add(o.orderId); pages.push(o); added++; } }
    const next = (function () {
      const el = [].slice.call(document.querySelectorAll('div,span,a,button,li')).filter(function (e) { return e.children.length === 0 && e.textContent.trim() === '下一页'; })[0];
      if (!el) return 'NONE';
      const dis = /disabled/.test(String(el.className)) || /disabled/.test(String(el.parentElement && el.parentElement.className));
      if (dis) return 'DISABLED';
      el.click(); return 'CLICKED';
    })();
    if (next !== 'CLICKED' || added === 0) break;
    await sleep(3200);
  }
  return JSON.stringify(pages);
})()`

export async function pullOrders(session, { scope = 'year', maxPages = 15, orderUrl } = {}) {
  const url = orderUrl || 'https://order.jd.com/center/list.action?d=1&s=4096'
  await session.navigate(url, 6500)
  const label = FILTER_LABEL(scope)
  if (label) {
    await session.evaluate(`(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const leaves = [].slice.call(document.querySelectorAll('div,span,li')).filter(function (e) { return e.children.length === 0; });
      const near = leaves.find(function (e) { return e.textContent.trim().indexOf('近3个月订单') === 0; });
      if (near) near.click();
      await sleep(1000);
      const t = leaves.filter(function (e) { return e.textContent.trim() === ${JSON.stringify(label)}; })[0];
      if (t) t.click();
      await sleep(3200);
      return !!t;
    })()`)
  }
  const raw = await session.evaluate(CARD_SCRIPT(maxPages))
  const list = JSON.parse(raw || '[]')
  return list
}

const PROBE = `(() => {
  const NL = String.fromCharCode(10);
  const t = document.body.innerText;
  const lines = t.split(NL).map(function (s) { return s.trim(); }).filter(Boolean);
  const i = lines.findIndex(function (l) { return l.indexOf('发票状态') === 0; });
  let st = '';
  if (i >= 0) { st = lines[i].replace('发票状态', '').replace(/[:：]/g, '').trim(); if (!st && lines[i + 1]) st = lines[i + 1]; }
  const nums = Array.from(new Set(t.match(new RegExp('[0-9]{20}', 'g')) || []));
  const pdfs = Array.from(new Set([].slice.call(document.querySelectorAll('a')).map(function (a) { return a.href; }).filter(function (h) { return h && h.indexOf('.pdf') > 0; })));
  const canApply = t.indexOf('申请开票') >= 0;
  const reasons = lines.filter(function (l) { return /驳回|协商|无需开票|合并开票|换开|待开票|开票中/.test(l); }).slice(0, 5);
  return JSON.stringify({ status: st, nums: nums, pdfs: pdfs, canApply: canApply, reasons: reasons, login: t.indexOf('你好，请登录') >= 0 });
})()`

export async function probeStatus(session, order) {
  if (!order.url) return { ...order, status: '无发票入口', nums: [], pdfs: [] }
  await session.navigate(order.url, 3600)
  let d = {}
  try { d = JSON.parse(await session.evaluate(PROBE)) } catch { d = {} }
  return {
    orderId: order.orderId,
    date: order.date,
    title: order.title,
    store: order.store,
    amount: order.amount,
    url: order.url,
    status: d.status || '-',
    nums: d.nums || [],
    pdfs: d.pdfs || [],
    canApply: !!d.canApply,
    reasons: d.reasons || [],
    login: !!d.login
  }
}

export function invoiceNumbersOf(order) {
  const nums = new Set(order.nums || [])
  for (const u of order.pdfs || []) {
    const m20 = u.match(/digital_(\d{20})\.pdf/)
    if (m20) nums.add(m20[1])
    const mPop = u.match(/pop-einvoice\/(\d+)-(\d+)\.pdf/)
    if (mPop && (mPop[1] + mPop[2]).length >= 16) nums.add(mPop[1] + mPop[2])
  }
  return Array.from(nums)
}

export async function downloadInvoices(session, orders, { dir, onProgress } = {}) {
  const outDir = abs(dir || 'output/发票原件')
  mkdirSync(outDir, { recursive: true })
  const cookies = await session.cookies(/jd\.com$/)
  const jar = cookieHeader(cookies)
  const results = []
  for (const order of orders) {
    if (!order.url) { results.push({ orderId: order.orderId, ok: false, why: '无发票入口' }); continue }
    await session.navigate(order.url, 4200)
    let hrefs = []
    try { hrefs = await session.evaluate("Array.from(new Set(Array.from(document.querySelectorAll('a')).map(a=>a.href).filter(h=>h&&h.indexOf('.pdf')>0)))") } catch { hrefs = [] }
    if (!hrefs || !hrefs.length) { results.push({ orderId: order.orderId, ok: false, why: '页面无 PDF 链接' }); continue }
    const date = String(order.date || '').slice(0, 10)
    for (const url of hrefs) {
      const nums = invoiceNumbersOf({ nums: [], pdfs: [url] })
      const no = nums[0] || 'unknown'
      const file = join(outDir, date + '_' + safeName(order.title) + '_' + no.slice(-8) + '.pdf')
      if (existsSync(file)) { results.push({ orderId: order.orderId, invoiceNo: no, ok: true, file, skipped: true }); continue }
      try {
        const res = await fetch(url, { headers: { Cookie: jar, Referer: 'https://myivc.jd.com/' } })
        const buf = Buffer.from(await res.arrayBuffer())
        if (res.status !== 200 || buf.subarray(0, 4).toString() !== '%PDF') {
          results.push({ orderId: order.orderId, invoiceNo: no, ok: false, why: 'HTTP ' + res.status }); continue
        }
        writeFileSync(file, buf)
        results.push({ orderId: order.orderId, invoiceNo: no, ok: true, file, bytes: buf.length })
        if (onProgress) onProgress({ orderId: order.orderId, invoiceNo: no, file, bytes: buf.length })
      } catch (e) {
        results.push({ orderId: order.orderId, invoiceNo: no, ok: false, why: String(e.message || e).slice(0, 120) })
      }
    }
  }
  return results
}

const FILL_FORM = (buyer) => `(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const C = ${JSON.stringify(buyer)};
  const setV = (id, v) => { const e = document.getElementById(id); if (!e) return false; e.focus(); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return true; };
  const sel = document.getElementById('ivcTitleTypeAll');
  if (sel) { sel.value = '单位'; if (sel.onchange) sel.onchange(); sel.dispatchEvent(new Event('change', { bubbles: true })); }
  await sleep(1500);
  setV('companyName', C.name); setV('taxNo', C.taxNo); setV('eiRegistAddress', C.address);
  setV('eiRegistPhone', C.phone); setV('eiBank', C.bank); setV('eiBankAccount', C.account);
  setV('ivcTitle', C.name); setV('customerTel', C.mobile); setV('customerTelE', C.mobile); setV('email', C.email);
  const cb = document.getElementById('chechbox-statement'); if (cb && !cb.checked) cb.click();
  await sleep(300);
  return (document.getElementById('companyName') || {}).value + '|' + (document.getElementById('customerTelE') || {}).value;
})()`

export async function applyInvoices({ cfg, port, orders, onProgress }) {
  const buyer = cfg.buyer
  const missing = ['name', 'taxNo', 'email', 'mobile'].filter((k) => !buyer[k])
  if (missing.length) throw new Error('购方档案缺少字段：' + missing.join('、') + '（先用 proc_config 配置）')
  const results = []
  for (const order of orders) {
    if (!order.url) { results.push({ orderId: order.orderId, ok: false, why: '无发票入口' }); continue }
    const session = await connect(port, { preferUrl: 'jd.com' })
    await session.setUA(UA_EDGE)
    try {
      await session.navigate(order.url, 4200)
      const clicked = await session.evaluate(`(async () => {
        const els = [].slice.call(document.querySelectorAll('a,div,button,span')).filter(function (e) { return (e.textContent || '').trim() === '申请开票'; });
        if (!els.length) return 'NOBTN';
        els[els.length - 1].click();
        return 'OK';
      })()`)
      if (clicked !== 'OK') { results.push({ orderId: order.orderId, ok: false, why: '页面无申请开票按钮' }); continue }
      await session.sleep(4200)
      const href = String(await session.evaluate('location.href'))
      if (!/popInvoiceReq/.test(href)) { results.push({ orderId: order.orderId, ok: false, why: '未进入申请表单', href }); continue }
      const filled = await session.evaluate(FILL_FORM(buyer))
      const submit = await session.evaluate(`(() => { const a = [].slice.call(document.querySelectorAll('a,button')).find(function (e) { return (e.textContent || '').trim() === '提交'; }); if (!a) return 'NOSUBMIT'; a.click(); return 'SUBMITTED'; })()`)
      await session.sleep(5500)
      const tail = String(await session.evaluate("document.body.innerText.replace(/\\s+/g,' ')"))
      const ok = /申请成功/.test(tail)
      const msg = (tail.match(/(申请成功[！!]|[^。]{0,40}请[^。]{0,10}(输入|选择|不足)[^。]{0,20})/) || [])[0] || ''
      const r = { orderId: order.orderId, ok, filled: String(filled).slice(0, 80), submit, msg: String(msg).slice(0, 80), at: new Date().toISOString() }
      results.push(r)
      if (onProgress) onProgress(r)
    } catch (e) {
      results.push({ orderId: order.orderId, ok: false, why: String(e.message || e).slice(0, 140) })
    } finally {
      await session.close()
    }
  }
  return results
}

export async function captureOrderCards(session, orders, { dir, scope = 'year', maxPages = 15 } = {}) {
  const outDir = abs(dir || '.proc-invoice/shots/orders')
  mkdirSync(outDir, { recursive: true })
  await session.viewport(1500, 1000)
  await session.navigate('https://order.jd.com/center/list.action?d=1&s=4096', 6500)
  const label = FILTER_LABEL(scope)
  if (label) {
    await session.evaluate(`(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const leaves = [].slice.call(document.querySelectorAll('div,span,li')).filter(function (e) { return e.children.length === 0; });
      const near = leaves.find(function (e) { return e.textContent.trim().indexOf('近3个月订单') === 0; });
      if (near) near.click();
      await sleep(1000);
      const t = leaves.filter(function (e) { return e.textContent.trim() === ${JSON.stringify(label)}; })[0];
      if (t) t.click();
      await sleep(3200);
      return true;
    })()`)
  }
  const want = orders.map((o) => String(o.orderId))
  const found = {}
  for (let page = 1; page <= maxPages; page++) {
    const ids = JSON.parse(await session.evaluate(`JSON.stringify([].slice.call(document.querySelectorAll('div')).filter(function (e) { return /orderCard-/.test(String(e.className)); }).map(function (card) {
      const lines = (card.innerText || '').split(String.fromCharCode(10)).map(function (s) { return s.trim(); }).filter(Boolean);
      const i = lines.findIndex(function (l) { return /^(订单号|子单号)/.test(l); });
      const m = i >= 0 ? (lines[i].match(/([0-9]{10,})/) || [])[1] : '';
      return m || '';
    }))`))
    for (let k = 0; k < ids.length; k++) {
      const oid = String(ids[k])
      if (!want.includes(oid) || found[oid]) continue
      const rect = await session.evaluate(`(async () => {
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const cards = [].slice.call(document.querySelectorAll('div')).filter(function (e) { return /orderCard-/.test(String(e.className)); });
        const card = cards[${k}];
        if (!card) return 'NOCARD';
        card.scrollIntoView({ block: 'center' });
        await sleep(700);
        const r = card.getBoundingClientRect();
        return JSON.stringify({ x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height });
      })()`)
      let rr = null
      try { rr = JSON.parse(rect) } catch { continue }
      if (!rr || !rr.w) continue
      const png = await session.screenshot({ x: Math.max(0, rr.x - 2), y: Math.max(0, rr.y - 2), width: Math.min(rr.w + 4, 1490), height: rr.h + 4 }, { scale: 2 })
      const file = join(outDir, oid + '.png')
      writeFileSync(file, png)
      found[oid] = { orderId: oid, file, bytes: png.length, w: Math.round(rr.w), h: Math.round(rr.h) }
    }
    if (Object.keys(found).length >= want.length) break
    const next = await session.evaluate(`(() => {
      const el = [].slice.call(document.querySelectorAll('div,span,a,button,li')).filter(function (e) { return e.children.length === 0 && e.textContent.trim() === '下一页'; })[0];
      if (!el) return 'NONE';
      const dis = /disabled/.test(String(el.className)) || /disabled/.test(String(el.parentElement && el.parentElement.className));
      if (dis) return 'DISABLED';
      el.click(); return 'CLICKED';
    })()`)
    if (next !== 'CLICKED') break
    await session.sleep(3500)
  }
  return Object.values(found)
}
