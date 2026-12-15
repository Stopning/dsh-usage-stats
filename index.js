/**
 * dsh-usage-stats
 * Token / cost / budget / CPU statistics over the DSH session projection cache.
 */

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { zstdDecompressSync } from 'node:zlib'

/** zstd frame magic（`0xFD2FB528` 小端）。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * 把首尾相接的多帧 zstd 缓冲切成单帧。
 *
 * 会话日志是追加写的，每批写入各自封一帧，于是整个文件是几百个 frame 连在一起。
 * `zstdDecompressSync` 和流式解压都只处理第一帧，剩下的会报 `ZSTD_error_prefix_unknown`。
 */
function* splitZstdFrames(buffer) {
  let start = buffer.indexOf(ZSTD_MAGIC, 0)
  if (start === -1) return
  while (start !== -1) {
    const next = buffer.indexOf(ZSTD_MAGIC, start + ZSTD_MAGIC.length)
    yield buffer.subarray(start, next === -1 ? buffer.length : next)
    start = next
  }
}

/** Nanoseconds -> milliseconds; an empty histogram reports NaN, so clamp to 0. */
function roundDelay(ns) {
  return Number.isFinite(ns) ? Math.round(ns / 1000) / 1000 : 0
}
import { homedir, cpus, loadavg, totalmem } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'dsh-usage-stats'
export const inject = ['storageDomain', 'connection']

const RANGES = ['24h', '7d', '14d', '30d', 'all']

/**
 * Minimal standard-schema config.
 *
 * The bundle is installed as a symlink into the profile, so bare imports are
 * resolved from the workspace real path and would need their own node_modules.
 * Cordis only requires `Config["~standard"].validate()`, so the schema lives
 * here instead of pulling a validation library in.
 */
function defineConfig(spec) {
  const keys = Object.keys(spec)
  const schema = {
    '~standard': {
      version: 1,
      vendor: 'dsh-usage-stats',
      validate(value) {
        const input = value && typeof value === 'object' ? value : {}
        const issues = []
        const result = {}
        for (const key of keys) {
          const field = spec[key]
          let raw = input[key]
          if (raw === undefined || raw === null) raw = field.default
          if (raw === undefined) continue
          if (field.type === 'number') {
            if (typeof raw !== 'number' || !Number.isFinite(raw)) {
              issues.push({ message: `${key} must be a finite number`, path: [key] })
              continue
            }
            if (field.min !== undefined && raw < field.min) {
              issues.push({ message: `${key} must be >= ${field.min}`, path: [key] })
              continue
            }
            if (field.max !== undefined && raw > field.max) {
              issues.push({ message: `${key} must be <= ${field.max}`, path: [key] })
              continue
            }
          } else if (field.type === 'enum') {
            if (!field.values.includes(raw)) {
              issues.push({ message: `${key} must be one of ${field.values.join(', ')}`, path: [key] })
              continue
            }
          }
          result[key] = raw
        }
        if (issues.length) return { issues }
        return { value: result }
      },
    },
  }
  return schema
}

export const Config = defineConfig({
  budgetAmount: { type: 'number', min: 0, default: 100 },
  budgetPeriod: { type: 'enum', values: ['month'], default: 'month' },
  defaultRange: { type: 'enum', values: RANGES, default: '30d' },
  refreshIntervalMs: { type: 'number', min: 1000, default: 5000 },
  topSessions: { type: 'number', min: 1, max: 1000, default: 200 },
  currency: { type: 'enum', values: ['CNY', 'USD'], default: 'CNY' },
})

const NS = 'dsh-usage-stats'
const CACHE_TTL_MS = 15_000
const PRICE_TTL_MS = 60_000
const CPU_SAMPLE_MS = 5_000
const CPU_HISTORY = 60

/* ------------------------------------------------------------------ utils */

function num(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function plain(value) {
  return value !== null && typeof value === 'object' ? value : undefined
}

function rowValue(record, key) {
  const row = plain(record?.rows?.[key])
  return row ? row.val : undefined
}

/* ------------------------------------------------------------------ prices */

/**
 * Model ids are compared without separators and case, so `deepseek-v4-1-flash`
 * and `deepseek-v4.1-flash` resolve to the same price row.
 */
function normalizeModelId(model) {
  return String(model ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Tail of a `vendor/model` key, normalized the same way. */
function modelTail(model) {
  return normalizeModelId(String(model ?? '').split('/').pop())
}

/**
 * Find a price row for `model` inside one table. Both sides are compared
 * without separators, and a `vendor/model` key also matches on its tail.
 */
function lookupModel(table, model) {
  if (!table) return undefined
  const candidates = new Set([normalizeModelId(model), modelTail(model)])
  for (const key of Object.keys(table)) {
    if (candidates.has(normalizeModelId(key)) || candidates.has(modelTail(key))) return table[key]
  }
  return undefined
}

/**
 * Same as `lookupModel`, but keeps the newest `checkedAt` row when several
 * providers list the same model under different prices.
 */
function lookupModelAcrossProviders(providers, model) {
  let best
  let bestAt = -Infinity
  for (const entry of Object.values(plain(providers) ?? {})) {
    const table = plain(entry?.models)
    if (!table) continue
    for (const key of Object.keys(table)) {
      const candidates = new Set([normalizeModelId(model), modelTail(model)])
      if (!candidates.has(normalizeModelId(key)) && !candidates.has(modelTail(key))) continue
      const checkedAt = Date.parse(table[key]?.checkedAt ?? '') || 0
      if (checkedAt >= bestAt) {
        bestAt = checkedAt
        best = table[key]
      }
    }
  }
  return best
}

/**
 * Resolve a price table for one provider:model pair.
 * `bucket` is 'peak' | 'off' | undefined (flat pricing).
 *
 * Resolution order:
 *   1. bundled model table (official DeepSeek models, peak/off aware)
 *   2. the channel's own provider table
 *   3. the same model priced under another channel (published list price)
 *   4. the default table, flagged as an estimate
 */
function resolvePrice(prices, provider, model, bucket) {
  // 1) direct model table (deepseek official models, peak/off aware)
  const direct = lookupModel(prices.models, model)
  if (direct) {
    const tier = bucket === 'peak' ? direct.peak : bucket === 'off' ? direct.offPeak : undefined
    const table = tier ?? direct
    return {
      source: 'model',
      cacheHit: num(table.cacheHit),
      cacheMiss: num(table.cacheMiss),
      cacheWrite: Number.isFinite(table.cacheWrite) ? num(table.cacheWrite) : undefined,
      output: num(table.output),
      peakAware: Boolean(direct.peak && direct.offPeak),
    }
  }

  // 2) provider table (flat, or utc-peak with explicit peak/offPeak)
  const providers = plain(prices.providers) ?? {}
  const providerEntry = plain(providers[provider])
  const own = lookupModel(providerEntry?.models, model)
  if (own) {
    const tier = bucket === 'peak' ? own.peak : bucket === 'off' ? own.offPeak : undefined
    if (tier) {
      return {
        source: 'provider-peak',
        cacheHit: num(tier.cacheHit ?? tier.cachedInput),
        cacheMiss: num(tier.cacheMiss ?? tier.input),
        cacheWrite: Number.isFinite(tier.cacheWrite) ? num(tier.cacheWrite) : undefined,
        output: num(tier.output),
        peakAware: true,
      }
    }
    return {
      source: 'provider',
      cacheHit: num(own.cacheHit ?? own.cachedInput),
      cacheMiss: num(own.cacheMiss ?? own.input),
      cacheWrite: Number.isFinite(own.cacheWrite) ? num(own.cacheWrite) : undefined,
      output: num(own.output),
      peakAware: false,
    }
  }

  // 3) the same model listed by another channel
  const proxied = lookupModelAcrossProviders(providers, model)
  if (proxied) {
    const tier = bucket === 'peak' ? proxied.peak : bucket === 'off' ? proxied.offPeak : undefined
    const table = tier ?? proxied
    return {
      source: 'proxied',
      cacheHit: num(table.cacheHit ?? table.cachedInput),
      cacheMiss: num(table.cacheMiss ?? table.input),
      cacheWrite: Number.isFinite(table.cacheWrite) ? num(table.cacheWrite) : undefined,
      output: num(table.output),
      peakAware: Boolean(table.peak && table.offPeak),
      proxied: true,
    }
  }

  // 4) default fallback
  const fallback = plain(prices.default)
  if (fallback) {
    const tier = bucket === 'peak' ? fallback.peak : bucket === 'off' ? fallback.offPeak : undefined
    const table = tier ?? fallback
    return {
      source: 'default',
      cacheHit: num(table.cacheHit),
      cacheMiss: num(table.cacheMiss),
      cacheWrite: Number.isFinite(table.cacheWrite) ? num(table.cacheWrite) : undefined,
      output: num(table.output),
      peakAware: Boolean(fallback.peak && fallback.offPeak),
      estimated: true,
    }
  }

  return { source: 'none', cacheHit: 0, cacheMiss: 0, output: 0, peakAware: false, estimated: true }
}

/**
 * Cost of one bucket, in USD.
 */
function bucketCostUsd(bucket, price) {
  const uncached = num(bucket?.uncached)
  const cacheRead = num(bucket?.cacheRead)
  const cacheWrite = num(bucket?.cacheWrite)
  const output = num(bucket?.output)
  // cacheWrite falls back to the miss rate because most providers bill the
  // first-time write of a prompt at input price; a table can override it.
  const writeRate = Number.isFinite(price.cacheWrite) ? price.cacheWrite : price.cacheMiss
  const usd =
    (uncached * price.cacheMiss +
      cacheRead * price.cacheHit +
      cacheWrite * writeRate +
      output * price.output) /
    1_000_000
  return { usd, tokens: uncached + cacheRead + cacheWrite + output }
}

/* ------------------------------------------------------------------ collect */

function collectSessions(table) {
  const sessions = []
  for (const [id, record] of table.entries()) {
    const identity = plain(record?.identity)
    const activity = plain(rowValue(record, 'contextActivity'))
    const days = plain(activity?.days) ?? {}
    const usage = plain(rowValue(record, 'tokenUsage'))
    const totals = plain(usage?.totals) ?? {}
    const stats = plain(rowValue(record, 'sessionStats')) ?? {}
    const title = rowValue(record, 'title')
    const model = plain(rowValue(record, 'modelSelection'))?.lastUsed ?? undefined
    const timeline = plain(rowValue(record, 'contextTimeline'))
    const timing = plain(timeline?.timing)
    const commandStats = plain(timeline?.commandStats)

    const dayEntries = []
    for (const [date, day] of Object.entries(days)) {
      const d = plain(day)
      if (!d) continue
      dayEntries.push({ date, day: d })
    }

    const totalTokens =
      num(totals.uncachedInputTokens) +
      num(totals.outputTokens) +
      num(totals.cacheReadTokens) +
      num(totals.cacheWriteTokens)

    // `contextActivity.days` 只记本会话自己产生的消耗：fork/分支会话从父会话继承来的
    // 那部分事件（`time < createdAt`）永远不进 `days`，于是总量比 `tokenUsage.totals`
    // 少一大截（实测差 3.7 亿）。差额补到该会话 `days` 里用量最大的那天：这样总量对齐
    // `totals`，又不会凭空造出一个畸高的假峰。cost 不动，它是按天真实计价的。
    const daySum = dayEntries.reduce((sum, entry) => sum + num(entry.day.tokens), 0)
    const inherited = totalTokens - daySum
    if (inherited > 0 && dayEntries.length > 0) {
      let peak = dayEntries[0]
      for (const entry of dayEntries) if (num(entry.day.tokens) > num(peak.day.tokens)) peak = entry
      peak.day = { ...peak.day, tokens: num(peak.day.tokens) + inherited }
    } else if (inherited > 0) {
      dayEntries.push({ date: localDate(num(identity?.createdAt) || Date.now()), day: { tokens: inherited } })
    }

    sessions.push({
      id,
      title: typeof title === 'string' && title !== '' ? title : undefined,
      createdAt: num(identity?.createdAt),
      cwd: typeof identity?.cwd === 'string' ? identity.cwd : undefined,
      totals: {
        uncached: num(totals.uncachedInputTokens),
        output: num(totals.outputTokens),
        cacheRead: num(totals.cacheReadTokens),
        cacheWrite: num(totals.cacheWriteTokens),
      },
      totalTokens,
      stats: {
        turns: num(stats.turns),
        steps: num(stats.steps),
        llmMs: num(stats.llmMs),
        toolMs: num(stats.toolMs),
        ttftMs: num(stats.ttftMs),
        ttftSteps: num(stats.ttftSteps),
        decodeMs: num(stats.decodeMs),
        decodeTokens: num(stats.decodeTokens),
      },
      perf: {
        wallMs: num(timing?.wallMs),
        genMs: num(timing?.genMs),
        toolCalls: num(timing?.toolCalls),
        toolBusyMs: num(timing?.toolBusyMs),
        commandRuns: num(commandStats?.runs),
        commandFailed: num(commandStats?.failed),
      },
      model: model ? { provider: model.provider, model: model.model } : undefined,
      days: dayEntries,
    })
  }
  return sessions
}

/** 时间戳（毫秒）归到本地日历日，与投影缓存 `days` 的键同口径。 */
function localDate(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/* ------------------------------------------------------------------ pricing */

async function loadPrices() {
  const path = join(homedir(), '.dsh', 'storages', 'cost-meter', 'ledger.json')
  try {
    const raw = await readFile(path, 'utf-8')
    const parsed = JSON.parse(raw)
    const config = plain(parsed?.config) ?? {}
    const prices = plain(config.prices) ?? {}
    return {
      prices,
      exchangeRate: num(config.exchangeRate, 1) || 1,
      currency: typeof config.currency === 'string' ? config.currency : 'CNY',
      // ledger.json stores the display symbol; fall back to the currency's glyph
      symbol:
        typeof config.symbol === 'string' && config.symbol !== ''
          ? config.symbol
          : (typeof config.currency === 'string' && config.currency === 'USD' ? '$' : '¥'),
      decimals: num(config.decimals, 2),
      peakEnabled: config.peakEnabled !== false,
      source: path,
    }
  } catch (error) {
    return { prices: {}, exchangeRate: 1, currency: 'CNY', symbol: '¥', decimals: 2, peakEnabled: true, error: String(error) }
  }
}

/* ------------------------------------------------------------ budget store */

/** Private store: survives restarts without touching the profile config. */
function budgetPath() {
  return join(homedir(), '.dsh', 'storages', 'dsh-usage-stats', 'budget.json')
}

async function readStoredBudget() {
  try {
    const parsed = JSON.parse(await readFile(budgetPath(), 'utf-8'))
    const amount = Number(parsed?.amount)
    return Number.isFinite(amount) && amount >= 0 ? amount : undefined
  } catch {
    return undefined
  }
}

async function writeStoredBudget(amount) {
  const path = budgetPath()
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ amount, updatedAt: new Date().toISOString() }, null, 2), 'utf-8')
}

/* ------------------------------------------------------------------ host */

export function apply(ctx, config) {
  const settings = {
    // seeded from config, then overridden by the stored value once loaded
    budgetAmount: num(config?.budgetAmount, 100),
    budgetPeriod: config?.budgetPeriod === 'month' ? 'month' : 'month',
    defaultRange: RANGES.includes(config?.defaultRange) ? config.defaultRange : '30d',
    refreshIntervalMs: num(config?.refreshIntervalMs, 5000),
    topSessions: num(config?.topSessions, 200),
    currency: config?.currency === 'USD' ? 'USD' : 'CNY',
  }

  let sessionsCache = { at: 0, value: null }
  let priceCache = { at: 0, value: null }

  // the panel's inline editor wins over the config default
  readStoredBudget()
    .then((amount) => {
      if (amount !== undefined) settings.budgetAmount = amount
    })
    .catch((error) => ctx.logger?.warn?.(`${NS}: budget load failed (${String(error)})`))

  /**
   * 所有会话：官方主域来自运行时，归档类插件自己那份投影缓存域来自磁盘。
   *
   * 归档类插件会把旧会话从主域搬走，但历史每日 token 留在自己打开的
   * `session_projcache_<name>` 域里（实测 `session_projcache_archive_manager_v2`，
   * 装着 2026-10-21/22 共 50.8M tokens）。只读主域会让「近 30 天」和「全部」
   * 两档数字一样且偏小。
   *
   * 那个域不保证在运行时被打开，所以走磁盘：`~/.dsh/storages/<domain>/sessions/*.json`
   * 与主域同格式（per-record，每文件 `{version, record:{sessionId, identity, rows}}`）。
   */
  const STORAGES_DIR = join(homedir(), '.dsh', 'storages')
  const ARCHIVE_SCAN_TTL_MS = 60_000
  let archiveCache = { at: 0, value: [] }

  async function loadArchiveSessions() {
    const now = Date.now()
    if (now - archiveCache.at < ARCHIVE_SCAN_TTL_MS) return archiveCache.value
    const sessions = []
    let names = []
    try {
      names = await readdir(STORAGES_DIR)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-usage-stats: storages scan failed (${String(error)})`)
      archiveCache = { at: now, value: sessions }
      return sessions
    }
    for (const name of names) {
      // 主域由运行时提供（内存里最新），磁盘这份只是它的持久化副本。
      if (name === 'session_projcache' || !name.startsWith('session_projcache')) continue
      const dir = join(STORAGES_DIR, name, 'sessions')
      let files = []
      try {
        files = await readdir(dir)
      } catch {
        continue
      }
      const records = new Map()
      for (const file of files) {
        if (!file.endsWith('.json')) continue
        try {
          const raw = JSON.parse(await readFile(join(dir, file), 'utf8'))
          const record = plain(raw?.record)
          if (!record) continue
          records.set(file.slice(0, -5), record)
        } catch {
          // 单个坏文件不该让整轮统计失败。
        }
      }
      if (records.size === 0) continue
      try {
        sessions.push(...collectSessions(records))
      } catch (error) {
        ctx.logger?.warn?.(`dsh-usage-stats: archive domain '${name}' failed (${String(error)})`)
      }
    }
    archiveCache = { at: now, value: sessions }
    return sessions
  }

  /**
   * 已删除会话的用量补偿。
   *
   * DSH 删会话时会把主域的 `contextActivity.days` 和 `tokenUsage.totals` 一起抹掉，
   * 那部分历史用量就从面板里永久消失 —— 用户看到的总量会无故变小。删除前实测到的
   * 每日数字记在 `~/.dsh/storages/dsh-usage-stats/deleted-sessions.json`，这里把它
   * 还原成一条虚拟会话，走正常聚合流程。
   */
  const DELETED_LEDGER = join(homedir(), '.dsh', 'storages', 'dsh-usage-stats', 'deleted-sessions.json')
  let deletedCache = { at: 0, value: [] }

  async function loadDeletedSessions() {
    const now = Date.now()
    if (now - deletedCache.at < ARCHIVE_SCAN_TTL_MS) return deletedCache.value
    const sessions = []
    try {
      const raw = JSON.parse(await readFile(DELETED_LEDGER, 'utf8'))
      for (const entry of Array.isArray(raw?.sessions) ? raw.sessions : []) {
        const days = []
        for (const row of Array.isArray(entry?.days) ? entry.days : []) {
          if (typeof row?.date !== 'string' || !(num(row.tokens) > 0)) continue
          days.push({ date: row.date, day: { tokens: num(row.tokens), cost: plain(row.cost) ?? {} } })
        }
        if (days.length === 0) continue
        const totalTokens = days.reduce((sum, row) => sum + num(row.day.tokens), 0)
        sessions.push({
          id: String(entry.id ?? `__deleted__:${days[0].date}`),
          title: typeof entry.title === 'string' ? entry.title : undefined,
          recovered: true,
          createdAt: Date.parse(`${days[0].date}T00:00:00Z`),
          totals: { uncached: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          totalTokens,
          stats: { turns: 0, steps: 0, llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 },
          perf: { wallMs: 0, genMs: 0, toolCalls: 0, toolBusyMs: 0, commandRuns: 0, commandFailed: 0 },
          days,
        })
      }
    } catch {
      // 账本不存在或损坏时静默跳过：补偿是附加项，不该影响正常统计。
    }
    deletedCache = { at: now, value: sessions }
    return sessions
  }

  /**
   * 运行时可见的 `session_projcache*` 域。域名不可枚举时（`DomainFacility.domains`
   * 是开放域名 Map，`get(name)` 只接受已知名字）退回主域。
   */
  function projcacheTables() {
    const facility = ctx.get('storageDomain')
    const tables = []
    try {
      const domains = facility?.domains
      if (domains && typeof domains.forEach === 'function') {
        for (const [name, domain] of domains) {
          const table = typeof name === 'string' && name.startsWith('session_projcache') ? domain?.table?.('sessions') : undefined
          if (table && typeof table.entries === 'function') tables.push(table)
        }
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-usage-stats: domain scan failed (${String(error)})`)
    }
    if (tables.length === 0) {
      const table = facility?.get?.('session_projcache')?.table?.('sessions')
      if (table && typeof table.entries === 'function') tables.push(table)
    }
    return tables
  }

  async function getSessions() {
    const now = Date.now()
    if (sessionsCache.value && now - sessionsCache.at < CACHE_TTL_MS) return sessionsCache.value
    const byId = new Map()
    // 跨来源同 id 视为同一会话，保留 token 更多的那份（归档快照可能更旧）。
    const keep = (session) => {
      const prev = byId.get(session.id)
      if (!prev || num(session.totalTokens) > num(prev.totalTokens)) byId.set(session.id, session)
    }
    for (const table of projcacheTables()) {
      try {
        for (const session of collectSessions(table)) keep(session)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-usage-stats: session collection failed (${String(error)})`)
      }
    }
    try {
      for (const session of await loadArchiveSessions()) keep(session)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-usage-stats: archive collection failed (${String(error)})`)
    }
    try {
      for (const session of await loadDeletedSessions()) keep(session)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-usage-stats: deleted ledger failed (${String(error)})`)
    }
    const sessions = [...byId.values()]
    sessionsCache = { at: now, value: sessions }
    return sessions
  }

  async function getPrices() {
    const now = Date.now()
    if (priceCache.value && now - priceCache.at < PRICE_TTL_MS) return priceCache.value
    const value = await loadPrices()
    priceCache = { at: now, value }
    return value
  }

  /* -------------------------------------------------------- aggregation */

  function rangeStart(range, now) {
    if (range === '24h') return now - 86_400_000
    if (range === '7d') return now - 7 * 86_400_000
    if (range === '14d') return now - 14 * 86_400_000
    if (range === '30d') return now - 30 * 86_400_000
    return null
  }

  function inRange(date, from) {
    if (from === null) return true
    const ts = Date.parse(`${date}T00:00:00Z`)
    return Number.isFinite(ts) ? ts >= from : true
  }

  /** Coarsest unit that keeps the series readable in one row of bars. */
  const MAX_BARS = 32

  function bucketKey(date, unit) {
    if (unit === 'day') return date
    if (unit === 'week') {
      // ISO-ish week of the month is not meaningful across months, so anchor
      // on the Monday of the week instead: "W 2026-11-03".
      const ts = Date.parse(`${date}T00:00:00Z`)
      if (!Number.isFinite(ts)) return date
      const dow = new Date(ts).getUTCDay() || 7
      const monday = new Date(ts - (dow - 1) * 86_400_000)
      return `W ${monday.toISOString().slice(0, 10)}`
    }
    return date.slice(0, 7)
  }

  /**
   * Fold a per-day series into at most MAX_BARS bars. A long "all" range can
   * span months; drawing one bar per day squeezes every bar to sub-pixel width,
   * so aggregate by week, then by month, until the series fits.
   */
  function foldTimeline(timeline) {
    if (timeline.length <= MAX_BARS) return { unit: 'day', days: timeline }
    for (const unit of ['week', 'month']) {
      const buckets = new Map()
      for (const d of timeline) {
        const key = bucketKey(d.date, unit)
        const cur = buckets.get(key)
        if (!cur) {
          buckets.set(key, { ...d, date: key })
          continue
        }
        for (const field of ['uncached', 'output', 'cacheRead', 'cacheWrite', 'tokens', 'costUsd']) {
          cur[field] = (cur[field] ?? 0) + (d[field] ?? 0)
        }
      }
      if (buckets.size <= MAX_BARS || unit === 'month') {
        return { unit, days: [...buckets.values()] }
      }
    }
    return { unit: 'month', days: timeline }
  }

  async function buildOverview(range, currencyOverride) {
    const [sessions, priceInfo] = await Promise.all([getSessions(), getPrices()])
    const from = rangeStart(range, Date.now())
    const rate = priceInfo.exchangeRate
    const currency = currencyOverride === 'USD' || currencyOverride === 'CNY' ? currencyOverride : settings.currency
    const toDisplay = (usd) => (currency === 'USD' ? usd : usd * rate)

    const totals = { uncached: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0 }
    const byDay = new Map()
    const byModel = new Map()
    const estimatedModels = new Set()
    const perf = {
      turns: 0,
      wallMs: 0,
      ttftMs: 0,
      ttftSteps: 0,
      decodeMs: 0,
      decodeTokens: 0,
      commandRuns: 0,
      commandFailed: 0,
    }
    let sessionCount = 0
    let fallbackSessions = 0

    /** USD cost of one day entry, priced per provider:model:tier bucket. */
    const costOfDay = (day) => {
      let usd = 0
      const cost = plain(day?.cost) ?? {}
      for (const [provider, models] of Object.entries(cost)) {
        for (const [model, tiers] of Object.entries(plain(models) ?? {})) {
          for (const [tier, values] of Object.entries(plain(tiers) ?? {})) {
            const bucketName = tier === 'peak' ? 'peak' : tier === 'off' ? 'off' : undefined
            const price = resolvePrice(priceInfo.prices, provider, model, bucketName)
            usd += bucketCostUsd(values, price).usd
          }
        }
      }
      return usd
    }

    for (const session of sessions) {
      const dayRows = session.days.length > 0
        ? session.days
        : session.totalTokens > 0
          ? [{ date: new Date(session.createdAt || Date.now()).toISOString().slice(0, 10), day: { tokens: session.totalTokens } }]
          : []
      if (session.totalTokens > 0 && session.days.length === 0) fallbackSessions++
      if (dayRows.length === 0) continue

      let sessionTokens = 0
      let sessionInRange = false
      let sessionRangeTurns = 0
      let sessionRangeWallMs = 0
      for (const { date, day } of dayRows) {
        if (!inRange(date, from)) continue
        sessionTokens += num(day.tokens)
        sessionRangeTurns += num(day.turns)
        sessionRangeWallMs += num(day.wallMs)
        sessionInRange = true

        const bucket = byDay.get(date) ?? {
          date,
          uncached: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          tokens: 0,
          costUsd: 0,
          requests: 0,
          turns: 0,
        }
        bucket.tokens += num(day.tokens)
        bucket.requests += num(day.requests)
        bucket.turns += num(day.turns)
        bucket.costUsd += costOfDay(day)

        const cost = plain(day.cost) ?? {}
        for (const [provider, models] of Object.entries(cost)) {
          const modelMap = plain(models) ?? {}
          for (const [model, tiers] of Object.entries(modelMap)) {
            const tierMap = plain(tiers) ?? {}
            for (const [tier, values] of Object.entries(tierMap)) {
              const bucketName = tier === 'peak' ? 'peak' : tier === 'off' ? 'off' : undefined
              const price = resolvePrice(priceInfo.prices, provider, model, bucketName)
              if (price.source === 'default' || price.source === 'none') estimatedModels.add(`${provider}:${model}`)
              bucket.uncached += num(values?.uncached)
              bucket.output += num(values?.output)
              bucket.cacheRead += num(values?.cacheRead)
              bucket.cacheWrite += num(values?.cacheWrite)

              const key = `${provider}:${model}`
              const entry = byModel.get(key) ?? {
                key,
                provider,
                model,
                tokens: 0,
                costUsd: 0,
                estimated: false,
                priceSource: price.source,
              }
              entry.tokens += num(values?.uncached) + num(values?.cacheRead) + num(values?.cacheWrite) + num(values?.output)
              entry.costUsd += bucketCostUsd(values, price).usd
              if (price.estimated) entry.estimated = true
              if (price.source === 'proxied') entry.priceSource = 'proxied'
              byModel.set(key, entry)
            }
          }
        }
        byDay.set(date, bucket)
      }
      // 恢复出来的虚拟会话不是真实会话，不计入会话数
      if (sessionTokens > 0 && !session.recovered) sessionCount++
      if (sessionInRange) {
        // turns/wallMs come from the day buckets so they match the selected range;
        // ttft/decode are lifetime rates (per-day timings are not recorded).
        perf.turns += sessionRangeTurns
        perf.wallMs += sessionRangeWallMs
        perf.ttftMs += session.stats.ttftMs
        perf.ttftSteps += session.stats.ttftSteps
        perf.decodeMs += session.stats.decodeMs
        perf.decodeTokens += session.stats.decodeTokens
        perf.commandRuns += session.perf.commandRuns
        perf.commandFailed += session.perf.commandFailed
      }
    }

    for (const bucket of byDay.values()) {
      totals.uncached += bucket.uncached
      totals.output += bucket.output
      totals.cacheRead += bucket.cacheRead
      totals.cacheWrite += bucket.cacheWrite
      totals.tokens += bucket.tokens
    }

    const timeline = [...byDay.values()].sort((a, b) => (a.date < b.date ? -1 : 1))
    const totalCostUsd = timeline.reduce((sum, b) => sum + b.costUsd, 0)
    // Long ranges fold to weeks/months so the bars keep a readable width.
    const folded = foldTimeline(timeline)

    // monthly budget: current calendar month, computed over ALL sessions
    // (independent of the selected display range)
    const now = new Date()
    const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
    let monthCostUsd = 0
    let monthTokens = 0
    for (const session of sessions) {
      for (const { date, day } of session.days) {
        if (!date.startsWith(monthKey)) continue
        monthCostUsd += costOfDay(day)
        monthTokens += num(day.tokens)
      }
    }

    const budgetAmount = settings.budgetAmount
    const budgetUsed = toDisplay(monthCostUsd)

    return {
      range,
      requestedRange: range,
      currency,
      symbol: currency === 'USD' ? '$' : priceInfo.symbol,
      exchangeRate: rate,
      sessions: sessionCount,
      fallbackSessions,
      totals: {
        ...totals,
        // hit rate is measured against the input side only; folding output
        // tokens in would understate it
        cacheHitRate:
          totals.cacheRead + totals.uncached > 0
            ? totals.cacheRead / (totals.cacheRead + totals.uncached)
            : 0,
        avgTokensPerSession: sessionCount > 0 ? Math.round(totals.tokens / sessionCount) : 0,
      },
      cost: {
        usd: totalCostUsd,
        display: toDisplay(totalCostUsd),
      },
      perf: {
        turns: perf.turns,
        avgTurnMs: perf.turns > 0 ? Math.round(perf.wallMs / perf.turns) : 0,
        avgTtftMs: perf.ttftSteps > 0 ? Math.round(perf.ttftMs / perf.ttftSteps) : 0,
        outputTokensPerSec: perf.decodeMs > 0 ? Math.round((perf.decodeTokens / perf.decodeMs) * 1000) : 0,
        commandRuns: perf.commandRuns,
        commandFailed: perf.commandFailed,
        toolErrorRate: perf.commandRuns > 0 ? perf.commandFailed / perf.commandRuns : 0,
      },
      budget: {
        amount: budgetAmount,
        period: settings.budgetPeriod,
        used: budgetUsed,
        ratio: budgetAmount > 0 ? budgetUsed / budgetAmount : 0,
        over: budgetAmount > 0 && budgetUsed > budgetAmount,
        month: monthKey,
        monthTokens,
        monthCostUsd,
      },
      timeline: folded.days,
      timelineUnit: folded.unit,
      models: [...byModel.values()]
        .sort((a, b) => b.tokens - a.tokens)
        .map((m) => ({ ...m, costDisplay: toDisplay(m.costUsd) })),
      estimatedModels: [...estimatedModels],
      pricingSource: priceInfo.source,
      priceError: priceInfo.error,
    }
  }

  async function buildSessions(range, limit, currencyOverride) {
    const [sessions, priceInfo] = await Promise.all([getSessions(), getPrices()])
    const from = rangeStart(range, Date.now())
    const rate = priceInfo.exchangeRate
    const currency = currencyOverride === 'USD' || currencyOverride === 'CNY' ? currencyOverride : settings.currency
    const toDisplay = (usd) => (currency === 'USD' ? usd : usd * rate)

    const rows = []
    for (const session of sessions) {
      const dayRows = session.days.length > 0
        ? session.days
        : session.totalTokens > 0
          ? [{ date: new Date(session.createdAt || Date.now()).toISOString().slice(0, 10), day: { tokens: session.totalTokens } }]
          : []
      if (dayRows.length === 0) continue

      const entry = {
        id: session.id,
        title: session.title,
        createdAt: session.createdAt,
        cwd: session.cwd,
        model: session.model,
        stats: session.stats,
        tokens: { uncached: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        costUsd: 0,
        // range-scoped activity, summed from the per-day buckets below
        durationMs: 0,
        turns: 0,
        days: [],
      }
      let hasRange = false
      for (const { date, day } of dayRows) {
        if (!inRange(date, from)) continue
        hasRange = true
        const dayRow = {
          date,
          tokens: num(day.tokens),
          requests: num(day.requests),
          turns: num(day.turns),
          costUsd: 0,
        }
        const cost = plain(day.cost) ?? {}
        for (const [provider, models] of Object.entries(cost)) {
          for (const [model, tiers] of Object.entries(plain(models) ?? {})) {
            for (const [tier, values] of Object.entries(plain(tiers) ?? {})) {
              const bucketName = tier === 'peak' ? 'peak' : tier === 'off' ? 'off' : undefined
              const price = resolvePrice(priceInfo.prices, provider, model, bucketName)
              const { usd } = bucketCostUsd(values, price)
              dayRow.costUsd += usd
              entry.tokens.uncached += num(values?.uncached)
              entry.tokens.output += num(values?.output)
              entry.tokens.cacheRead += num(values?.cacheRead)
              entry.tokens.cacheWrite += num(values?.cacheWrite)
            }
          }
        }
        entry.costUsd += dayRow.costUsd
        entry.tokens.total += num(day.tokens)
        entry.durationMs += num(day.wallMs)
        entry.turns += num(day.turns)
        entry.days.push(dayRow)
      }
      if (!hasRange) continue
      // 恢复出来的补差不是真实会话，不占列表行
      if (session.recovered) continue
      rows.push(entry)
    }

    rows.sort((a, b) => b.costUsd - a.costUsd || b.tokens.total - a.tokens.total)
    const capped = rows.slice(0, limit)
    return {
      range,
      currency,
      symbol: currency === 'USD' ? '$' : priceInfo.symbol,
      total: rows.length,
      sessions: capped.map((row) => ({
        ...row,
        costDisplay: toDisplay(row.costUsd),
        durationMs: row.durationMs,
        turns: row.turns,
        days: row.days.map((d) => ({ ...d, costDisplay: toDisplay(d.costUsd) })),
      })),
    }
  }

  /* -------------------------------------------------------- cpu sampling */

  const cpuHistory = []
  let lastCpu = null
  const eventLoop = monitorEventLoopDelay({ resolution: 20 })

  function cpuSample() {
    const usage = process.cpuUsage()
    const now = Date.now()
    const cpusInfo = cpus()
    const cores = cpusInfo.length || 1
    let percent = 0
    if (lastCpu) {
      const wallMs = now - lastCpu.at
      const usedUs = usage.user - lastCpu.user + (usage.system - lastCpu.system)
      if (wallMs > 0) percent = Math.min(100, (usedUs / 1000 / wallMs / cores) * 100)
    }
    lastCpu = { at: now, user: usage.user, system: usage.system }
    const mem = process.memoryUsage()
    const load = loadavg()
    const point = {
      at: now,
      percent: Math.round(percent * 100) / 100,
      userMs: Math.round(usage.user / 1000),
      systemMs: Math.round(usage.system / 1000),
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
      external: mem.external,
      uptimeSec: Math.round(process.uptime()),
      load1: Math.round(load[0] * 100) / 100,
      load5: Math.round(load[1] * 100) / 100,
      load15: Math.round(load[2] * 100) / 100,
      cores,
      totalMem: totalmem(),
      pid: process.pid,
      nodeVersion: process.version,
      // both readings are NaN right after a reset (no samples yet) or when a
      // sample was not taken; report 0 rather than null so the card stays stable
      eventLoopP99: roundDelay(eventLoop.percentile(99)),
      eventLoopMean: roundDelay(eventLoop.mean),
    }
    // the histogram is cumulative since enable; reset so each sample reports
    // the loop delay observed in this interval only
    eventLoop.reset()
    cpuHistory.push(point)
    while (cpuHistory.length > CPU_HISTORY) cpuHistory.shift()
    return point
  }

  function cpuSnapshot() {
    const current = cpuHistory.length > 0 ? cpuHistory[cpuHistory.length - 1] : cpuSample()
    return {
      current,
      history: cpuHistory.map((p) => ({ at: p.at, percent: p.percent, rss: p.rss })),
      sampleIntervalMs: CPU_SAMPLE_MS,
    }
  }

  /* -------------------------------------------------------- routes */

  function json(value) {
    return Response.json(value, { headers: { 'cache-control': 'no-store' } })
  }

  function fail(code, message) {
    return json({ ok: false, error: { code, message } })
  }

  function registerRoute(path, handler) {
    const connection = ctx.get('connection')
    const register = connection?.fetch?.register
    if (typeof register !== 'function') return false
    try {
      ctx.effect(() => register({ path, methods: ['POST'], requestBody: 'buffered', fetch: handler }), `${NS}: ${path}`)
    } catch (error) {
      ctx.logger?.warn?.(`${NS}: failed to register ${path} (${String(error)})`)
      return false
    }
    return true
  }

  registerRoute('/api/dsh-usage-stats/overview', async (request) => {
    let range = settings.defaultRange
    let currency
    try {
      const body = await request.json()
      if (body && typeof body.range === 'string' && RANGES.includes(body.range)) range = body.range
      if (body && (body.currency === 'USD' || body.currency === 'CNY')) currency = body.currency
    } catch {
      /* empty body is fine */
    }
    try {
      return json({ ok: true, value: await buildOverview(range, currency) })
    } catch (error) {
      ctx.logger?.error?.(`${NS}: overview failed (${String(error)})`)
      return fail('dsh-usage-stats/overview-failed', String(error))
    }
  })

  registerRoute('/api/dsh-usage-stats/sessions', async (request) => {
    let range = settings.defaultRange
    let limit = settings.topSessions
    let currency
    try {
      const body = await request.json()
      if (body && typeof body.range === 'string' && RANGES.includes(body.range)) range = body.range
      if (body && Number.isFinite(body.limit)) limit = Math.min(Math.max(1, body.limit), 1000)
      if (body && (body.currency === 'USD' || body.currency === 'CNY')) currency = body.currency
    } catch {
      /* empty body is fine */
    }
    try {
      return json({ ok: true, value: await buildSessions(range, limit, currency) })
    } catch (error) {
      ctx.logger?.error?.(`${NS}: sessions failed (${String(error)})`)
      return fail('dsh-usage-stats/sessions-failed', String(error))
    }
  })

  registerRoute('/api/dsh-usage-stats/budget', async (request) => {
    let amount
    try {
      const body = await request.json()
      const raw = body?.amount
      amount = typeof raw === 'string' ? Number(raw) : raw
    } catch {
      /* handled below */
    }
    if (!Number.isFinite(amount) || amount < 0) {
      return fail('dsh-usage-stats/bad-budget', 'budget amount must be a non-negative number')
    }
    amount = Math.round(amount * 100) / 100
    try {
      await writeStoredBudget(amount)
      settings.budgetAmount = amount
      return json({ ok: true, value: { amount } })
    } catch (error) {
      ctx.logger?.error?.(`${NS}: budget save failed (${String(error)})`)
      return fail('dsh-usage-stats/budget-save-failed', String(error))
    }
  })

  registerRoute('/api/dsh-usage-stats/cpu', async () => {
    try {
      return json({ ok: true, value: cpuSnapshot() })
    } catch (error) {
      return fail('dsh-usage-stats/cpu-failed', String(error))
    }
  })

  /* -------------------------------------------------------- cpu timer */

  ctx.effect(() => {
    eventLoop.enable()
    cpuSample()
    const timer = setInterval(() => {
      try {
        cpuSample()
      } catch {
        /* sampling must never break the plugin */
      }
    }, CPU_SAMPLE_MS)
    if (typeof timer?.unref === 'function') timer.unref()
    return () => {
      clearInterval(timer)
      try {
        eventLoop.disable()
      } catch {
        /* already disabled */
      }
    }
  }, `${NS}: cpu sampler`)
}
