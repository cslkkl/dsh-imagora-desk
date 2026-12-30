// 画布的资产、工作流与恢复快照落在两套目录里的**一套**：
//
//   A. 未设置 imagora 目录（插件独用）—— `~/.dsh/imagora/`
//        assets/  output/  workflows/  recovery/  registry.json  settings.json
//   B. 设置了 imagora 目录（与原版共用一份）—— `<imagoraRoot>/`
//        output/.assets/registry.json   原版的资产注册表（v2 格式，relPath 相对 output/）
//        output/.assets/canv_<sha1>.<ext>
//        output/workflows/<名字>.json   原版的工作流（它自己保存的就是这个位置）
//        output/workflows/.recovery/    原版的恢复快照
//
// 共用那条路是**指针，不是副本**：填上 imagora 目录之后，这里读的就是原版那份
// registry.json 与 workflows/，插件新出的图也注册进同一张表、落在同一个 .assets 里。
// 原版看得到插件的东西，插件也看得到原版的东西，两边都不需要同步脚本。
//
// 为什么要有两套格式：原版 registry 是 v2（`{schemaVersion, images:{id:entry}}`，
// 条目用 `relPath` 相对 output/ 推导绝对路径），插件最初写的是 v1（`{version, assets:[]}`，
// 条目直接存 absPath）。读的时候两种都认，写的时候「跟着当前所处的目录」走 ——
// 共用模式必须写 v2，否则原版读不到。
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'

export const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])
export const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
}

export function extOf(name) {
  const ext = extname(String(name || '')).toLowerCase()
  return IMAGE_EXT.has(ext) ? ext : '.png'
}

export function makeId() {
  return randomUUID().replace(/-/g, '').slice(0, 16)
}

/** 原版 registry 的 schemaVersion（v2 包装）。共用模式下必须写这个版本。 */
const SCHEMA_VERSION = 2

/**
 * Windows 上 rename 覆盖 registry.json 时，其它代码（`GET /assets`、workflow 的
 * `assetIndex()`）在队列外直接 readFile 同一文件，并发紧读会偶发这些瞬时错误。
 * 有界退避重试即可（复验实测 80 次写 7–10 次 EPERM）。
 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RENAME_RETRY_DELAYS = [10, 20, 30, 50, 50]
const READ_RETRY_DELAYS = [10, 20, 30]

/**
 * 注册表跨进程锁协议 v1（Python 侧 imagora 必须逐字同协议；详见 docs/ARCHITECTURE.md）。
 * 锁目录：`<assetsDir>/registry.json.lock/`；元文件 `<lockDir>/owner.json`：
 * `{v:1, owner:"desk-node"|"imagora-py", pid, token:32位hex, acquiredAt, expiresAt}`。
 */
export const REGISTRY_LOCK_NAME = 'registry.json.lock'
export const REGISTRY_LOCK_OWNER = 'desk-node'
export const REGISTRY_LOCK_TTL_MS = 10_000
export const REGISTRY_LOCK_DEADLINE_MS = 15_000
export const REGISTRY_LOCK_RETRY_MIN_MS = 20
export const REGISTRY_LOCK_RETRY_MAX_MS = 80
export const REGISTRY_LOCK_STALE_GRACE_MS = 2_000

/** 本地时间 'YYYY-MM-DD HH:mm:ss'（与原版 time.strftime 的默认格式同口径，本地时区）。 */
function localStamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

/**
 * desk 内部 origin → 原版 registry 的 kind 词表。
 *
 * 原版 core/registry.py 实际只写三种：canvas（上传/导入/画布登记）、result（生成结果）、
 * ref（提交参考图）。desk 的 origin 旧语义是 upload（上传/粘贴）与 generate（生成结果），
 * 直接写进 v2 会造出原版词表外的值；这里在落盘时归位（旧版 desk 已写进共享注册表的
 * generate/upload 也会在下次写回时自动归一）。未知值原样保留，不擅自改别人的数据。
 */
const ORIGIN_TO_KIND = { upload: 'canvas', canvas: 'canvas', generate: 'result', result: 'result', ref: 'ref' }

function kindOf(origin) {
  const raw = String(origin || 'canvas')
  return ORIGIN_TO_KIND[raw] || raw
}

/**
 * 恢复快照落盘前归一化：图片节点只保留 registryId + 元数据，剥掉派生
 * `url` / `absPath` / `missing`（原版 core/graphstore.py 的 `_strip_derived_node_paths`
 * 同口径）。加载时由 desk 的 `hydrate()` / 原版的 `_resolve_image_node_paths()` 按注册表
 * 现算 —— 派生字段写进文件后，资产一被删/移，再读就会带陈旧 url 或 missing 徽标。
 */
function stripDerivedNodePaths(nodes) {
  return (Array.isArray(nodes) ? nodes : []).map(node => {
    if (node?.type !== 'image' || !node.data) return node
    const { url, absPath, missing, ...rest } = node.data
    void url
    void absPath
    void missing
    return { ...node, data: rest }
  })
}

/** 共用模式下 desk 写的快照带这个标记：轮转时据此认领自己写的 recovery_*，不动原版的。 */
const RECOVERY_SAVED_BY = 'dsh-imagora-desk'
/** 进程启动时刻的 epoch 纳秒基准；之后用单调时钟累加，得到与 time.time_ns() 同为 19 位十进制的时间戳。 */
const RECOVERY_EPOCH_NS = BigInt(Date.now()) * 1_000_000n
const RECOVERY_HR_START = process.hrtime.bigint()
let recoverySequence = 0

function recoveryEpochNanos() {
  return RECOVERY_EPOCH_NS + (process.hrtime.bigint() - RECOVERY_HR_START)
}

/**
 * 覆盖式 rename 的有界退避重试：成功即止；最坏 delays.length + 1 = 6 次尝试，
 * 退避 10→20→30→50→50ms。最终失败**原样抛出最后一次错误**，由调用方清理 tmp。
 * rename / sleep 可注入：单测用确定性假实现覆盖 EPERM 分支，不靠真机碰运气。
 */
export async function renameWithRetry(
  from,
  to,
  { rename: renameFn = rename, sleep, delays = RENAME_RETRY_DELAYS } = {},
) {
  const wait = sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)))
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFn(from, to)
      return
    } catch (error) {
      if (!RENAME_RETRY_CODES.has(error?.code) || attempt >= delays.length) throw error
      await wait(delays[attempt])
    }
  }
}

/** 注册表读取的短重试（Windows 并发紧读偶发 EPERM/EACCES/EBUSY；展示路径也受益）。 */
async function readTextWithRetry(file) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readFile(file, 'utf8')
    } catch (error) {
      if (!RENAME_RETRY_CODES.has(error?.code) || attempt >= READ_RETRY_DELAYS.length) throw error
      await new Promise(resolve => setTimeout(resolve, READ_RETRY_DELAYS[attempt]))
    }
  }
}

function registryCorruptError(detail) {
  const error = new Error(`registry.json 损坏或结构非法，已拒绝写入以保护原文件：${detail}`)
  error.code = 'EREGISTRYCORRUPT'
  return error
}

function registryLockTimeoutError() {
  const error = new Error('注册表正被其他进程写入，请稍后重试（registry.json.lock）')
  error.code = 'EREGISTRYLOCK'
  return error
}

/** strict 模式下逐条校验：entry 必须是对象且带非空字符串 id，否则整表按损坏拒绝写入。 */
function strictEntryId(entry, where) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw registryCorruptError(`${where} 不是对象`)
  }
  const id = typeof entry.id === 'string' ? entry.id.trim() : ''
  if (!id) throw registryCorruptError(`${where} 缺少合法 id`)
  return id
}

/**
 * 把磁盘上的注册表 JSON 解析成统一资产数组（布局见 readRegistry 的说明）。
 * `strict: true` 用于变更路径：顶层非对象、v2 images/结构不对、无法识别的形状一律抛
 * `EREGISTRYCORRUPT`，绝不把坏数据当成空表再覆盖写回。
 */
function parseRegistryData(data, outputDir, { strict = false } = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    if (strict) throw registryCorruptError('顶层不是对象')
    return { assets: [] }
  }

  // v2：images 是 id → entry 的字典
  if (data.images && typeof data.images === 'object' && !Array.isArray(data.images)) {
    const assets = []
    for (const [key, row] of Object.entries(data.images)) {
      if (strict) strictEntryId(row, `images[${JSON.stringify(key)}]`)
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      const id = strict ? String(row.id).trim() : String(row.id || key)
      const relPath = String(row.relPath || '')
      const absPath = relPath ? resolve(join(outputDir, relPath)) : ''
      assets.push({
        id,
        name: String(row.name || relPath.split('/').pop() || `${id}.png`),
        size: Number(row.size) || 0,
        ext: String(row.ext || extOf(relPath).replace('.', '')),
        relPath,
        absPath,
        createdAt: String(row.createdAt || ''),
        origin: String(row.kind || 'canvas'),
        raw: row,
      })
    }
    return { assets }
  }

  // v1（插件自己写的那份）：assets 是数组，条目自带 absPath
  if (Array.isArray(data.assets)) {
    const assets = []
    for (const [index, row] of data.assets.entries()) {
      if (strict) strictEntryId(row, `assets[${index}]`)
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      const id = strict ? String(row.id).trim() : String(row.id || '')
      if (!id) continue
      assets.push({
        id: String(row.id || ''),
        name: String(row.name || ''),
        size: Number(row.size) || 0,
        ext: String(row.ext || ''),
        relPath: String(row.relPath || ''),
        absPath: String(row.absPath || ''),
        createdAt: String(row.createdAt || ''),
        origin: String(row.origin || 'upload'),
      })
    }
    return { assets }
  }

  // 原版 v1：裸 dict `{ id: entry }`（没有 schemaVersion / images / version / assets 包装）。
  // 原版 load_registry 对无 schemaVersion 的 dict 直接当 v1 清单；entry 的 relPath
  // 同样相对 output/ 推导（core/registry.py 的 DEFAULT_OUTPUT_DIR）。
  if (!('images' in data) && !('schemaVersion' in data) && !('version' in data) && !('assets' in data)) {
    const assets = []
    for (const [key, row] of Object.entries(data)) {
      if (strict) strictEntryId(row, `registry[${JSON.stringify(key)}]`)
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      const id = strict ? String(row.id).trim() : String(row.id || key)
      if (!id) continue
      const relPath = String(row.relPath || '')
      const absPath = relPath ? resolve(join(outputDir, relPath)) : String(row.absPath || '')
      assets.push({
        id,
        name: String(row.name || relPath.split('/').pop() || `${id}.png`),
        size: Number(row.size) || 0,
        ext: String(row.ext || extOf(relPath).replace('.', '')),
        relPath,
        absPath,
        createdAt: String(row.createdAt || ''),
        origin: String(row.kind || row.origin || 'canvas'),
        raw: row,
      })
    }
    return { assets }
  }

  if (strict) throw registryCorruptError('无法识别的注册表结构')
  return { assets: [] }
}

export class Store {
  constructor(root, options = {}) {
    /** 插件自己的数据目录（`~/.dsh/imagora`）：settings.json 永远在这里。 */
    this.root = root
    /** 用户填的 imagora 目录；空串 = 插件独用。由 setSharedRoot 更新。 */
    this.imagoraRoot = ''
    this.writeQueue = Promise.resolve()
    // 锁参数可注入（单测用假时钟 / 缩短 deadline / 定制 rename 钩子），默认即协议 v1 常量
    const lock = options.lock || {}
    this.lock = {
      owner: lock.owner || REGISTRY_LOCK_OWNER,
      pid: Number.isInteger(lock.pid) ? lock.pid : process.pid,
      ttlMs: Number.isFinite(lock.ttlMs) ? lock.ttlMs : REGISTRY_LOCK_TTL_MS,
      deadlineMs: Number.isFinite(lock.deadlineMs) ? lock.deadlineMs : REGISTRY_LOCK_DEADLINE_MS,
      retryMinMs: Number.isFinite(lock.retryMinMs) ? lock.retryMinMs : REGISTRY_LOCK_RETRY_MIN_MS,
      retryMaxMs: Number.isFinite(lock.retryMaxMs) ? lock.retryMaxMs : REGISTRY_LOCK_RETRY_MAX_MS,
      staleGraceMs: Number.isFinite(lock.staleGraceMs) ? lock.staleGraceMs : REGISTRY_LOCK_STALE_GRACE_MS,
      now: typeof lock.now === 'function' ? lock.now : () => Date.now(),
      sleep: typeof lock.sleep === 'function' ? lock.sleep : ms => new Promise(resolve => setTimeout(resolve, ms)),
      random: typeof lock.random === 'function' ? lock.random : Math.random,
      token: typeof lock.token === 'function' ? lock.token : () => randomUUID().replace(/-/g, ''),
      rename: typeof lock.rename === 'function' ? lock.rename : (from, to) => renameWithRetry(from, to),
    }
  }

  /**
   * 切到 / 切回「与原版共用一份」。
   *
   * 只改指针，**不搬文件、不复制**：切过去马上就看得见原版已有的图与工作流。
   * 由 host/index.js 在启动与每次写设置后调用 —— 设置里改完目录不用重启插件。
   */
  setSharedRoot(imagoraRoot) {
    this.imagoraRoot = String(imagoraRoot || '').trim()
  }

  /** 是否处在「与原版共用一份」的模式。 */
  get shared() {
    return this.imagoraRoot !== ''
  }

  /** 原版的输出根（共用模式下所有路径都相对它推导）。 */
  get sharedOutputDir() {
    return join(this.imagoraRoot, 'output')
  }

  get assetsDir() {
    // 原版把资产放 output/.assets（v1 时代是 output/.canvas，已迁移）
    return this.shared ? join(this.sharedOutputDir, '.assets') : join(this.root, 'assets')
  }

  get outputDir() {
    return this.shared ? this.sharedOutputDir : join(this.root, 'output')
  }

  get workflowsDir() {
    return this.shared ? join(this.sharedOutputDir, 'workflows') : join(this.root, 'workflows')
  }

  get recoveryDir() {
    // 原版的恢复快照在工作流目录下的 .recovery 里（不是同级目录）
    return this.shared ? join(this.workflowsDir, '.recovery') : join(this.root, 'recovery')
  }

  get registryPath() {
    return this.shared ? join(this.assetsDir, 'registry.json') : join(this.root, 'registry.json')
  }

  /** 跨进程注册表锁目录：`<assetsDir>/registry.json.lock/`（协议 v1）。 */
  get registryLockDir() {
    return join(this.assetsDir, REGISTRY_LOCK_NAME)
  }

  get settingsPath() {
    return join(this.root, 'settings.json')
  }

  async init() {
    for (const dir of [this.assetsDir, this.outputDir, this.workflowsDir, this.recoveryDir]) {
      await mkdir(dir, { recursive: true })
    }
  }

  lockNow() {
    return Number(this.lock.now())
  }

  /** 读锁目录里的 owner.json 并校验协议 v1 字段齐全；缺失 / 半写 / 损坏一律返回 ok:false。 */
  async readLockOwner(lockDir) {
    try {
      const data = JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8'))
      const valid =
        data &&
        data.v === 1 &&
        typeof data.owner === 'string' &&
        data.owner &&
        Number.isInteger(data.pid) &&
        typeof data.token === 'string' &&
        data.token &&
        Number.isFinite(data.acquiredAt) &&
        Number.isFinite(data.expiresAt)
      return valid ? { ok: true, owner: data } : { ok: false }
    } catch {
      return { ok: false }
    }
  }

  /**
   * 过期锁接管（协议步骤 ③）：把 lockDir 原子 rename 到 `<lockDir>.stale.<myToken>`。
   *
   * - 被挪走的 owner 有效且 token === 刚才观察到的过期 token → 递归删 stale，返回 'cleared'；
   * - owner 有效但 token 不同（期间换了新主人）→ 不删，尽量 rename 回 lockDir，返回 'restored'；
   * - owner 缺失/损坏：可能是新主人刚 mkdir、owner.json 还没写 → 只有 staleDir 的 mtime 也已
   *   超过 staleGraceMs 才当陈旧空壳删；仍新鲜（<2s）一律不删，尽量 rename 回去并退避重试。
   */
  async takeoverStaleLock(lockDir, token, observed) {
    const staleDir = `${lockDir}.stale.${token}`
    try {
      await this.lock.rename(lockDir, staleDir)
    } catch {
      // ENOENT：别人先挪走/释放了；EPERM 等：默认 rename 已做有界重试，仍失败也不无锁写
      return 'skipped'
    }
    const restore = async () => {
      // 不删对方的锁：原 lockDir 不存在时尽量把挪走的目录 rename 回去；否则保留在 staleDir 不删
      if (!existsSync(lockDir)) {
        try {
          await this.lock.rename(staleDir, lockDir)
        } catch {
          // 恢复失败：保留 stale 目录，不删
        }
      }
      return 'restored'
    }

    const movedOwner = await this.readLockOwner(staleDir)
    const observedToken = observed.ok ? String(observed.owner.token) : ''
    if (movedOwner.ok) {
      const movedToken = String(movedOwner.owner.token)
      if (observedToken !== '' && movedToken === observedToken) {
        try {
          await rm(staleDir, { recursive: true, force: true })
        } catch {
          // stale 已从 lockDir 挪走；清不掉不阻塞获取（原锁已失效）
        }
        return 'cleared'
      }
      // 有效 owner 但 token 不同（含 observed 缺失/损坏而 moved 有效）：期间换了新主人，不删
      return restore()
    }

    // 挪走后 owner 仍缺失/损坏：可能是新主人刚 mkdir、owner.json 尚未写入。仅当 staleDir 自身
    // mtime 已超过 staleGraceMs 才当陈旧空壳删除；否则视为新主人正在拿锁：不删、尽量 rename 回去。
    let staleStat = null
    try {
      staleStat = await stat(staleDir)
    } catch (error) {
      if (error?.code === 'ENOENT') return 'skipped'
      return restore()
    }
    if (this.lockNow() - staleStat.mtimeMs >= this.lock.staleGraceMs) {
      try {
        await rm(staleDir, { recursive: true, force: true })
      } catch {
        // 清不掉不阻塞获取（原锁已陈旧）
      }
      return 'cleared'
    }
    return restore()
  }

  /**
   * 获取注册表跨进程锁（协议 v1）。成功返回自己的 token；deadline 到仍未拿到则抛
   * `EREGISTRYLOCK` 中文错误，**绝不无锁写**。
   */
  async acquireRegistryLock() {
    const lockDir = this.registryLockDir
    const token = this.lock.token()
    const deadline = this.lockNow() + this.lock.deadlineMs
    await mkdir(this.assetsDir, { recursive: true })

    for (;;) {
      if (this.lockNow() >= deadline) throw registryLockTimeoutError()

      // ① mkdir 原子成功 → 写 owner.json → 进入临界区
      let created = false
      try {
        await mkdir(lockDir)
        created = true
      } catch (error) {
        if (error?.code === 'EEXIST' || existsSync(lockDir)) created = false
        else throw error
      }
      if (created) {
        const acquiredAt = this.lockNow()
        const owner = {
          v: 1,
          owner: this.lock.owner,
          pid: this.lock.pid,
          token,
          acquiredAt,
          expiresAt: acquiredAt + this.lock.ttlMs,
        }
        try {
          await writeFile(join(lockDir, 'owner.json'), JSON.stringify(owner, null, 2), 'utf8')
        } catch (error) {
          try {
            await rm(lockDir, { recursive: true, force: true })
          } catch {
            // 尽量清理；写失败本身照原错抛出
          }
          throw error
        }
        return token
      }

      // ② 已存在：读 owner 元数据；有效且未过期 → 退避重试；
      //    元数据缺失/半写但目录 mtime 距今 < staleGraceMs → 视为正在获取中，退避重试。
      let dirStat = null
      try {
        dirStat = await stat(lockDir)
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        throw error
      }
      const observed = await this.readLockOwner(lockDir)
      const now = this.lockNow()
      let live
      if (observed.ok) {
        live = now < Number(observed.owner.expiresAt)
      } else if (!existsSync(lockDir)) {
        continue
      } else {
        live = now - dirStat.mtimeMs < this.lock.staleGraceMs
      }

      if (!live) {
        // ③ 过期 / 陈旧：尝试接管；清掉后立刻回到 ①
        const outcome = await this.takeoverStaleLock(lockDir, token, observed)
        if (outcome === 'cleared') continue
      }

      // 退避 20–80ms（可注入缩短），不超过剩余 deadline
      const remaining = deadline - this.lockNow()
      if (remaining <= 0) throw registryLockTimeoutError()
      const span = Math.max(0, this.lock.retryMaxMs - this.lock.retryMinMs)
      const jitter = this.lock.retryMinMs + Math.floor(this.lock.random() * (span + 1))
      await this.lock.sleep(Math.min(Math.max(0, jitter), remaining))
    }
  }

  /**
   * 释放注册表锁（先挪走再校验，避免「读 token 后直接 unlink」的 TOCTOU）：
   *   rename(lockDir, <lockDir>.release.<myToken>)（EPERM/EACCES/EBUSY 有界重试；ENOENT → false）
   *   → 读挪走目录内 owner.json：
   *       token === 自己 → 递归删除 release 目录，返回 true；
   *       token 不同或缺失 → 不删；原 lockDir 不存在时尝试 rename 回原路径（否则保留 release
   *       目录不删），返回 false。绝不删不属于自己的锁。
   */
  async releaseRegistryLock(token) {
    const lockDir = this.registryLockDir
    const releaseDir = `${lockDir}.release.${token}`
    try {
      await this.lock.rename(lockDir, releaseDir)
    } catch (error) {
      // ENOENT：锁已被别人接管/释放；其它错误：默认 rename 已重试，仍失败也不擅自 unlink/rmdir
      void error
      return false
    }
    const moved = await this.readLockOwner(releaseDir)
    if (moved.ok && String(moved.owner.token) === String(token || '')) {
      try {
        await rm(releaseDir, { recursive: true, force: true })
      } catch {
        // 清不掉不影响返回：目录已带 .release 后缀，不再挡 lockDir
      }
      return true
    }
    // token 不同或缺失：不删对方锁；原 lockDir 不存在（刚被我们挪走）则尽量 rename 回去，
    // 否则（原路径已有新锁/新目录）保留 release 目录不删
    if (!existsSync(lockDir)) {
      try {
        await this.lock.rename(releaseDir, lockDir)
      } catch {
        // 恢复失败：保留 release 目录不删
      }
    }
    return false
  }

  /** 进程内 serialize 队列内再抢跨进程锁；无论任务成败都释放自己的锁。 */
  async withRegistryLock(task) {
    const token = await this.acquireRegistryLock()
    try {
      return await task()
    } finally {
      await this.releaseRegistryLock(token)
    }
  }

  /**
   * 串行化注册表的读-改-写：并发生成会把 registry 同时写坏，或各自读到旧表后
   * 互相覆盖（丢条目），所以**整段变更**都要进这条队列，而不是只排队最后那次写。
   */
  async serialize(task) {
    const run = this.writeQueue.then(task, task)
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * 读注册表，统一成 `{ id, name, size, ext, relPath, absPath, createdAt, origin }` 的数组。
   *
   * 三种磁盘格式都认：
   *   v2（原版）`{ schemaVersion, images: { id: { relPath, name, size, ext, createdAt } } }`
   *   v1（原版）裸 dict `{ id: { relPath, name, ... } }`（无 schemaVersion / images / assets 包装）
   *   v1（插件旧版）`{ version, assets: [ { id, absPath, ... } ] }`
   * v2 条目的绝对路径靠 `relPath`（相对 output/）现算 —— 项目目录搬家后依旧有效，
   * 这正是原版不存 absPath 的理由，共用模式必须遵守。
   * v2 / 原版 v1 的原始 entry 挂在 `raw` 上：写回时先铺原始字段再覆盖已知字段，
   * width/height/format/sourceKey 等原版元数据与未知字段才不会在 desk 写一次后消失。
   *
   * 这是**展示路径**的宽容读：解析失败/读失败返回空表（读盘加了瞬时错误短重试）。
   * 会写 registry 的变更路径必须用 readRegistryStrict()（fail-closed），不用这个。
   * 只读 registry.json 本身；同目录的 registry.json.lock/ 与 *.tmp 不会被当资产。
   */
  async readRegistry() {
    try {
      const data = JSON.parse(await readTextWithRetry(this.registryPath))
      return parseRegistryData(data, this.outputDir, { strict: false })
    } catch {
      return { assets: [] }
    }
  }

  /**
   * 变更路径专用的严格读（fail-closed）：ENOENT → 空表；JSON 损坏 / 结构非法 / 权限 /
   * IO 错误 → 抛错。调用方（register/saveAsset/removeAsset）拿到错误后绝不写回，
   * 原 registry.json 一个字节不动。
   */
  async readRegistryStrict() {
    let raw
    try {
      raw = await readTextWithRetry(this.registryPath)
    } catch (error) {
      if (error?.code === 'ENOENT') return { assets: [] }
      throw error
    }
    let data
    try {
      data = JSON.parse(raw)
    } catch (error) {
      throw registryCorruptError(error?.message || 'JSON 解析失败')
    }
    return parseRegistryData(data, this.outputDir, { strict: true })
  }

  /**
   * 落盘注册表。**写哪个格式由当前目录决定**：
   *   共用模式 → v2（原版要能读，条目只存 relPath，不带 absPath）
   *   插件独用 → v1（插件自己的老格式，条目带 absPath 更省事）
   *
   * 只在 serialize 队列 + withRegistryLock 临界区里调用（公开的 writeRegistry 会替调用方
   * 排队并抢锁；register/saveAsset/removeAsset 同样在锁内调用它）。
   * 临时文件用 pid + 随机名：原版 Imagora 的 save_registry 写固定名
   * `registry.json.tmp`（core/registry.py），共用目录时固定名会被两边同时
   * 截断/重命名（可能把对方半写的文件 rename 成 registry.json）。
   */
  async writeRegistryFile(assets) {
    await mkdir(this.assetsDir, { recursive: true })
    let payload
    if (this.shared) {
      const images = {}
      for (const row of assets) {
        const relPath = row.relPath || relative(this.sharedOutputDir, row.absPath).split(sep).join('/')
        images[row.id] = {
          ...(row.raw && typeof row.raw === 'object' ? row.raw : {}),
          id: row.id,
          relPath,
          name: row.name,
          size: row.size,
          ext: row.ext,
          createdAt: row.createdAt,
          kind: kindOf(row.origin),
        }
      }
      payload = { schemaVersion: SCHEMA_VERSION, images }
    } else {
      // 插件独用的 v1 格式保持原样：raw 是读路径的内部字段，不能落进文件
      payload = { version: 1, assets: assets.map(row => ({ ...row, raw: undefined })) }
    }
    await this.writeFileAtomic(this.registryPath, JSON.stringify(payload, null, 2))
  }

  /**
   * 同目录唯一临时文件 + renameWithRetry 的原子写（资产本体、registry、工作流共用）。
   * 失败时清理临时文件；唯一名避免与其它进程/其它写者的 .tmp 撞名。
   */
  async writeFileAtomic(file, data) {
    const tmp = `${file}.${process.pid}.${randomUUID().replace(/-/g, '').slice(0, 12)}.tmp`
    try {
      await writeFile(tmp, data)
      await renameWithRetry(tmp, file)
    } catch (error) {
      try {
        await unlink(tmp)
      } catch {
        // 临时文件可能还没创建或已经 rename 成功：清不掉不掩盖原始错误
      }
      throw error
    }
  }

  /**
   * 低层整表覆盖接口：只供测试 / 初始化 / 显式重写用（同样排队并抢跨进程锁）。
   * 生产写路径不要调用它 —— 一律走 register / saveAsset / removeAsset 的读-改-写。
   */
  async writeRegistry(assets) {
    return this.serialize(() => this.withRegistryLock(() => this.writeRegistryFile(assets)))
  }

  /**
   * 登记一张图：文件必须已经在 assets/ 里，返回可直接给画布用的条目。
   * 读-改-写整体进进程内队列（serialize）再抢跨进程锁（withRegistryLock）。
   */
  async register(absPath, meta = {}) {
    return this.serialize(() => this.withRegistryLock(() => this.registerInLock(absPath, meta)))
  }

  /** 兼容旧入口名：同样完整走 serialize + 跨进程锁（内部不会互相调用，避免重入死锁）。 */
  async registerLocked(absPath, meta = {}) {
    return this.register(absPath, meta)
  }

  /** 登记实现——调用方必须已持有 serialize 队列与 registry 跨进程锁。 */
  async registerInLock(absPath, meta = {}) {
    const info = await stat(absPath)
    const name = meta.name || absPath.split(sep).pop() || 'image.png'
    const ext = extOf(name)
    const id = meta.id || makeId()
    const { assets } = await this.readRegistryStrict()
    const at = assets.findIndex(row => row.id === id)
    const entry = {
      id,
      name,
      ext: ext.replace('.', ''),
      size: info.size,
      relPath: this.shared ? relative(this.sharedOutputDir, absPath).split(sep).join('/') : '',
      absPath,
      createdAt: at >= 0 && assets[at].createdAt ? assets[at].createdAt : localStamp(),
      origin: meta.origin || (at >= 0 ? assets[at].origin : 'upload'),
    }
    if (at >= 0) assets[at] = { ...assets[at], ...entry }
    else assets.push(entry)
    await this.writeRegistryFile(assets)
    return entry
  }

  /**
   * 把任意字节写进 assets 并登记。
   *
   * 共用模式下按**内容 sha1 去重**（原版 registry 就是这么登记的：同内容只留一份，
   * 文件名 `canv_<sha1[:12]>.<ext>`）。这样插件新出的图与原版已有的同一张图不会存两遍。
   * 去重检查 + 写文件 + 登记整段在队列里做：否则并发任务各自查不到对方、重复登记。
   */
  async saveAsset(buffer, name, meta = {}) {
    return this.serialize(() =>
      this.withRegistryLock(async () => {
        const ext = extOf(name)
        let id = meta.id || ''
        // 严格读放在写资产文件之前：注册表损坏时直接失败，不落孤儿资产文件
        const { assets } = await this.readRegistryStrict()
        if (this.shared) {
          id = createHash('sha1').update(buffer).digest('hex').slice(0, 12)
          const hit = assets.find(row => row.id === id)
          if (hit && existsSync(hit.absPath)) return hit
        } else {
          id = id || makeId()
        }
        await mkdir(this.assetsDir, { recursive: true })
        const file = join(this.assetsDir, `${this.shared ? 'canv_' : ''}${id}${ext}`)
        await this.writeFileAtomic(file, buffer)
        return this.registerInLock(file, { ...meta, id, name })
      }),
    )
  }

  async removeAsset(id) {
    return this.serialize(() =>
      this.withRegistryLock(async () => {
        const { assets } = await this.readRegistryStrict()
        const entry = assets.find(row => row.id === id)
        if (!entry) return false
        await this.writeRegistryFile(assets.filter(row => row.id !== id))
        try {
          await unlink(entry.absPath)
        } catch {
          // 文件可能已被用户手动删掉：注册表清掉就算完成
        }
        return true
      }),
    )
  }

  async assetById(id) {
    const { assets } = await this.readRegistry()
    return assets.find(row => row.id === id) || null
  }

  /** registryId → absPath：给 hydrate 补节点上没存的路径用。 */
  async assetIndex() {
    const { assets } = await this.readRegistry()
    const map = new Map()
    for (const entry of assets) {
      if (entry.id && entry.absPath) map.set(entry.id, entry.absPath)
    }
    return map
  }

  /** 只允许读 assets/ 与 output/ 里的文件：路径穿越一律拒绝。 */
  allowPath(path) {
    const abs = resolve(path)
    const roots = [this.assetsDir, this.outputDir].map(dir => resolve(dir) + sep)
    return roots.some(root => abs.startsWith(root)) && existsSync(abs)
  }

  stream(file) {
    return createReadStream(file)
  }

  async listWorkflows() {
    try {
      const names = readdirSync(this.workflowsDir).filter(name => name.endsWith('.json'))
      const rows = []
      for (const name of names) {
        const info = await stat(join(this.workflowsDir, name))
        rows.push({ name: name.replace(/\.json$/, ''), modified: new Date(info.mtimeMs).toISOString() })
      }
      return rows.sort((a, b) => (a.modified < b.modified ? 1 : -1))
    } catch {
      return []
    }
  }

  safeName(name) {
    const cleaned = String(name || '')
      .replace(/[\\/:*?"<>|\s]+/g, ' ')
      .trim()
      .slice(0, 60)
    return cleaned || `工作流-${Date.now()}`
  }

  async saveWorkflow(name, payload) {
    const safe = this.safeName(name)
    const file = join(this.workflowsDir, `${safe}.json`)
    await mkdir(this.workflowsDir, { recursive: true })
    // 共用模式写成原版认得的 v2 结构（version / name / savedAt / nodes / edges）；
    // 插件独用也写同一套 —— 两边格式一致，来回导不会丢字段。
    const body = {
      version: 2,
      name: safe,
      savedAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
      ...payload,
    }
    await this.writeFileAtomic(file, JSON.stringify(body, null, 2))
    return { ok: true, name: safe, path: file }
  }

  async loadWorkflow(name) {
    const safe = this.safeName(name)
    const file = join(this.workflowsDir, `${safe}.json`)
    const data = JSON.parse(await readFile(file, 'utf8'))
    return data
  }

  async saveRecovery(payload) {
    await mkdir(this.recoveryDir, { recursive: true })
    const clean = {
      ...payload,
      ...(Array.isArray(payload?.nodes) ? { nodes: stripDerivedNodePaths(payload.nodes) } : {}),
    }
    if (this.shared) {
      // 共用模式：按原版 core/graphstore.py 的 `recovery_<time.time_ns()>_<seq:04d>.json`
      // 命名。原版 _recovery_paths() 只认 `recovery_*.json` 且 sorted(names, reverse=True)
      // 按文件名字典序取最新 —— 纳秒必须是 epoch 量级、19 位（与 time.time_ns() 同宽，
      // 字典序才等于时间序）。内容也写原版认得的 v2 结构；savedBy 是给轮转认领用的
      // 额外字段（原版只读 version/name/savedAt/nodes/edges，多余字段无害）。
      recoverySequence += 1
      const name = `recovery_${recoveryEpochNanos()}_${String(recoverySequence).padStart(4, '0')}`
      const savedAt = localStamp()
      const body = JSON.stringify({ version: 2, name, savedAt, savedBy: RECOVERY_SAVED_BY, ...clean }, null, 2)
      await writeFile(join(this.recoveryDir, `${name}.json`), body, 'utf8')
      await this.pruneRecovery()
      return { ok: true, name, savedAt }
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const file = join(this.recoveryDir, `${stamp}.json`)
    const body = JSON.stringify({ version: 1, name: `自动恢复 ${stamp}`, savedAt: stamp, ...clean }, null, 2)
    await writeFile(file, body, 'utf8')
    await this.pruneRecovery()
    return { ok: true, name: `自动恢复 ${stamp}`, savedAt: stamp }
  }

  /**
   * 快照文件按「谁写的」分两族：
   *   - 插件独用：`2026-11-16T07-04-42-145Z.json`（ISO 时间戳）
   *   - 原版 Imagora：`recovery_<纳秒>_<序号>.json`（共用模式下同一个目录）
   *   - 插件共用：同用 `recovery_` 命名（原版才认），内容带 savedBy 标记供轮转认领
   * 两族混在一起时，**按文件名字典序排会排错**：`'2' < 'r'`，插件的新快照会被
   * 排到最前面，于是「留最新 N 份」的逻辑反而把刚写的那份删掉（实测：保存接口
   * 返回 200，目录里却什么也没多）。排序一律按 mtime，命名规则无关。
   */
  recoveryFiles() {
    let names = []
    try {
      names = readdirSync(this.recoveryDir).filter(name => name.endsWith('.json'))
    } catch {
      return []
    }
    const rows = []
    for (const name of names) {
      const path = join(this.recoveryDir, name)
      let mtime = 0
      try {
        mtime = statSync(path).mtimeMs
      } catch {
        continue
      }
      rows.push({ name, path, mtime })
    }
    // 新 → 旧
    return rows.sort((a, b) => b.mtime - a.mtime)
  }

  /**
   * 只轮转插件自己写的那些，原版写的一律不动：
   *   - 插件旧命名（非 `recovery_` 前缀的 ISO 文件）一眼可辨；
   *   - 共用模式下插件也写 `recovery_*`，靠文件里的 savedBy 标记认领（原版写的没有这个字段）。
   */
  async pruneRecovery(limit = 5) {
    const mine = []
    for (const row of this.recoveryFiles()) {
      if (!row.name.startsWith('recovery_')) {
        mine.push(row)
        continue
      }
      try {
        const data = JSON.parse(await readFile(row.path, 'utf8'))
        if (data?.savedBy === RECOVERY_SAVED_BY) mine.push(row)
      } catch {
        // 坏文件 / 读不到的文件不认领，也不删
      }
    }
    for (const row of mine.slice(Math.max(0, limit))) {
      try {
        await unlink(row.path)
      } catch {
        // 删不掉不影响本次保存
      }
    }
  }

  /**
   * 最近一份**可用**快照。与 `core/graphstore.py` 的 `recovery_latest()` 同口径：
   * 按新旧顺序逐个试，损坏 / 版本不认识 / 结构不对的**跳过继续往下找**，
   * 而不是让整个恢复失败（原来一处 JSON 坏就抛给上层，画布表现为「打不开」）。
   */
  async latestRecovery() {
    for (const row of this.recoveryFiles()) {
      let data
      try {
        data = JSON.parse(await readFile(row.path, 'utf8'))
      } catch {
        continue
      }
      if (!data || typeof data !== 'object') continue
      // 原版与共用模式写 v2、插件独用写 v1，两种都认（与 WORKFLOW_LOAD_VERSIONS = (1, 2) 一致）
      if (data.version !== 1 && data.version !== 2) continue
      if (!Array.isArray(data.nodes) || !Array.isArray(data.edges)) continue
      return { ok: true, ...data }
    }
    return { ok: true, empty: true }
  }

  /**
   * 给节点补 url / absPath：文件被用户删掉时标 missing，画布画红框而不是整张卡消失。
   *
   * `byId` 是 registry 索引（registryId → absPath）。节点上没存 absPath 时要靠它补——
   * 手工写的或旧版本的快照就属于这种，只认节点字段会把好文件误判成「缺失」，
   * 连带 url 被抹掉，图片节点的操作（裁剪/切分/放大/预览）就全哑了。
   *
   * ⚠️ 共用模式下原版的工作流存的就是 `registryId` + 元数据（不含 absPath），
   * 所以这条回退是**读原版工作流的唯一通路**，不能删。
   */
  hydrate(nodes, byId = new Map()) {
    return (Array.isArray(nodes) ? nodes : []).map(node => {
      if (node?.type !== 'image' || !node.data) return node
      const data = node.data
      const fromRegistry = byId.get(String(data.registryId ?? '')) || ''
      const abs = data.absPath || data.file || fromRegistry
      const exists = abs ? existsSync(abs) : false
      return {
        ...node,
        data: {
          ...data,
          absPath: abs,
          url: exists ? `/imagora/file?id=${encodeURIComponent(data.registryId)}` : undefined,
          missing: !exists,
        },
      }
    })
  }

  digestFile(file) {
    return createHash('sha1').update(file).digest('hex').slice(0, 10)
  }
}
