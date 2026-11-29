import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import zlib from 'node:zlib'

/**
 * dsh-fairy-hdd — Host half.
 *
 * Read-only by design. Every route answers GET with static files or with
 * numbers derived from local state; nothing here spawns a process, writes a
 * file or accepts a request body.
 *
 *   GET /fairy-zzz/assets/<file>   images, video and fonts under ./assets
 *   GET /fairy-zzz/mood            { mood } -> idle | thinking | working | done
 *   GET /fairy-zzz/usage           today's token use, from local session logs
 *   GET /fairy-zzz/health          { ok, runId, mood }
 *
 * Derived from nomanlord/dsh-fairy-zzz (MIT). The voice engine, the host-side
 * audio playback, the tool gate and the memory switch of that plugin were
 * removed: they let a web request choose a directory and start a program
 * from it.
 */
export const name = 'fairy-zzz'
export const inject = ['webServer']

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ASSETS = join(HERE, 'assets')

/* One id per host process, so the client greets once per run. */
const RUN_ID = `run-${process.pid}-${Math.floor((Date.now() - process.uptime() * 1000) / 1000)}`

const MIME = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
}

const mimeOf = (file) => MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'

async function sizeOf(file) {
  try {
    const info = await stat(file)
    return info.isFile() ? info.size : -1
  } catch {
    return -1
  }
}

async function sendFile(req, res, file) {
  const total = await sizeOf(file)
  if (total < 0) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
    return
  }
  const type = mimeOf(file)
  const range = req.headers.range
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (match) {
      const start = match[1] ? Number(match[1]) : 0
      const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1
      if (start <= end && start < total) {
        res.writeHead(206, {
          'content-type': type,
          'content-range': `bytes ${start}-${end}/${total}`,
          'accept-ranges': 'bytes',
          'content-length': end - start + 1,
          'cache-control': 'no-cache',
        })
        createReadStream(file, { start, end }).pipe(res)
        return
      }
    }
  }
  res.writeHead(200, {
    'content-type': type,
    'accept-ranges': 'bytes',
    'content-length': total,
    'cache-control': 'no-cache',
  })
  createReadStream(file).pipe(res)
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/* ———————————————— 用量与花费 ————————————————
   本机会话日志（~/.dsh/sessions/<项目>/<会话>/session.v4.jsonl.zstd）是多帧
   zstd 拼接，逐帧解压后每行一个事件；assistant/message 事件带 data.usage：
   { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens }。 */
const SESSIONS_ROOT = join(homedir(), '.dsh', 'sessions')

/* DeepSeek 官方价目（元 / 百万 token），下标 0 = 空闲时段，1 = 高峰时段 */
const PRICES = {
  'deepseek-flash': { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] },
  'deepseek-v4-pro': { hit: [0.15, 0.3], miss: [4.5, 9], out: [13.5, 27] },
}
const DEFAULT_PRICE = PRICES['deepseek-flash']

/* 高峰：北京时间 周一至周五 09:00–12:00、14:00–18:00（不含中国法定节假日）；
   其余时间——含周末、法定节假日全天——一律空闲，价格是高峰的一半。
   规则出处：https://api-docs.deepseek.com/zh-cn/quick_start/pricing */
const BJ_OFFSET = 8 * 60 * 60 * 1000
const PEAK_RANGES = [[9 * 60, 12 * 60], [14 * 60, 18 * 60]]

/* 2026 年法定节假日（国办发明电〔2025〕，首尾都算）。新年份要补一行，缺年份时按纯工作日算。 */
const HOLIDAY_RANGES = [
  ['2026-01-01', '2026-01-03'], // 元旦
  ['2026-02-15', '2026-02-23'], // 春节
  ['2026-04-04', '2026-04-06'], // 清明节
  ['2026-05-01', '2026-05-05'], // 劳动节
  ['2026-06-19', '2026-06-21'], // 端午节
  ['2026-09-25', '2026-09-27'], // 中秋节
  ['2026-10-01', '2026-10-07'], // 国庆节
]
const HOLIDAY_DAYS = new Set()
for (const [from, to] of HOLIDAY_RANGES) {
  for (let t = Date.parse(from + 'T00:00:00Z'); t <= Date.parse(to + 'T00:00:00Z'); t += 86_400_000) {
    HOLIDAY_DAYS.add(new Date(t).toISOString().slice(0, 10))
  }
}

/* 把时刻换算成北京时间的日期 / 星期 / 当天分钟数 */
function beijingStamp(ms) {
  const d = new Date(ms + BJ_OFFSET)
  return {
    date: d.toISOString().slice(0, 10),
    weekday: d.getUTCDay(),
    minute: d.getUTCHours() * 60 + d.getUTCMinutes(),
  }
}

function isPeakAt(ms) {
  const s = beijingStamp(ms)
  if (s.weekday === 0 || s.weekday === 6) return false
  if (HOLIDAY_DAYS.has(s.date)) return false
  return PEAK_RANGES.some(([from, to]) => s.minute >= from && s.minute < to)
}

/* 下一次换价：逐分钟找第一个状态翻转的整分（最长间隔是周五 18:00 → 周一 09:00，7 天足够） */
function nextPeakFlip(ms) {
  const current = isPeakAt(ms)
  let t = Math.ceil(ms / 60_000) * 60_000
  const limit = t + 7 * 86_400_000
  while (t < limit) {
    t += 60_000
    if (isPeakAt(t) !== current) return t
  }
  return t
}

function peakState(now = new Date()) {
  const time = now.getTime()
  const offPeak = !isPeakAt(time)
  const flipAt = nextPeakFlip(time)
  const remainMs = Math.max(0, flipAt - time)
  const next = new Date(flipAt + BJ_OFFSET)
  const hh = String(next.getUTCHours()).padStart(2, '0')
  const mm = String(next.getUTCMinutes()).padStart(2, '0')
  return {
    offPeak,
    label: offPeak ? '空闲时段' : '高峰时段',
    window: '工作日 09–12、14–18 高峰',
    remainMs,
    nextAt: flipAt,
    nextClock: hh + ':' + mm,
    next: formatLeft(remainMs) + '后转' + (offPeak ? '高峰' : '空闲') + '价',
  }
}

/* 剩余时长：3 小时 12 分 / 47 分 / 不到 1 分 */
function formatLeft(ms) {
  const total = Math.max(0, Math.round(ms / 60_000))
  const hours = Math.floor(total / 60)
  const minutes = total % 60
  if (hours && minutes) return hours + ' 小时 ' + minutes + ' 分'
  if (hours) return hours + ' 小时'
  if (minutes) return minutes + ' 分'
  return '不到 1 分'
}

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]
const usageCache = new Map()

function sessionFiles() {
  const out = []
  let projects = []
  try {
    projects = readdirSync(SESSIONS_ROOT, { withFileTypes: true })
  } catch {
    return out
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const dir = join(SESSIONS_ROOT, project.name)
    let sessions = []
    try {
      sessions = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const file = join(dir, session.name, 'session.v4.jsonl.zstd')
      if (existsSync(file)) out.push(file)
    }
  }
  return out
}

/* 解一整个日志文件，只留用量事件，避免把工具输出全塞进内存 */
function readUsageEvents(file) {
  let st
  try {
    st = statSync(file)
  } catch {
    return []
  }
  const cached = usageCache.get(file)
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.events
  if (typeof zlib.zstdDecompressSync !== 'function') return []

  const buf = readFileSync(file)
  const starts = []
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === ZSTD_MAGIC[0] && buf[i + 1] === ZSTD_MAGIC[1] && buf[i + 2] === ZSTD_MAGIC[2] && buf[i + 3] === ZSTD_MAGIC[3]) {
      starts.push(i)
    }
  }
  const events = []
  for (let k = 0; k < starts.length; k++) {
    const end = k + 1 < starts.length ? starts[k + 1] : buf.length
    let text = ''
    try {
      text = zlib.zstdDecompressSync(buf.subarray(starts[k], end)).toString('utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (!line) continue
      let ev
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      if (ev?.type !== 'assistant/message') continue
      const usage = ev?.data?.usage
      const time = ev?.time
      if (!usage || typeof time !== 'number') continue
      events.push({
        time,
        turn: ev?.data?.turn,
        model: ev?.data?.message?.source?.model || '',
        input: Number(usage.inputTokens) || 0,
        output: Number(usage.outputTokens) || 0,
        hit: Number(usage.cacheReadTokens) || 0,
        write: Number(usage.cacheWriteTokens) || 0,
      })
    }
  }
  usageCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, events })
  return events
}

function emptyBucket(extra) {
  return { hit: 0, miss: 0, out: 0, cost: 0, calls: 0, ...extra }
}

/* 每一笔都按它自己发生的那一刻计价：白天跑的算高峰价，夜里补跑的算空闲价 */
function addToBucket(bucket, ev) {
  const price = PRICES[ev.model] || DEFAULT_PRICE
  const priceIndex = isPeakAt(ev.time) ? 1 : 0
  const miss = ev.input + ev.write
  bucket.hit += ev.hit
  bucket.miss += miss
  bucket.out += ev.output
  bucket.calls += 1
  bucket.cost += (ev.hit * price.hit[priceIndex] + miss * price.miss[priceIndex] + ev.output * price.out[priceIndex]) / 1e6
}

function collectUsage() {
  const now = new Date()
  const stamp = beijingStamp(now.getTime())
  const todayStart = Date.parse(stamp.date + 'T00:00:00+08:00')
  const peak = peakState(now)

  const today = emptyBucket()
  let latest = null
  for (const file of sessionFiles()) {
    let st
    try {
      st = statSync(file)
    } catch {
      continue
    }
    if (st.mtimeMs < todayStart - 2 * 86400000) continue
    const events = readUsageEvents(file)
    if (latest === null || st.mtimeMs > latest.mtimeMs) latest = { file, mtimeMs: st.mtimeMs, events }
    for (const ev of events) {
      if (ev.time < todayStart) continue
      addToBucket(today, ev)
    }
  }

  let turn = null
  if (latest && latest.events.length > 0) {
    const last = latest.events[latest.events.length - 1]
    if (typeof last.turn === 'number') {
      turn = emptyBucket({ turn: last.turn })
      for (const ev of latest.events) {
        if (ev.turn === last.turn) addToBucket(turn, ev)
      }
    }
  }

  return { ok: true, now: now.getTime(), peak, today, turn }
}

export function apply(ctx) {
  const webServer = ctx.webServer
  if (!webServer) return

  /* Routes answer GET and HEAD only. */
  const readOnly = (handler) => (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'method not allowed' })
      return
    }
    return handler(req, res)
  }


  /* 会话运行态：宿主事件 → 内存里的 mood 状态机（thinking / working / done） */
  const mood = { running: false, since: 0, doneAt: 0 }
  const moodSeen = { api: 0, agent: 0, stream: 0, session: 0 }
  const markRunning = (running) => {
    if (running === mood.running) return
    mood.running = running
    if (running) {
      mood.since = Date.now()
    } else {
      mood.doneAt = Date.now()
    }
  }
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('api-session/status', (_sessionId, running) => { moodSeen.api++; markRunning(Boolean(running)) })
      ctx.on('agent/status', (payload) => { moodSeen.agent++; markRunning(payload?.status === 'running') })
      // 插件中途重载时会错过 running=true 的边沿事件，用流式帧把状态补回来
      ctx.on('agent/assistant-stream', () => { moodSeen.stream++; markRunning(true) })
      ctx.on('session/event', (first, second) => {
        moodSeen.session++
        /* 只有真正开始跑步骤的事件才算「在思考」。新建会话会落 agent-preset/selected
           之类的记账事件，以前这里一律 markRunning(true)，于是新建对话时眼睛会一直停在
           思考动画上。宿主不同版本可能按 (session, event) 或 { session, event } 派发，
           两种形状都取。 */
        const payload = second && typeof second === 'object'
          ? second
          : (first && typeof first === 'object' && first.event ? first.event : first)
        if (payload && payload.type === 'step/start') markRunning(true)
      })
    }
  } catch {}

  ctx.effect(() =>
    webServer.register({
      kind: 'exact',
      path: '/fairy-zzz/mood',
      handler: readOnly((req, res) => {
        const now = Date.now()
        let state = 'idle'
        if (mood.running) {
          state = now - mood.since > 2500 ? 'working' : 'thinking'
        } else if (mood.doneAt && now - mood.doneAt < 2400) {
          state = 'done'
        }
        sendJson(res, 200, {
          mood: state,
          running: mood.running,
          elapsed: mood.running ? now - mood.since : 0,
          doneAt: mood.doneAt,
        })
      }),
    }),
  )

  ctx.effect(() =>
    webServer.register({
      kind: 'prefix',
      path: '/fairy-zzz/assets',
      handler: readOnly((req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const rest = decodeURIComponent(url.pathname.slice('/fairy-zzz/assets'.length))
        const file = resolve(ASSETS, '.' + rest)
        if (!file.startsWith(ASSETS + sep)) {
          sendJson(res, 403, { error: 'forbidden' })
          return
        }
        return sendFile(req, res, file)
      }),
    }),
  )

  ctx.effect(() =>
    webServer.register({
      kind: 'exact',
      path: '/fairy-zzz/health',
      handler: readOnly((req, res) => {
        sendJson(res, 200, {
          ok: true,
          runId: RUN_ID,
          engine: false,
          engineState: 'removed',
          voice: '',
          seen: moodSeen,
          mood: mood.running ? 'running' : 'idle',
        })
      }),
    }),
  )

  ctx.effect(() =>
    webServer.register({
      kind: 'exact',
      path: '/fairy-zzz/usage',
      handler: readOnly(async (req, res) => {
        try {
          const data = collectUsage()
          sendJson(res, 200, data)
        } catch (cause) {
          sendJson(res, 500, { ok: false, error: String(cause?.message ?? cause) })
        }
      }),
    }),
  )
}
