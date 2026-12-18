// 安装前自检：manifest、patch、host 半导出、浏览器半的契约与**定价表**。
//   node tools/verify.mjs
//
// 定价是这个包里唯一“外部事实”型的数据：它抄错一个数字不会报任何错，只会让用户看到
// 一个看似合理的错误金额。所以下面把官网六个数字逐一钉死——改价时同步改这里即可。
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const problems = []
const notes = []

const fail = (message) => problems.push(message)
const ok = (message) => notes.push(message)

// ── 1. manifest ─────────────────────────────────────────────────────────────
const manifestPath = join(root, 'package.json')
if (!existsSync(manifestPath)) fail('缺少 package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const packageName = manifest.name
if (typeof packageName !== 'string' || packageName.length === 0) fail('package.json 缺少 name')
if (manifest.type !== 'module') fail('package.json 需要 "type": "module"')
if (manifest.private === true) fail('package.json 不应设置 "private": true（该包要发布到 npm）')

const patchRel = manifest?.dsh?.bundle?.patch
if (typeof patchRel !== 'string') fail('package.json 缺少 dsh.bundle.patch')
const clientDecl = manifest?.dsh?.client
if (clientDecl === undefined || clientDecl === null) fail('package.json 缺少 dsh.client（浏览器半不会被加载）')
else {
  if (clientDecl.platform !== 'web') fail('dsh.client.platform 必须是 "web"')
  for (const dependency of ['@deepseek-ai/dsh-api-remotes', '@deepseek-ai/dsh-api-session-controller']) {
    if (!Array.isArray(clientDecl.inject) || !clientDecl.inject.includes(dependency)) {
      fail('dsh.client.inject 缺少客户端插件依赖：' + dependency)
    }
  }
}

for (const [label, rel] of Object.entries({
  主入口: manifest.main,
  'client 入口': manifest?.exports?.['./client'],
  patch: patchRel,
})) {
  if (typeof rel !== 'string') continue
  if (!existsSync(join(root, rel))) fail(label + ' 指向的文件不存在：' + rel)
}
const files = Array.isArray(manifest.files) ? manifest.files : []
for (const required of ['lib', 'cordis.patch.yml']) {
  if (!files.includes(required)) fail('package.json 的 files 缺少 ' + required)
}

// ── 2. patch ────────────────────────────────────────────────────────────────
const patchPath = join(root, patchRel ?? 'cordis.patch.yml')
if (existsSync(patchPath)) {
  const patch = readFileSync(patchPath, 'utf8')
  if (!patch.includes("name: '" + packageName + "'")) fail('cordis.patch.yml 没有插入 name 为 ' + packageName + ' 的行')
  else ok('patch 插入了 ' + packageName)
}

// ── 3. host 半 ──────────────────────────────────────────────────────────────
const host = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
for (const exportName of ['name', 'inject', 'apply']) {
  if (host[exportName] === undefined) fail('lib/index.js 缺少导出：' + exportName)
}
if (host.name !== packageName) fail('lib/index.js 的 name 与包名不一致：' + String(host.name))
if (!Array.isArray(host.inject) || host.inject.length !== 0) fail('lib/index.js 的 inject 应为空数组（webServer 走 ctx.inject 可选获取，不是硬依赖）')
else ok('host 半不硬依赖任何服务（webServer 用 ctx.inject 拿）')

// host 半的核心承诺：**只读**、路由路径与浏览器半一致、且不把消息内容返回出去。
for (const exportName of ['USAGE_ROUTE', 'resolveDshHome', 'normalizeSessionId', 'summarizeUsage', 'isPeakWindow', 'findLogFile', 'buildSessionIndex', 'readLog', 'sessionIdsOf']) {
  if (host[exportName] === undefined) fail('lib/index.js 缺少导出：' + exportName)
}
if (typeof host.USAGE_ROUTE !== 'string' || host.USAGE_ROUTE !== '/plugins/dsh-balance-readout/usage') {
  fail('USAGE_ROUTE 不符：' + String(host.USAGE_ROUTE))
} else ok('精确用量路由：' + host.USAGE_ROUTE)
// 会话 id 必须严格校验：目录名会直接参与路径拼接，`..` 之类绝不能进。
for (const bad of ['../../evil', '..', 'a/b', 'a\\b', '', ' ', 'a'.repeat(200)]) {
  if (host.normalizeSessionId(bad) !== undefined) fail('normalizeSessionId 没有拒绝非法 id：' + JSON.stringify(bad))
}
for (const goodId of ['session-abc123', '9c6ca251-5a02-489f-8b6c-91a3c665ee05']) {
  if (host.normalizeSessionId(goodId) !== goodId) fail('normalizeSessionId 误拒合法 id：' + goodId)
}
if (host.normalizeSessionId('a/b') === undefined && host.normalizeSessionId('..') === undefined) ok('会话 id 校验拒绝路径穿越')
else fail('会话 id 校验太松')

// 时段判定：同一份口径两半共用，且必须接受 epoch 毫秒（分桶时手里只有数字）。
{
  const probe = new Date('2026-03-06T11:00:00+08:00') // 周五 11:00 北京
  const asDate = host.isPeakWindow(probe)
  const asNumber = host.isPeakWindow(probe.getTime())
  if (asDate !== true || asNumber !== true) fail('高峰判定对 Date/毫秒 不一致：' + String(asDate) + '/' + String(asNumber))
  else ok('高峰判定同时接受 Date 与 epoch 毫秒')
  const offpeak = new Date('2026-03-06T12:30:00+08:00')
  if (host.isPeakWindow(offpeak) !== false) fail('12:30 应判为空闲')
  const weekend = new Date('2026-03-07T10:00:00+08:00')
  if (host.isPeakWindow(weekend) !== false) fail('周六应判为空闲')
  ok('时段边界与周末判定正确')
}

// ── 4. 浏览器半 ─────────────────────────────────────────────────────────────
const clientPath = join(root, 'lib', 'client.js')
if (!existsSync(clientPath)) fail('缺少 lib/client.js')
else {
  const source = readFileSync(clientPath, 'utf8')
  try {
    new vm.Script(source, { filename: 'client.js' })
    ok('lib/client.js 语法可解析')
  } catch (error) {
    fail('lib/client.js 语法错误：' + String(error))
  }

  const idMatch = /__ModuleLoader__\.load\(\{\s*id:\s*'([^']+)'/.exec(source)
  if (idMatch === null) fail('lib/client.js 没有以单引号声明 ModuleLoader id')
  else if (idMatch[1] !== packageName) fail('ModuleLoader id 与包名不一致：' + idMatch[1])
  else ok('ModuleLoader id = ' + idMatch[1])

  if (/require\(\s*'@deepseek-ai\//.test(source)) fail('lib/client.js 不应 require 任何 Harness 客户端包')
  else ok('未依赖 Harness 客户端包')

  // 跨插件联动的契约是**纯 HTTP**：只允许以字符串形式出现另一个插件的只读路由路径。
  // 一旦出现 import/require，两个插件就绑死了发布节奏——WorkBuddy 插件没装时这里
  // 会在加载期直接抛错，整套读数（连 DeepSeek 两枚）都会跟着失效，降级就不存在了。
  if (/require\(\s*'dsh-connect-workbuddy|import\s+.*from\s+'dsh-connect-workbuddy/.test(source)) {
    fail('lib/client.js 不得 import/require 另一个插件：联动必须走只读 HTTP 路由（fetch）')
  } else ok('跨插件联动是纯 HTTP（未 require 对方包）')
  if (!source.includes('/plugins/dsh-connect-workbuddy/usage')) {
    fail('lib/client.js 没有引用 WorkBuddy 的只读路由（联动断了？）')
  } else ok('引用 WorkBuddy 只读路由：/plugins/dsh-connect-workbuddy/usage')

  // inject：**只有 slots 是硬依赖**。Cordis 的 inject 是硬依赖，名字缺席时整个插件都不会
  // 激活——账户服务没挂载时，用量那枚胶囊本来还能工作，不该被一起拖下水。所以两个 Remote
  // 命名空间刻意不进 inject，改成运行时用 ctx.get() 可选读取。
  const injectMatch = /const inject = \[([^\]]*)\]/.exec(source)
  if (injectMatch === null) fail('lib/client.js 没有声明 inject 数组')
  else {
    const declared = injectMatch[1].split(',').map((part) => part.trim().replace(/^['"]|['"]$/g, '')).filter((part) => part.length > 0)
    if (!declared.includes('slots')) fail('inject 缺必需服务：slots')
    for (const optional of ['remote.account', 'remote.session', 'remote']) {
      if (declared.includes(optional)) {
        fail('inject 不该含 ' + optional + '：它必须是可选读取（ctx.get），否则该服务缺席时整个插件不激活')
      }
    }
    ok('inject: ' + declared.join(', ') + '（Remote 命名空间走可选读取）')
  }

  // 可选读取的配套实现：serviceOf 必须先试 ctx.get。
  if (!/typeof ctx\.get === 'function'/.test(source)) {
    fail('serviceOf 没有走 ctx.get 可选读取——Remote 服务缺席时整个插件会失效')
  } else ok('serviceOf 走 ctx.get 可选读取')

  // 读取函数必须经 ref 进 effect，否则 slot 的 inject 工厂每轮渲染都产出新函数、
  // effect 每轮重跑，等于每次渲染都发一次余额请求。
  if (!/readBalanceRef/.test(source) || !/\}, \[sessionId\]\);/.test(source)) {
    fail('读取函数没有经 ref 进入 effect：会把每轮渲染变成一次余额请求')
  } else ok('effect 只依赖 sessionId，读取函数走 ref')

  // 槽位：输入卡片下方那条。
  if (!source.includes("'conversation.composer.dock'")) fail('lib/client.js 没有注册 conversation.composer.dock')
  else ok('注册 slot：conversation.composer.dock')

  // 主题令牌白名单（真实存在性以官方样式表为准，不是 Theme.listTokens）。
  // 全部抄自 `@deepseek-ai/dsh-client-ui-chat`：胶囊来自 StatsPills 的样式表，
  // 浮动面板来自 stat-dialog.module.css。
  const knownTokens = new Set([
    '--dsw-alias-border-l2',
    '--dsw-alias-interactive-bg-hover',
    '--dsw-alias-label-caption',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-label-tertiary',
    '--dsw-alias-separator-primary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-state-success-primary',
    '--dsw-elevation-prominent',
    '--dsw-menu-backdrop-filter',
    '--dsw-radius-lg',
    '--dsw-specific-menu',
  ])
  const usedTokens = [...new Set(source.match(/--dsw-[a-z0-9-]+/g) ?? [])]
  const unknown = usedTokens.filter((token) => !knownTokens.has(token))
  for (const token of unknown) fail('用了未确认存在的令牌：' + token)
  if (unknown.length === 0) ok('主题令牌都在白名单内（' + String(usedTokens.length) + ' 个）')

  const hashHits = [...new Set(source.match(/\.[A-Za-z0-9_-]{6,}_[A-Za-z][A-Za-z0-9]*/g) ?? [])]
  if (hashHits.length > 0) fail('用了构建期哈希类名：' + hashHits.join(', '))
  else ok('未使用任何哈希类名')

  if (!source.includes('prefers-reduced-motion')) fail('没有处理 prefers-reduced-motion')
  else ok('动效在 prefers-reduced-motion 下关闭')

  // CSS 大括号配平：样式坏掉不会让 JS 报错，只会静默失效。
  const styleMatch = /const STYLE = \[([\s\S]*?)\]\.join\('\\n'\)/.exec(source)
  if (styleMatch === null) fail('没有找到 STYLE 数组')
  else {
    const css = (styleMatch[1].match(/'[^']*'/g) ?? []).map((part) => part.slice(1, -1)).join('\n')
    const open = (css.match(/\{/g) ?? []).length
    const close = (css.match(/\}/g) ?? []).length
    if (open !== close) fail('CSS 大括号不配平：' + String(open) + ' / ' + String(close))
    else ok('CSS 大括号配平（' + String(open) + ' 组规则）')

    // 外观规格必须与官方那排读数胶囊一致。第一版自绘了「底色 + 边框」，一眼就不像同一套，
    // 所以把这些特征钉死：透明背景、无边框、1px 8px 内边距、官方字号表达式、14px 图标。
    let appearanceOk = true
    const pillRule = /\.dsd-meter-pill \{([\s\S]*?)\}/.exec(css)
    if (pillRule === null) {
      appearanceOk = false
      fail('CSS 里找不到 .dsd-meter-pill 规则')
    } else {
      const rule = pillRule[1]
      if (!/background:\s*0 0/.test(rule)) {
        appearanceOk = false
        fail('胶囊应当是透明背景（background: 0 0），与官方一致')
      }
      if (!/border:\s*none/.test(rule)) {
        appearanceOk = false
        fail('胶囊不应有边框（border: none），与官方一致')
      }
      if (/border:\s*1px solid/.test(rule)) {
        appearanceOk = false
        fail('胶囊出现了实线边框——那正是第一版与官方不一致的地方')
      }
      if (!/padding:\s*1px 8px/.test(rule)) {
        appearanceOk = false
        fail('胶囊内边距应为 1px 8px，与官方一致')
      }
      if (!/color:\s*var\(--dsw-alias-label-tertiary\)/.test(rule)) {
        appearanceOk = false
        fail('胶囊文字色应为 label-tertiary，与官方一致')
      }
    }
    if (!css.includes('--dsh-content-font-size-secondary')) {
      appearanceOk = false
      fail('字号没有复用官方的 --dsh-content-font-size-secondary 表达式')
    }
    if (!/\.dsd-meter-pill svg \{[^}]*width:\s*14px/.test(css)) {
      appearanceOk = false
      fail('胶囊里的图标应为 14×14，与官方一致')
    }
    if (appearanceOk) ok('外观规格与官方读数胶囊一致（透明底 / 无边框 / 1px 8px / 14px 图标）')

    // 点开面板：必须走 portal + role="dialog"，且规格照抄官方 stat-dialog。
    let panelOk = true
    for (const needle of ['ReactDOM.createPortal', "role: 'dialog'", "'aria-haspopup': 'dialog'", 'useLayoutEffect']) {
      if (!source.includes(needle)) {
        panelOk = false
        fail('缺少可点开面板的必要实现：' + needle)
      }
    }
    const panelRule = /\.dsd-meter-panel \{([\s\S]*?)\}/.exec(css)
    if (panelRule === null) {
      panelOk = false
      fail('CSS 里找不到 .dsd-meter-panel 规则')
    } else {
      const rule = panelRule[1]
      for (const [needle, why] of [
        ['position: fixed', '面板必须脱离文档流（fixed）才能贴在按钮上方'],
        ['z-index: 1100', '层级要照官方 stat-dialog 的 1100'],
        ['var(--dsw-specific-menu)', '面板底色要照官方（--dsw-specific-menu）'],
        ['var(--dsw-elevation-prominent)', '面板阴影要照官方（--dsw-elevation-prominent）'],
      ]) {
        if (!rule.includes(needle)) {
          panelOk = false
          fail('面板样式与官方不一致：' + why)
        }
      }
    }
    if (panelOk) ok('点开面板与官方 stat-dialog 同规格（portal / dialog / fixed / z-1100 / 官方底色与阴影）')
  }

  // ── 定价表：官网 https://api-docs.deepseek.com/zh-cn/quick_start/pricing/ ──
  // 每档 `{ offPeak, peak }`，单位「元 / 百万 tokens」。
  const EXPECTED = [
    { model: 'deepseek-flash', tier: 'cacheHit', offPeak: 0.02, peak: 0.04 },
    { model: 'deepseek-flash', tier: 'cacheMiss', offPeak: 1, peak: 2 },
    { model: 'deepseek-flash', tier: 'output', offPeak: 4, peak: 8 },
    { model: 'deepseek-v4-pro', tier: 'cacheHit', offPeak: 0.15, peak: 0.3 },
    { model: 'deepseek-v4-pro', tier: 'cacheMiss', offPeak: 4.5, peak: 9 },
    { model: 'deepseek-v4-pro', tier: 'output', offPeak: 13.5, peak: 27 },
  ]
  let pricingOk = true
  for (const row of EXPECTED) {
    const block = new RegExp("'" + row.model + "':\\s*\\{[\\s\\S]*?" + row.tier + ":\\s*\\{\\s*offPeak:\\s*([0-9.]+),\\s*peak:\\s*([0-9.]+)\\s*\\}")
    const hit = block.exec(source)
    if (hit === null) {
      pricingOk = false
      fail('定价表里找不到 ' + row.model + '.' + row.tier)
      continue
    }
    if (Number(hit[1]) !== row.offPeak || Number(hit[2]) !== row.peak) {
      pricingOk = false
      fail('定价与官网不符：' + row.model + '.' + row.tier
        + '（文件 ' + hit[1] + '/' + hit[2] + '，官网 ' + String(row.offPeak) + '/' + String(row.peak) + '）')
    }
  }
  if (pricingOk) ok('定价表与官网一致（2 个模型 × 3 档 × 峰谷）')

  if (!/const PRICING_MODEL = '(deepseek-flash|deepseek-v4-pro)'/.test(source)) {
    fail('PRICING_MODEL 必须是 PRICING 里的 key')
  } else ok('计价模型显式指定：' + /const PRICING_MODEL = '([^']+)'/.exec(source)[1])
}

// ── 汇总 ────────────────────────────────────────────────────────────────────
for (const line of notes) console.log('  ok  ' + line)
if (problems.length > 0) {
  console.error('\n自检未通过：')
  for (const problem of problems) console.error('  - ' + problem)
  process.exit(1)
}
console.log('\n自检通过：' + packageName + ' 可以安装。')
