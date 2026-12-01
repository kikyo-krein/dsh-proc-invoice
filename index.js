// 采购发票管家：电商订单 → 电子发票 → 申请开票 → 税局查验 → 台账与汇编。
// 所有中间产物写在 <workspace>/.proc-invoice/，交付物写在 <workspace>/output/。
import { existsSync, readdirSync, statSync, mkdirSync } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { defineToolSync } from './lib/hostdeps.mjs'
import { launch, findBrowser, probe } from './lib/cdp.mjs'
import {
  dataDir, loadConfig, patchConfig, configPath, abs, loadJSON, saveJSON,
  findPython, findNode, runPython, pluginDir, workspaceRoot, wsDebug
} from './lib/paths.mjs'
import { openShop, pullOrders, probeStatus, downloadInvoices, applyInvoices, captureOrderCards, invoiceNumbersOf } from './lib/jd.mjs'
import { verifyBatch, verifyOne, openTax } from './lib/tax.mjs'
import { buildReport } from './lib/report.mjs'
import { loadTrack, saveTrack, upsertFromOrders, recordApplied, buildRows, summarize as summarizeTrack, writeCsv } from './lib/track.mjs'
import { compareOrders, savePrices, loadPrices, summarizeCompare } from './lib/compare.mjs'

export const inject = ['tools']

const textOutput = {
  schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

const tool = defineToolSync()

function ok(extra) { return { ok: true, ...extra } }
function fail(message, extra) { return { ok: false, error: message, ...(extra || {}) } }

function statePath(name) { return join(dataDir(), name) }

function readOrders() { return loadJSON(statePath('orders.json'), []) }
function readInvoices() { return loadJSON(statePath('invoices.json'), []) }

function summarizeOrders(orders) {
  const by = {}
  for (const o of orders) { const k = o.status || '未探明'; by[k] = (by[k] || 0) + 1 }
  return by
}

export function apply(ctx) {
  const reg = (spec) => ctx.tools.register(tool({ output: textOutput, ...spec }))

  /* ---------- 1. 环境自检 ---------- */
  reg({
    name: 'proc_env',
    description: '采购发票管家环境自检：返回工作区、Python/Node 路径、Python 依赖（PIL/pypdf/python-docx/openpyxl/pymupdf）、浏览器可执行文件、配置文件与已有数据量。首次使用、或工具报"缺少依赖"时先跑它。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const cfg = loadConfig()
      const python = findPython()
      const probePy = await runPython(['-c', 'import json,sys\nmods={}\nfor m in ["PIL","pypdf","docx","openpyxl","fitz","ddddocr"]:\n    try:\n        __import__(m); mods[m]=True\n    except Exception:\n        mods[m]=False\nprint(json.dumps(mods))'], { timeoutMs: 120000 })
      let mods = null
      try { mods = JSON.parse(probePy.stdout.trim().split('\n').pop()) } catch { mods = null }
      const browser = findBrowser()
      const orders = readOrders()
      const invoices = readInvoices()
      const verifyDir = join(dataDir('verify'))
      let verified = 0
      try { verified = readdirSync(verifyDir).filter((f) => f.endsWith('.json')).length } catch { verified = 0 }
      return ok({
        workspace: workspaceRoot(),
        wsDebug: wsDebug(),
        dataDir: dataDir(),
        configFile: configPath(),
        configReady: !!(cfg.buyer.name && cfg.buyer.taxNo && cfg.buyer.email && cfg.buyer.mobile),
        buyer: cfg.buyer.name || '(未配置)',
        python, node: findNode(), browser,
        pythonPackages: mods,
        counts: { orders: orders.length, invoices: invoices.length, verified },
        orderStatus: summarizeOrders(orders),
        hints: [
          mods && !mods.PIL ? 'pip install pillow' : null,
          mods && !mods.pypdf ? 'pip install pypdf' : null,
          mods && !mods.docx ? 'pip install python-docx' : null,
          mods && !mods.openpyxl ? 'pip install openpyxl' : null,
          mods && !mods.fitz ? 'pip install pymupdf' : null,
          mods && !mods.ddddocr ? 'pip install ddddocr onnxruntime（税局验证码识别必需）' : null,
          browser ? null : '未找到 Edge/Chrome，可设环境变量 PROC_BROWSER'
        ].filter(Boolean)
      })
    }
  })

  /* ---------- 2. 配置购方档案 ---------- */
  reg({
    name: 'proc_config',
    description: '读取或写入采购主体档案（开票抬头）：单位名称、纳税人识别号、地址、电话、开户行、账号、收票邮箱、收票手机；以及电商订单页地址、调试端口、发票存放目录、税局查验参数。申请开票前必须配齐 name/taxNo/address/phone/bank/account/email/mobile。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set'], description: 'get 读取当前配置，set 合并写入' },
        buyer: {
          type: 'object',
          description: '开票抬头字段',
          properties: {
            name: { type: 'string' }, taxNo: { type: 'string' }, address: { type: 'string' },
            phone: { type: 'string' }, bank: { type: 'string' }, account: { type: 'string' },
            email: { type: 'string' }, mobile: { type: 'string' }
          },
          additionalProperties: false
        },
        ecommerce: {
          type: 'object',
          properties: {
            orderUrl: { type: 'string' }, port: { type: 'number' }, profile: { type: 'string' }, invoiceDir: { type: 'string' }
          },
          additionalProperties: false
        },
        tax: {
          type: 'object',
          properties: {
            url: { type: 'string' }, port: { type: 'number' }, profile: { type: 'string' }, maxTries: { type: 'number' }
          },
          additionalProperties: false
        },
        report: {
          type: 'object',
          properties: { company: { type: 'string' }, titlePattern: { type: 'string' } },
          additionalProperties: false
        }
      },
      additionalProperties: false
    },
    async execute(args) {
      if ((args.action || 'get') === 'get') return ok({ config: loadConfig(), file: configPath() })
      const next = patchConfig({ buyer: args.buyer, ecommerce: args.ecommerce, tax: args.tax, report: args.report })
      const missing = ['name', 'taxNo', 'address', 'phone', 'bank', 'account', 'email', 'mobile'].filter((k) => !next.buyer[k])
      return ok({ config: next, file: configPath(), missingForApply: missing })
    }
  })

  /* ---------- 3. 抓订单 ---------- */
  reg({
    name: 'proc_orders',
    description: '打开电商（京东）订单页并抓取订单清单：订单号、下单时间、商品名、店铺、金额、订单状态，以及"查看发票"跳转链接（含服务端签名 token，后续查发票/下载/申请开票都依赖它）。支持按时间范围筛选（recent=近3个月 / year=今年 / 2025 这类年份），结果合并写入 .proc-invoice/orders.json。首次使用需先在该浏览器 profile 里人工登录电商账号。',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', description: 'recent | year | 年份如 2025（默认 year）' },
        maxPages: { type: 'number', description: '最多翻多少页，默认 15' },
        visible: { type: 'boolean', description: '是否显示浏览器窗口（默认无头）' },
        captureShots: { type: 'boolean', description: '是否同时截每张订单卡片（汇编用）' },
        limitShots: { type: 'number', description: '截图最多抓多少单' }
      },
      additionalProperties: false
    },
    async execute(args) {
      const cfg = loadConfig()
      const { session } = await openShop(cfg, { visible: !!args.visible })
      try {
        const list = await pullOrders(session, { scope: args.scope || 'year', maxPages: args.maxPages || 15 })
        const prev = readOrders()
        const map = new Map(prev.map((o) => [String(o.orderId), o]))
        for (const o of list) {
          const old = map.get(String(o.orderId)) || {}
          map.set(String(o.orderId), { ...old, ...o, pulledAt: new Date().toISOString() })
        }
        const merged = Array.from(map.values())
        saveJSON(statePath('orders.json'), merged)
        let shots = []
        if (args.captureShots && list.length) {
          const subset = args.limitShots ? list.slice(0, args.limitShots) : list
          shots = await captureOrderCards(session, subset, { dir: dataDir('shots', 'orders'), scope: args.scope || 'year', maxPages: args.maxPages || 15 })
        }
        return ok({
          pulled: list.length, total: merged.length, file: statePath('orders.json'),
          withInvoiceUrl: list.filter((o) => o.url).length,
          shots: shots.length,
          sample: list.slice(0, 3)
        })
      } finally { await session.close() }
    }
  })

  /* ---------- 4. 发票状态 / 下载 / 申请开票 ---------- */
  reg({
    name: 'proc_invoices',
    description: '发票阶段总入口。action=status：逐单打开发票页解析"发票状态"（已开票/待开票/补开中/已换开/驳回）、发票号码、PDF 链接；action=download：把已开票的电子发票 PDF 下载到发票目录（命名 <日期>_<商品>_<票号末8位>.pdf），并解析出 .proc-invoice/invoices.json；action=parse：只解析发票目录里已有 PDF；action=apply：对"待开票"订单按配置抬头批量申请开票。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'download', 'parse', 'apply'] },
        orderIds: { type: 'array', items: { type: 'string' }, description: '仅处理这些订单；省略则按 status/月份筛选' },
        month: { type: 'string', description: 'YYYY-MM，只处理该月下单的订单' },
        onlyPending: { type: 'boolean', description: 'apply 时只处理待开票/无发票的订单（默认 true）' },
        limit: { type: 'number', description: '本次最多处理多少单（分批跑，默认不限）' },
        dir: { type: 'string', description: '发票 PDF 目录（默认取配置 invoiceDir）' }
      },
      additionalProperties: false
    },
    async execute(args) {
      const cfg = loadConfig()
      const action = args.action || 'status'
      const dir = abs(args.dir || cfg.ecommerce.invoiceDir)
      let orders = readOrders()
      if (args.orderIds && args.orderIds.length) orders = orders.filter((o) => args.orderIds.map(String).includes(String(o.orderId)))
      if (args.month) orders = orders.filter((o) => String(o.date || '').startsWith(args.month))
      if (args.limit) orders = orders.slice(0, args.limit)
      if (!orders.length) return fail('没有匹配的订单：先跑 proc_orders 抓单')

      if (action === 'parse') {
        const r = await parseInvoices(dir)
        return r.ok ? ok({ ...r }) : fail(r.error)
      }

      if (action === 'status') {
        const { session } = await openShop(cfg)
        const out = []
        try {
          for (const o of orders) {
            const s = await probeStatus(session, o)
            out.push(s)
          }
        } finally { await session.close() }
        const map = new Map(readOrders().map((o) => [String(o.orderId), o]))
        for (const s of out) {
          const old = map.get(String(s.orderId)) || {}
          map.set(String(s.orderId), { ...old, ...s, statusCheckedAt: new Date().toISOString() })
        }
        const merged = Array.from(map.values())
        saveJSON(statePath('orders.json'), merged)
        saveJSON(statePath('status.json'), out)
        return ok({
          checked: out.length, distribution: summarizeOrders(out.map((x) => ({ status: x.status }))),
          loginExpired: out.filter((x) => x.login).length,
          detail: out.map((x) => ({ orderId: x.orderId, date: x.date, title: String(x.title || '').slice(0, 30), status: x.status, invoices: invoiceNumbersOf(x).length }))
        })
      }

      if (action === 'download') {
        const targets = orders.filter((o) => invoiceNumbersOf(o).length || /已开票|已换开/.test(String(o.status || '')))
        if (!targets.length) return fail('没有已开票的订单可下载：先跑 action=status')
        const { session } = await openShop(cfg)
        let results = []
        try { results = await downloadInvoices(session, targets, { dir }) } finally { await session.close() }
        const parsed = await parseInvoices(dir)
        return ok({
          orders: targets.length, downloaded: results.filter((r) => r.ok && !r.skipped).length,
          skipped: results.filter((r) => r.skipped).length, failed: results.filter((r) => !r.ok),
          dir, invoices: parsed.ok ? parsed.count : null, parseError: parsed.ok ? null : parsed.error
        })
      }

      // apply
      const pending = args.onlyPending === false ? orders : orders.filter((o) => /待开票|无发票|开票中|补开中/.test(String(o.status || '')) && o.url)
      if (!pending.length) return fail('没有待开票订单（先跑 action=status 刷新状态）')
      const results = await applyInvoices({ cfg, port: cfg.ecommerce.port, orders: pending })
      saveJSON(statePath('apply-' + Date.now() + '.json'), results)
      return ok({ applied: pending.length, success: results.filter((r) => r.ok).length, results })
    }
  })

  /* ---------- 5. 税局查验 ---------- */
  reg({
    name: 'proc_verify',
    description: '到国家税务总局全国增值税发票查验平台逐张查验发票：自动填发票号码/开票日期/价税合计、按页面提示的颜色做彩色验证码识别（ddddocr 颜色掩膜）、抓取接口返回的"经查验，发票信息一致"、并把查验弹窗（含查验次数、时间、完整票面）截图存档。产物：.proc-invoice/verify/<票号>.json 与 .proc-invoice/shots/<票号>.png。同一张票每天最多查验 5 次，失败重试有上限。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['run', 'list'], description: 'run 执行查验，list 查看已有查验结果' },
        start: { type: 'number', description: '从第几条开始（0 基），分批用' },
        limit: { type: 'number', description: '本次查验多少张（默认 10）' },
        maxTries: { type: 'number', description: '每张最多试几次验证码（默认 6）' },
        visible: { type: 'boolean', description: '是否显示浏览器窗口' }
      },
      additionalProperties: false
    },
    async execute(args) {
      const cfg = loadConfig()
      const invoices = readInvoices()
      if (!invoices.length) return fail('发票清单为空：先跑 proc_invoices action=parse 或 download')
      if ((args.action || 'run') === 'list') {
        const rows = invoices.map((inv) => {
          const v = loadJSON(join(dataDir('verify'), String(inv.num) + '.json'), null)
          return { num: inv.num, date: inv.date, total: inv.total, ok: v ? v.ok : null, msg: v ? v.msg : null, verifiedAt: v ? (v.verifyAt || v.at) : null }
        })
        return ok({ total: rows.length, verified: rows.filter((r) => r.ok).length, rows })
      }
      const slice = invoices.slice(args.start || 0, (args.start || 0) + (args.limit || 10))
      const results = await verifyBatch({
        cfg, invoices: slice, shotDir: dataDir('shots'), maxTries: args.maxTries,
        onProgress: (r) => {
          try { saveJSON(join(dataDir('verify'), String(r.num) + '.json'), r) } catch { /* ignore */ }
        }
      })
      return ok({
        tried: results.length, ok: results.filter((r) => r.ok).length,
        rows: results.map((r) => ({ num: r.num, ok: r.ok, msg: r.msg || r.why, ocr: r.ocr, tries: r.attempt || null, shot: r.shot ? basename(r.shot.file) : null }))
      })
    }
  })

  /* ---------- 6. 台账与汇编 ---------- */
  reg({
    name: 'proc_report',
    description: '生成采购发票台账与月度汇编（需 Python 的 pillow/pypdf/python-docx/openpyxl/pymupdf）。kind=ledger：发票台账 CSV+XLSX；kind=pdfs：每张发票一份单页 PDF（发票原件+查验截图）并合并成合集；kind=docx：按"订单截图 → 发票 → 发票查验"三段式生成月度 Word 汇编（含封面、本月汇总表、逐单页）。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['ledger', 'pdfs', 'docx', 'all'] },
        month: { type: 'string', description: 'YYYY-MM（docx 必填）' },
        outDir: { type: 'string', description: '输出目录，默认 output/' },
        title: { type: 'string', description: '汇编标题（默认按配置模板生成）' }
      },
      required: ['kind'],
      additionalProperties: false
    },
    async execute(args) {
      const cfg = loadConfig()
      const month = args.month || ''
      if (args.kind === 'docx' && !month) return fail('docx 需要 month（YYYY-MM）')
      const outDir = abs(args.outDir || 'output')
      mkdirSync(outDir, { recursive: true })
      return buildReport({
        kind: args.kind,
        month,
        outDir,
        title: args.title,
        cfg,
        ordersFile: statePath('orders.json'),
        invoicesFile: statePath('invoices.json'),
        verifyDir: dataDir('verify'),
        shotsDir: dataDir('shots'),
        invoiceDir: abs(cfg.ecommerce.invoiceDir)
      })
    }
  })

  reg({
    name: 'proc_track',
    description: '开票跟踪台账：刷新每张订单的开票状态并按时间沉淀（记录代申请时间、等待天数、催办级别），可导出 CSV。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'refresh', 'apply-note', 'export'], description: 'list 看台账；refresh 现场刷新状态；apply-note 记录代申请开票时间；export 导出 CSV' },
        scope: { type: 'string', description: 'refresh 抓取范围：recent（近3个月）/ year（今年，默认）/ 2025 这类年份' },
        maxPages: { type: 'number', description: 'refresh 最多翻多少页，默认 15' },
        orderIds: { type: 'array', items: { type: 'string' }, description: '只处理这些订单号（apply-note 必填）' },
        stages: { type: 'array', items: { type: 'string' }, description: 'list/export 只看这些阶段，如 ["补开中","待开票"]' },
        outFile: { type: 'string', description: 'export 的 CSV 路径，默认 output/开票跟踪台账_<日期>.csv' },
        staleDays: { type: 'number', description: '超过多少天没刷新算「待刷新」，默认 7' }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(args) {
      const now = Date.now()
      const staleDays = Number(args.staleDays) > 0 ? Number(args.staleDays) : 7
      const track = loadTrack()
      const action = args.action

      if (action === 'refresh') {
        const cfg = loadConfig()
        const session = await openShop(cfg, {})
        try {
          const orders = await pullOrders(session, {
            scope: args.scope || 'year',
            maxPages: Number(args.maxPages) > 0 ? Number(args.maxPages) : 15,
            orderUrl: cfg.ecommerce.orderUrl
          })
          const filter = new Set((args.orderIds || []).map(String))
          const merged = []
          for (const o of orders) {
            if (filter.size && !filter.has(String(o.orderId))) continue
            let p = {}
            try { p = await probeStatus(session, o) } catch (e) { p = { status: '未探明' } }
            merged.push({ ...o, status: p.status || o.status || '', nums: p.nums || [], url: p.url || o.url || '', canApply: !!(p.canApply), reasons: p.reasons || [] })
            await session.sleep(500)
          }
          upsertFromOrders(track, merged)
          saveTrack(track)
          if (merged.length) saveJSON(statePath('orders.json'), merged)
          const rows = buildRows(track, { now, staleDays, stages: args.stages || null })
          return ok({ refreshed: merged.length, summary: summarizeTrack(rows), rows })
        } finally { try { session.close() } catch (e) { /* ignore */ } }
      }

      if (action === 'apply-note') {
        const ids = (args.orderIds || []).map(String).filter(Boolean)
        if (!ids.length) return fail('apply-note 需要 orderIds')
        recordApplied(track, ids, { note: '代申请开票成功' })
        saveTrack(track)
        const rows = buildRows(track, { now, staleDays }).filter((r) => ids.indexOf(r.orderId) >= 0)
        return ok({ recorded: ids.length, rows })
      }

      const rows = buildRows(track, { now, staleDays, stages: args.stages || null })
      if (action === 'export') {
        const d = new Date(now)
        const stamp = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
        const file = abs(args.outFile || ('output/开票跟踪台账_' + stamp + '.csv'))
        mkdirSync(dirname(file), { recursive: true })
        writeCsv(rows, file)
        return ok({ file, count: rows.length, summary: summarizeTrack(rows) })
      }
      return ok({ updatedAt: track.updatedAt, summary: summarizeTrack(rows), rows })
    }
  })

  reg({
    name: 'proc_compare',
    description: '比价：按订单商品标题在电商搜索同款，比较实付价与当前市场价（最低价/中位价），标出可申请价保或买贵的单。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['run', 'list'], description: 'run 现场比价；list 看历史比价结果' },
        orderIds: { type: 'array', items: { type: 'string' }, description: '只比这些订单号' },
        month: { type: 'string', description: '只比该月下单的订单，YYYY-MM' },
        maxOrders: { type: 'number', description: '本次最多比多少单，默认 8' },
        threshold: { type: 'number', description: '标题相似度门槛 0–1，默认 0.34' },
        latest: { type: 'boolean', description: '只比最近一批（按订单时间倒序取 maxOrders）' }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(args) {
      if (args.action === 'list') {
        const store = loadPrices()
        const rows = Object.values(store.items || {}).sort((a, b) => String(b.date).localeCompare(String(a.date)))
        return ok({ updatedAt: store.updatedAt, count: rows.length, summary: summarizeCompare(rows), rows })
      }
      const cfg = loadConfig()
      let orders = readOrders()
      if (!orders.length) {
        const session0 = await openShop(cfg, {})
        try { orders = await pullOrders(session0, { scope: 'year', maxPages: 15, orderUrl: cfg.ecommerce.orderUrl }) } finally { try { session0.close() } catch (e) { /* ignore */ } }
      }
      const ids = new Set((args.orderIds || []).map(String))
      const month = String(args.month || '')
      let list = orders.filter((o) => (!ids.size || ids.has(String(o.orderId))) && (!month || String(o.date || '').indexOf(month) === 0))
      list = list.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)))
      const maxOrders = Number(args.maxOrders) > 0 ? Number(args.maxOrders) : 8
      list = list.slice(0, maxOrders)
      if (!list.length) return fail('没有可比的订单：先跑 proc_orders 或指定 month/orderIds')
      const session = await openShop(cfg, {})
      let rows = []
      try {
        rows = await compareOrders(session, list, { maxOrders, threshold: Number(args.threshold) > 0 ? Number(args.threshold) : 0.34 })
      } finally { try { session.close() } catch (e) { /* ignore */ } }
      savePrices(rows)
      return ok({ summary: summarizeCompare(rows), rows })
    }
  })
}

async function parseInvoices(dir) {
  const py = join(pluginDir(), 'lib', 'report.py')
  const out = join(dataDir(), 'invoices.json')
  const r = await runPython([py, 'parse', '--dir', dir, '--out', out], { timeoutMs: 600000 })
  if (!r.ok) return { ok: false, error: (r.stderr || r.stdout || '解析失败').slice(-800) }
  const list = loadJSON(out, [])
  return { ok: true, count: list.length, file: out }
}
