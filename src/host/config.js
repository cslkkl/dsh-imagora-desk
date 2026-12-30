// 配置来源有两层：
//   1. 插件自带的 provider（settings.json 里的 provider）——填了 baseUrl + key 就能用，
//      不要求本机装过 Imagora，这是「下载后填 key 即可用」的那条路。
//   2. 本机 Imagora 的 config.json / providers.local.json / .env——没自带配置时的兜底，
//      沿用它的来源、模型、尺寸与价目。
// 自带 provider 优先级更高：用户在插件里明确填过，就该生效。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { normalizeModelParams, normalizeTransport, sends } from './payload.js'

/** 模型 ID 里的全角连字符（U+2011/U+2010）与半角 '-' 肉眼一样，中转站两种都在用。 */
export function foldId(text) {
  return String(text || '').replace(/[\u2010\u2011\u2012\u2013\u2014\u2212]/g, '-')
}

/** 自带 provider 没给尺寸时的默认档位：覆盖常见 1:1 / 横 / 竖。 */
const FALLBACK_SIZES = [
  { value: '1024x1024', label: '1024x1024 (1:1)', cost: 0 },
  { value: '1536x1024', label: '1536x1024 (3:2 横版)', cost: 0 },
  { value: '1024x1536', label: '1024x1536 (2:3 竖版)', cost: 0 },
]

const FALLBACK_QUALITIES = ['low', 'medium', 'high']

/**
 * 按 baseUrl 推断接口路径。
 *
 * 用户填的地址有两种习惯：`https://api.example.com`（不含版本段）和
 * `https://ark.cn-beijing.volces.com/api/v3`（已含版本段）。若一律拼
 * `/v1/images/generations`，后者会变成 `.../api/v3/v1/images/...` → 404。
 * 所以：地址末尾已经有版本段就只接 `/images/...`，否则补 `/v1`。
 */
export function resolveApiPaths(baseUrl) {
  const hasVersion = /\/v\d+$/i.test(String(baseUrl || '').replace(/\/+$/, ''))
  const prefix = hasVersion ? '' : '/v1'
  return {
    generations: `${prefix}/images/generations`,
    edits: `${prefix}/images/edits`,
  }
}

function parseEnv(text) {
  const out = {}
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const at = line.indexOf('=')
    if (at < 0) continue
    const key = line.slice(0, at).trim()
    let value = line.slice(at + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (key) out[key] = value
  }
  return out
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 插件自己的设置（模型选择、imagora 目录），与 imagora 的配置互不覆盖。 */
export function readSettings(root) {
  const data = readJson(join(root, 'settings.json'))
  return data && typeof data === 'object' ? data : {}
}

export function writeSettings(root, patch) {
  const next = { ...readSettings(root), ...patch }
  try {
    mkdirSync(root, { recursive: true })
    const file = join(root, 'settings.json')
    // 里面有明文密钥：只给当前用户读
    writeFileSync(file, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
  } catch {
    // 写不进去也要让本次会话用上新值，只是下次启动会丢
  }
  return next
}

/** 归一化自带 provider：去掉空串与首尾空白，URL 去尾斜杠。 */
function normalizeProvider(raw) {
  if (!raw || typeof raw !== 'object') return null
  const text = value => (typeof value === 'string' ? value.trim() : '')
  const baseUrl = text(raw.baseUrl).replace(/\/+$/, '')
  const provider = {
    baseUrl,
    apiKey: text(raw.apiKey),
    model: text(raw.model),
    qualities: Array.isArray(raw.qualities) && raw.qualities.length ? raw.qualities.map(String) : [],
    sizes: Array.isArray(raw.sizes)
      ? raw.sizes
          .filter(row => row && typeof row.value === 'string' && row.value.trim())
          .map(row => ({
            value: row.value.trim(),
            label: text(row.label) || row.value.trim(),
            cost: Number(row.cost) || 0,
          }))
      : [],
  }
  // 没地址就没有 provider：其余字段单独存在没有意义
  return provider.baseUrl ? provider : null
}

/** 预算上限（元）。0 / 非法 / 未设都当作「不设上限」。 */
function resolveBudget(settings) {
  const raw = Number(settings?.budget)
  return Number.isFinite(raw) && raw > 0 ? raw : 0
}

/**
 * 默认输出目录，优先级：显式设置 > imagora 目录下的 output > 插件数据目录下的 output。
 *
 * 中间那档是「共用一份」的关键：填了 imagora 目录就等于和原版共用同一个 output，
 * 原版出过的图和新出的图都在一处，不用复制也不用链接。
 */
function resolveOutputDir(settings, root, imagoraRoot) {
  const custom = typeof settings?.outputDir === 'string' ? settings.outputDir.trim() : ''
  if (custom) return resolve(custom)
  const shared = String(imagoraRoot || '').trim()
  if (shared) return resolve(join(shared, 'output'))
  return join(root || homedir(), 'output')
}

/** 自带 provider 生效时用它解析，不看本机 Imagora。 */
function resolveFromProvider(provider, settings, root, imagoraRoot) {
  const modelId = provider.model || String(settings?.model || '').trim()
  const sizes = provider.sizes.length ? provider.sizes : FALLBACK_SIZES
  const qualities = provider.qualities.length ? provider.qualities : FALLBACK_QUALITIES
  const issues = []
  if (!provider.apiKey) issues.push('还没填 API Key：点右上角「设置」填一次即可')
  if (!modelId) issues.push('还没填模型名：点右上角「设置」填一次即可')

  return {
    source: 'plugin',
    root,
    imagoraRoot: String(settings?.imagoraRoot || '').trim(),
    outputDirOverride: String(settings?.outputDir || '').trim(),
    profile: 'plugin',
    profileLabel: '插件内配置',
    profiles: [],
    baseUrl: provider.baseUrl,
    apiPaths: resolveApiPaths(provider.baseUrl),
    apiKey: provider.apiKey,
    model: modelId,
    modelLabel: modelId,
    models: modelId ? [{ id: modelId, label: modelId, note: '' }] : [],
    sizes,
    qualities,
    outputFormats: ['png', 'jpeg', 'webp'],
    // 插件内配置没有 profile 级的 transport / 模型级 params：形状要与另一条来源一致，
    // 否则消费方（generate.js）得写两套取法。也因此没有 drop 通道可降，
    // 质量档位恒生效（判据仍是「quality 会进请求体」，只是这里必然成立）。
    transport: { request: {}, drop: [] },
    modelParams: {},
    qualityEffective: qualities.length > 1,
    defaultOutputDir: resolveOutputDir(settings, root, imagoraRoot),
    budget: resolveBudget(settings),
    // 凭证状态：只回答「当前生效来源能不能出图」，并说清密钥从哪来。
    // 与 `providerView().apiKeyConfigured` 是两个问题 —— 那个只回答「插件内那个输入框
    // 填了没」，拿它当全局状态会报「未配置」而图照常能出（密钥在 imagora 的 .env 里）。
    credential: { configured: Boolean(provider.apiKey), from: provider.apiKey ? 'plugin' : '' },
    issues,
    providerView: providerView({ provider }),
  }
}

/** 候选 imagora 目录：设置 > 环境变量 > 桌面默认位置。 */
export function locateImagoraRoot(settings) {
  const candidates = []
  if (settings?.imagoraRoot) candidates.push(settings.imagoraRoot)
  if (process.env.DSH_IMAGORA_ROOT) candidates.push(process.env.DSH_IMAGORA_ROOT)
  candidates.push(join(homedir(), 'Desktop', 'imagora', 'imagora'))
  candidates.push(join(homedir(), 'Desktop', 'imagora'))
  for (const candidate of candidates) {
    if (candidate && existsSync(join(candidate, 'config.json'))) return resolve(candidate)
  }
  return candidates[0] ? resolve(candidates[0]) : ''
}

/** 解析一次配置。自带 provider 优先；否则回退到本机 Imagora。 */
export function loadImagoraConfig(settings) {
  const root = locateImagoraRoot(settings)
  const provider = normalizeProvider(settings?.provider)
  // imagora 目录同时是「输出目录与共享数据的落点」，自带 provider 也要能用到它
  const sharedRoot = String(settings?.imagoraRoot || '').trim()
  if (provider) return resolveFromProvider(provider, settings, root, sharedRoot)

  const configPath = root ? join(root, 'config.json') : ''
  const cfg = (configPath && readJson(configPath)) || {}
  const local = (root && readJson(join(root, 'providers.local.json'))) || {}
  const envFile = (root && readJson(join(root, '.env'))) || null
  const envPath = root ? join(root, '.env') : ''
  const env = existsSync(envPath) ? { ...parseEnv(readFileSync(envPath, 'utf8')), ...process.env } : { ...process.env }
  void envFile

  const profiles = { ...(cfg.profiles || {}), ...(local.profiles || {}) }
  const envProfile = String(env.ACTIVE_PROFILE || '').trim()
  const profileName = String(settings?.profile || envProfile || cfg.default_profile || '').trim()
  const profile = profiles[profileName] || {}
  const issues = []

  const apiKey = env[`API_KEY_${profileName.toUpperCase()}`] || env.API_KEY || env.AIWANWU_API_KEY || ''
  const baseUrl = String(env[`BASE_URL_${profileName.toUpperCase()}`] || profile.base_url || '')
  // 渠道字段块（与 Imagora 的 core/payload.py 同语义）：坏块整体丢弃并记一条 issue，
  // 出图回落到「今天的行为」而不是直接失败。
  const transport = normalizeTransport(profile.transport)
  if (transport.problems.length) {
    issues.push(...transport.problems.map(problem => `transport 配置被忽略：${problem}`))
  }
  // 接口路径本机覆盖：与原版 core/config.py 的 _ENV_OVERRIDE_KEYS 同口径 ——
  // 单一键 API_PATH_<PROFILE> 同时覆盖 generations 与 edits（空白视为未设置）。
  const apiPathOverride = String(env[`API_PATH_${profileName.toUpperCase()}`] || '').trim()
  const apiPaths = {
    generations: apiPathOverride || profile.api_paths?.generations || '/v1/images/generations',
    edits: apiPathOverride || profile.api_paths?.edits || '/v1/images/edits',
  }

  const models = Array.isArray(profile.models) ? profile.models.filter(row => row && row.id) : []
  const modelOverride = settings?.model ? String(settings.model) : ''
  const fileModel = env[`MODEL_${profileName.toUpperCase()}`] || ''
  const wanted = modelOverride || fileModel || profile.default_model || models[0]?.id || ''

  let modelId = wanted
  let model = models.find(row => row.id === wanted)
  if (!model) {
    const folded = foldId(wanted)
    model = models.find(row => foldId(row.id) === folded)
    if (model) modelId = model.id
  }

  const sizeOptions = model?.size_options?.length ? model.size_options : profile.size_options || []
  const qualities = model?.quality_options?.length
    ? model.quality_options
    : profile.quality_options || ['low', 'medium', 'high']

  const defaultOutputDir = resolveOutputDir(settings, root, root)
  // 模型级字段（模型能力差异，如 background: transparent）。未知模型 / 没写 → 空。
  const modelParams = normalizeModelParams(model?.params)
  if (modelParams.problems.length) {
    issues.push(...modelParams.problems.map(problem => `models[].params 被忽略：${problem}`))
  }
  if (!cfg.profiles) issues.push('没读到 imagora 的 config.json（也没在插件里填过接口地址）')
  if (!apiKey) issues.push(`当前 profile「${profileName || '未命名'}」没有配置密钥`)
  if (!modelId) issues.push('当前 profile 没有默认模型')

  return {
    source: 'imagora',
    root,
    imagoraRoot: String(settings?.imagoraRoot || '').trim(),
    outputDirOverride: String(settings?.outputDir || '').trim(),
    profile: profileName,
    profileLabel: profile.label || profileName,
    profiles: Object.entries(profiles).map(([name, row]) => ({ name, label: row?.label || name })),
    baseUrl,
    apiPaths,
    apiKey,
    model: modelId,
    modelLabel: model?.label || modelId,
    models: models.map(row => ({ id: row.id, label: row.label || row.id, note: row.note || '' })),
    sizes: sizeOptions.map(row => ({ value: row.value, label: row.label || row.value, cost: Number(row.cost) || 0 })),
    qualities,
    // 质量档位在这个渠道上是否真的生效 —— 与 Imagora 的 config.quality_effective
    // 同一条判据：只看 `quality` 最终会不会进请求体（渠道不认就写 transport.drop），
    // 不按模型名/域名猜。界面据此决定显不显示那个下拉框。
    qualityEffective: qualities.length > 1 && sends(transport.value, 'quality'),
    outputFormats: model?.output_formats || ['png'],
    // 两个都必须给**值本身**，不是 normalize 的包装器：消费方（generate.js）直接把它们
    // 交给 buildPayload，包装器会被 Object.assign 原样摊进请求体（多出 value / problems
    // 两个字段），出图照旧成功，只是每个请求都脏 —— 无声失效，冒烟的「接线」段钉住它。
    transport: transport.value,
    modelParams: modelParams.value,
    defaultOutputDir,
    budget: resolveBudget(settings),
    // 凭证状态：能出图吗 + 密钥在哪。`from` 是本机排查真正想问的那个问题
    // （「设置里没填怎么能出图」→ 因为来自 imagora 的 .env）。
    credential: { configured: Boolean(apiKey), from: apiKey ? 'imagora' : '' },
    issues,
    providerView: providerView(settings),
  }
}

export function costOfSize(config, size) {
  const row = config.sizes.find(option => option.value === size)
  return row ? row.cost : 0
}

/** 读回给前端的 provider 视图：密钥只报「有没有」，永不回传明文。 */
export function providerView(settings) {
  const provider = normalizeProvider(settings?.provider) || {}
  return {
    baseUrl: provider.baseUrl || '',
    model: provider.model || String(settings?.model || ''),
    qualities: provider.qualities || [],
    sizes: provider.sizes || [],
    apiKeyConfigured: Boolean(provider.apiKey),
  }
}

/**
 * 写 provider。空字符串字段表示「不修改」，`clearApiKey` 显式清空密钥。
 * 只接受 JSON 能表达的值，避免把函数之类的东西写进设置文件。
 */
export function applyProviderPatch(settings, patch) {
  const current = normalizeProvider(settings?.provider) || {
    baseUrl: '',
    apiKey: '',
    model: '',
    qualities: [],
    sizes: [],
  }
  const text = value => (typeof value === 'string' ? value.trim() : '')
  const next = { ...current }

  if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim()) {
    next.baseUrl = patch.baseUrl.trim().replace(/\/+$/, '')
  }
  if (typeof patch.model === 'string' && patch.model.trim()) next.model = patch.model.trim()
  if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) next.apiKey = patch.apiKey.trim()
  if (patch.clearApiKey === true) next.apiKey = ''
  if (Array.isArray(patch.qualities)) next.qualities = patch.qualities.map(String).filter(Boolean)
  if (Array.isArray(patch.sizes)) {
    next.sizes = patch.sizes
      .filter(row => row && typeof row.value === 'string' && row.value.trim())
      .map(row => ({
        value: String(row.value).trim(),
        label: text(row.label) || String(row.value).trim(),
        cost: Number(row.cost) || 0,
      }))
  }
  if (patch.reset === true) {
    return {
      baseUrl: '',
      apiKey: '',
      model: '',
      qualities: [],
      sizes: [],
    }
  }
  return next
}

export { dirname, join }
