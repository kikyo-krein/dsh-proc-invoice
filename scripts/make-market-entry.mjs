#!/usr/bin/env node
/**
 * 生成 DSH 插件市场的收录条目，并把仓库地址写回 package.json。
 *
 * 用法：
 *   node scripts/make-market-entry.mjs <githubOwner> <repoName> [category]
 *
 * 例：
 *   node scripts/make-market-entry.mjs acme dsh-proc-invoice tools
 *
 * 产物：
 *   market/<owner>__<repo>.yml   —— 直接放进 awesome-dsh-plugin 仓库 data/plugins/
 *   package.json 的 repository / homepage / bugs 字段
 *
 * 收录规则见 https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/
const REPO_RE = /^[A-Za-z0-9._-]+$/
const CATEGORIES = new Set(['agi','ui','usage','theme','model','identity','session','memory','tools','wsl','browser','vision','voice','docs','skill','workflow','git','notify','dev','security','remote','market','fun'])

const [owner, repo, category = 'tools'] = process.argv.slice(2)
if (!owner || !repo) {
  console.error('usage: node scripts/make-market-entry.mjs <githubOwner> <repoName> [category]')
  process.exit(2)
}
if (!OWNER_RE.test(owner) || !REPO_RE.test(repo)) {
  console.error('owner/repo 只能含字母、数字、连字符（repo 另可含 . 与 _）')
  process.exit(2)
}
if (!CATEGORIES.has(category)) {
  console.error(`category 必须是：${[...CATEGORIES].join(' ')}`)
  process.exit(2)
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkgPath = join(root, 'package.json')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const url = `https://github.com/${owner}/${repo}`
pkg.repository = { type: 'git', url: `git+${url}.git` }
pkg.homepage = `${url}#readme`
pkg.bugs = { url: `${url}/issues` }
delete pkg.private
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')

const slug = `${owner}__${repo}`
// YAML 单引号字符串：内部单引号写成两个
const q = (s) => "'" + String(s).replaceAll("'", "''") + "'"
const yml = [
  `url: ${url}`,
  `name: ${owner}/${repo}`,
  `category: ${category}`,
  'description:',
  `  en: ${q('Procurement invoice toolkit: orders, e-invoices, issuing tracker, price comparison, tax verification and monthly reports.')}`,
  `  zh: ${q('采购发票管家：抓电商订单、下载与批量申请电子发票、开票跟踪、订单比价，并把每张发票送国家税务总局查验、留存截图与月度汇编。')}`,
  `icon: ${q(url.replace('github.com', 'raw.githubusercontent.com') + '/main/icon.png')}`,
  '',
].join('\n')
mkdirSync(join(root, 'market'), { recursive: true })
writeFileSync(join(root, 'market', `${slug}.yml`), yml)

console.log(`written market/${slug}.yml`)
console.log(`package.json repository -> ${url}`)
console.log('\n下一步（任选其一）：')
console.log('  1) 把该 yml 放进 awesome-dsh-plugin 仓库 data/plugins/ 并提 PR（一个文件即全部投稿）')
console.log('  2) 先把本仓库推到 GitHub：git init && git add -A && git commit -m "feat: dsh-proc-invoice 0.1.0" && git remote add origin ' + url + '.git && git push -u origin main')
