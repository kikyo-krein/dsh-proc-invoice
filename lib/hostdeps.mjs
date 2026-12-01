// 宿主工具定义适配层：优先用 DSH 的 defineTool，独立运行时退化为本地空壳。
let cached = null

async function load() {
  if (cached) return cached
  const tries = ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-core']
  for (const spec of tries) {
    try {
      const mod = await import(spec)
      if (mod && typeof mod.defineTool === 'function') {
        cached = { defineTool: mod.defineTool, source: spec }
        return cached
      }
    } catch { /* 宿主未安装该包，继续 */ }
  }
  cached = { defineTool: (spec) => spec, source: 'local-shim' }
  return cached
}

export function defineToolSync() {
  if (cached) return cached.defineTool
  // 同步返回一个可用函数：先给出空壳，后台补上真实实现（注册时只用到 name/parameters）
  load()
  return (spec) => spec
}
