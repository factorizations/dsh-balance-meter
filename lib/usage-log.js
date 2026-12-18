/**
 * 会话日志的 token 用量折叠与分桶汇总 —— 方案 A 的数据层。
 *
 * 为什么需要这一层：会话投影里的 `tokenUsage` 只有**累计总量**（`totals`）和
 * 「当前这一步」的增量（`last`），没有「每一笔 token 是在什么时刻花的」。于是客户端
 * 只能拿「你看的这一眼属于高峰还是空闲」去乘全部累计量——跨时段的长对话金额会随时钟跳，
 * 11:59 看是 8 元、12:01 再看变成 4 元，而 token 一个没变。
 *
 * 真正的时间线在**持久会话日志**里：`<dshHome>/sessions/<cwd>/<id>/session.v4.jsonl.zstd`
 * 里每个事件都是 `{type, seq, time, data}`，`time` 是 epoch 毫秒；token 用量挂在
 * `assistant/message` 事件的 `data.usage` 上（`{inputTokens, outputTokens, totalTokens,
 * cacheReadTokens}`），并且每笔消息自带 `data.message.source.{provider, model}`。
 * 所以「哪一笔、多少 token、什么模型、什么时刻」四要素齐全。
 *
 * 本模块只做**取数与分桶**，不碰价格：价格表在浏览器半（改价只要改一处），
 * 这里按 `(model, peak)` 把用量分好桶交给它，客户端按各自单价逐桶相乘。
 *
 * 折叠规则**逐条照抄官方**（`@deepseek-ai/dsh-token-meter/lib/types/usage-projection.js`
 * 的 `tokenUsageProjectionDefinition.apply`），否则算出来的总量会与官方投影对不上：
 *   * 同一 `(turn, step)` 的重复结算**替换**而不是累加（`addReplacing`）；
 *   * `llm/retry-started` 关闭当前替换槽，重试那次**累加**（那确实是第二次真实调用）；
 *   * 用量优先取 `event.data.usage`，否则退回消息流里最后一个 usage chunk。
 *
 * @module dsh-balance-readout/usage-log
 */
import { zstdDecompressSync } from 'node:zlib'

/** zstd 帧魔数。手工切帧用，不依赖持久化后端的解码器。 */
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]

/** 用量里会被计价的四个字段（与官方投影同名）。 */
export const USAGE_KEYS = Object.freeze([
  'uncachedInputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
])

/** 空的用量桶。 */
export function zeroTotals() {
  return { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

/**
 * 把一段缓冲按 zstd 帧切开并逐帧解码。
 *
 * 日志是**追加**的：每个批次追加一帧。所以只要记住「已经消化到哪个字节」，下次就能
 * 只处理新增帧。末帧可能是撕裂的（崩溃恢复只保证完整帧有效），那时**停在帧起点、
 * 不前进**，留给下次重试——这与官方「撕裂帧只贡献其中完整解码出的记录」一致。
 *
 * @param buffer 整个文件的字节。
 * @param fromOffset 从哪个字节开始找帧起点。
 * @returns `{ texts, nextOffset, frames }`；`nextOffset` 是下一个未消化的字节位置。
 */
export function splitFrames(buffer, fromOffset = 0) {
  const starts = []
  for (let i = fromOffset; i + 3 < buffer.length; i += 1) {
    if (buffer[i] === ZSTD_MAGIC[0] && buffer[i + 1] === ZSTD_MAGIC[1]
      && buffer[i + 2] === ZSTD_MAGIC[2] && buffer[i + 3] === ZSTD_MAGIC[3]) {
      starts.push(i)
    }
  }
  const texts = []
  let nextOffset = fromOffset
  for (let k = 0; k < starts.length; k += 1) {
    const start = starts[k]
    const end = k + 1 < starts.length ? starts[k + 1] : buffer.length
    let decoded
    try {
      decoded = zstdDecompressSync(buffer.subarray(start, end))
    } catch {
      // 撕裂的末帧：不前进，下次从这里重试。
      break
    }
    texts.push(decoded.toString('utf8'))
    nextOffset = end
  }
  return { texts, nextOffset, frames: texts.length }
}

/** 把若干段解码后的文本按行解析成事件；无法解析的行直接丢弃（不因此整体失败）。 */
export function parseJsonLines(texts) {
  const events = []
  for (const text of texts) {
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try {
        events.push(JSON.parse(trimmed))
      } catch {
        /* 单行损坏不影响其余 */
      }
    }
  }
  return events
}

/** 从消息流里取最后一个 usage chunk（官方 `lastAssistantStreamChunk` 的等价物）。 */
function lastStreamUsage(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const chunk = stream[i]
    const usage = chunk !== null && typeof chunk === 'object' ? chunk.chunk?.usage : undefined
    if (usage !== undefined && usage !== null && typeof usage === 'object') return usage
  }
  return undefined
}

/**
 * 这一条事件报告的用量（官方 `usageOf` 的等价物）。
 * @returns `{inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?}` 或 undefined。
 */
export function usageOf(event) {
  if (event === null || typeof event !== 'object') return undefined
  if (event.type === 'assistant/message' && event.data?.usage !== undefined) return event.data.usage
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined
  return lastStreamUsage(event.data?.stream)
}

/**
 * 这条事件是走哪个提供方、哪个模型跑出来的。
 *
 * **必须同时带 provider**：同一个 model id 在不同 provider 下花的是不同的钱——
 * DeepSeek 官方模型扣人民币，WorkBuddy 路由的模型扣积分。只记 model 会把两边混成一笔。
 * 取不到就返回 null，由调用方当作「未知」单独列，而不是猜成主会话那个。
 */
export function routeOf(event) {
  const source = event?.data?.message?.source
  const provider = source?.provider ?? event?.data?.provider
  const model = source?.model ?? event?.data?.model
  return {
    provider: typeof provider === 'string' && provider.length > 0 ? provider : null,
    model: typeof model === 'string' && model.length > 0 ? model : null,
  }
}

/** 官方口径：`inputTokens` 是**未命中缓存**的那部分，其余同名对齐。 */
export function bucketsFrom(usage) {
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
  return {
    uncachedInputTokens: num(usage.inputTokens),
    outputTokens: num(usage.outputTokens),
    cacheReadTokens: num(usage.cacheReadTokens),
    cacheWriteTokens: num(usage.cacheWriteTokens),
  }
}

function bucketsEqual(left, right) {
  return USAGE_KEYS.every((key) => left[key] === right[key])
}

/** 官方 `addReplacing`：先减掉被替换的那一笔，再加新的。 */
function addReplacing(totals, previous, next) {
  const out = {}
  for (const key of USAGE_KEYS) out[key] = totals[key] - (previous === null ? 0 : previous[key]) + next[key]
  return out
}

/** 一份可增量的折叠状态。 */
export function createFoldState() {
  return {
    totals: zeroTotals(),
    /** `turn:step` → 该步的逐笔记录数组（retry 会让同一步出现多条）。 */
    steps: new Map(),
    /** 官方语义里的「当前替换槽」：同 turn+step 的重复结算替换它。 */
    last: null,
    messages: 0,
    stepsCount: 0,
    retries: 0,
    /** 最后一次事件的时间，用于「新鲜度」显示。 */
    lastTime: null,
  }
}

/**
 * 把一条事件折进状态。返回是否改变了用量。
 *
 * 逐笔记录（`steps`）与官方的替换语义必须**同时**维护：金额要按每一笔自己的时刻算，
 * 所以不能只留计数。
 */
export function foldEvent(state, event) {
  if (event === null || typeof event !== 'object') return false

  if (event.type === 'llm/retry-started') {
    const turn = event.data?.turn
    const step = event.data?.step
    if (state.last !== null && state.last.turn === turn && state.last.step === step) {
      state.last = null
      state.retries += 1
      return true
    }
    return false
  }

  const usage = usageOf(event)
  if (usage === undefined) {
    if (typeof event.time === 'number') state.lastTime = event.time
    return false
  }

  const turn = event.data?.turn
  const step = event.data?.step
  if (typeof turn !== 'number' || typeof step !== 'number') return false

  const buckets = bucketsFrom(usage)
  const key = turn + ':' + step
  const previous = state.last !== null && state.last.turn === turn && state.last.step === step
    ? state.last.buckets
    : null

  // 完全相同的重复结算：官方直接跳过，金额与逐笔都不该动。
  if (previous !== null && bucketsEqual(previous, buckets)) return false

  const time = typeof event.time === 'number' ? event.time : null
  const route = routeOf(event)
  const entry = { time, turn, step, buckets, provider: route.provider, model: route.model }

  const existing = state.steps.get(key)
  if (previous !== null && existing !== undefined && existing.length > 0) {
    // 同一步的替换结算：覆盖最后一条，而不是新增一条（否则会重复计费）。
    existing[existing.length - 1] = entry
  } else {
    // 新的一步，或 retry 之后的另一次真实调用：追加。
    if (existing === undefined) {
      state.steps.set(key, [entry])
      state.stepsCount += 1
    } else {
      existing.push(entry)
    }
  }

  state.totals = addReplacing(state.totals, previous, buckets)
  state.last = { turn, step, buckets }
  state.messages += 1
  if (time !== null) state.lastTime = time
  return true
}

/** 批量折叠。 */
export function foldEvents(state, events) {
  for (const event of events) foldEvent(state, event)
  return state
}

/**
 * 按 `(provider, model, peak)` 把逐笔用量聚成桶。
 *
 * 同一路由、同一时段的价格完全相同，所以合并成桶不损失精度，却让返回体与
 * 「路由数 × 时段数」同阶（通常个位数），而不是与消息条数同阶。
 *
 * @param state 折叠状态。
 * @param isPeak `(timeMs) => boolean`，由调用方注入时段口径。
 */
export function bucketSummary(state, isPeak) {
  const buckets = new Map()
  for (const entries of state.steps.values()) {
    for (const entry of entries) {
      const peak = entry.time === null ? null : isPeak(entry.time) === true
      const key = String(entry.provider) + '\u0000' + String(entry.model) + '\u0000' + String(peak)
      let bucket = buckets.get(key)
      if (bucket === undefined) {
        bucket = { provider: entry.provider, model: entry.model, peak, totals: zeroTotals(), count: 0 }
        buckets.set(key, bucket)
      }
      for (const field of USAGE_KEYS) bucket.totals[field] += entry.buckets[field]
      bucket.count += 1
    }
  }
  return [...buckets.values()]
}
