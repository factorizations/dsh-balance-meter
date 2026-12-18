/**
 * dsh-balance-readout 的 host 半：把「本会话每一笔 token 花在什么时刻、什么模型上」
 * 从会话日志里回放出来，通过一个只读 HTTP 路由交给浏览器半。
 *
 * 为什么需要 host：会话投影（`tokenUsage`）只有累计总量与当前一步的增量，**没有时间线**；
 * 而真正的时间线在持久会话日志里（每个事件都带 epoch 毫秒）。浏览器读不到文件系统，
 * 所以这一层只能落在 host。
 *
 * 为什么比命令通道简单：`ctx.webServer.register` 是一个系统能力（`dsh-connect-workbuddy`
 * 就是用它暴露只读用量路由），不需要「已打开会话当 actor」，也没有日志副作用。
 *
 * 安全性：路由**只读**、只认回环来源、只接受合法 session id（严格字符集，防路径穿越）、
 * 只返回 token 计数与模型名——不返回任何消息内容。
 *
 * @module dsh-balance-readout
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

import { bucketSummary, createFoldState, foldEvents, parseJsonLines, splitFrames } from './usage-log.js'

/** Cordis 插件名。 */
export const name = 'dsh-balance-readout'

/** 插件版本。 */
export const VERSION = '0.6.0'
/**
 * 顶层没有硬依赖。
 *
 * `webServer` 用 `ctx.inject(['webServer'], …)` 在 `apply` 里可选获取：宿主没挂 HTTP 层时
 * （headless / SDK / 纯 CLI），本插件应当安静地不提供服务，而不是让整个包因为缺一个
 * 硬依赖就永不激活——那样连浏览器半的估算读数也没了。
 */
export const inject = []

/** 路由路径（与浏览器半的 `USAGE_ROUTE` 必须一致）。 */
export const USAGE_ROUTE = '/plugins/dsh-balance-readout/usage'

/** 一次请求最多统计多少个会话（主会话 + 子智能体）。 */
const MAX_SESSIONS = 32

/** 会话 id 字符集：目录名会直接参与路径拼接，必须严格限定。 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/

/** 工作区索引的缓存时长：目录结构不会每 15 秒变一次。 */
const INDEX_TTL_MS = 30000

/** 解析 harness 家目录：`$DSH_HOME` 优先，否则 `~/.dsh`（与官方 home-paths 同语义）。 */
export function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  const base = typeof fromEnv === 'string' && fromEnv.trim().length > 0 ? fromEnv.trim() : path.join(homedir(), '.dsh')
  return path.resolve(base)
}

/** 校验会话 id；非法就返回 undefined（绝不把用户输入拼进路径）。 */
export function normalizeSessionId(value) {
  const id = typeof value === 'string' ? value.trim() : ''
  return SESSION_ID_PATTERN.test(id) ? id : undefined
}

/**
 * 在 `<dshHome>/sessions/<工作区>/<会话>/` 里找最新的 `session.v<N>.jsonl.zstd`。
 *
 * 目录名可能是 `session-<uuid>`，也可能是不带前缀的裸 uuid（子智能体就是后者），
 * 所以两种形态都试。返回 `undefined` 表示这个会话没有磁盘日志（例如从未落盘）。
 */
export function findLogFile(dshHome, sessionId, index) {
  const candidates = [sessionId]
  const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : null
  if (bare !== null) candidates.push(bare)

  for (const candidate of candidates) {
    const dir = index.get(candidate)
    if (dir === undefined) continue
    const file = newestLogIn(dir)
    if (file !== undefined) return file
  }
  return undefined
}

/** 一个会话目录里代际最高的日志文件（`session.v4.jsonl.zstd` 优先于 `session.jsonl.zstd`）。 */
export function newestLogIn(dir) {
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return undefined
  }
  let best
  let bestVersion = -1
  for (const name of names) {
    const match = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/.exec(name)
    if (match === null) continue
    const version = match[1] === undefined ? 0 : Number(match[1])
    if (version > bestVersion) {
      bestVersion = version
      best = path.join(dir, name)
    }
  }
  return best
}

/**
 * 建「会话 id → 目录」索引。
 *
 * 只扫两层（工作区 → 会话），不统计字节、不读文件内容，所以很便宜；再加 30 秒缓存，
 * 避免每次轮询都走一遍目录。
 */
export function buildSessionIndex(dshHome) {
  const root = path.join(dshHome, 'sessions')
  const index = new Map()
  let workspaces = []
  try {
    workspaces = readdirSync(root, { withFileTypes: true })
  } catch {
    return index
  }
  for (const ws of workspaces) {
    if (!ws.isDirectory()) continue
    const wsPath = path.join(root, ws.name)
    let sessions = []
    try {
      sessions = readdirSync(wsPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      index.set(session.name, path.join(wsPath, session.name))
    }
  }
  return index
}

/**
 * 增量读取一个日志文件并折叠。
 *
 * 日志是**只追加**的，所以按「上次读到哪个字节」续读：每次新增一两个批次，只解压那几帧。
 * 文件被截断/重建（长度变小）时整份重来——那种情况下增量游标已经不可信。
 *
 * @returns `{ state, offset, size, reset }`
 */
export function readLog(logFile, cache) {
  const stat = statSync(logFile)
  if (cache !== undefined && cache.size === stat.size && cache.offset === stat.size) {
    return { state: cache.state, offset: cache.offset, size: cache.size, reset: false }
  }

  const buffer = readFileSync(logFile)
  let state = cache?.state
  let from = cache?.offset ?? 0
  let reset = false

  // 长度变短 = 被截断或换了一份文件，增量不可信。
  if (state === undefined || cache === undefined || stat.size < cache.offset) {
    state = createFoldState()
    from = 0
    reset = cache !== undefined
  }

  const slice = from === 0 ? buffer : buffer.subarray(from)
  const { texts, nextOffset } = splitFrames(slice, 0)
  foldEvents(state, parseJsonLines(texts))
  return {
    state,
    offset: from + nextOffset,
    size: stat.size,
    reset,
  }
}

/** 从请求里取 `sessionId` 列表（逗号分隔，也接受重复参数）。 */
export function sessionIdsOf(requestUrl) {
  let url
  try {
    url = new URL(requestUrl ?? '/', 'http://127.0.0.1')
  } catch {
    return []
  }
  const raw = url.searchParams.getAll('sessionId')
  const ids = []
  for (const item of raw) {
    for (const part of String(item).split(',')) {
      const id = normalizeSessionId(part)
      if (id !== undefined && ids.includes(id) !== true) ids.push(id)
    }
  }
  return ids.slice(0, MAX_SESSIONS)
}

/**
 * 统计若干会话的用量分桶。
 *
 * @param options `{ dshHome, sessionIds, isPeak, cache }`；`isPeak` 由 host 侧实现，
 *   与浏览器半用同一份时段口径（见下面的 `isPeakWindow`）。
 * @returns 每个会话的桶、合计、以及折叠统计。
 */
export function summarizeUsage(options) {
  const { dshHome, sessionIds, isPeak, cache } = options
  const index = buildSessionIndex(dshHome)
  const sessions = []
  const missing = []

  for (const sessionId of sessionIds) {
    const logFile = findLogFile(dshHome, sessionId, index)
    if (logFile === undefined) {
      missing.push(sessionId)
      continue
    }
    try {
      const read = readLog(logFile, cache?.get(sessionId))
      cache?.set(sessionId, read)
      sessions.push({
        sessionId,
        logFile,
        logBytes: read.size,
        reset: read.reset,
        buckets: bucketSummary(read.state, isPeak),
        totals: read.state.totals,
        messages: read.state.messages,
        steps: read.state.stepsCount,
        retries: read.state.retries,
        lastTime: read.state.lastTime,
      })
    } catch (error) {
      missing.push(sessionId + '（' + (error instanceof Error ? error.message : String(error)) + '）')
    }
  }

  return { sessions, missing }
}

/** 官网时段边界（北京时间，整点，左闭右开），与浏览器半的 `PEAK_WINDOWS` 同一份口径。 */
export const PEAK_WINDOWS = [[9, 12], [14, 18]]

/**
 * 某一时刻是否处于高峰时段。
 *
 * 接受 `Date` 或 epoch 毫秒——分桶时手里只有事件里的 `time`（数字），而外部调用方
 * 习惯传 `new Date()`，两种都得认，否则会抛 `now.getTime is not a function`。
 *
 * 用 `getTimezoneOffset()` 反推北京时间（与官方同款写法），不依赖宿主时区设置。
 * 高峰 = 「计价意义的工作日」的 9-12 与 14-18 点；法定假日收空闲价、调休补班的周末
 * 收高峰价，与浏览器半 `lib/client.js` 的 `isWorkday` 同一份口径（两处表必须一起改）。
 */
export function isPeakWindow(now) {
  const at = now instanceof Date
    ? now
    : new Date(typeof now === 'number' && Number.isFinite(now) ? now : Date.now())
  const shifted = new Date(at.getTime() + (at.getTimezoneOffset() + 480) * 60000)
  if (!isWorkday(shifted)) return false
  const hour = shifted.getHours()
  return PEAK_WINDOWS.some(([start, end]) => hour >= start && hour < end)
}

/**
 * 2026 年法定节假日与调休补班日（北京时间按日计）——与 `lib/client.js` 的表是**同一份
 * 事实的两个副本**：浏览器半拿不到 host 侧模块，host 半也走不进浏览器 bundle，各自
 * 持有一份。**改任何一边都必须同步另一边**，否则两个口径对同一时刻给出矛盾答案。
 *
 * 依据《国务院办公厅关于 2026 年部分节假日安排的通知》（国办发明电〔2025〕7 号）。
 * `HOLIDAYS_2026` 只列落在周一至五的放假日子；法定假日本体恰逢周末的（4/4、5/2）
 * 不在表里，由星期判定兜住。2027-01-01 起查不到的日期退回「周一至五即工作日」旧口径，
 * 假日**略微高估**成高峰价，不反向低估。
 */
const HOLIDAYS_2026 = [
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-23',
  '2026-04-06',
  '2026-05-01', '2026-05-04', '2026-05-05',
  '2026-06-19',
  '2026-09-25',
  '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07',
];
/** 2026 年调休补班的周末（这些周六/周日要上班，按工作日收高峰价）。 */
const WORKDAYS_2026 = [
  '2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10',
];

/**
 * 北京时间某一天是不是「计价意义的工作日」。判定顺序：先查表（全量事实）后看星期——
 * 反过来「补班的周六」会被星期判定提前放行成假日。逻辑与 `lib/client.js` 同构。
 */
function isWorkday(beijing) {
  const iso = beijing.getFullYear() + '-' + String(beijing.getMonth() + 1).padStart(2, '0')
    + '-' + String(beijing.getDate()).padStart(2, '0');
  if (HOLIDAYS_2026.includes(iso)) return false;
  if (WORKDAYS_2026.includes(iso)) return true;
  const weekday = beijing.getDay();
  return weekday !== 0 && weekday !== 6;
}

/** 回环来源校验：与本机工作台同源才回；其他设备一律拒绝。 */
function loopbackOrigin(req) {
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    const { hostname } = new URL(origin)
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
  } catch {
    return false
  }
}

/** 写一个 JSON 响应（不缓存：数据每轮都在变）。 */
function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(text)
}

/**
 * Cordis 插件入口。
 *
 * `webServer` 用 `ctx.inject` 拿（而不是硬依赖）：宿主没有 HTTP 层时（headless / SDK），
 * 本插件应当安静地不提供路由，而不是让整个包装载失败——浏览器半那时会退回投影估算。
 */
export function apply(ctx, input) {
  const cfg = input !== null && typeof input === 'object' ? input : {}
  if (cfg.enabled === false) return

  /** `sessionId` → 上次读到的字节位置与折叠状态。 */
  const cache = new Map()

  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => {
      const webServer = scope.webServer
      if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return () => {}
      return webServer.register({
        kind: 'exact',
        path: USAGE_ROUTE,
        handler: async (req, res) => {
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, reason: 'method not allowed' })
            return
          }
          if (!loopbackOrigin(req)) {
            sendJson(res, 403, { ok: false, reason: 'origin-not-trusted' })
            return
          }
          const sessionIds = sessionIdsOf(req.url)
          if (sessionIds.length === 0) {
            sendJson(res, 400, { ok: false, reason: 'missing sessionId' })
            return
          }
          try {
            const dshHome = resolveDshHome()
            const result = summarizeUsage({ dshHome, sessionIds, isPeak: isPeakWindow, cache })
            sendJson(res, 200, {
              ok: true,
              dshHome,
              sessions: result.sessions,
              missing: result.missing,
              priced: 'per-attempt',
            })
          } catch (error) {
            sendJson(res, 500, { ok: false, reason: error instanceof Error ? error.message : String(error) })
          }
        },
      })
    }, 'balance-meter:usage-route')
  })
}
