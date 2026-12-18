// 渲染冒烟：用最小 React / document / 定时器替身把读数组件真渲染一遍。
//   node tools/render-smoke.mjs
//
// 覆盖九种数据形态（都成功、余额失败、用量失败、没有会话、Remote 调用失败、两个钱包都为空、
// 多币种、切换会话、点开面板）与挂载/卸载两个时机。这里最容易犯的错是「某一支状态下渲染出
// undefined」——纯静态检查完全看不出来。
//
// 替身本来就有的盲区，这一版补齐了（它们各对应一个真实缺陷）：
//   1. `useEffect` / `useLayoutEffect` 的返回值（清理函数）以前被**直接丢掉**，于是卸载清理、
//      定时器回收从来没被真跑过 —— 现在收集起来，`unmount()` 时逐个执行并断言定时器被清掉；
//   2. `setInterval` 是空函数，轮询分支从不执行 —— 现在记录回调，可以手动触发一轮；
//   3. `document` 没有 `visibilityState`，可见性分支从不执行 —— 现在可切换并可派发事件；
//   4. 元素没有 `getBoundingClientRect`，面板定位（顶边钳制 / 翻转 / 限高）完全没测。
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(root, 'lib', 'client.js'), 'utf8')

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log('  ok  ' + label)
    return
  }
  failures += 1
  console.error('  FAIL ' + label + (detail === undefined ? '' : ' — ' + detail))
}

// ── 替身 ────────────────────────────────────────────────────────────────────
let hookStates = []
let hookIndex = 0
let effectsEnabled = true
/** 组件登记的两个轮询回调（挂载那一轮的 effect 用）。 */
let usagePoll = null
let balancePoll = null
/**
 * **全部**轮询回调，按登记顺序。
 *
 * 早先的替身只留前两个（`if (usagePoll === null) … else balancePoll = fn`），
 * 第三个回调被静默丢掉：WorkBuddy 积分那枚的 120 秒轮询因此从来没被调度过，
 * 「挂载建立了两个定时器」这条断言也就永远看不到它。收进数组之后，几个回调、
 * 各是谁，都数得出来。
 */
const allPolls = []
/** 已经建立但还没卸载的定时器：卸载清理要按对清空。 */
const liveIntervals = new Set()
let nextIntervalId = 1
let intervalCalls = 0
/** clearInterval 收到的 id，用来断言卸载时**确实**把定时器还回去了。 */
const clearedIntervals = new Set()

/**
 * effect 槽位表：**React 是「同一个 effect 重跑前先执行它上一次的清理」**，替身必须照做，
 * 否则每次渲染都往一棵树上挂新的定时器与监听器，卸载清理到底该清几个就说不清了
 * （上一版替身直接把清理函数丢掉，这类泄漏一条都测不出来）。
 *
 * 槽位用「组件实例编号 + hook 序号」做键，保证不同组件实例之间不会互相顶掉清理函数——
 * 上一版用全局递增序号，第一个组件的 effect 会被第二个组件复制，第一轮的定时器
 * 在第二轮就被误当成旧 effect 清掉了。
 */
let effectSlots = new Map()
/** 还活着的清理函数（按登记顺序）：卸载时全部执行。 */
let liveDisposers = []
let disposersRan = 0

/** 跑掉当前还活着的清理函数（等价于 React 卸载）。 */
function runDisposers() {
  const records = liveDisposers
  liveDisposers = []
  effectSlots = new Map()
  for (const record of records) {
    if (record !== null && typeof record.dispose === 'function') {
      record.dispose()
      disposersRan += 1
    }
  }
  return records.length
}

/** 依赖数组比较：与 React 一样，依赖没变就不重跑 effect（`undefined` = 每次都跑）。 */
function sameDeps(a, b) {
  if (a === undefined || b === undefined) return false
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false
  }
  return true
}

/** 一个 effect：先看同一槽位有没有上一次的清理要跑。 */
function runEffect(index, fn, deps) {
  const key = (currentComponent === null ? '?' : currentComponent.key) + '#' + String(index)
  const previous = effectSlots.get(key)
  // 依赖没变（且不是首次）：React 什么都不做，替身也不该重跑——否则每次渲染都会
  // 把刚挂上的定时器/监听器立刻拆掉再挂一遍。
  if (previous !== undefined && previous !== null && sameDeps(previous.deps, deps)) return
  if (previous !== undefined && previous !== null && typeof previous.dispose === 'function') {
    previous.dispose()
    disposersRan += 1
  }
  if (!effectsEnabled || typeof fn !== 'function') {
    effectSlots.set(key, { deps, dispose: null })
    return
  }
  const dispose = fn()
  const record = { deps, dispose: typeof dispose === 'function' ? dispose : null }
  effectSlots.set(key, record)
  // 同时按执行顺序记一份：卸载时**所有**还活着的清理都要跑，不能只跑最后一个依赖版本留下的那个。
  liveDisposers.push(record)
}

/**
 * `useEffect` / `useLayoutEffect` 的回调都**推迟到整棵树渲染完**再执行。
 * 这很关键——`useLayoutEffect` 里的定位代码要读 `ref.current` 量尺寸，而 ref 是在
 * 渲染到那个节点时才绑上去的；遍历中途就执行，会读到还没绑定的 ref，
 * 于是面板位置永远停在测量态（`top: 0`），定位逻辑等于没被测到。
 * 两者的区别保留在**相对顺序**上：layout 先跑（对应 React 的绘制前），passive 后跑。
 */
let pendingLayout = []
let pendingPassive = []

/** 跑掉本次遍历收集到的 effect 回调：先 layout，后 passive。 */
function runPassiveEffects() {
  const layout = pendingLayout
  const passive = pendingPassive
  pendingLayout = []
  pendingPassive = []
  for (const item of layout) item()
  for (const item of passive) item()
}

/** 探针：定位逻辑有没有真的算出位置。 */
function probePlace(element) {
  console.log('  probe place style =', JSON.stringify(element === null ? null : element.props.style))
}

/**
 * hook 替身：**状态按组件实例分开**，与 React 一样。
 * 早先所有组件共用一个 hookStates 数组，`MeterPill` 的两个实例会各自复制一份
 * `BalanceMeter` 的状态槽——于是「第三个槽是 openPill」这种测试手法连的是别人的状态。
 * 这里按「组件在树里的路径」分配空间：根（BalanceMeter）用全局 hookStates，
 * 其余组件各用一份私有空间。
 *
 * setter 是**稳定引用**（与 React 一致）：否则 `MeterPill` 那个把 `setOpenPill`
 * 写进依赖数组的 effect 每次渲染都会重跑。
 */
function makeSpace() {
  const space = []
  const setters = []
  return {
    space,
    reset() {
      space.length = 0
    },
    useState(index, initial) {
      if (!(index in space)) space[index] = typeof initial === 'function' ? initial() : initial
      if (setters[index] === undefined) {
        // 与 React 一样支持**函数式更新**：`setPos(previous => ...)`。
        // 早先的替身直接把参数存进去，于是 state 里躺着的是一个函数，样式自然全错。
        setters[index] = (value) => {
          space[index] = typeof value === 'function' ? value(space[index]) : value
        }
      }
      return [space[index], setters[index]]
    },
  }
}

/** 当前正在渲染的函数组件实例信息（含它在树里的唯一标识，用作稳定的实例键）。 */
let currentComponent = null
let spaceTable = {}
/** 每次遍历开始时清空：给「同一父节点下的同类组件」编号用。 */
let siblingNames = new Map()
/** 根组件（BalanceMeter）的稳定 setter 表，与 hookStates 对应。 */
let rootSetters = []

const ReactMock = {
  createElement(type, props, ...children) {
    return { type, props: Object.assign({}, props, { children }) }
  },
  useState(initial) {
    const slot = hookIndex
    hookIndex += 1
    return currentComponent.useState(slot, initial)
  },
  useCallback(fn) {
    hookIndex += 1
    return fn
  },
  useEffect(fn, deps) {
    const index = hookIndex
    hookIndex += 1
    const key = (currentComponent === null ? '?' : currentComponent.key) + '#' + String(index)
    // 已经登记过同一个 effect 且依赖没变：什么都不做（与 runEffect 的判定保持一致）。
    const previous = effectSlots.get(key)
    if (previous !== undefined && previous !== null && sameDeps(previous.deps, deps)) return
    pendingPassive.push(() => runEffect(index, fn, deps))
  },
  useLayoutEffect(fn, deps) {
    const index = hookIndex
    hookIndex += 1
    const key = (currentComponent === null ? '?' : currentComponent.key) + '#' + String(index)
    const previous = effectSlots.get(key)
    if (previous !== undefined && previous !== null && sameDeps(previous.deps, deps)) return
    pendingLayout.push(() => runEffect(index, fn, deps))
  },
  useRef(value) {
    hookIndex += 1
    return { current: value }
  },
}

/** react-dom 替身：portal 直接把子树交回遍历器。 */
const ReactDOMMock = {
  createPortal: (children) => children,
}

const styleElements = []
/** 文档事件监听器：以前是空函数，`visibilitychange` 分支因此从没被执行过。 */
const documentListeners = new Map()
let visibilityState = 'visible'
const documentMock = {
  getElementById: (id) => styleElements.find((element) => element.id === id) ?? null,
  createElement: () => ({ id: '', textContent: '' }),
  head: { appendChild: (element) => styleElements.push(element) },
  body: {},
  addEventListener: (type, handler) => {
    const list = documentListeners.get(type) ?? []
    list.push(handler)
    documentListeners.set(type, list)
  },
  removeEventListener: (type, handler) => {
    const list = (documentListeners.get(type) ?? []).filter((item) => item !== handler)
    documentListeners.set(type, list)
  },
  get visibilityState() {
    return visibilityState
  },
}

/** 每个元素都要能量尺寸：定位逻辑读的是 `getBoundingClientRect`。 */
const PANEL_RECT = { left: 0, top: 0, width: 240, height: 120 }
let anchorRect = { left: 100, top: 500, width: 80, height: 20 }
/** 量尺寸：面板用它自己的尺寸，其余元素都当作触发按钮（锚点）。 */
const rectOf = (className) => (className === 'dsd-meter-panel' ? PANEL_RECT : anchorRect)
/**
 * 真实 `DOMRect` 除了 left/top/width/height 还有 right/bottom，
 * 定位逻辑要用 `anchor.bottom`；替身必须一起给，否则算出来是 NaN。
 */
function domRect(rect) {
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
  }
}

/** window 替身：面板定位要读视口尺寸，并注册 resize/scroll。 */
const windowListeners = new Map()
const windowMock = {
  innerWidth: 1440,
  innerHeight: 900,
  addEventListener: (type, handler) => {
    const list = windowListeners.get(type) ?? []
    list.push(handler)
    windowListeners.set(type, list)
  },
  removeEventListener: (type, handler) => {
    const list = (windowListeners.get(type) ?? []).filter((item) => item !== handler)
    windowListeners.set(type, list)
  },
}

/** ResizeObserver 替身：记录 observe / disconnect，并留下回调供测试触发。 */
let resizeObservers = 0
let resizeObserved = 0
let resizeDisconnected = 0
const resizeCallbacks = []
class ResizeObserverMock {
  constructor(callback) {
    resizeObservers += 1
    resizeCallbacks.push(callback)
  }
  observe() {
    resizeObserved += 1
  }
  disconnect() {
    resizeDisconnected += 1
  }
}

/**
 * Date 替身：`new Date()` 返回被钉死的一刻，用来测 `isPeakWindow` 的边界；
 * `new Date(参数)` 照旧走真实实现。仅在宿主机时区等于北京时间（UTC+8）时启用——
 * 被测实现用 `getTimezoneOffset()` 反推北京时间，只有在 UTC+8 机器上才等价于真实行为。
 */
const HOST_IS_BEIJING = new Date().getTimezoneOffset() === -480
const RealDate = Date
let fixedNowMs = null
class DateMock extends RealDate {
  constructor(...args) {
    if (args.length === 0 && fixedNowMs !== null) super(fixedNowMs)
    else super(...args)
  }
}

const loaded = []
/**
 * 沙箱里的 `window` 必须**动态**读 `windowMock` 的尺寸：`Object.assign` 只是当时的快照，
 * 场景 8 改视口尺寸（矮视口）就不会生效，定位断言会全部落空。
 */
const sandboxWindow = {
  __ModuleLoader__: { load: (definition) => loaded.push(definition) },
  addEventListener: (type, handler) => windowMock.addEventListener(type, handler),
  removeEventListener: (type, handler) => windowMock.removeEventListener(type, handler),
}
Object.defineProperty(sandboxWindow, 'innerWidth', { get: () => windowMock.innerWidth })
Object.defineProperty(sandboxWindow, 'innerHeight', { get: () => windowMock.innerHeight })

/**
 * WorkBuddy 积分那条只读路由的替身。
 *
 * 组件通过 `fetch('/plugins/dsh-connect-workbuddy/usage?region=…')` 读另一个插件，
 * 沙箱里没有 `fetch` 时那条路径会直接落到「环境不支持」，于是 WorkBuddy 的四个
 * 分支（成功 / 未登录 / 路由不存在 / 余额查询失败）一条都测不到。
 *
 * `fetchPlan` 由每个场景自己设定：
 *   * `null`（默认）→ 当成另一个插件没装：404，且 `json()` 也拒绝；
 *   * `{ kind: 'body', body }` → 200 + 指定 JSON 文档；
 *   * `{ kind: 'throw' }` → 网络层失败（`TypeError: Failed to fetch`）；
 *   * `{ kind: 'html' }` → 200 但返回的不是 JSON（SPA 回退成 HTML）；
 *   * `{ kind: 'pending' }` → 永不落地，用来测「读取中」。
 */
let fetchCalls = 0
const fetchUrls = []
let fetchPlan = null

/**
 * 精确用量路由（本插件自己的 host 半）的替身计划。
 *
 * 与 `fetchPlan` **分开两套**：`fetchCalls` 一直被用来度量「WorkBuddy 路由被请求了几次」
 * （那几项纪律断言的意义就在于此）。精确路由是另一条通道，混进同一个计数器会把
 * 「WB 请求次数」这件事测糊掉，所以这里单独计数。
 */
let exactPlan = null
let exactCalls = 0

/**
 * 消耗账本路由（`/plugins/dsh-connect-workbuddy/consumption`）的替身计划。
 *
 * 与 `fetchPlan` 也**分开一套**：`fetchPlan` 的 body 是 WB usage 路由的文档形状
 * （`status`/`credits`/`models`），账本路由拿到它会在形状校验上失败，所有场景就都
 * 落在「估算兜底」——新功能的主路径一条都测不到。单独一套计划才能把「账本读到」
 * 「账本说没有本会话」「503」「形状不符」逐个摆出来。
 */
let consumptionPlan = null
let consumptionCalls = 0

function fetchMock(url, init) {
  const target = String(url)
  if (target.startsWith('/plugins/dsh-connect-workbuddy/consumption')) {
    consumptionCalls += 1
    const plan = consumptionPlan
    if (plan === null) {
      // 默认「宿主是没带账本路由的旧构建」：404。这是 15a 等现有场景的既定背景，
      // 改了它会让「估算兜底」的主断言失效——所以默认值保持 404，新计划只在显式设定时生效。
      return Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
      })
    }
    if (plan.kind === 'throw') return Promise.reject(new TypeError('Failed to fetch'))
    if (plan.kind === 'pending') return new Promise(() => {})
    if (plan.kind === 'html') {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
      })
    }
    if (plan.kind === 'status') return Promise.resolve({ ok: false, status: plan.code, json: () => Promise.reject(new SyntaxError('x')) })
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(plan.body) })
  }
  if (target.startsWith('/plugins/dsh-balance-readout/usage')) {
    exactCalls += 1
    const plan = exactPlan
    if (plan === null) {
      // 默认「host 半没装」：404 + HTML 回退。这正是真实世界里最该被测到的降级路径。
      return Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
      })
    }
    if (plan.kind === 'throw') return Promise.reject(new TypeError('Failed to fetch'))
    if (plan.kind === 'pending') return new Promise(() => {})
    if (plan.kind === 'html') {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
      })
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(plan.body) })
  }

  fetchCalls += 1
  fetchUrls.push(target)
  if (fetchPlan === null) {
    return Promise.resolve({
      ok: false,
      status: 404,
      json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
    })
  }
  if (fetchPlan.kind === 'throw') return Promise.reject(new TypeError('Failed to fetch'))
  if (fetchPlan.kind === 'pending') return new Promise(() => {})
  if (fetchPlan.kind === 'html') {
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
    })
  }
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(fetchPlan.body) })
}

const sandbox = {
  window: sandboxWindow,
  document: documentMock,
  console,
  fetch: fetchMock,
  // 轮询替身：不真调度（否则 node 进程不会退出），但记下回调与存活状态。
  // 组件按「先用量、后余额、最后 WorkBuddy 积分」的顺序注册间隔，据此把回调分开放。
  setInterval: (fn) => {
    const id = nextIntervalId
    nextIntervalId += 1
    liveIntervals.add(id)
    intervalCalls += 1
    allPolls.push(fn)
    if (usagePoll === null) usagePoll = fn
    else if (balancePoll === null) balancePoll = fn
    return id
  },
  clearInterval: (id) => {
    clearedIntervals.add(id)
    liveIntervals.delete(id)
  },
  setTimeout,
  clearTimeout,
  navigator: { language: 'zh-CN' },
  ResizeObserver: ResizeObserverMock,
  Date: HOST_IS_BEIJING ? DateMock : RealDate,
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(source, sandbox)

check('模块通过 ModuleLoader 注册', loaded.length === 1, '注册次数 ' + String(loaded.length))
const plugin = loaded[0].factory((id) => {
  if (id === 'react') return ReactMock
  if (id === 'react-dom') return ReactDOMMock
  throw new Error('浏览器半不应 require：' + id)
})

const registrations = []
/** 场景 6 用它喂各种投影形状：`remote.session.projections` 的返回值。 */
let projectionPayload = null
/**
 * 场景 7–13 用它喂余额：`remote.account.getBalance` 的返回值。
 * 注意真实 `readBalance` 走的是 `ctx.get('remote.account')` → `getBalance()`，
 * 早先的替身只有 `remote.session`，于是「真实读余额」这条路一次都没被测过——
 * 所有余额用例都塞了自定义 `readBalance`，连形状喂错都发现不了。
 */
let accountPayload = { ok: true, value: [], bonusWallets: [] }
/** 设成 Promise 就模拟「迟迟不返回」，用来测挂载瞬间的「读取中」。 */
let accountPending = null
const accountCalls = []
const ctx = {
  effect: (fn) => {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  get: (key) => (key === 'remote.account' ? ctx['remote.account'] : undefined),
  slots: {
    inject: (_key, callback) => callback(),
    register: (config, Component) => {
      registrations.push({ config, Component })
      return () => {}
    },
  },
  'remote.account': {
    getBalance: (request) => {
      accountCalls.push(request)
      return accountPending !== null ? accountPending : Promise.resolve(accountPayload)
    },
  },
  'remote.session': {
    // 传函数时按入参分派：子智能体场景要给不同的 sessionId 返回不同的投影。
    projections: (input) => Promise.resolve(typeof projectionPayload === 'function' ? projectionPayload(input) : projectionPayload),
  },
}
plugin.apply(ctx)

check('注入了一段样式', styleElements.length === 1 && styleElements[0].textContent.includes('.dsd-meter'))
check('注册了一个 slot', registrations.length === 1, '实际 ' + String(registrations.length))
const slot = registrations[0]
check('注册到 composer.dock', slot.config.name === 'conversation.composer.dock' && slot.config.id === 'balance-meter')

/**
 * 渲染中带 `ref` 的节点，按出现顺序收集。
 * 组件靠 `rootRef.current` / `panelRef.current` 量尺寸，不绑定它们定位逻辑永远不会执行。
 * 这里保存的是 **ref 对象本身**（不是某一轮的节点快照）——重新渲染会产生新的元素对象，
 * 读 `.current` 才能拿到最新那一份（比如定位后的样式）。
 */
const refObjects = []
/** ref 对象 → 它的类名（用来按类名找节点）。 */
const refClassNames = new WeakMap()

/** 按类名取**最后登记**的节点：同一个场景里可能有多个同类 ref（旧场景遗留 + 当前），最近的那个才是有效的。 */
function refByClass(className) {
  for (let i = refObjects.length - 1; i >= 0; i -= 1) {
    const ref = refObjects[i]
    if (refClassNames.get(ref) === className && ref.current !== null && ref.current !== undefined) return ref.current
  }
  return null
}

/**
 * 深度遍历渲染树，任何 undefined 组件类型都算失败。
 *
 * 顺带做两件替身必须做的事：
 *   * 把 `ref` 绑到节点上——组件靠 `rootRef.current` / `panelRef.current` 量尺寸，不绑就是 null，
 *     定位逻辑永远不会执行；
 *   * 数组子节点的 path 带上 key 或下标，免得同一个子组件被遍历两次时路径重名、ref 互相覆盖。
 */
function walkTree(node, path, found) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (typeof node === 'string' || typeof node === 'number') {
    found.text += String(node) + ' '
    return
  }
  if (Array.isArray(node)) {
    node.forEach((child, index) => walkTree(child, path + '[' + String(child?.props?.key ?? index) + ']', found))
    return
  }
  if (typeof node.type === 'undefined') throw new Error('undefined 组件类型 @ ' + path)
  if (typeof node.type !== 'string' && typeof node.type !== 'function') {
    throw new Error('非法组件类型 ' + String(node.type) + ' @ ' + path)
  }
  found.nodes += 1
  if (typeof node.props?.title === 'string') found.titles.push(node.props.title)
  if (typeof node.type === 'function') {
    // 组件实例用**位置 + 同类序号**标识：同一个父节点下的两个 `MeterPill` 必须分开，
    // 否则它们共用一份状态空间——后渲染的那个会顶掉前一个的 state（面板位置就是 state，
    // 于是读到的永远是另一枚胶囊的位置）。
    const name = node.type.name || 'anonymous'
    const parentPath = path.replace(/\/[^/]*$/, '')
    const ordinal = siblingNames.get(parentPath + '/' + name) ?? 0
    siblingNames.set(parentPath + '/' + name, ordinal + 1)
    const key = parentPath + '/' + name + '#' + String(ordinal)
    const isRoot = currentComponent === null
    if (!isRoot && spaceTable[key] === undefined) spaceTable[key] = makeSpace()
    const previousComponent = currentComponent
    const previousIndex = hookIndex
    currentComponent = {
      key,
      useState: isRoot ? (index, initial) => {
        if (!(index in hookStates)) hookStates[index] = typeof initial === 'function' ? initial() : initial
        if (rootSetters[index] === undefined) {
          // 同样支持函数式更新。
          rootSetters[index] = (value) => {
            hookStates[index] = typeof value === 'function' ? value(hookStates[index]) : value
          }
        }
        return [hookStates[index], rootSetters[index]]
      } : (index, initial) => spaceTable[key].useState(index, initial),
    }
    hookIndex = 0
    walkTree(node.type(node.props ?? {}), key, found)
    hookIndex = previousIndex
    currentComponent = previousComponent
    return
  }
  const ref = node.props?.ref
  if (ref !== null && typeof ref === 'object') {
    // 每一轮渲染都把节点对象换成最新的那一份：内联样式（定位结果）就在 props.style 上。
    ref.current = {
      type: node.type,
      className: node.props.className ?? '',
      props: node.props,
      // 定位逻辑要量尺寸：没有这个方法，`place()` 会直接抛错，位置永远停在测量态。
      getBoundingClientRect: () => domRect(rectOf(node.props.className ?? '')),
    }
    if (!refClassNames.has(ref)) {
      refObjects.push(ref)
      refClassNames.set(ref, node.props.className ?? '')
    }
  }
  if (node.type === 'svg') found.icons += 1
  if (node.props?.role === 'dialog') found.dialogs += 1
  if (node.props?.['aria-expanded'] === true) found.expanded += 1
  walkTree(node.props?.children, path + '/' + node.type, found)
}

/** 执行所有登记的清理函数（等价于 React 卸载）。 */
function unmount() {
  return runDisposers()
}

/** 以给定 props 渲染一次根组件（经过 walkTree，ref 与组件上下文才会被正确设置）。 */
function renderComponent(props, label, found) {
  currentComponent = null
  hookIndex = 0
  // 每轮遍历重新编号「同类组件」，保证同一个实例每轮拿到同一个键。
  siblingNames = new Map()
  pendingLayout = []
  pendingPassive = []
  try {
    walkTree({ type: slot.Component, props }, 'root', found)
  } finally {
    // 即使渲染途中抛错，也把已排队的 useEffect 收尾，免得污染下一个场景。
    runPassiveEffects()
  }
}

/** 把 hook 状态挖空，等价于「换一个组件实例重新挂载」。 */
function freshStates() {
  // 真实 React 会先卸载旧树：留下的定时器/监听器要按对清掉，effect 槽也要清空，
  // 否则下一个场景会命中上一个场景的 effect 记录（依赖相同就跳过），读取函数根本不会被调用。
  runDisposers()
  hookStates = []
  rootSetters = []
  resetSpaceTable()
}

/** 清掉所有子组件的私有状态空间（逐个原地清空，保持引用稳定）。 */
function resetSpaceTable() {
  for (const key of Object.keys(spaceTable)) spaceTable[key].reset()
}

/**
 * 渲染两轮：第一轮触发挂载 effect（组件据此发起两次读取），等微任务落地后
 * 第二轮才是用户看到的画面。`unmount()` 交给调用方，用来验证清理。
 */
async function render(label, props) {
  const injected = slot.config.inject()
  freshStates()
  effectsEnabled = true
  refObjects.length = 0
  // props 里给了读取函数就用它（测试替身），否则用 slot 注入的真实实现。
  const full = Object.assign({}, injected, props)
  const mount = { nodes: 0, text: '', titles: [], icons: 0, dialogs: 0, expanded: 0 }
  try {
    renderComponent(full, label + '(挂载)', mount)
  } catch (error) {
    failures += 1
    // 带上堆栈：只打 message 时，`xxx is not defined` 这种根本看不出是哪一行。
    console.error('  FAIL ' + label + ' 挂载渲染抛错 — ' + String(error && error.message ? error.message : error))
    if (error && typeof error.stack === 'string') {
      console.error(String(error.stack).split('\n').slice(0, 6).join('\n'))
    }
    return { mount: null, settled: null, unmount }
  }
  // 读取函数是 async（内部还 await 了 Remote），一次 setTimeout(0) 只够让出一轮宏任务，
  // 多级微任务链落不了地——金额会一直停在「读取中」。这里连续让出若干轮，直到 state 稳定。
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  // 第二轮渲染必须**保持 effect 开启**，这不是疏忽而是必须复刻的一步真实 React 行为：
  // WorkBuddy 那个 effect 依赖 `[wbRegion]`，而挂载第一轮时用量还没读到、`wbRegion` 是
  // null，effect 直接 return——真实 React 会在 `setUsageState` 触发的重渲染里重跑它，
  // 这时区域才变成 'cn'，请求才发得出去。早先把这一轮的 effect 关掉，WB 路径在替身里
  // 就成了一条永远走不到的死路（fetch 一次都不会发生）。依赖没变的旧 effect 在这一轮
  // 会因为 `sameDeps` 跳过，所以只有这条新路径受影响。
  const settled = { nodes: 0, text: '', titles: [], icons: 0, dialogs: 0, expanded: 0 }
  try {
    renderComponent(full, label, settled)
  } catch (error) {
    failures += 1
    console.error('  FAIL ' + label + ' 渲染抛错 — ' + String(error && error.message ? error.message : error))
    return { mount, settled: null, unmount }
  }
  // 依赖补注册的那次 effect 可能又发起了读取（WB 的 fetch），同样让微任务落地，
  // 然后渲染一次**终态**：这才是用户实际看到的画面。
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  const final = { nodes: 0, text: '', titles: [], icons: 0, dialogs: 0, expanded: 0 }
  try {
    renderComponent(full, label + '(终态)', final)
    // 对调用方呈现「最终画面」：把终态覆盖进 settled。对既有场景两者内容一致
    //（state 早已稳定，第三轮与第二轮相同）；对 WB 场景，终态才带得出余额数字。
    Object.assign(settled, final)
    return { mount, settled, unmount }
  } catch (error) {
    failures += 1
    console.error('  FAIL ' + label + ' 终态渲染抛错 — ' + String(error && error.message ? error.message : error))
    if (process.env.WB_DEBUG === '1') console.error(error && error.stack)
    return { mount, settled: null, unmount }
  }
}

/**
 * 「点开某一枚胶囊」后的渲染：组件的第三个 hook 槽就是 openPill，直接把它设成目标胶囊
 * 等价于点了那枚按钮——测的是真实的展开分支，而不是伪造一次 DOM 点击。
 *
 * 面板位置是在 `useLayoutEffect` 里 `setState` 出来的，**setState 会再触发一轮渲染**，
 * 真实的 DOM 样式要那一轮才会应用。替身没有调度器，所以这里手动补一轮同步渲染，
 * 否则读到的永远是初始的测量样式（`top: 0`），顶边钳制根本测不到。
 */
function renderExpanded(props, label, pill) {
  hookStates[2] = pill
  refObjects.length = 0
  effectsEnabled = true
  const found = { nodes: 0, text: '', titles: [], icons: 0, dialogs: 0, expanded: 0 }
  // 注入的读取函数必须被 props 覆盖，否则展开这一轮会退回真实实现（读的是替身的投影桩）。
  const full = Object.assign({}, slot.config.inject(), props)
  renderComponent(full, label, found)
  effectsEnabled = false
  // 定位是在 layout effect 里 setState 出来的，setState 会再触发一轮渲染；这里补上那一轮，
  // 让 DOM 上出现最终样式（替身没有调度器，不补就只能读到初始的测量样式）。
  renderComponent(full, label + '(定位后)', { nodes: 0, text: '', titles: [], icons: 0, dialogs: 0, expanded: 0 })
  return found
}

/** 预热一轮（让金额落地）后展开某一枚胶囊，返回该次渲染的汇总。 */
async function renderPanel(label, props, pill) {
  await render(label + '(预热)', props)
  // 第二轮渲染会把组件上下文重置，这里再展开一次即可。
  return renderExpanded(props, label, pill)
}

/**
 * 真实 `remote.account.getBalance` 的返回形状：
 * `{ status: 'ready', value: Wallet[], bonusWallets: Wallet[] }`，`balance` 是字符串。
 * 而不是组件内部的中间结构——否则测的是自己编的接口。
 */
const balanceReady = (paid, bonus) => Promise.resolve({
  status: 'ready',
  value: paid === null ? [] : [paid],
  bonusWallets: bonus === null ? [] : [bonus],
})

/** 按官网价目表复算金额（元）：用来给随「当前时段」变化的断言算期望值。 */
const FLASH_PRICE = { cacheHit: { offPeak: 0.02, peak: 0.04 }, cacheMiss: { offPeak: 1, peak: 2 } }
function expectedCost(totals) {
  const peak = [9, 10, 11, 14, 15, 16, 17].includes(new Date().getHours())
    && new Date().getDay() !== 0 && new Date().getDay() !== 6
  const miss = (totals.uncachedInputTokens ?? 0) + (totals.cacheWriteTokens ?? 0)
  const hit = totals.cacheReadTokens ?? 0
  return ((hit / 1e6) * (peak ? FLASH_PRICE.cacheHit.peak : FLASH_PRICE.cacheHit.offPeak))
    + ((miss / 1e6) * (peak ? FLASH_PRICE.cacheMiss.peak : FLASH_PRICE.cacheMiss.offPeak))
}

// ── 场景 1：余额与用量都成功 ────────────────────────────────────────────────
{
  accountPayload = balanceReady({ currency: 'CNY', balance: '15.00' }, { currency: 'CNY', balance: '5' })
  const { settled, unmount: teardown } = await render('成功态', {
    sessionId: 'session-0001',
    readUsage: () => Promise.resolve({
      ok: true,
      totals: { uncachedInputTokens: 145297, outputTokens: 82118, cacheReadTokens: 13892096, cacheWriteTokens: 0 },
    }),
  })
  const listenersBefore = (documentListeners.get('visibilitychange') ?? []).length
  check('成功态渲染不抛错', settled !== null && settled.nodes > 0)
  check('渲染出余额（充值 + 赠送）', settled !== null && settled.text.includes('余额 ¥20.00'), settled === null ? '' : settled.text.trim().slice(0, 80))
  check('渲染出本对话消耗', settled !== null && /本对话 ≈?¥\d+\.\d{3}/.test(settled.text), settled === null ? '' : settled.text.trim().slice(0, 80))
  check('没有悬停提示（与官方胶囊一致）', settled !== null && settled.titles.length === 0, settled === null ? '' : settled.titles.join(' | ').slice(0, 60))
  check('三枚胶囊各带一个图标（余额 / 本对话 / 时段）', settled !== null && settled.icons === 3, settled === null ? '' : String(settled.icons))

  // 卸载清理：这一组以前完全没跑过（清理函数被替身丢掉了），定时器泄漏不会有任何症状。
  const created = nextIntervalId - 1
  teardown()
  check('挂载建立了两个轮询定时器', created === 2 && intervalCalls === 2,
    '建立 ' + String(created) + ' / 调用 ' + String(intervalCalls))
  check('挂载只注册一个 visibilitychange 监听', listenersBefore === 1, '实际 ' + String(listenersBefore))
  check('卸载时把两个定时器都还回去了', clearedIntervals.size === 2,
    'clearInterval 收到 ' + String(clearedIntervals.size) + ' 个：' + [...clearedIntervals].join(','))
  check('卸载后没有残留的定时器', liveIntervals.size === 0, '残留 ' + String(liveIntervals.size))
  check('卸载后 visibilitychange 监听器被移除', (documentListeners.get('visibilitychange') ?? []).length === 0)
}

// ── 场景 2：挂载瞬间（两次读取都还没回来）────────────────────────────────────
{
  accountPending = new Promise(() => {})
  const { mount, settled } = await render('加载态', {
    sessionId: 'session-0001',
    readUsage: () => new Promise(() => {}),
  })
  accountPending = null
  check('挂载瞬间渲染不抛错', mount !== null && mount.nodes > 0)
  check('挂载瞬间显示读取中', mount !== null && mount.text.includes('读取中'))
  check('就绪后仍不抛错', settled !== null && settled.nodes > 0)
}

// ── 场景 3：余额失败（未登录 / 凭据失效）────────────────────────────────────
{
  // Remote 返回 null = 没登录：这一支与「Remote 自己报失败」必须分开。
  accountPayload = null
  const { settled } = await render('余额失败', {
    sessionId: 'session-0001',
    readUsage: () => Promise.resolve({ ok: true, totals: { outputTokens: 1000 } }),
  })
  check('余额失败时写明原因而不是 0', settled !== null && settled.text.includes('余额 未登录'), settled === null ? '' : settled.text.trim().slice(0, 60))
  check('余额失败不影响用量显示', settled !== null && /本对话 ≈?¥/.test(settled.text), settled === null ? '' : settled.text.trim().slice(0, 60))
  check('失败时也没有悬停提示', settled !== null && settled.titles.length === 0)
}

// ── 场景 4：用量失败 + 没有选中会话 ─────────────────────────────────────────
{
  accountPayload = balanceReady({ currency: 'CNY', balance: '0' }, null)
  const { settled } = await render('无会话', {
    readUsage: () => Promise.resolve({ ok: false, reason: '还没有选中的会话' }),
  })
  check('没有会话时写明原因', settled !== null && settled.text.includes('本对话 无会话'), settled === null ? '' : settled.text.trim().slice(0, 60))
  check('余额为零时渲染 0.00', settled !== null && settled.text.includes('余额 ¥0.00'), settled === null ? '' : settled.text.trim().slice(0, 60))
  check('无会话时也没有悬停提示', settled !== null && settled.titles.length === 0)
}

// ── 场景 5：点开面板 ────────────────────────────────────────────────────────
{
  accountPayload = balanceReady({ currency: 'CNY', balance: '15.00' }, { currency: 'CNY', balance: '5' })
  const props = {
    sessionId: 'session-0001',
    readUsage: () => Promise.resolve({
      ok: true,
      totals: { uncachedInputTokens: 145297, outputTokens: 82118, cacheReadTokens: 13892096, cacheWriteTokens: 0 },
    }),
  }
  const { settled } = await render('面板预热', props)
  check('预热后已显示金额', settled !== null && settled.text.includes('余额 ¥20.00'), settled === null ? '' : settled.text.trim().slice(0, 60))
  check('未点开时没有面板', settled !== null && settled.dialogs === 0)

  // 组件的前三个 hook 槽依次是 balance / usageState / openPill，把第三槽设成 'balance'
  // 等价于点了余额那枚胶囊——测的是真实的展开分支，而不是伪造一次 DOM 点击。
  const found = await renderPanel('面板展开', props, 'balance')
  check('面板展开渲染不抛错', found.nodes > 0)
  check('面板带 dialog 语义', found.dialogs === 1, 'dialog 数 ' + String(found.dialogs))
  check('触发按钮 aria-expanded 为 true', found.expanded === 1, '展开数 ' + String(found.expanded))
  check('面板标题为「账户余额」', found.text.includes('账户余额'))
  check('面板列出充值 / 赠送 / 合计', found.text.includes('充值余额') && found.text.includes('赠送余额') && found.text.includes('可用合计'))
  check('面板金额正确', found.text.includes('¥15.00') && found.text.includes('¥5.00') && found.text.includes('¥20.00'))
}

// ── 场景 6：投影形状兼容（`readUsage` 的真实实现）────────────────────────────
// 这一组是为一个真实故障加的：面板曾经一直显示「投影里没有 token 用量」。
// 根因是 `session.projections` 返回 `{ asOfSeq, values }`，而 `values` 在 typert 描述符里是
// 开放 record，投影名不在 schema 里——包装层数只能运行时认。所以这里把各种形状都喂一遍。
{
  const injected = slot.config.inject()
  const totals = { uncachedInputTokens: 145297, outputTokens: 82118, cacheReadTokens: 13892096, cacheWriteTokens: 0 }
  const cases = [
    ['totals 直挂', { asOfSeq: 1, values: { tokenUsage: { totals } } }, true],
    ['val.totals 包装', { asOfSeq: 1, values: { tokenUsage: { val: { totals } } } }, true],
    ['已剥壳（tokenUsage 就是合计）', { asOfSeq: 1, values: { tokenUsage: totals } }, true],
    ['val 已剥壳', { asOfSeq: 1, values: { tokenUsage: { val: totals } } }, true],
    ['投影名不同，按特征兜底', { asOfSeq: 1, values: { 某个别的投影名: totals } }, true],
    ['外层多包一层 value', { value: { asOfSeq: 1, values: { tokenUsage: { totals } } } }, true],
    ['没有用量投影', { asOfSeq: 1, values: { title: 'x', modelSelection: {} } }, false],
    ['返回空值', null, false],
  ]
  for (const [label, payload, expectOk] of cases) {
    projectionPayload = payload
    const result = await injected.readUsage('session-0001')
    check('投影形状兼容：' + label, result.ok === expectOk, JSON.stringify(result).slice(0, 140))
  }

  // 挖不到时要说清「收到了什么」，否则线上只能靠猜。
  projectionPayload = { asOfSeq: 1, values: { title: 'x' } }
  const missing = await injected.readUsage('session-0001')
  check('失败原因带上实际形状', missing.ok === false && missing.reason.includes('values 里有'), String(missing.reason).slice(0, 120))

  // 没有选中会话时不去调投影。
  const noSession = await injected.readUsage(void 0)
  check('没有会话时直接返回原因', noSession.ok === false && noSession.reason.includes('还没有选中'), String(noSession.reason))
}

// ── 场景 7：卸载清理、可见性、轮询（替身以前完全没跑过这三条分支）──────────
{
  const state = { usageCalls: 0 }
  accountPayload = balanceReady({ currency: 'CNY', balance: '8' }, null)
  const callsBefore = accountCalls.length
  const { settled, unmount: teardown } = await render('时序', {
    sessionId: 'session-0001',
    readUsage: () => {
      state.usageCalls += 1
      return Promise.resolve({ ok: true, totals: { outputTokens: 1000 } })
    },
  })
  check('挂载渲染不抛错', settled !== null && settled.nodes > 0)
  check('挂载时余额读了一次', accountCalls.length - callsBefore === 1,
    '余额 ' + String(accountCalls.length - callsBefore) + ' 次')
  check('挂载时用量读了一次', state.usageCalls === 1, '用量 ' + String(state.usageCalls) + ' 次')

  check('注册了 visibilitychange 监听', (documentListeners.get('visibilitychange') ?? []).length === 1,
    String((documentListeners.get('visibilitychange') ?? []).length))

  // 切到后台：轮询不该再打到 Platform。
  visibilityState = 'hidden'
  const beforeHidden = accountCalls.length
  balancePoll()
  check('页面在后台时轮询跳过余额', accountCalls.length === beforeHidden,
    '后台仍请求 ' + String(accountCalls.length - beforeHidden) + ' 次')

  // 切回前台：必须立刻补一次，而不是干等下一个轮询周期（最多滞后 60 秒）。
  visibilityState = 'visible'
  for (const handler of documentListeners.get('visibilitychange') ?? []) handler()
  // 余额读取是 async：断言前要等微任务链落地，否则看到的是「还没开始」。
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  check('切回前台立即刷新余额', accountCalls.length === beforeHidden + 1,
    '切回后共 ' + String(accountCalls.length) + ' 次（切回前 ' + String(beforeHidden) + '）')

  const disposeRanBefore = disposersRan
  const ran = teardown()
  check('卸载执行了清理函数', ran >= 2 && disposersRan > disposeRanBefore,
    'disposer ' + String(ran) + ' 个 / 执行 ' + String(disposersRan - disposeRanBefore) + ' 次')
  check('卸载后 visibilitychange 监听器被移除', (documentListeners.get('visibilitychange') ?? []).length === 0)
}

// ── 场景 8：面板定位的顶边钳制 / 翻转 / 限高 ────────────────────────────────
// 面板位置以前只钳了 left，bottom 只有下界：面板一高，顶边就是负的，被视口上沿切掉。
{
  accountPayload = balanceReady({ currency: 'CNY', balance: '15.00' }, { currency: 'CNY', balance: '5' })
  const baseProps = {
    sessionId: 'session-0001',
    readUsage: () => Promise.resolve({ ok: true, totals: { outputTokens: 1000 } }),
  }

  /**
   * 以给定视口与按钮/面板尺寸渲染一次展开状态，回读面板的内联样式（定位结果）。
   * 组件的前三个 hook 槽是 balance / usageState / openPill，设第三槽等价于点开那枚胶囊。
   */
  async function panelStyle(label, { width, height, anchor, panel }) {
    windowMock.innerWidth = width
    windowMock.innerHeight = height
    anchorRect = anchor
    PANEL_RECT.width = panel.width
    PANEL_RECT.height = panel.height
    await renderPanel(label, baseProps, 'balance')
    const panelElement = refByClass('dsd-meter-panel')
    return panelElement === null ? null : panelElement.props.style
  }

  // 8a：上方空间充足——照旧贴在按钮上方，顶边自然不为负。
  const roomy = await panelStyle('定位-上方够', {
    width: 1440, height: 900, anchor: { left: 100, top: 500, width: 80, height: 20 }, panel: { width: 240, height: 120 },
  })
  check('空间充足时面板仍在按钮上方', roomy !== null && roomy.top === 'auto' && roomy.bottom === 408,
    JSON.stringify(roomy))
  check('空间充足时不需要限高', roomy !== null && roomy.maxHeight === 'none', JSON.stringify(roomy))

  // 8b：按钮贴近视口顶边，上方塞不下、下方放得下 → 翻到按钮下方，top 必须为正。
  const flipped = await panelStyle('定位-翻到下方', {
    width: 400, height: 400, anchor: { left: 100, top: 30, width: 80, height: 20 }, panel: { width: 240, height: 200 },
  })
  check('上方放不下时翻到按钮下方', flipped !== null && flipped.top === 58 && flipped.bottom === 'auto',
    JSON.stringify(flipped))
  check('翻转后顶边不为负', flipped !== null && typeof flipped.top === 'number' && flipped.top >= 12,
    JSON.stringify(flipped))

  // 8c：矮视口 + 高面板，上下都放不下 → 用空间更大的一侧并给 maxHeight，面板内部滚动。
  const clamped = await panelStyle('定位-两侧都放不下', {
    width: 400, height: 400, anchor: { left: 100, top: 60, width: 80, height: 20 }, panel: { width: 240, height: 360 },
  })
  check('两侧都放不下时翻到空间更大的一侧', clamped !== null && clamped.top === 88 && clamped.bottom === 'auto',
    JSON.stringify(clamped))
  check('两侧都放不下时给出 maxHeight', clamped !== null && clamped.maxHeight !== 'none'
    && Number.parseInt(clamped.maxHeight, 10) <= 400 - 2 * 12, JSON.stringify(clamped))
  check('限高时面板内部滚动', clamped !== null && clamped.overflowY === 'auto', JSON.stringify(clamped))
  check('限高后顶边被钳进视口（不为负）', clamped !== null
    && Number.parseInt(clamped.top, 10) >= 12
    && Number.parseInt(clamped.top, 10) + Number.parseInt(clamped.maxHeight, 10) <= 400 - 12, JSON.stringify(clamped))

  // 8d：锚点靠右时左边界仍被双钳。
  const rightEdge = await panelStyle('定位-右边界', {
    width: 400, height: 600, anchor: { left: 380, top: 500, width: 80, height: 20 }, panel: { width: 240, height: 120 },
  })
  check('左边界被钳进视口', rightEdge !== null && rightEdge.left === 148, JSON.stringify(rightEdge))

  // 8e：面板尺寸变化要经 ResizeObserver 重算（观察器注册到位、回调能重新定位），
  // 并且每次 effect 重跑/卸载都会把上一个观察器断开——不断开就是观察器泄漏。
  // 这里在一次展开里要到一个新观察器，随后 `unmount()` 必须把它拆掉。
  const observedBeforeCreate = resizeObserved
  const disconnectBeforeCreate = resizeDisconnected
  // 再展开一次：layout effect 会重建观察器（同时断掉上一个，与 React 一致）。
  const observedPanel = await renderPanel('定位-观察器', baseProps, 'balance')
  check('展开了面板就观察它的尺寸变化', resizeObserved > observedBeforeCreate,
    'observe ' + String(observedBeforeCreate) + ' → ' + String(resizeObserved))
  check('重建观察器时先断开旧的', resizeDisconnected > disconnectBeforeCreate,
    'disconnect ' + String(disconnectBeforeCreate) + ' → ' + String(resizeDisconnected))
  const resizeCallback = resizeCallbacks[resizeCallbacks.length - 1]
  check('面板尺寸观察器带着重算回调', typeof resizeCallback === 'function')
  // 触发尺寸变化：面板在更窄的视口里放不下 → 位置必须被重算（左边界钳到新视口内）。
  windowMock.innerWidth = 200
  resizeCallback()
  renderComponent(Object.assign({}, slot.config.inject(), baseProps), '定位-尺寸变化后',
    { nodes: 0, text: '', titles: [], icons: 0, dialogs: 0, expanded: 0 })
  const afterResize = refByClass('dsd-meter-panel')
  check('面板尺寸变化后重新定位', afterResize !== null && afterResize.props.style.left < 148,
    afterResize === null ? '' : JSON.stringify(afterResize.props.style))
  windowMock.innerWidth = 400
  check('尺寸变化后仍渲染出面板', observedPanel.nodes > 0)
}

// ── 场景 9：Remote 调用失败 ≠ 未登录 ────────────────────────────────────────
// `{ ok: false }` 以前被折成 undefined，和「真的没登录」走同一分支，胶囊会说「未登录」，
// 真实原因被吞掉。现在两者必须分开，且面板「原因」行要能看到 Remote 给的原话。
// 两条路径都测：余额**不传自定义实现**，直接走 `ctx.get('remote.account')` → `getBalance`；
// 用量则把 `remote.session.projections` 的返回值换成失败包装，走真实 `readUsage` 的解包。
{
  accountPayload = { ok: false, error: 'account rpc timeout' }
  projectionPayload = { ok: false, error: 'projection unavailable' }
  const callsBefore = accountCalls.length
  const { settled } = await render('Remote 失败', {
    sessionId: 'session-0001',
  })
  check('真实 readBalance 拿到了 Remote 的失败包装', accountCalls.length - callsBefore === 1,
    '调用 ' + String(accountCalls.length - callsBefore) + ' 次')
  check('Remote 失败不被说成未登录', settled !== null && !settled.text.includes('未登录'),
    settled === null ? '' : settled.text.trim().slice(0, 80))
  check('余额与用量都显示为查询失败', settled !== null && settled.text.includes('余额 查询失败')
    && settled.text.includes('本对话 查询失败'), settled === null ? '' : settled.text.trim().slice(0, 80))

  // 用量这条真实路径也要把 Remote 的错误原话带出来。
  const usage = await slot.config.inject().readUsage('session-0001')
  check('真实 readUsage 解出 Remote 的失败原因', usage.ok === false && usage.reason.includes('projection unavailable'),
    JSON.stringify(usage))
  check('用量失败原因带「Remote 调用失败」前缀', usage.ok === false && usage.reason.startsWith('Remote 调用失败：'),
    String(usage.reason))

  const found = await renderPanel('Remote 失败(面板)', {
    sessionId: 'session-0001',
  }, 'balance')
  check('面板「原因」行带上 Remote 的真实错误', found.text.includes('account rpc timeout'),
    found.text.slice(0, 160))
  check('原因行带 Remote 调用失败前缀', found.text.includes('Remote 调用失败'), found.text.slice(0, 160))

  const usagePanel = await renderPanel('Remote 失败(用量面板)', {
    sessionId: 'session-0001',
  }, 'usage')
  check('用量面板「原因」行带上 Remote 的真实错误', usagePanel.text.includes('projection unavailable'),
    usagePanel.text.slice(0, 160))
  projectionPayload = null
}

// ── 场景 10：成功但没有钱包记录 ─────────────────────────────────────────────
// `{ status: 'ready', value: [], bonusWallets: [] }` 时 hasBalance 为 false，以前面板会一直
// 停在「正在读取…」——明明已经读完了。现在必须是明确的「没有记录」。
{
  // `{ status: 'ready', value: [], bonusWallets: [] }`：读成功，但账户里一个钱包都没有。
  accountPayload = balanceReady(null, null)
  const { settled } = await render('空钱包', {
    sessionId: 'session-0001',
    readUsage: () => Promise.resolve({ ok: true, totals: { outputTokens: 1000 } }),
  })
  check('空钱包不再显示读取中', settled !== null && !settled.text.includes('余额 读取中'),
    settled === null ? '' : settled.text.trim().slice(0, 60))
  check('空钱包胶囊显示无记录而不是不可用', settled !== null && settled.text.includes('余额 无记录'),
    settled === null ? '' : settled.text.trim().slice(0, 60))

  const found = await renderPanel('空钱包(面板)', {
    sessionId: 'session-0001',
    readUsage: () => Promise.resolve({ ok: true, totals: { outputTokens: 1000 } }),
  }, 'balance')
  check('空钱包面板不停在正在读取', !found.text.includes('正在读取'), found.text.slice(0, 140))
  check('空钱包面板写明账户没有余额记录', found.text.includes('账户没有余额记录'), found.text.slice(0, 140))

  // `Number()` 宽转换的回归：空字符串 / 空白 / null / 数组以前都会变成 0，被渲染成「余额 ¥0.00」
  // 并带上低余额警示色——把「读不到」说成「没钱」，比不显示更糟。
  for (const [label, paid] of [
    ['空字符串', { currency: 'CNY', balance: '' }],
    ['纯空白', { currency: 'CNY', balance: '   ' }],
    ['null', { currency: 'CNY', balance: null }],
    ['数组', { currency: 'CNY', balance: [] }],
  ]) {
    accountPayload = balanceReady(paid, null)
    const result = await render('脏余额-' + label, {
      sessionId: 'session-0001',
      readUsage: () => Promise.resolve({ ok: true, totals: { outputTokens: 1000 } }),
    })
    check('余额为「' + label + '」时不渲染成 0', result.settled !== null
      && !result.settled.text.includes('余额 ¥0.00'), result.settled === null ? '' : result.settled.text.trim().slice(0, 60))
    check('余额为「' + label + '」时按没有记录处理', result.settled !== null
      && result.settled.text.includes('余额 无记录'), result.settled === null ? '' : result.settled.text.trim().slice(0, 60))
  }
}

// ── 场景 11：切换会话不残留上一个会话的金额 ─────────────────────────────────
{
  accountPayload = balanceReady({ currency: 'CNY', balance: '9' }, null)
  const usageA = { uncachedInputTokens: 1000000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  // 期望金额按「当前时段」算：这条断言验的是「显示的是 A 会话的数据」，不该被运行时刻的
  // 峰谷价差带偏（固定写死会在换一个时段跑时就红）。
  const costA = expectedCost(usageA).toFixed(3)
  const { settled } = await render('会话切换', {
    sessionId: 'session-A',
    readUsage: () => Promise.resolve({ ok: true, totals: usageA }),
  })
  const shownA = settled === null ? '' : settled.text
  check('A 会话显示了 A 的金额', shownA.includes('本对话 ≈¥' + costA), shownA.trim().slice(0, 60))

  // 直接把 sessionId 换成 B，读取函数一行都不改：新一轮读取还没回来，此刻**绝不能**显示 A 的金额。
  effectsEnabled = false
  const switched = { nodes: 0, text: '', titles: [], icons: 0, dialogs: 0, expanded: 0 }
  renderComponent(Object.assign({}, slot.config.inject(), {
    sessionId: 'session-B',
    readUsage: () => Promise.resolve({ ok: true, totals: usageA }),
  }), '会话切换(渲染 B)', switched)
  check('切到 B 后不再显示 A 的金额', !switched.text.includes('本对话 ≈¥' + costA), switched.text.trim().slice(0, 60))
  check('切到 B 后立即回到读取中', switched.text.includes('本对话 读取中'), switched.text.trim().slice(0, 60))
}

// ── 场景 12：isPeakWindow 边界（以前完全没测）────────────────────────────────
// 高峰 = 北京时间周一至周五 9:00–12:00 与 14:00–18:00，空闲价是高峰价的一半。
{
  if (!HOST_IS_BEIJING) {
    console.log('  note  宿主机时区不是 UTC+8，跳过峰谷边界断言（被测实现按 getTimezoneOffset 反推北京时间）')
  } else {
    /** 固定「现在」为某个北京时间刻度，返回面板「当前时段」那一行的判定与金额。 */
    async function peakAt(iso, label) {
      fixedNowMs = Date.parse(iso)
      accountPayload = balanceReady({ currency: 'CNY', balance: '9' }, null)
      const props = {
        sessionId: 'session-0001',
        readUsage: () => Promise.resolve({
          ok: true,
          totals: { uncachedInputTokens: 1000000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }),
      }
      const found = await renderPanel('峰谷(' + label + ')', props, 'usage')
      // 只认**时段胶囊面板**那一行「当前时段：高峰/空闲」——
      // 早先按「面板文本里出现『高峰』」判定，而面板的『高峰时段：09:00–12:00…』
      // 这行固定文案里也有「高峰」二字，于是判定恒真、五个边界全报高峰。
      // 判定必须落到「当前时段」这个键的值上。
      const peakState = await renderPanel('峰谷时段(' + label + ')', props, 'window')
      const current = /当前时段\s*(高峰|空闲)/.exec(peakState.text)?.[1]
      return { peak: current === '高峰', raw: current ?? '(未找到)', text: peakState.text.slice(0, 120) }
    }

    /** 同一时刻的胶囊金额：用来验证峰谷价差。 */
    async function amountAt(iso, label) {
      fixedNowMs = Date.parse(iso)
      accountPayload = balanceReady({ currency: 'CNY', balance: '9' }, null)
      const { settled } = await render('峰谷金额-' + label, {
        sessionId: 'session-0001',
        readUsage: () => Promise.resolve({
          ok: true,
          totals: { uncachedInputTokens: 1000000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }),
      })
      return settled === null ? null : (/本对话 ≈?¥([\d.]+)/.exec(settled.text)?.[1] ?? null)
    }

    const boundaries = [
      // 日期挑 2026 年**普通周**（避开日历表里的节假日与调休补班日）：
      // 早先挑的 10-02/10-03/10-05 恰好是国庆假期，日历生效后正确地判为空闲——
      // 那不是回归，是测试数据撞上了新功能。换成 10-16（周五）与 10-19（周一）。
      ['2026-10-16T08:59:00+08:00', '周五 08:59', false],
      ['2026-10-16T09:00:00+08:00', '周五 09:00', true],
      ['2026-10-16T11:59:00+08:00', '周五 11:59', true],
      ['2026-10-16T12:00:00+08:00', '周五 12:00', false],
      ['2026-10-16T13:59:00+08:00', '周五 13:59', false],
      ['2026-10-16T14:00:00+08:00', '周五 14:00', true],
      ['2026-10-16T17:59:00+08:00', '周五 17:59', true],
      ['2026-10-16T18:00:00+08:00', '周五 18:00', false],
      ['2026-10-17T10:00:00+08:00', '周六 10:00', false],
      ['2026-10-17T15:00:00+08:00', '周六 15:00', false],
      ['2026-10-19T10:00:00+08:00', '周一 10:00', true],
    ]
    const observed = []
    for (const [iso, label, expected] of boundaries) {
      const result = await peakAt(iso, label)
      observed.push({ label, result })
      check('峰谷边界：' + label + (expected ? ' 是高峰' : ' 是空闲'), result.peak === expected,
        '实际 ' + result.raw)
    }

    // 高峰价正好是空闲价的 2 倍：金额也顺带把峰谷判定钉住了。
    // 日期与上面 boundaries 同步换到普通周（10-02 是国庆假期，收的是空闲价）。
    const offpeakAmount = await amountAt('2026-10-16T08:59:00+08:00', '周五 08:59')
    const peakAmount = await amountAt('2026-10-16T09:00:00+08:00', '周五 09:00')
    check('空闲时段单价生效（100 万未命中 tokens = ¥1.000）', offpeakAmount === '1.000',
      String(offpeakAmount))
    check('高峰时段单价是空闲的两倍（¥2.000）', peakAmount === '2.000', String(peakAmount))

    // ── 法定节假日日历（2026）：假日收空闲价、补班周末收高峰价、「下一个工作日」跳过连假。
    // 数据源：国办发明电〔2025〕7 号。这里挑的是最容易判错的三类日子，不是全表回放。
    const calendar = [
      // 春节正月初三（周二，落在本来的工作日上）：放假 → 空闲
      ['2026-02-18T10:00:00+08:00', '春节周三(2/18) 10:00', false],
      // 春节假期前半段（正月初二、初三前的工作日位）：放假 → 空闲。
      // 这两条保护 HOLIDAYS_2026 的 02-16/02-17 表项——没有它们，删表项的回归全绿。
      ['2026-02-16T10:00:00+08:00', '春节周一(2/16) 10:00', false],
      ['2026-02-17T10:00:00+08:00', '春节周二(2/17) 10:00', false],
      // 国庆 10/1（周四）：放假 → 空闲
      ['2026-10-01T10:00:00+08:00', '国庆周四(10/1) 10:00', false],
      // 元旦调休补班的周日 1/4：要上班 → 高峰（这一条最容易被星期判定拧反）
      ['2026-01-04T10:00:00+08:00', '补班周日(1/4) 10:00', true],
      // 春节调休补班的周六 2/14：要上班 → 高峰
      ['2026-02-14T10:00:00+08:00', '补班周六(2/14) 10:00', true],
      // 普通周六对照（不在任何表里，靠星期判定兜住）：空闲
      ['2026-03-07T10:00:00+08:00', '普通周六(3/7) 10:00', false],
    ]
    for (const [iso, label, expected] of calendar) {
      const result = await peakAt(iso, label)
      check('节假日日历：' + label + (expected ? ' 是高峰（补班）' : ' 是空闲'), result.peak === expected,
        '实际 ' + result.raw)
    }
    // 「下一个工作日」的日历感知：春节假期中（2/19 周四 18:30）向后逐日找——
    // 2/20（周五）假日、2/21-22 周末、2/23（周一）假日、2/24 周二起是工作日，
    // 所以应指向 2/24 周二。
    fixedNowMs = Date.parse('2026-02-19T18:30:00+08:00')
    accountPayload = balanceReady({ currency: 'CNY', balance: '9' }, null)
    const springFestProps = {
      sessionId: 'session-0001',
      readUsage: () => Promise.resolve({
        ok: true,
        totals: { uncachedInputTokens: 1000000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    }
    const springState = await renderPanel('春节下一个工作日', springFestProps, 'window')
    // 2/20（周五）假日、2/21-22 周末、2/23（周一）假日、2/24-27（周二到周五）工作日 → 应为 2/24 周二
    check('春节假期中指向下一个真实工作日（2/24 周二）',
      springState.text.includes('周二（2月24日）'),
      springState.text.slice(0, 160))
    fixedNowMs = null
  }
}

// ── 场景 13：跨币种不相加 + 用量金额固定人民币符号 ───────────────────────────
{
  accountPayload = balanceReady({ currency: 'CNY', balance: '15.00' }, { currency: 'USD', balance: '5' })
  const { settled } = await render('多币种', {
    sessionId: 'session-0001',
    readUsage: () => Promise.resolve({
      ok: true,
      totals: { uncachedInputTokens: 1000000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }),
  })
  check('多币种分别显示而不是相加', settled !== null && settled.text.includes('余额 ¥15.00 + $5.00'),
    settled === null ? '' : settled.text.trim().slice(0, 80))
  check('多币种不再出现混合金额', settled !== null && !settled.text.includes('¥20.00')
    && !settled.text.includes('$20.00'), settled === null ? '' : settled.text.trim().slice(0, 80))
  check('用量金额固定用人民币符号', settled !== null && /本对话 ≈?¥[\d.]+/.test(settled.text),
    settled === null ? '' : settled.text.trim().slice(0, 80))

  const found = await renderPanel('多币种(面板)', {
    sessionId: 'session-0001',
    readUsage: () => Promise.resolve({ ok: true, totals: { outputTokens: 1000 } }),
  }, 'balance')
  check('面板分币种列出合计', found.text.includes('可用合计（CNY）') && found.text.includes('可用合计（USD）'),
    found.text.slice(0, 160))
  check('面板说明币种不同不相加', found.text.includes('币种不同，不相加'), found.text.slice(0, 160))
  check('面板不再出现跨币种合计 20.00', !found.text.includes('20.00'), found.text.slice(0, 160))
}

// ── 场景 14：子智能体的消耗计入合计，面板拆两行 ─────────────────────────────
// 子智能体跑在自己的会话里，token 记在各自的 `tokenUsage` 投影上，父会话那份合计**不含**它们。
// 官方靠父会话的 `subagentCatalog` 把它们挂成 `origin: 'subagent'` 的独立条目，这里按同一份
// catalog 逐个取回再加总，并把两个口径分开留给面板。
{
  const totalsOf = (uncached, output) => ({ uncachedInputTokens: uncached, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 })
  const mainTotals = totalsOf(1_000_000, 1_000_000)
  const childA = totalsOf(2_000_000, 2_000_000)
  const childB = totalsOf(3_000_000, 3_000_000)
  const seen = []

  projectionPayload = (input) => {
    const id = input === null || input === undefined ? '' : input.sessionId
    seen.push(id)
    if (id === 'session-0001') {
      return {
        asOfSeq: 9,
        values: {
          tokenUsage: { totals: mainTotals },
          // 运行时形态：数组、元素用 `id`（持久化缓存里叫 `childId`，插件两种都认）。
          subagentCatalog: [
            { id: 'child-aaaa', label: 'Audit one', mode: 'continuable' },
            { id: 'child-bbbb', label: 'Audit two', mode: 'continuable' },
          ],
        },
      }
    }
    if (id === 'child-aaaa') return { asOfSeq: 9, values: { tokenUsage: { totals: childA } } }
    if (id === 'child-bbbb') return { asOfSeq: 9, values: { tokenUsage: { totals: childB } } }
    return { asOfSeq: 0, values: {} }
  }

  const usage = await slot.config.inject().readUsage('session-0001')
  check('readUsage 认出了两个子智能体', usage.ok === true && usage.subCount === 2, JSON.stringify(usage).slice(0, 160))
  check('readUsage 逐个读了子会话的投影', seen.includes('child-aaaa') && seen.includes('child-bbbb'), JSON.stringify(seen))
  check(
    '合计 = 主会话 + 子智能体',
    usage.ok === true && usage.totals.outputTokens === 6_000_000
      && usage.main.outputTokens === 1_000_000 && usage.sub.outputTokens === 5_000_000,
    JSON.stringify(usage.ok === true ? usage.totals : usage),
  )

  const listed = await renderPanel('子智能体(面板)', { sessionId: 'session-0001' }, 'usage')
  check('面板标出「已消耗（估算）」', listed.text.includes('已消耗（估算）'), listed.text.slice(0, 160))
  check('面板拆出主会话一行', listed.text.includes('主会话'), listed.text.slice(0, 220))
  check('面板拆出子智能体一行并报出个数', listed.text.includes('子智能体（2 个）'), listed.text.slice(0, 220))

  const pill = await render('子智能体(胶囊)', { sessionId: 'session-0001' })
  check('胶囊仍只显示合计（不拆分）', pill.settled !== null
    && /本对话 ≈?¥[\d.]+/.test(pill.settled.text)
    && !pill.settled.text.includes('子智能体'), pill.settled === null ? '' : pill.settled.text.trim().slice(0, 90))

  // 某个子会话读不到：合计要给出来，同时标明有几个没读到，不能假装完整。
  projectionPayload = (input) => {
    const id = input === null || input === undefined ? '' : input.sessionId
    if (id === 'session-0001') {
      return {
        asOfSeq: 9,
        values: {
          tokenUsage: { totals: mainTotals },
          subagentCatalog: [{ id: 'child-aaaa' }, { id: 'child-missing' }],
        },
      }
    }
    if (id === 'child-aaaa') return { asOfSeq: 9, values: { tokenUsage: { totals: childA } } }
    return { asOfSeq: 0, values: {} }
  }
  const partialUsage = await slot.config.inject().readUsage('session-0001')
  check('有一个子会话读不到时如实计数', partialUsage.ok === true && partialUsage.subCount === 2
    && partialUsage.subRead === 1 && partialUsage.failures.length === 1, JSON.stringify(partialUsage).slice(0, 200))
  const partial = await renderPanel('子智能体(部分失败)', { sessionId: 'session-0001' }, 'usage')
  check('面板标明「1 个没读到」', partial.text.includes('1 个没读到'), partial.text.slice(0, 240))

  // 没有子智能体的普通会话：不该出现那两行。
  projectionPayload = { asOfSeq: 9, values: { tokenUsage: { totals: mainTotals } } }
  const plain = await renderPanel('无子智能体', { sessionId: 'session-0001' }, 'usage')
  check('没有子智能体时不出拆分行', !plain.text.includes('主会话') && !plain.text.includes('子智能体'),
    plain.text.slice(0, 180))

  projectionPayload = null
}

// ── 场景 15：WorkBuddy 积分联动（跨插件只读） ───────────────────────────────
// 这一组守卫的是与另一个插件之间那条 HTTP 链路。它有四种截然不同的结果
// （成功 / 未登录 / 插件没装 / 余额查询失败），每种在界面上都必须长得不一样——
// 而且**没有一种可以退化成 0**：把「读不到」印成「没花钱」是这两个读数最危险的失败。
{
  /**
   * `dsh-connect-workbuddy` usage 路由的 signed-in 文档形状（照它的 `WorkBuddyWebUsage`）。
   * `total: 12345` 配上余额「向下取整 + 千分位」的口径，期望胶囊印出 `12,345`。
   */
  const WB_READY = {
    status: 'signed-in',
    accountId: 'a1',
    accountName: '测试账号',
    region: 'cn',
    credits: { total: 12345, packages: [], expiringSoon: 0 },
    models: [{ id: 'deepseek-v4.1-flash', name: 'Flash', creditMultiplier: 0.11 }],
  }
  /** 120000 tokens × x0.11 ÷ 120000 = 0.11 积分，正好压在换算基准上，期望 `≈0.11`。 */
  const wbTotals = { uncachedInputTokens: 120000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const wbSession = (provider, model) => ({
    asOfSeq: 4,
    values: {
      tokenUsage: { totals: wbTotals },
      modelSelection: { lastUsed: null, next: { provider, model } },
    },
  })
  /** 本场景开始时替身里已有的轮询回调数：场景 1-14 的闭包不能拿来当本场景的用。 */
  /** 本场景开始时替身里已有的轮询回调数：场景 1-14 的闭包不能拿来当本场景的用。 */
  const pollsBefore = allPolls.length
  const fetchCallsBefore = fetchCalls

  // 15a 成功态：四枚胶囊、余额真实值不带 ≈、消耗带 ≈。
  // 「只发一次」按**单次挂载**计：组件每次重新挂载都会重读同区域余额（它自己的设计），
  // 所以后面的 renderPanel 会各再发一次——这条断言必须贴着这次 render() 取差值。
  const fetchBeforeMount = fetchCalls
  projectionPayload = wbSession('workbuddy', 'deepseek-v4.1-flash')
  fetchPlan = { kind: 'body', body: WB_READY }
  const wbOk = await render('WB 成功', { sessionId: 'session-0001' })
  check('WB 成功态渲染出余额胶囊（千分位真实值）', wbOk.settled !== null && wbOk.settled.text.includes('WB 积分 12,345'),
    wbOk.settled === null ? '' : wbOk.settled.text.trim().slice(0, 120))
  // 断言按 **URL 过滤**，不用「总计数 - 偏移」那种相对下标：WB 一次刷新现在读两条路由
  // （`usage` 余额/倍率 + `consumption` 消耗账本），偏移量会随调用顺序变化而漂。
  const usageSinceMount = fetchUrls.slice(fetchBeforeMount).filter((url) => url.includes('/plugins/dsh-connect-workbuddy/usage'))
  check('WB 一次挂载只发一次余额/倍率请求且打到国内版路由',
    usageSinceMount.length === 1 && usageSinceMount[0] === '/plugins/dsh-connect-workbuddy/usage?region=cn',
    'usage 调用 ' + String(usageSinceMount.length) + ' 次：' + usageSinceMount.join(', '))
  // 「余额真实、消耗估算」的区分不能靠胶囊字面（整排文本是拼在一起的，没法按枚切），
  // 用两枚面板各自的「性质」行来钉：余额面板必须自称「真实值」，消耗面板自称「估算值」。
  const wbBalancePanel = await renderPanel('WB 成功(余额面板)', { sessionId: 'session-0001' }, 'wb-balance')
  check('WB 余额面板自称真实值', wbBalancePanel.text.includes('真实值，来自 WorkBuddy 只读接口'),
    wbBalancePanel.text.slice(0, 200))
  check('WB 余额面板不含估算措辞', !wbBalancePanel.text.includes('估算消耗'), wbBalancePanel.text.slice(0, 200))
  check('WB 成功态渲染出消耗胶囊（带 ≈）', wbOk.settled !== null && wbOk.settled.text.includes('WB 消耗 ≈0.11'),
    wbOk.settled === null ? '' : wbOk.settled.text.trim().slice(0, 120))
  // 互斥显示：WB 会话**只有** WB 两枚——DeepSeek 的余额与金额此时退场
  //（余额是另一份账户的，金额是按 DeepSeek 价目表折出来的假数字）。
  // 互斥显示：WB 会话**只有** WB 两枚 + 时段一枚——DeepSeek 的余额与金额此时退场
  //（余额是另一份账户的，金额是按 DeepSeek 价目表折出来的假数字）。
  check('WB 会话只渲染 WB 两枚 + 时段一枚（DeepSeek 两枚整组退场）', wbOk.settled !== null && wbOk.settled.icons === 3,
    wbOk.settled === null ? '' : String(wbOk.settled.icons))
  check('WB 会话不显示 DeepSeek 余额与金额', wbOk.settled !== null
      && !wbOk.settled.text.includes('余额 ¥') && !wbOk.settled.text.includes('本对话 ≈?¥'),
    wbOk.settled === null ? '' : wbOk.settled.text.trim().slice(0, 120))

  const wbPanel = await renderPanel('WB 成功(面板)', { sessionId: 'session-0001' }, 'wb-spend')
  check('WB 消耗面板列出估算口径', ['估算消耗', '计费 tokens', '模型倍率', '换算基准', '口径', '精度', '性质']
      .every((label) => wbPanel.text.includes(label)),
    wbPanel.text.slice(0, 200))
  check('WB 消耗面板写明是估算值', wbPanel.text.includes('估算值，非上游账单'), wbPanel.text.slice(0, 200))
  check('WB 消耗面板给出计价模型', wbPanel.text.includes('计价模型') && wbPanel.text.includes('deepseek-v4.1-flash'),
    wbPanel.text.slice(0, 200))

  // 15b 非 WorkBuddy 的会话：整组不渲染，且**零请求**。
  // （渲染前的 fetch 数是 15a 成功态留下的——每次重新挂载都会重读同区域的余额，
  // 那是组件自己的设计；这里断言的是「非 WB 的挂载一次都不发」。）
  const fetchBefore15b = fetchCalls
  projectionPayload = wbSession('deepseek-account', 'deepseek-flash')
  fetchPlan = { kind: 'body', body: WB_READY }
  const wbOff = await render('WB 不渲染', { sessionId: 'session-0001' })
  check('非 WorkBuddy 会话不渲染 WB 胶囊', wbOff.settled !== null && !wbOff.settled.text.includes('WB 积分')
      && !wbOff.settled.text.includes('WB 消耗'),
    wbOff.settled === null ? '' : wbOff.settled.text.trim().slice(0, 120))
  check('非 WorkBuddy 会话仍是 DeepSeek 两枚 + 时段一枚（无空占位）', wbOff.settled !== null && wbOff.settled.icons === 3,
    wbOff.settled === null ? '' : String(wbOff.settled.icons))
  check('非 WorkBuddy 会话零请求', fetchCalls === fetchBefore15b,
    '从 ' + String(fetchBefore15b) + ' 变到 ' + String(fetchCalls))

  // 15c 未登录：余额说「未登录」，不显示 0。
  projectionPayload = wbSession('workbuddy', 'deepseek-v4.1-flash')
  fetchPlan = { kind: 'body', body: { status: 'signed-out', accounts: [] } }
  const wbOut = await render('WB 未登录', { sessionId: 'session-0001' })
  check('未登录显示「未登录」而不是 0', wbOut.settled !== null && wbOut.settled.text.includes('WB 积分 未登录'),
    wbOut.settled === null ? '' : wbOut.settled.text.trim().slice(0, 120))
  check('未登录时不显示消耗数字', wbOut.settled !== null && !/WB 消耗 ≈/.test(wbOut.settled.text),
    wbOut.settled === null ? '' : wbOut.settled.text.trim().slice(0, 120))

  // 15d 路由不存在（另一个插件没装）：404 的 json() 会拒绝，落到「插件未启用」。
  fetchPlan = null
  const wb404 = await render('WB 404', { sessionId: 'session-0001' })
  check('路由 404 显示「插件未启用」', wb404.settled !== null && wb404.settled.text.includes('WB 积分 插件未启用'),
    wb404.settled === null ? '' : wb404.settled.text.trim().slice(0, 120))
  check('路由 404 时余额与消耗都不显示 0', wb404.settled !== null
      && !/WB 积分 0/.test(wb404.settled.text) && !/WB 消耗 ≈0/.test(wb404.settled.text),
    wb404.settled === null ? '' : wb404.settled.text.trim().slice(0, 120))

  // 15e 余额查询失败但倍率表还在（creditsError）：余额说「查询失败」，消耗说「余额未知」，
  // 面板必须照实说「余额读取失败」，**绝不**把成因推给「上游没有这个模型的倍率」——
  // 那是把人引去查一个根本不存在的目录问题的假话（独立验证报告 §3.1 抓到的阻塞 bug）。
  fetchPlan = { kind: 'body', body: { ...WB_READY, creditsError: 'upstream 500: quota service down' } }
  const wbErr = await render('WB 余额失败', { sessionId: 'session-0001' })
  check('creditsError 显示「查询失败」', wbErr.settled !== null && wbErr.settled.text.includes('WB 积分 查询失败'),
    wbErr.settled === null ? '' : wbErr.settled.text.trim().slice(0, 120))
  check('creditsError 时消耗显示「余额未知」', wbErr.settled !== null && wbErr.settled.text.includes('WB 消耗 余额未知'),
    wbErr.settled === null ? '' : wbErr.settled.text.trim().slice(0, 120))
  check('creditsError 时不显示消耗数字', wbErr.settled !== null && !/WB 消耗 ≈/.test(wbErr.settled.text),
    wbErr.settled === null ? '' : wbErr.settled.text.trim().slice(0, 120))
  const wbErrPanel = await renderPanel('WB 余额失败(面板)', { sessionId: 'session-0001' }, 'wb-spend')
  check('creditsError 面板照实说「余额读取失败」', wbErrPanel.text.includes('余额读取失败'),
    wbErrPanel.text.slice(0, 240))
  check('creditsError 面板带出已知的模型倍率', wbErrPanel.text.includes('x0.11'), wbErrPanel.text.slice(0, 240))
  check('creditsError 面板带出上游原话', wbErrPanel.text.includes('upstream 500'), wbErrPanel.text.slice(0, 240))
  check('creditsError 面板不断言「上游目录里没有该模型的倍率」', !wbErrPanel.text.includes('上游目录里没有'),
    wbErrPanel.text.slice(0, 240))

  // 15f 倍率的三种写法：缺失 ≠ 0，严格 0 才是免费，真 0 余额要显示 0。
  fetchPlan = { kind: 'body', body: { ...WB_READY, models: [{ id: 'deepseek-v4.1-flash', name: 'Flash' }] } }
  const wbNoRate = await render('WB 倍率缺失', { sessionId: 'session-0001' })
  check('倍率缺失显示「无倍率」而不是 0', wbNoRate.settled !== null && wbNoRate.settled.text.includes('WB 消耗 无倍率'),
    wbNoRate.settled === null ? '' : wbNoRate.settled.text.trim().slice(0, 120))
  check('倍率缺失绝不显示 ≈0.00', wbNoRate.settled !== null && !wbNoRate.settled.text.includes('≈0.00'),
    wbNoRate.settled === null ? '' : wbNoRate.settled.text.trim().slice(0, 120))

  fetchPlan = { kind: 'body', body: { ...WB_READY, models: [{ id: 'deepseek-v4.1-flash', name: 'Flash', creditMultiplier: 0 }] } }
  const wbFree = await render('WB 免费模型', { sessionId: 'session-0001' })
  check('倍率严格为 0 才显示 ≈0.00', wbFree.settled !== null && wbFree.settled.text.includes('WB 消耗 ≈0.00'),
    wbFree.settled === null ? '' : wbFree.settled.text.trim().slice(0, 120))

  fetchPlan = { kind: 'body', body: { ...WB_READY, credits: { total: 0, packages: [], expiringSoon: 0 } } }
  const wbEmpty = await render('WB 零余额', { sessionId: 'session-0001' })
  check('真实 0 余额显示 0（真实值就该显示 0）', wbEmpty.settled !== null && wbEmpty.settled.text.includes('WB 积分 0'),
    wbEmpty.settled === null ? '' : wbEmpty.settled.text.trim().slice(0, 120))

  // 15g 网络层故障：说「网络不可用」，不说「环境不支持」（那是给真没 fetch 的浏览器留的）。
  fetchPlan = { kind: 'throw' }
  const wbNet = await render('WB 断网', { sessionId: 'session-0001' })
  check('网络故障显示「网络不可用」', wbNet.settled !== null && wbNet.settled.text.includes('WB 积分 网络不可用'),
    wbNet.settled === null ? '' : wbNet.settled.text.trim().slice(0, 120))

  // 15g2 实测口径（账本路由读到）：消耗胶囊**不带 ≈**，面板自称「实测值」。
  //
  // 这是账本功能的主路径。`session-0001` 在账本里有一条 2.50 的真实扣减记录，估算
  // 口径此时算出来是 0.11——两个数差距悬殊，正好钉死「显示的是哪一个」：若胶囊
  // 仍是 ≈0.11，说明实测分支根本没接管；若出现 ≈2.50，说明实测值被错误地加了 ≈。
  const MEASURED_DOC = {
    asOfMs: 1_760_000_000_000,
    sessions: [
      {
        sessionId: 'session-0001',
        credits: 2.5,
        calls: 3,
        // 快照前 5 分钟记的账。取一个**不为 0** 的值，才能测出「最近记账」那一行
        // 真的在用账本的时刻，而不是拿快照时间顶上去（两者相差 5 分钟，肉眼可辨）。
        lastChargedAtMs: 1_760_000_000_000 - 300_000,
        // 两个模型、合计 3 次调用、合计 2.50：与上面那一行的合计严格对得上，
        // 这样「按模型」那组一旦漏算就会立刻显形。
        models: [
          { model: 'deepseek-v4.1-flash', credits: 2.2, calls: 2 },
          { model: 'glm-5.3', credits: 0.3, calls: 1 },
        ],
      },
      { sessionId: 'session-9999', credits: 9.99, calls: 1 },
    ],
    total: 12.49,
  }
  projectionPayload = wbSession('workbuddy', 'deepseek-v4.1-flash')
  fetchPlan = { kind: 'body', body: WB_READY }
  consumptionPlan = { kind: 'body', body: MEASURED_DOC }
  const wbMeasured = await render('WB 实测成功', { sessionId: 'session-0001' })
  check('账本读到时消耗胶囊显示实测值且不带 ≈',
    wbMeasured.settled !== null && wbMeasured.settled.text.includes('WB 消耗 2.50')
      && !wbMeasured.settled.text.includes('WB 消耗 ≈'),
    wbMeasured.settled === null ? '' : wbMeasured.settled.text.trim().slice(0, 120))
  check('实测值不吞掉别的会话（2.50 不是区域合计 12.49）',
    wbMeasured.settled !== null && !wbMeasured.settled.text.includes('12.49'),
    wbMeasured.settled === null ? '' : wbMeasured.settled.text.trim().slice(0, 120))
  const wbMeasuredPanel = await renderPanel('WB 实测(面板)', { sessionId: 'session-0001' }, 'wb-spend')
  check('实测面板自称「实测值，上游逐笔扣减的累计」',
    wbMeasuredPanel.text.includes('实测消耗') && wbMeasuredPanel.text.includes('实测值，上游逐笔扣减的累计'),
    wbMeasuredPanel.text.slice(0, 260))
  check('实测面板列出计费调用次数', wbMeasuredPanel.text.includes('计费调用') && wbMeasuredPanel.text.includes('3 次'),
    wbMeasuredPanel.text.slice(0, 260))
  check('实测面板写出区域累计与本会话并存',
    wbMeasuredPanel.text.includes('本区域累计消耗') && wbMeasuredPanel.text.includes('快照时间') && wbMeasuredPanel.text.includes('区域'),
    wbMeasuredPanel.text.slice(0, 260))
  check('实测面板不再出现估算措辞',
    !wbMeasuredPanel.text.includes('估算消耗（合计）') && !wbMeasuredPanel.text.includes('未采用实测值的原因'),
    wbMeasuredPanel.text.slice(0, 260))

  // 15g2b 新增的两个字段：按模型的拆分、最近记账时刻。
  //
  // 这两条都属于「面板能不能解释这个数」：合计 2.50 是几个倍率乘出来的，读者要知道
  // 贵的那部分落在哪个模型；而「最近记账」回答的是「这个数还活着吗」——快照时间永远
  // 很新，一个十小时前扣过费的合计即使刚快照过也说明这段时间没花钱。所以两个时刻必须
  // 分开显示，且「最近记账」**必须**是账本里那个时刻，不能被快照时间顶替。
  check('实测面板按模型拆出每一项',
    wbMeasuredPanel.text.includes('按模型') && wbMeasuredPanel.text.includes('deepseek-v4.1-flash')
      && wbMeasuredPanel.text.includes('2.20') && wbMeasuredPanel.text.includes('glm-5.3')
      && wbMeasuredPanel.text.includes('0.30'),
    wbMeasuredPanel.text.slice(0, 400))
  check('实测面板标出最近记账时刻且与快照区分',
    wbMeasuredPanel.text.includes('最近记账') && wbMeasuredPanel.text.includes('5 分钟前'),
    wbMeasuredPanel.text.slice(0, 400))

  // 15g3 账本说「没有本会话」：**不知道**，退回估算并写原因——绝不印 0。
  // 与 15g2 同一份账本，只是当前会话换成账本里不存在的 id。
  const wbUnmatched = await render('WB 实测但无本会话', { sessionId: 'session-nope' })
  check('账本无本会话时退回估算（带 ≈）',
    wbUnmatched.settled !== null && wbUnmatched.settled.text.includes('WB 消耗 ≈'),
    wbUnmatched.settled === null ? '' : wbUnmatched.settled.text.trim().slice(0, 120))
  const wbUnmatchedPanel = await renderPanel('WB 实测无本会话(面板)', { sessionId: 'session-nope' }, 'wb-spend')
  check('无本会话的面板写明「没有记录不等于没花积分」',
    wbUnmatchedPanel.text.includes('账本里没有本会话的条目') && wbUnmatchedPanel.text.includes('不等于「没花积分」'),
    wbUnmatchedPanel.text.slice(0, 260))
  check('无本会话的面板如实报出账本行数（2 条都不属于本会话）',
    wbUnmatchedPanel.text.includes('共 2 条'),
    wbUnmatchedPanel.text.slice(0, 260))
  check('无本会话的面板保留估算明细与「未采用实测值的原因」',
    wbUnmatchedPanel.text.includes('估算消耗（合计）') && wbUnmatchedPanel.text.includes('未采用实测值的原因'),
    wbUnmatchedPanel.text.slice(0, 260))

  // 15g4 降级路径逐个摆：503（装了但没接入）、形状不符、网络断。
  consumptionPlan = { kind: 'status', code: 503 }
  const wb503 = await render('WB 账本 503', { sessionId: 'session-0001' })
  const wb503Panel = await renderPanel('WB 账本 503(面板)', { sessionId: 'session-0001' }, 'wb-spend')
  check('账本 503 退回估算并写明 HTTP 状态',
    wb503.settled !== null && wb503.settled.text.includes('WB 消耗 ≈') && wb503Panel.text.includes('HTTP 503'),
    wb503Panel.text.slice(0, 260))
  consumptionPlan = { kind: 'body', body: { hello: 'world' } }
  const wbShape = await render('WB 账本形状不符', { sessionId: 'session-0001' })
  const wbShapePanel = await renderPanel('WB 账本形状不符(面板)', { sessionId: 'session-0001' }, 'wb-spend')
  check('账本形状不符时写明缺哪些字段且不印 0',
    wbShapePanel.text.includes('形状不符') && !/WB 消耗 \d/.test(wbShape.settled === null ? '' : wbShape.settled.text),
    wbShapePanel.text.slice(0, 260))
  consumptionPlan = { kind: 'throw' }
  const wbLedgerNet = await render('WB 账本断网', { sessionId: 'session-0001' })
  check('账本网络故障时余额胶囊不受影响（仍显示积分余额）',
    wbLedgerNet.settled !== null && wbLedgerNet.settled.text.includes('WB 积分 12,345')
      && wbLedgerNet.settled.text.includes('WB 消耗 ≈'),
    wbLedgerNet.settled === null ? '' : wbLedgerNet.settled.text.trim().slice(0, 120))
  // 用完把账本计划恢复成默认 404，别让后面的场景（15h 及之后）踩到实测口径。
  consumptionPlan = null

  // 15h 轮询纪律：15 秒的用量轮询与 60 秒的余额轮询都**不许**碰 WB 路由
  // （余额那份数据 120 秒才换一次，消耗的重算读的是同一份缓存倍率表）；
  // 而 WB 自己的 120 秒回调**确实**要发请求——两者分开断言。
  // 每次挂载按顺序登记 3 个回调：用量、余额、WB。取本场景这次挂载的三个来跑。
  projectionPayload = wbSession('workbuddy', 'deepseek-v4.1-flash')
  fetchPlan = { kind: 'body', body: WB_READY }
  const pollsMark = allPolls.length
  await render('WB 轮询', { sessionId: 'session-0001' })
  const scenePolls = allPolls.slice(pollsMark)
  check('本次挂载登记了三个轮询回调', scenePolls.length === 3, '实际 ' + String(scenePolls.length))
  const fetchStable = fetchCalls
  scenePolls[0]()
  scenePolls[1]()
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  check('用量与余额的轮询回调不触发 WB 请求', fetchCalls === fetchStable,
    'fetch 从 ' + String(fetchStable) + ' 变到 ' + String(fetchCalls))
  scenePolls[2]()
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  // 同样按 URL 过滤：WB 那一轮会读 usage + consumption 两条路由，两者都算「它自己的请求」。
  const wbSincePoke = fetchUrls.slice(fetchStable)
  check('WB 自己的轮询回调会去读路由（120 秒纪律的另一面）',
    wbSincePoke.length >= 1 && wbSincePoke.every((url) => url.includes('/plugins/dsh-connect-workbuddy/')),
    'WB 调用 ' + String(wbSincePoke.length) + ' 次：' + wbSincePoke.join(', '))

  // 15i 区域切换：cn 的读数在切到 global 后必须被丢弃（那是另一个账号的数字），
  // 随后由 global 自己的请求接上。
  projectionPayload = wbSession('workbuddy', 'deepseek-v4.1-flash')
  fetchPlan = { kind: 'body', body: WB_READY }
  const wbCn = await render('WB 区域切换(cn)', { sessionId: 'session-0001' })
  check('cn 区域先读到国内版余额', wbCn.settled !== null && wbCn.settled.text.includes('WB 积分 12,345'),
    wbCn.settled === null ? '' : wbCn.settled.text.trim().slice(0, 120))
  fetchPlan = { kind: 'body', body: { ...WB_READY, region: 'global', accountName: 'Global', credits: { total: 88, packages: [], expiringSoon: 0 } } }
  const wbGl = await render('WB 区域切换(global)', { sessionId: 'session-0001' })
  check('切到 global 后旧读数被丢弃、换成国际版余额', wbGl.settled !== null && wbGl.settled.text.includes('WB 积分 88'),
    wbGl.settled === null ? '' : wbGl.settled.text.trim().slice(0, 120))

  // 15j 子智能体的消耗：**每个子会话按它自己选中的模型折算**。
  // 三种命运必须分得开：
  //   * WorkBuddy 子会话 → 按它的倍率计入合计；
  //   * DeepSeek 子会话  → 不花 WorkBuddy 积分，**不计入**（面板写明「不花积分」）；
  //   * 模型未知子会话   → 不猜，**未计入**（面板写明「倍率未知」）。
  // 数字用可整除的值：主会话 120000 tok × x0.11 ÷ 120000 = 0.11；
  // WB 子会话 120000 tok × x0.22 ÷ 120000 = 0.22 → 合计 ≈0.33。
  const wbSubSession = (provider, model) => ({
    asOfSeq: 4,
    values: { tokenUsage: { totals: { uncachedInputTokens: 120000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }, modelSelection: { lastUsed: null, next: { provider, model } } },
  })
  const subTotalsFixed = { uncachedInputTokens: 120000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  projectionPayload = (input) => {
    const id = input === null || input === undefined ? '' : input.sessionId
    if (id === 'session-0001') {
      return {
        asOfSeq: 4,
        values: {
          tokenUsage: { totals: wbTotals },
          modelSelection: { lastUsed: null, next: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' } },
          subagentCatalog: [{ id: 'sub-wb' }, { id: 'sub-ds' }, { id: 'sub-unknown' }],
        },
      }
    }
    if (id === 'sub-wb') return { asOfSeq: 4, values: { tokenUsage: { totals: subTotalsFixed }, modelSelection: { lastUsed: null, next: { provider: 'workbuddy', model: 'glm-5.3' } } } }
    if (id === 'sub-ds') return { asOfSeq: 4, values: { tokenUsage: { totals: subTotalsFixed }, modelSelection: { lastUsed: null, next: { provider: 'deepseek-account', model: 'deepseek-flash' } } } }
    if (id === 'sub-unknown') return { asOfSeq: 4, values: { tokenUsage: { totals: subTotalsFixed } } }
    return { asOfSeq: 0, values: {} }
  }
  fetchPlan = { kind: 'body', body: { ...WB_READY, models: [
    { id: 'deepseek-v4.1-flash', name: 'Flash', creditMultiplier: 0.11 },
    { id: 'glm-5.3', name: 'GLM-5.3', creditMultiplier: 0.22 },
  ] } }
  const wbSub = await render('WB 子智能体', { sessionId: 'session-0001' })
  // 合计 = 主 0.11 + WB 子 0.22 = 0.33；DeepSeek 子会话与模型未知子会话都不掺进来。
  check('WB 子智能体按各自倍率计入合计', wbSub.settled !== null && wbSub.settled.text.includes('WB 消耗 ≈0.33'),
    wbSub.settled === null ? '' : wbSub.settled.text.trim().slice(0, 120))
  const wbSubPanel = await renderPanel('WB 子智能体(面板)', { sessionId: 'session-0001' }, 'wb-spend')
  check('WB 面板拆出主会话一行（带它自己的倍率）',
    wbSubPanel.text.includes('主会话') && wbSubPanel.text.includes('≈0.11（x0.11）'),
    wbSubPanel.text.slice(0, 240))
  check('WB 面板拆出 WorkBuddy 子会话并计入', wbSubPanel.text.includes('子智能体（glm-5.3）')
      && wbSubPanel.text.includes('≈0.22'), wbSubPanel.text.slice(0, 300))
  check('WB 面板写明 DeepSeek 子会话不花积分', wbSubPanel.text.includes('不是 WorkBuddy 的模型，不花积分'),
    wbSubPanel.text.slice(0, 300))
  check('WB 面板写明模型未知子会话未计入', wbSubPanel.text.includes('倍率未知，不猜'),
    wbSubPanel.text.slice(0, 300))
  check('WB 口径行写明只计 WorkBuddy 会话', wbSubPanel.text.includes('只计 WorkBuddy 模型的会话'),
    wbSubPanel.text.slice(0, 300))

  fetchPlan = null
  projectionPayload = null
}

// ── 场景 15：精确计价（host 半回放日志 → 逐桶各乘各价） ────────────────────
// 这是方案 A 的核心：金额不再拿「现在这个时段」乘全部累计量，而是按每一笔自己的
// 时段与模型各乘各价。所以同一批 token，高峰那些按高峰价、空闲的按空闲价。
{
  const totalsOf = (input, output) => ({ uncachedInputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 })
  // 主会话投影：换算下来是 2 元（空闲价 1M 未命中 + 1M 输出 = 1 + 4 = 5 元），
  // 故意让它与精确口径对不上，才能证明屏幕上那份是精确的。
  projectionPayload = {
    asOfSeq: 9,
    values: { tokenUsage: { totals: totalsOf(1_000_000, 1_000_000) } },
  }

  // 精确分桶：高峰 1M 未命中 + 空闲 1M 未命中 → 2 + 1 = 3 元。
  exactPlan = {
    kind: 'body',
    body: {
      ok: true,
      priced: 'per-attempt',
      missing: [],
      sessions: [{
        sessionId: 'session-0001',
        logBytes: 12345,
        buckets: [
          { provider: 'deepseek-account', model: 'deepseek-flash', peak: true, count: 3, totals: totalsOf(1_000_000, 0) },
          { provider: 'deepseek-account', model: 'deepseek-flash', peak: false, count: 5, totals: totalsOf(1_000_000, 0) },
        ],
      }],
    },
  }

  const exactUsage = await slot.config.inject().readExactUsage(['session-0001'])
  check('readExactUsage 走的是本插件自己的路由', exactCalls > 0 && exactUsage.ok === true, JSON.stringify(exactUsage).slice(0, 120))

  const pill = await render('精确计价(胶囊)', { sessionId: 'session-0001' })
  check('精确金额分段计出 3.000（不是按当下时段一刀切的量级）',
    pill.settled !== null && pill.settled.text.includes('本对话 ¥3.000'),
    pill.settled === null ? '' : pill.settled.text.trim().slice(0, 90))
  check('精确口径不带 ≈ 标记（它不再是估算）',
    pill.settled !== null && !pill.settled.text.includes('≈'),
    pill.settled === null ? '' : pill.settled.text.trim().slice(0, 90))

  const panel = await renderPanel('精确计价(面板)', { sessionId: 'session-0001' }, 'usage')
  check('面板标出「已消耗（逐笔精确）」', panel.text.includes('已消耗（逐笔精确）'), panel.text.slice(0, 200))
  check('面板列出每个桶的时段与笔数', panel.text.includes('高峰') && panel.text.includes('空闲')
    && panel.text.includes('3 笔') && panel.text.includes('5 笔'), panel.text.slice(0, 340))
  check('面板标出数据来源是日志回放', panel.text.includes('会话日志逐笔回放'), panel.text.slice(0, 340))

  // WorkBuddy 路由的 token 扣的是积分，**不能**混进人民币账。
  exactPlan = {
    kind: 'body',
    body: {
      ok: true,
      missing: [],
      sessions: [{
        sessionId: 'session-0001',
        logBytes: 1,
        buckets: [
          { provider: 'deepseek-account', model: 'deepseek-flash', peak: false, count: 1, totals: totalsOf(1_000_000, 0) },
          { provider: 'workbuddy', model: 'glm-5.3-flash', peak: false, count: 9, totals: totalsOf(50_000_000, 0) },
        ],
      }],
    },
  }
  const mixed = await renderPanel('精确计价(混合路由)', { sessionId: 'session-0001' }, 'usage')
  check('WorkBuddy 路由的 token 不计入人民币', mixed.text.includes('¥1.000'), mixed.text.slice(0, 260))
  check('面板说明 WorkBuddy 那些桶未计入（扣积分）',
    mixed.text.includes('未计入（WorkBuddy 路由，扣积分）'), mixed.text.slice(0, 380))

  // 路由认不出的桶：按 flash 估但要标出来，不能静默丢掉。
  exactPlan = {
    kind: 'body',
    body: {
      ok: true,
      missing: [],
      sessions: [{
        sessionId: 'session-0001',
        logBytes: 1,
        buckets: [{ provider: null, model: null, peak: false, count: 2, totals: totalsOf(1_000_000, 0) }],
      }],
    },
  }
  const unknown = await renderPanel('精确计价(未知路由)', { sessionId: 'session-0001' }, 'usage')
  check('未知路由按 flash 估并标注',
    unknown.text.includes('未知模型') && unknown.text.includes('按 flash 估'), unknown.text.slice(0, 340))

  // host 半不在（404 / HTML 回退）→ 必须退回估算，并在面板里说明原因。
  exactPlan = null
  const fallback = await renderPanel('精确不可用(退回估算)', { sessionId: 'session-0001' }, 'usage')
  check('精确不可用时退回估算并标 ≈',
    fallback.text.includes('已消耗（估算）') && fallback.text.includes('≈'), fallback.text.slice(0, 260))
  check('面板写明精确口径不可用的原因', fallback.text.includes('精确口径不可用'), fallback.text.slice(0, 320))

  exactPlan = null
  projectionPayload = null
}

if (failures > 0) {
  console.error('\n渲染冒烟未通过：' + String(failures) + ' 项')
  process.exit(1)
}
console.log('\n渲染冒烟通过：十种形态都能渲染（含卸载清理 / 面板定位 / 会话切换 / 峰谷边界 / 子智能体合计）。')
