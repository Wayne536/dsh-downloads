/**
 * dsh-downloads — host half.
 *
 * A process-wide download/watch registry, a small JSON HTTP surface the
 * browser panel polls, and three model-facing tools. Downloads run in the
 * Host, so they keep going after the turn that started them ends, and every
 * session sees the same panel.
 */
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/** Cordis plugin name. */
export const name = 'dsh-downloads'

/** Required services: the model-facing tool registry. */
export const inject = ['tools']

const STATE_PATH = '/plugins/dsh-downloads/state'
const START_PATH = '/plugins/dsh-downloads/start'
const WATCH_PATH = '/plugins/dsh-downloads/watch'
const RESIDENT_PATH = '/plugins/dsh-downloads/resident'
const CANCEL_PATH = '/plugins/dsh-downloads/cancel'
const CLEAR_PATH = '/plugins/dsh-downloads/clear'

/** Watch polling cadence, in milliseconds. */
const WATCH_TICK_MS = 1000
/** Resident directory cadence: how often a always-on folder is checked. */
const RESIDENT_TICK_MS = 2000
/** Files one directory scan may touch before it stops. */
const SCAN_BUDGET = 20_000
/** Consecutive unchanged watch ticks before a watched file counts as settled. */
const WATCH_STALL_TICKS = 8
/** Rows the panel may show at once. */
const MAX_ROWS = 40
/** How long a settled row stays in the snapshot. */
const SETTLED_TTL_MS = 5 * 60_000
/** Default `wait` budget of `download_file`. */
const DEFAULT_WAIT_MS = 120_000
/** Longest accepted `wait` budget. */
const MAX_WAIT_MS = 30 * 60_000

/** The Home directory this Harness runs from. */
function dshHome() {
  const profile = process.env.DSH_PROFILE_DIR
  if (typeof profile === 'string' && profile !== '') return dirname(dirname(profile))
  return join(homedir(), '.dsh')
}

/** Where always-on watched directories persist. */
const RESIDENT_FILE = join(dshHome(), 'storages', 'dsh-downloads', 'resident.json')

/** A settled download status. */
const SETTLED = new Set(['done', 'error', 'cancelled'])

let nextId = 0

/** @returns a fresh registry id. */
function makeId() {
  nextId += 1
  return `dl-${Date.now().toString(36)}-${nextId}`
}

/** Sleep for the given number of milliseconds. */
function sleep(ms) {
  return new Promise(done => setTimeout(done, ms))
}

/** The URL's last path segment, cleaned for use as a local file name. */
function suggestedName(url) {
  let name = ''
  try {
    const parsed = new URL(url)
    name = decodeURIComponent(basename(parsed.pathname))
  } catch {
    name = ''
  }
  name = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
  if (name === '' || name === '.' || name === '..') {
    name = `download-${new Date().toISOString().replace(/[:.]/g, '-')}.bin`
  }
  if (name.length > 120) {
    const ext = extname(name).slice(0, 16)
    name = name.slice(0, 120 - ext.length) + ext
  }
  return name
}

/** Whether a path already names a directory. */
async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** Whether a path already names a file. */
async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Total bytes and file count under one path, walking subdirectories so a data
 * root that holds one folder per dataset still reports real growth.
 * @param root - absolute directory.
 * @returns the aggregate, bounded by {@link SCAN_BUDGET} files.
 */
async function scanDirectory(root) {
  let bytes = 0
  let files = 0
  const stack = [root]
  while (stack.length > 0 && files < SCAN_BUDGET) {
    const dir = stack.pop()
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (files >= SCAN_BUDGET) break
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await stat(full)
        bytes += info.size
        files += 1
      } catch {
        /* a writer may have moved or deleted the file mid-scan */
      }
    }
  }
  return { bytes, files }
}

/** A target that does not overwrite an existing file. */
async function uniquePath(target) {
  if (!(await exists(target))) return target
  const ext = extname(target)
  const stem = ext === '' ? target : target.slice(0, target.length - ext.length)
  for (let index = 1; index < 1000; index += 1) {
    const candidate = `${stem} (${index})${ext}`
    if (!(await exists(candidate))) return candidate
  }
  return `${stem} (${Date.now()})${ext}`
}

/** One download or watched file, plus the bookkeeping the panel reads. */
class Job {
  constructor(kind, path) {
    this.id = makeId()
    this.kind = kind
    this.path = path
    this.name = basename(path)
    this.url = null
    this.label = null
    this.status = 'running'
    this.total = 0
    this.received = 0
    this.files = 0
    this.error = null
    this.startedAt = Date.now()
    this.finishedAt = null
    this.speed = 0
    this.samples = []
    this.controller = null
    this.timer = null
    this.stallTicks = 0
  }

  /** Record one byte-count observation and refresh the speed estimate. */
  observe(bytes, now = Date.now()) {
    this.received = bytes
    const last = this.samples[this.samples.length - 1]
    if (last === undefined || now - last.at >= 250) {
      this.samples.push({ at: now, bytes })
      while (this.samples.length > 12) this.samples.shift()
    }
    const first = this.samples[0]
    if (first !== undefined && now - first.at >= 400) {
      const span = (now - first.at) / 1000
      this.speed = Math.max(0, (bytes - first.bytes) / span)
    }
  }

  /** Finish the job in one terminal state. */
  settle(status, error = null) {
    if (SETTLED.has(this.status)) return
    this.status = status
    this.error = error
    this.finishedAt = Date.now()
    this.speed = 0
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** The JSON row the browser panel renders. */
  view(now = Date.now()) {
    const total = this.total > 0 ? this.total : 0
    const percent = total > 0 ? Math.min(100, Math.round((this.received / total) * 1000) / 10) : null
    const etaSec = total > 0 && this.speed > 0 && this.status === 'running'
      ? Math.max(0, Math.round((total - this.received) / this.speed))
      : null
    return {
      id: this.id,
      kind: this.kind,
      name: this.name,
      path: this.path,
      url: this.url,
      label: this.label,
      status: this.status,
      bytes: this.received,
      totalBytes: total,
      files: this.files,
      percent,
      speed: this.status === 'running' ? Math.round(this.speed) : 0,
      etaSec,
      error: this.error,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      elapsedMs: (this.finishedAt ?? now) - this.startedAt,
    }
  }
}

/** An always-on folder: materializes a panel row whenever the folder grows. */
class ResidentWatch {
  constructor(downloads, entry) {
    this.downloads = downloads
    this.path = entry.path
    this.label = typeof entry.label === 'string' && entry.label.trim() !== '' ? entry.label.trim() : null
    this.lastSize = null
    this.lastFiles = 0
    this.job = null
    this.busy = false
    this.timer = null
  }

  /** Begin polling the folder; idempotent. */
  start() {
    if (this.timer !== null) return
    this.timer = setInterval(() => {
      if (this.busy) return
      this.busy = true
      void this.tick().finally(() => { this.busy = false })
    }, RESIDENT_TICK_MS)
    if (typeof this.timer.unref === 'function') this.timer.unref()
    void this.tick()
  }

  /** Stop polling; an active row is left to its own poller. */
  stop() {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** Open a new row when the folder grew after being quiet. */
  async tick() {
    let scan
    try {
      scan = await scanDirectory(this.path)
    } catch {
      return
    }
    const previous = this.lastSize
    const previousFiles = this.lastFiles
    this.lastSize = scan.bytes
    this.lastFiles = scan.files
    if (previous === null) return
    // Only growth opens a row; deleting files must not look like a transfer.
    if (scan.bytes <= previous && scan.files <= previousFiles) return
    if (this.job === null || SETTLED.has(this.job.status)) {
      this.job = this.downloads.startWatchDir(this.path, this.label)
    }
  }
}

/** The process-wide download registry. */
class Downloads {
  constructor(config) {
    this.config = config
    this.jobs = new Map()
    this.resident = new Map()
  }

  /** Load the always-on directories and start their monitors. */
  async loadResident() {
    let entries = []
    try {
      const parsed = JSON.parse(await readFile(RESIDENT_FILE, 'utf8'))
      if (Array.isArray(parsed)) entries = parsed
    } catch {
      /* no saved list yet */
    }
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object' || typeof entry.path !== 'string') continue
      if (this.resident.has(entry.path)) continue
      const monitor = new ResidentWatch(this, entry)
      this.resident.set(entry.path, monitor)
      monitor.start()
    }
  }

  /** The always-on directories, as the panel's settings route reports them. */
  residentEntries() {
    return [...this.resident.values()].map(monitor => ({
      path: monitor.path,
      label: monitor.label,
      watching: monitor.job !== null && !SETTLED.has(monitor.job.status),
    }))
  }

  /** Add or remove one always-on directory and persist the list. */
  async setResident(path, label, enabled) {
    const existing = this.resident.get(path)
    if (enabled) {
      if (existing === undefined) {
        const monitor = new ResidentWatch(this, { path, label })
        this.resident.set(path, monitor)
        monitor.start()
      } else if (typeof label === 'string' && label.trim() !== '') {
        existing.label = label.trim()
      }
    } else if (existing !== undefined) {
      existing.stop()
      this.resident.delete(path)
    }
    await this.#persistResident()
    return this.residentEntries()
  }

  async #persistResident() {
    const entries = [...this.resident.values()].map(monitor => ({ path: monitor.path, label: monitor.label }))
    try {
      await mkdir(dirname(RESIDENT_FILE), { recursive: true })
      await writeFile(RESIDENT_FILE, JSON.stringify(entries, null, 2), 'utf8')
    } catch {
      /* persistence is best effort; the running monitors stay */
    }
  }

  /** Start an HTTP(S) download into `target`; the returned job runs in the background. */
  startDownload(url, target) {
    const job = new Job('download', target)
    job.url = url
    this.jobs.set(job.id, job)
    job.promise = this.#download(job, url).catch(error => {
      job.settle('error', error instanceof Error ? error.message : String(error))
    })
    return job
  }

  /** Follow one file another process writes, so its growth shows a progress bar. */
  startWatch(path, totalBytes, label) {
    const job = new Job('watch', path)
    job.label = label ?? null
    job.total = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0
    this.jobs.set(job.id, job)
    let busy = false
    job.timer = setInterval(() => {
      if (busy) return
      busy = true
      void this.#pollWatch(job).finally(() => { busy = false })
    }, WATCH_TICK_MS)
    if (typeof job.timer.unref === 'function') job.timer.unref()
    void this.#pollWatch(job)
    return job
  }

  async #pollWatch(job) {
    if (SETTLED.has(job.status)) return
    try {
      const info = await stat(job.path)
      if (info.size === job.received) {
        job.stallTicks += 1
        if (job.stallTicks >= WATCH_STALL_TICKS) job.settle('done')
        return
      }
      job.stallTicks = 0
      job.observe(info.size)
    } catch (error) {
      job.settle('error', `cannot read ${job.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Follow a whole directory: bulk writers such as a market-data fetcher save
   * one file per symbol, so their total size is the only progress signal.
   */
  startWatchDir(path, label) {
    const job = new Job('watchdir', path)
    job.label = label ?? null
    job.name = basename(path) !== '' ? basename(path) : path
    this.jobs.set(job.id, job)
    let busy = false
    job.timer = setInterval(() => {
      if (busy) return
      busy = true
      void this.#pollDir(job).finally(() => { busy = false })
    }, WATCH_TICK_MS)
    if (typeof job.timer.unref === 'function') job.timer.unref()
    void this.#pollDir(job)
    return job
  }

  async #pollDir(job) {
    if (SETTLED.has(job.status)) return
    let scan
    try {
      scan = await scanDirectory(job.path)
    } catch (error) {
      job.settle('error', `cannot list ${job.path}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    job.files = scan.files
    if (scan.bytes === job.received) {
      job.stallTicks += 1
      if (job.stallTicks >= WATCH_STALL_TICKS) job.settle('done')
      return
    }
    job.stallTicks = 0
    job.observe(scan.bytes)
  }

  /** Watch a file, or aggregate a directory. */
  async watchPath(path, totalBytes, label) {
    const info = await stat(path)
    if (info.isDirectory()) return this.startWatchDir(path, label)
    return this.startWatch(path, totalBytes, label)
  }

  async #download(job, url) {
    const controller = new AbortController()
    job.controller = controller
    const part = `${job.path}.part`
    await mkdir(dirname(job.path), { recursive: true })
    let response
    try {
      response = await fetch(url, {
        signal: controller.signal,
        redirect: 'follow',
        headers: { 'user-agent': 'dsh-downloads/1.0', accept: '*/*' },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : ''
      throw new Error(`request failed: ${message}${cause}`)
    }
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
    if (response.body === null) throw new Error('response has no body')
    const length = Number(response.headers.get('content-length'))
    if (Number.isFinite(length) && length > 0) job.total = length
    const meter = new Transform({
      transform: (chunk, _encoding, done) => {
        job.observe(job.received + chunk.length)
        done(null, chunk)
      },
    })
    try {
      await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(part))
    } catch (error) {
      if (controller.signal.aborted) {
        job.settle('cancelled')
        await unlink(part).catch(() => {})
        return
      }
      throw new Error(`write failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (controller.signal.aborted) {
      job.settle('cancelled')
      await unlink(part).catch(() => {})
      return
    }
    await rename(part, job.path)
    const info = await stat(job.path)
    job.total = job.total > 0 ? job.total : info.size
    job.observe(info.size)
    job.settle('done')
  }

  /** Cancel one running download or watch. */
  async cancel(id) {
    const job = this.jobs.get(id)
    if (job === undefined) return false
    if (SETTLED.has(job.status)) return false
    job.settle('cancelled')
    if (job.controller !== null) job.controller.abort()
    return true
  }

  /** Forget settled rows now. */
  clear() {
    let removed = 0
    for (const [id, job] of this.jobs) {
      if (!SETTLED.has(job.status)) continue
      this.jobs.delete(id)
      removed += 1
    }
    return removed
  }

  /** The panel's whole state. */
  snapshot() {
    const now = Date.now()
    const rows = []
    for (const [id, job] of this.jobs) {
      if (SETTLED.has(job.status) && job.finishedAt !== null && now - job.finishedAt > SETTLED_TTL_MS) {
        this.jobs.delete(id)
        continue
      }
      rows.push(job.view(now))
    }
    rows.sort((a, b) => {
      const aLive = a.status === 'running' ? 0 : 1
      const bLive = b.status === 'running' ? 0 : 1
      if (aLive !== bLive) return aLive - bLive
      return b.startedAt - a.startedAt
    })
    return { items: rows.slice(0, MAX_ROWS), now }
  }

  /** Wait for one job to settle, a bounded signal-aware poll. */
  async wait(id, timeoutMs, signal) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const job = this.jobs.get(id)
      if (job === undefined) return null
      if (SETTLED.has(job.status)) return job
      if (signal?.aborted === true) return job
      if (Date.now() >= deadline) return job
      await sleep(Math.min(200, Math.max(20, deadline - Date.now())))
    }
  }

  /** Stop every timer and request. */
  dispose() {
    for (const monitor of this.resident.values()) monitor.stop()
    this.resident.clear()
    for (const job of this.jobs.values()) {
      if (job.controller !== null) job.controller.abort()
      if (job.timer !== null) clearInterval(job.timer)
    }
    this.jobs.clear()
  }
}

/** Answer one request with JSON. */
function sendJson(res, code, value) {
  const body = JSON.stringify(value)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** Answer 405 with the methods the route accepts. */
function sendMethodNotAllowed(res, methods) {
  res.writeHead(405, { allow: methods.join(', '), 'content-type': 'text/plain; charset=utf-8' })
  res.end('method not allowed')
}

/**
 * Refuse a request another origin initiated, so a page the user visits cannot
 * drive this loopback registry. Absent headers mean a same-origin navigation
 * or a local client; both are allowed.
 */
function sameOrigin(req) {
  const site = req.headers['sec-fetch-site']
  if (site === 'cross-site') return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  const host = req.headers.host
  if (host === undefined) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/** Read a small JSON request body. */
async function readJson(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** Resolve the session's working directory, falling back to Downloads. */
async function sessionDirectory(service, exec) {
  if (service !== undefined && exec?.agent !== undefined) {
    try {
      const directory = await service.ensure(exec.agent, exec.signal)
      if (typeof directory === 'string' && isAbsolute(directory)) return directory
    } catch {
      /* fall through to the home fallback */
    }
  }
  return join(homedir(), 'Downloads')
}

/** Resolve the file a `download_file` call writes. */
async function resolveTarget(service, exec, args) {
  const working = await sessionDirectory(service, exec)
  const raw = typeof args.path === 'string' ? args.path.trim() : ''
  if (raw !== '') {
    const absolute = isAbsolute(raw) ? raw : resolve(working, raw)
    if (await isDirectory(absolute)) {
      const filename = typeof args.filename === 'string' && args.filename.trim() !== ''
        ? args.filename.trim()
        : suggestedName(args.url)
      return join(absolute, filename)
    }
    return absolute
  }
  const directory = await isDirectory(working) ? working : join(homedir(), 'Downloads')
  const filename = typeof args.filename === 'string' && args.filename.trim() !== ''
    ? args.filename.trim()
    : suggestedName(args.url)
  return join(directory, filename)
}

/** The tool-facing summary of a job. */
function summarize(job) {
  const value = {
    id: job.id,
    path: job.path,
    status: job.status,
    bytes: job.received,
    totalBytes: job.total,
  }
  if (job.error !== null) value.message = job.error
  return value
}

/** One line for the model after a wait or a listing. */
function renderSummary(value) {
  const size = value.totalBytes > 0
    ? `${formatBytes(value.bytes)} / ${formatBytes(value.totalBytes)}`
    : formatBytes(value.bytes)
  const tail = value.message === undefined ? '' : ` — ${value.message}`
  return `${value.status}: ${value.path} (${size})${tail}`
}

/** Human byte size. */
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/** Clamp a model-supplied wait budget. */
function waitBudget(value) {
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_WAIT_MS
  return Math.min(MAX_WAIT_MS, Math.round(value))
}

/** The compact rows the control tool reports. */
function publicRows(downloads) {
  return downloads.snapshot().items.map(item => {
    const row = {
      id: item.id,
      kind: item.kind,
      name: item.name,
      status: item.status,
      bytes: item.bytes,
      totalBytes: item.totalBytes,
      speed: item.speed,
    }
    if (item.percent !== null) row.percent = item.percent
    if (item.error !== null) row.error = item.error
    return row
  })
}

/** Register the three tools over one registry. */
function registerTools(ctx, downloads, getWorkingDirectory) {
  const recordSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'path', 'status', 'bytes', 'totalBytes'],
    properties: {
      id: { type: 'string', description: 'Registry id of the download.' },
      path: { type: 'string', description: 'Absolute target path.' },
      status: { type: 'string', enum: ['running', 'done', 'error', 'cancelled'], description: 'Current status.' },
      bytes: { type: 'integer', description: 'Bytes written so far.' },
      totalBytes: { type: 'integer', description: 'Expected total bytes, 0 when unknown.' },
      message: { type: 'string', description: 'Error text, present only on failure.' },
    },
  }

  ctx.tools.register({
    name: 'download_file',
    description: 'Download an http(s) URL to a local file. The transfer runs in the Host, so it continues after this turn, and its live progress bar, speed, and ETA appear in the Downloads panel for every session. Returns the download id and target path immediately; pass wait: true to block until it settles.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL to download.' },
        path: { type: 'string', description: 'Target file path, or an existing directory to save into. A relative path resolves against the session working directory. Defaults to the session working directory.' },
        filename: { type: 'string', description: 'File name to use when the target is a directory. Defaults to the name suggested by the URL.' },
        wait: { type: 'boolean', description: 'Wait for the transfer to settle before returning. Defaults to false.' },
        timeout_ms: { type: 'integer', description: 'Maximum wait in milliseconds when wait is true. Defaults to 120000.' },
      },
    },
    output: {
      schema: recordSchema,
      render: (_args, value) => [{ type: 'text', text: renderSummary(value) }],
    },
    async execute(args, exec) {
      if (typeof args.url !== 'string' || !/^https?:\/\//i.test(args.url.trim())) {
        throw new Error('url must be an absolute http(s) URL')
      }
      const target = await resolveTarget(getWorkingDirectory(), exec, { ...args, url: args.url.trim() })
      const job = downloads.startDownload(args.url.trim(), target)
      if (args.wait !== true) return summarize(job)
      const settled = await downloads.wait(job.id, waitBudget(args.timeout_ms), exec.signal)
      return summarize(settled ?? job)
    },
  })

  ctx.tools.register({
    name: 'watch_download',
    description: 'Watch work another process or session is doing and show it as a progress bar in the Downloads panel. Pass the path of a file that is being written, or the path of a directory whose files are accumulating (a bulk fetcher saving one file per symbol), which becomes one aggregate row with the file count and total size. Pass total_bytes when the final size is known so the bar can show a percentage; otherwise it shows bytes and an indeterminate bar. A row settles after the size stops growing.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Absolute path of the file being written, or of a directory to aggregate.' },
        total_bytes: { type: 'integer', description: 'Expected final size in bytes, when known. Ignored for a directory.' },
        label: { type: 'string', description: 'Name to show for this row instead of the file or directory name.' },
      },
    },
    output: {
      schema: recordSchema,
      render: (_args, value) => [{ type: 'text', text: renderSummary(value) }],
    },
    async execute(args) {
      if (typeof args.path !== 'string' || args.path.trim() === '') throw new Error('path must be a non-empty string')
      const target = isAbsolute(args.path) ? args.path : resolve(args.path)
      const job = await downloads.watchPath(target, args.total_bytes, args.label).catch(error => {
        if (error instanceof Error && error.code === 'ENOENT') throw new Error(`path does not exist: ${target}`)
        throw error
      })
      return summarize(job)
    },
  })

  ctx.tools.register({
    name: 'download_control',
    description: 'List the registry, cancel one running download or watch, or clear settled rows. The same state is visible in the Downloads panel.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'cancel', 'clear'], description: 'Operation to perform.' },
        id: { type: 'string', description: 'Download id for action cancel.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['items', 'removed'],
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'kind', 'name', 'status', 'bytes', 'totalBytes', 'speed'],
              properties: {
                id: { type: 'string' },
                kind: { type: 'string', enum: ['download', 'watch'] },
                name: { type: 'string' },
                status: { type: 'string', enum: ['running', 'done', 'error', 'cancelled'] },
                percent: { type: 'number', description: 'Completion percentage, absent when the total size is unknown.' },
                bytes: { type: 'integer' },
                totalBytes: { type: 'integer' },
                speed: { type: 'integer', description: 'Bytes per second while running.' },
                error: { type: 'string', description: 'Failure text, present only on failure.' },
              },
            },
          },
          removed: { type: 'integer', description: 'Rows removed or cancelled by this call.' },
        },
      },
      render: (_args, value) => {
        const lines = []
        if (value.removed > 0) lines.push(`${value.removed} row(s) removed or cancelled.`)
        if (value.items.length === 0) {
          if (lines.length === 0) lines.push('No downloads.')
          return [{ type: 'text', text: lines.join('\n') }]
        }
        for (const item of value.items) {
          const size = item.percent !== undefined
            ? `${item.percent}% (${formatBytes(item.bytes)}/${formatBytes(item.totalBytes)})`
            : formatBytes(item.bytes)
          const detail = item.error !== undefined ? ` — ${item.error}` : ''
          lines.push(`${item.id} ${item.status} ${item.name} ${size}${detail}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      if (args.action === 'cancel') {
        if (typeof args.id !== 'string') throw new Error('id is required for action cancel')
        const cancelled = await downloads.cancel(args.id)
        return { items: publicRows(downloads), removed: cancelled ? 1 : 0 }
      }
      if (args.action === 'clear') {
        const removed = downloads.clear()
        return { items: publicRows(downloads), removed }
      }
      return { items: publicRows(downloads), removed: 0 }
    },
  })
}

/** Register the browser panel's HTTP surface. */
function registerRoutes(ctx, downloads) {
  // The panel's own "paste a link" entry point: no session, so the file lands in
  // the user's Downloads folder under a name that never overwrites an older one.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: START_PATH,
    handler: (req, res) => {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden', code: 'forbidden' })
      if (req.method !== 'POST') return sendMethodNotAllowed(res, ['POST'])
      void (async () => {
        try {
          const body = await readJson(req)
          const url = typeof body.url === 'string' ? body.url.trim() : ''
          if (!/^https?:\/\//i.test(url)) {
            return sendJson(res, 400, { error: 'only absolute http(s) URLs are supported', code: 'invalid_url' })
          }
          const directory = join(homedir(), 'Downloads')
          try {
            await mkdir(directory, { recursive: true })
          } catch (error) {
            return sendJson(res, 500, {
              error: `cannot create ${directory}: ${error instanceof Error ? error.message : String(error)}`,
              code: 'directory_failed',
            })
          }
          const requested = typeof body.filename === 'string' && body.filename.trim() !== ''
            ? body.filename.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
            : suggestedName(url)
          const target = await uniquePath(join(directory, requested))
          const job = downloads.startDownload(url, target)
          sendJson(res, 200, { id: job.id, path: job.path })
        } catch (error) {
          sendJson(res, 500, {
            error: error instanceof Error ? error.message : String(error),
            code: 'start_failed',
          })
        }
      })()
    },
  }), `dsh-downloads: POST ${START_PATH}`)

  // Always-on directories: list them, or switch one on or off.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: RESIDENT_PATH,
    handler: (req, res) => {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden', code: 'forbidden' })
      if (req.method === 'GET' || req.method === 'HEAD') {
        return sendJson(res, 200, { dirs: downloads.residentEntries() })
      }
      if (req.method !== 'POST') return sendMethodNotAllowed(res, ['GET', 'POST'])
      void (async () => {
        try {
          const body = await readJson(req)
          const raw = typeof body.path === 'string' ? body.path.trim() : ''
          if (raw === '') return sendJson(res, 400, { error: 'path is required', code: 'invalid_path' })
          const target = isAbsolute(raw) ? raw : resolve(raw)
          const enabled = body.enabled !== false
          if (enabled) {
            try {
              const info = await stat(target)
              if (!info.isDirectory()) return sendJson(res, 400, { error: 'not a directory', code: 'invalid_path' })
            } catch {
              return sendJson(res, 404, { error: `cannot read ${target}`, code: 'invalid_path' })
            }
          }
          const dirs = await downloads.setResident(target, body.label, enabled)
          sendJson(res, 200, { dirs })
        } catch (error) {
          sendJson(res, 500, {
            error: error instanceof Error ? error.message : String(error),
            code: 'resident_failed',
          })
        }
      })()
    },
  }), `dsh-downloads: ${RESIDENT_PATH}`)

  // Watch an existing file, or aggregate a directory, from the panel's input.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: WATCH_PATH,
    handler: (req, res) => {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden', code: 'forbidden' })
      if (req.method !== 'POST') return sendMethodNotAllowed(res, ['POST'])
      void (async () => {
        try {
          const body = await readJson(req)
          const raw = typeof body.path === 'string' ? body.path.trim() : ''
          if (raw === '') return sendJson(res, 400, { error: 'path is required', code: 'invalid_path' })
          const target = isAbsolute(raw) ? raw : resolve(raw)
          try {
            await stat(target)
          } catch {
            return sendJson(res, 404, { error: `cannot read ${target}`, code: 'invalid_path' })
          }
          const job = await downloads.watchPath(target, body.total_bytes, body.label)
          sendJson(res, 200, { id: job.id, path: job.path, kind: job.kind })
        } catch (error) {
          sendJson(res, 500, {
            error: error instanceof Error ? error.message : String(error),
            code: 'watch_failed',
          })
        }
      })()
    },
  }), `dsh-downloads: POST ${WATCH_PATH}`)

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STATE_PATH,
    handler: (req, res) => {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden' })
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendMethodNotAllowed(res, ['GET'])
      sendJson(res, 200, downloads.snapshot())
    },
  }), `dsh-downloads: GET ${STATE_PATH}`)

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: CANCEL_PATH,
    handler: (req, res) => {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden' })
      if (req.method !== 'POST') return sendMethodNotAllowed(res, ['POST'])
      void (async () => {
        try {
          const body = await readJson(req)
          const id = typeof body.id === 'string' ? body.id : ''
          sendJson(res, 200, { cancelled: await downloads.cancel(id), items: downloads.snapshot().items })
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      })()
    },
  }), `dsh-downloads: POST ${CANCEL_PATH}`)

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: CLEAR_PATH,
    handler: (req, res) => {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden' })
      if (req.method !== 'POST') return sendMethodNotAllowed(res, ['POST'])
      sendJson(res, 200, { removed: downloads.clear(), items: downloads.snapshot().items })
    },
  }), `dsh-downloads: POST ${CLEAR_PATH}`)
}

/**
 * Activate the plugin: one registry, the browser routes when this profile has a
 * web server, and the tools.
 * @param ctx - plugin context carrying the tool registry.
 */
export function apply(ctx) {
  const downloads = new Downloads({})
  ctx.effect(() => () => downloads.dispose(), 'dsh-downloads: registry')
  void downloads.loadResident()

  // Both neighbors are optional: the panel is absent in a composition without a
  // web server, and a session directory is absent without the working-directory
  // service. The tools still work in either case.
  let workingDirectory
  ctx.inject(['workingDirectory'], serviceCtx => {
    workingDirectory = serviceCtx.workingDirectory
  })
  ctx.inject(['webServer'], webCtx => registerRoutes(webCtx, downloads))

  registerTools(ctx, downloads, () => workingDirectory)
}
