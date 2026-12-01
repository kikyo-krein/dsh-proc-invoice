// 国家税务总局全国增值税发票查验平台：填单、彩色验证码识别、抓接口结果、截查验弹窗。
import { spawn } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { connect, launch, UA_EDGE } from './cdp.mjs'
import { abs, findPython, dataDir, pluginDir } from './paths.mjs'

const TAX_URL = 'https://inv-veri.chinatax.gov.cn/fpcygzfw/national-invoice-check'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------------- 验证码识别守护进程 ---------------- */
export function startCaptcha() {
  const py = findPython()
  const script = join(pluginDir(), 'lib', 'captcha.py')
  const child = spawn(py, [script], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let buf = ''
  const waiters = []
  child.stdout.on('data', (d) => {
    buf += String(d)
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      const w = waiters.shift()
      if (w) { try { w(JSON.parse(line)) } catch { w({ ok: false, error: 'bad json: ' + line.slice(0, 120) }) } }
    }
  })
  let errText = ''
  child.stderr.on('data', (d) => { errText = (errText + String(d)).slice(-2000) })
  return {
    async classify(color, pngPath) {
      if (child.exitCode != null) return { ok: false, error: '识别进程已退出: ' + errText.slice(-300) }
      return new Promise((resolve) => {
        waiters.push(resolve)
        child.stdin.write(color + '|' + pngPath + '\n')
        setTimeout(() => { const i = waiters.indexOf(resolve); if (i >= 0) { waiters.splice(i, 1); resolve({ ok: false, error: 'OCR 超时' }) } }, 60000)
      })
    },
    stop() { try { child.kill() } catch { /* ignore */ } },
    get stderr() { return errText }
  }
}

/* ---------------- CDP 响应拦截 ---------------- */
function awaitResponse(session, match, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const timer = setTimeout(() => { if (!done) { done = true; session.off(fn); resolve(null) } }, timeoutMs)
    const fn = async (msg) => {
      if (done || !msg || msg.method !== 'Network.responseReceived') return
      const r = msg.params.response
      if (!match(r.url)) return
      done = true
      clearTimeout(timer)
      session.off(fn)
      try {
        const b = await session.send('Network.getResponseBody', { requestId: msg.params.requestId })
        resolve({ url: r.url, status: r.status, body: b.body, base64: !!b.base64Encoded })
      } catch { resolve(null) }
    }
    session.on(fn)
  })
}

/* ---------------- 页面脚本 ---------------- */
const SET_VALUE_FN = "const setVal = (el, v) => { const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };"

const FILL_FIELDS = (num, total) => `(async () => {
  ${SET_VALUE_FN}
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const inputs = [].slice.call(document.querySelectorAll('input')).filter(function (e) { return e.type !== 'file' && !e.disabled; });
  if (inputs.length < 5) return 'INPUTS:' + inputs.length;
  setVal(inputs[1], ${JSON.stringify(num)});
  await sleep(400);
  const after = [].slice.call(document.querySelectorAll('input')).filter(function (e) { return e.type !== 'file' && !e.disabled; });
  setVal(after[3], ${JSON.stringify(total)});
  await sleep(300);
  return 'FILLED:' + after.length;
})()`

const PICK_DATE = (y, m, d) => `(async () => {
  ${SET_VALUE_FN}
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const inputs = [].slice.call(document.querySelectorAll('input')).filter(function (e) { return e.type !== 'file' && !e.disabled; });
  inputs[2].click();
  await sleep(700);
  const yWrap = document.querySelector('.t-date-picker__header-controller-year .t-input__wrap') || document.querySelector('.t-date-picker__header-controller-year input');
  if (yWrap) {
    const yi = yWrap.tagName === 'INPUT' ? yWrap : yWrap.querySelector('input');
    if (yi && String(yi.value).replace(/[^0-9]/g, '') !== '${y}') {
      yWrap.click(); await sleep(500);
      const opt = [].slice.call(document.querySelectorAll('.t-select-option')).filter(function (o) { return o.textContent.trim() === '${y}' || o.textContent.trim() === '${y}年'; })[0];
      if (opt) { opt.click(); await sleep(500); }
    }
  }
  const mWrap = document.querySelector('.t-date-picker__header-controller-month .t-input__wrap') || document.querySelector('.t-date-picker__header-controller-month input');
  if (mWrap) {
    mWrap.click(); await sleep(500);
    const mo = [].slice.call(document.querySelectorAll('.t-select-option')).filter(function (o) { return o.textContent.trim() === '${m} 月' || o.textContent.trim() === '${m}月'; })[0];
    if (mo) { mo.click(); await sleep(500); }
  }
  const cell = [].slice.call(document.querySelectorAll('.t-date-picker__cell')).filter(function (c) {
    return !/additional/.test(String(c.className)) && c.textContent.trim() === '${d}';
  })[0];
  if (!cell) return 'NOCELL';
  cell.click();
  await sleep(500);
  return 'DATED';
})()`

const CLICK_CAPTCHA = `(async () => {
  const img = [].slice.call(document.querySelectorAll('img')).filter(function (i) { return i.clientWidth >= 110 && i.clientWidth <= 130 && i.parentElement; })[0];
  if (!img) return 'NOIMG';
  img.click();
  return 'CLICKED';
})()`

const HINT = "(function(){ const m = document.body.innerText.match(/请输入验证码图片中(.{1,3})文字/); return m ? m[1] : 'dark'; })()"

const FILL_CAPTCHA = (code) => `(async () => {
  ${SET_VALUE_FN}
  const inputs = [].slice.call(document.querySelectorAll('input')).filter(function (e) { return e.type !== 'file' && !e.disabled; });
  setVal(inputs[4], ${JSON.stringify(code)});
  await new Promise(r => setTimeout(r, 400));
  const btn = [].slice.call(document.querySelectorAll('button')).filter(function (b) { return b.textContent.trim().indexOf('查') === 0; })[0];
  if (!btn) return 'NOBTN';
  if (/t-is-disabled|disabled/.test(String(btn.className)) || btn.disabled) return 'DISABLED';
  btn.click();
  return 'SUBMITTED';
})()`

const HIDE_OVERLAY = `(() => {
  const kill = [];
  [].slice.call(document.querySelectorAll('div')).forEach(function (d) {
    const s = getComputedStyle(d);
    if (s.position === 'fixed' && d.innerText && d.innerText.indexOf('首次使用本平台') >= 0) kill.push(d);
  });
  kill.forEach(function (d) { d.style.display = 'none'; });
  [].slice.call(document.querySelectorAll('.t-date-picker__panel')).forEach(function (d) { d.style.display = 'none'; });
  return kill.length;
})()`

const DIALOG_RECT = `(() => {
  const dlg = [].slice.call(document.querySelectorAll('.t-dialog')).filter(function (d) { return d.getBoundingClientRect().width > 600 && d.innerText.indexOf('发票详情') >= 0; })[0]
    || [].slice.call(document.querySelectorAll('div')).filter(function (d) { const r = d.getBoundingClientRect(); return r.width > 600 && r.height > 600 && d.innerText.indexOf('发票详情') >= 0 && d.className && String(d.className).indexOf('t-dialog') >= 0; })[0];
  if (!dlg) return 'NODIALOG';
  const r = dlg.getBoundingClientRect();
  const head = dlg.innerText.slice(0, 400);
  const times = head.match(/第\s*([0-9]+)\s*次/);
  const when = head.match(/([0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2})/);
  return JSON.stringify({ x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height, times: times ? times[1] : '', when: when ? when[1] : '' });
})()`

/* ---------------- 主流程 ---------------- */
export async function openTax(cfg, { visible = false } = {}) {
  const t = cfg.tax
  const started = await launch({ port: t.port, profileDir: abs(t.profile), visible })
  const session = await connect(t.port)
  // 视口必须在 navigate 之前设定，否则弹窗坐标为负、截图错位
  await session.viewport(1300, 1400)
  await session.setUA(UA_EDGE)
  await session.send('Network.enable').catch(() => {})
  return { session, started }
}

export async function verifyOne(session, captcha, invoice, { maxTries = 6, shotDir, url = TAX_URL } = {}) {
  const num = String(invoice.num || '').replace(/[^0-9A-Za-z]/g, '')
  const total = Number(invoice.total || 0).toFixed(2)
  const iso = String(invoice.date || '').replace(/[^0-9]/g, '')
  if (num.length < 8 || iso.length !== 8) return { ok: false, why: '发票号码或开票日期不完整', num }
  const y = iso.slice(0, 4)
  const m = String(Number(iso.slice(4, 6)))
  const d = String(Number(iso.slice(6, 8)))
  shotDir = shotDir || dataDir('shots')
  mkdirSync(shotDir, { recursive: true })

  await session.navigate(url, 8000)
  const filled = await session.evaluate(FILL_FIELDS(num, total))
  if (String(filled).indexOf('FILLED') !== 0) return { ok: false, why: '表单未就绪 ' + filled, num }
  await session.evaluate(PICK_DATE(y, m, d))
  await session.sleep(600)

  const hint = String(await session.evaluate(HINT))
  let last = { ok: false, why: '未尝试' }

  for (let attempt = 1; attempt <= maxTries; attempt++) {
    const imgClicked = await session.evaluate(CLICK_CAPTCHA)
    if (imgClicked === 'NOIMG') { last = { ok: false, why: '验证码图片未加载（可稍后重试）' }; await session.sleep(2500); continue }
    const cap = await awaitResponse(session, (u) => u.indexOf('getVerifyCode') >= 0, 12000)
    if (!cap || !cap.body) { last = { ok: false, why: '未取到验证码接口响应' }; await session.sleep(2000); continue }
    let payload = null
    try { payload = JSON.parse(cap.body) } catch { payload = null }
    const b64 = payload && payload.Response && payload.Response.key1
    if (!b64) { last = { ok: false, why: '验证码响应无 key1' }; continue }
    const png = join(shotDir, '_cap_' + num + '.png')
    writeFileSync(png, Buffer.from(b64, 'base64'))
    const ocr = await captcha.classify(hint, png)
    const code = String((ocr && ocr.text) || '').replace(/[^0-9A-Za-z]/g, '')
    if (code.length < 2) { last = { ok: false, why: '验证码识别为空', hint }; continue }

    const respP = awaitResponse(session, (u) => u.indexOf('queryFpcyxx') >= 0, 25000)
    const submit = await session.evaluate(FILL_CAPTCHA(code))
    if (submit !== 'SUBMITTED') { last = { ok: false, why: '无法提交：' + submit, hint, ocr: code }; await session.sleep(1200); continue }
    const resp = await respP
    if (!resp || !resp.body) { last = { ok: false, why: '未取到查验响应', hint, ocr: code }; continue }
    let data = null
    try { data = JSON.parse(resp.body) } catch { data = null }
    const D = data && data.Response && data.Response.Data
    if (!D) { last = { ok: false, why: '查验响应异常', hint, ocr: code, raw: String(resp.body).slice(0, 200) }; continue }
    if (String(D.CyjgDm) === '97' || /验证码错误/.test(String(D.CyjgMsg || ''))) {
      last = { ok: false, why: '验证码错误', hint, ocr: code, attempt }
      await session.sleep(600)
      continue
    }
    const ok = String(D.reCode) === '00' && String(D.CyjgMsg || '').indexOf('不一致') < 0
    const result = { ok, num, hint, ocr: code, attempt, data: D, msg: D.CyjgMsg || '', at: new Date().toISOString() }
    if (ok) {
      // 等弹窗入场动画结束：两次采样尺寸一致才截
      let prev = ''
      for (let i = 0; i < 40; i++) {
        const cur = String(await session.evaluate(DIALOG_RECT))
        if (cur !== 'NODIALOG' && cur === prev) break
        prev = cur
        await session.sleep(700)
      }
      await session.evaluate(HIDE_OVERLAY)
      let rect = null
      try { rect = JSON.parse(prev) } catch { rect = null }
      if (rect && rect.w > 400) {
        const png2 = await session.screenshot({ x: rect.x, y: rect.y, width: rect.w, height: rect.h }, { scale: 2 })
        const file = join(shotDir, num + '.png')
        writeFileSync(file, png2)
        result.shot = { file, bytes: png2.length, w: Math.round(rect.w * 2), h: Math.round(rect.h * 2), times: rect.times, when: rect.when }
        if (rect.when) result.verifyAt = rect.when
      } else {
        result.shot = null
      }
    }
    return result
  }
  return { ...last, num, hint }
}

export async function verifyBatch({ cfg, invoices, shotDir, onProgress, maxTries }) {
  const { session } = await openTax(cfg)
  const captcha = startCaptcha()
  const results = []
  try {
    for (const inv of invoices) {
      let r
      try {
        r = await verifyOne(session, captcha, inv, { maxTries: maxTries || cfg.tax.maxTries, shotDir })
      } catch (e) {
        r = { ok: false, num: inv.num, why: String(e.message || e).slice(0, 200) }
      }
      r.title = inv.title
      r.total = inv.total
      r.date = inv.date
      results.push(r)
      if (onProgress) onProgress(r)
      await session.sleep(800)
    }
  } finally {
    captcha.stop()
    await session.close()
  }
  return results
}
