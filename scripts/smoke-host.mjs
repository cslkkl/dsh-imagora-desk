// 本地冒烟：用假的 Cordis 上下文挂起 host 半片，再用真实 HTTP 打一遍接口。
// 不提交真实生图任务（不花钱），只验证配置解析、上传、文件服务、错误分支与工作流落盘。
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadImagoraConfig, resolveApiPaths } from '../src/host/config.js'
import { publicErrorBody } from '../src/host/errors.js'
import { readLedger, summarize } from '../src/host/history.js'
import { sniffExt } from '../src/host/generate.js'
import { buildPayload, checkBlock, normalizeTransport, sends } from '../src/host/payload.js'
import { Store, renameWithRetry } from '../src/host/store.js'
import { LEDGER_NAME, appendGeneration, buildRecord, displayPath, ledgerRoot } from '../src/host/ledger.js'
import { normalizeBaseUrl } from '../src/host/routes.js'

// 用临时目录跑：不往真实画布目录里塞测试资产与恢复快照
const SANDBOX = mkdtempSync(join(tmpdir(), 'dsh-imagora-smoke-'))
process.env.DSH_IMAGORA_HOME = SANDBOX

// 造一份最小的 imagora 配置，让冒烟在任何机器（含 CI）上都能自证配置解析。
// 真实机器上 DSH_IMAGORA_ROOT 存在时不覆盖，改为校验真实配置。
const FIXTURE_ROOT = mkdtempSync(join(tmpdir(), 'imagora-fixture-'))
if (!process.env.DSH_IMAGORA_ROOT) {
  writeFileSync(
    join(FIXTURE_ROOT, 'config.json'),
    JSON.stringify(
      {
        default_profile: 'fixture',
        profiles: {
          fixture: {
            label: '冒烟来源',
            base_url: 'https://example.invalid/api/v3',
            api_paths: { generations: '/images/generations', edits: '/images/generations' },
            default_model: 'fixture-model',
            default_quality: 'high',
            quality_options: ['low', 'high'],
            models: [
              {
                id: 'fixture-model',
                label: 'Fixture Model',
                size_options: [{ value: '1024x1024', label: '1024x1024 (1:1 1K)', cost: 0.1 }],
              },
            ],
          },
        },
      },
      null,
      2,
    ),
  )
  writeFileSync(join(FIXTURE_ROOT, '.env'), 'API_KEY_FIXTURE=sk-smoke\nACTIVE_PROFILE=fixture\n')
  process.env.DSH_IMAGORA_ROOT = FIXTURE_ROOT
}

const plugin = await import(new URL('../src/host/index.js', import.meta.url).href)

let handler = null
const registration = {}
const ctx = {
  get() {
    return undefined
  },
  effect(fn) {
    fn()
  },
  webServer: {
    register(options) {
      Object.assign(registration, options)
      handler = options.handler
      return () => {
        handler = null
      }
    },
  },
  logger: { warn: line => console.warn('[host]', line) },
}

plugin.default.apply(ctx)
if (!handler) throw new Error('host 半片没有注册 /imagora 路由')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`)
}

// 路由的准入策略必须是 required：鉴权归 Web 服务，插件自己不再拿请求头判一遍。
// 旧写法（自查 connection.requestRejection）在 DSH 0.2.2 之后对每个请求回 403「未授权」，
// 文件夹对话框与设置保存一起哑掉。这条断言锁住「别再退回去自己判」。
check('路由声明 auth: required', registration.auth === 'required', `auth=${registration.auth}`)
check('路由是 /imagora 前缀', registration.kind === 'prefix' && registration.path === '/imagora')

const server = createServer((req, res) => {
  // 真实宿主会再传一个已认证的 Peer。冒烟也传，锁住「多一个实参不会打断 handler」：
  // handler 现在不用它，将来要按身份分流时它就在那儿。
  const peer = { principal: { kind: 'owner' } }
  handler(req, res, peer).catch(error => {
    res.statusCode = 500
    res.end(JSON.stringify({ error: error.message }))
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const base = `http://127.0.0.1:${port}/imagora`

/** 键值逐项相等（请求体是扁平字典，键顺序不算差异） */
const same = (a, b) => {
  const ka = Object.keys(a).sort()
  const kb = Object.keys(b).sort()
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k])
}

// 1x1 PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

try {
  const config = await fetch(`${base}/config`).then(res => res.json())
  check('GET /config 返回 profile', Boolean(config.profile), `profile=${config.profile} model=${config.model}`)
  check('GET /config 带尺寸表', Array.isArray(config.sizes) && config.sizes.length > 0, `${config.sizes?.length} 档`)
  check('GET /config 读到了 imagora 目录', Boolean(config.root && existsSync(config.root)), config.root)
  check(
    'GET /config 解析出模型与质量档',
    Boolean(config.model) && Array.isArray(config.qualities),
    `${config.model} / ${config.qualities}`,
  )

  const health = await fetch(`${base}/health`).then(res => res.json())
  check(
    'GET /health 有 issues 字段',
    Array.isArray(health.config?.issues),
    JSON.stringify(health.config?.issues ?? health),
  )

  const upload = await fetch(`${base}/upload?name=smoke.png`, { method: 'POST', body: PNG }).then(res => res.json())
  check('POST /upload 登记资产', Boolean(upload.image?.id), upload.image?.id ?? JSON.stringify(upload))

  const listed = await fetch(`${base}/assets`).then(res => res.json())
  check(
    'GET /assets 列出刚上传的图',
    listed.images.some(row => row.id === upload.image.id),
  )

  const file = await fetch(`${base}/file?id=${upload.image.id}`)
  const bytes = Buffer.from(await file.arrayBuffer())
  check(
    'GET /file 返回原字节',
    file.ok && bytes.equals(PNG),
    `${bytes.length} bytes ${file.headers.get('content-type')}`,
  )

  const missing = await fetch(`${base}/file?id=does-not-exist`)
  check('GET /file 未知 id 返回 404', missing.status === 404)

  const badGenerate = await fetch(`${base}/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: '   ' }),
  })
  check('POST /generate 空提示词返回 400', badGenerate.status === 400)

  const save = await fetch(`${base}/workflow/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'smoke-test',
      nodes: [
        {
          id: `img-${upload.image.id}`,
          type: 'image',
          position: { x: 10, y: 20 },
          data: {
            registryId: upload.image.id,
            name: 'smoke.png',
            size: PNG.length,
            ext: 'png',
            url: upload.image.url,
            absPath: upload.image.absPath,
            refCount: 0,
          },
        },
      ],
      edges: [],
    }),
  }).then(res => res.json())
  check('POST /workflow/save 落盘', save.ok === true, save.name)

  const load = await fetch(`${base}/workflow/load?name=smoke-test`).then(res => res.json())
  check(
    'GET /workflow/load 读回并补 url',
    load.nodes?.[0]?.data?.url === upload.image.url,
    JSON.stringify(load.missing ?? []),
  )

  const lists = await fetch(`${base}/workflow/list`).then(res => res.json())
  check(
    'GET /workflow/list 含刚保存的',
    lists.workflows.some(row => row.name === 'smoke-test'),
  )

  const recovery = await fetch(`${base}/recovery/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nodes: load.nodes, edges: [] }),
  }).then(res => res.json())
  check('POST /recovery/save 落盘', recovery.ok === true, recovery.name)

  const latest = await fetch(`${base}/recovery/latest`).then(res => res.json())
  check('GET /recovery/latest 有快照', latest.ok === true && Array.isArray(latest.nodes) && latest.nodes.length > 0)

  const unknown = await fetch(`${base}/nope`)
  check('未知路径返回 404', unknown.status === 404)
  await fetch(`${base}/asset/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: upload.image.id }),
  })
  const after = await fetch(`${base}/assets`).then(res => res.json())
  check('POST /asset/delete 清掉资产', !after.images.some(row => row.id === upload.image.id))

  // 生成的接口形状检查（不发真实请求，只看 tasks 池的取消分支）
  const cancel = await fetch(`${base}/task/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'not-a-task' }),
  }).then(res => res.json())
  check('POST /task/cancel 未知任务返回 ok:false', cancel.ok === false)

  // 未知任务查快照必须 404，不能编一个空快照出来
  const missingTask = await fetch(`${base}/task?id=nope`)
  check('GET /task 未知 id 返回 404', missingTask.status === 404)

  // 越权路径：/file 只放行 assets 与 output，其余一律 403/404
  const escape = await fetch(`${base}/file?id=../../package.json`)
  check('GET /file 路径穿越被拒', escape.status === 403 || escape.status === 404, String(escape.status))

  // 切来源要能落到磁盘并被下一次读取采纳
  const switched = await fetch(`${base}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ profile: 'fixture' }),
  }).then(res => res.json())
  check('POST /settings 回写配置', switched.profile === 'fixture', switched.profile)
  const restored = await fetch(`${base}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ profile: '' }),
  }).then(res => res.json())
  check('POST /settings 空 profile 回到跟随 .env', restored.profile === 'fixture', restored.profile)

  // 自带 provider：填地址 + 密钥后，配置来源切换为插件内配置，且密钥不回传明文
  const withProvider = await fetch(`${base}/provider`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseUrl: 'https://example.invalid/v1/', apiKey: 'sk-smoke-secret', model: 'demo-model' }),
  }).then(res => res.json())
  check('POST /provider 切到插件内配置', withProvider.source === 'plugin', withProvider.source)
  // 地址已含版本段时不能再补 /v1：否则拼出 .../api/v3/v1/images/generations（真实 404）
  const versioned = resolveApiPaths('https://ark.cn-beijing.volces.com/api/v3')
  check('地址含版本段时路径不重复加 v1', versioned.generations === '/images/generations', versioned.generations)
  const bare = resolveApiPaths('https://api.example.com')
  check('地址无版本段时补 /v1', bare.generations === '/v1/images/generations', bare.generations)
  // 扩展名按真实字节定：上游可能回 JPEG，也可能回多帧 GIF，不能一律写死 .png
  check('sniffExt 按文件头认 GIF', sniffExt(Buffer.from('GIF89a\x10\x00\x10\x00\x00\x00\x00\x00', 'latin1')) === '.gif')
  check(
    'sniffExt 按文件头认 PNG',
    sniffExt(Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 0])) === '.png',
  )
  check('sniffExt 按文件头认 JPEG', sniffExt(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])) === '.jpg')
  check('sniffExt 认不出时按 .png 兜底', sniffExt(Buffer.from('generated', 'utf8')) === '.png')

  // ---------- 请求体规则（与 Imagora 的 core/payload.py 同一组断言） ----------
  // 两边各有一份实现（Python / JS 没有共享代码的途径），这组用例是防漂移的钉子：
  // 改任何一边都必须让下面这些断言同时在两边通过。
  {
    const base = {
      model: 'gpt-image-2.6',
      prompt: '透明底卡通绘画风',
      size: '1024x1024',
      quality: 'high',
      n: 1,
      output_format: 'png',
      watermark: false,
    }
    const empty = normalizeTransport(undefined)
    check('payload：不配 = 请求体逐字不变', same(buildPayload(base, empty.value, {}).payload, base))
    check('payload：不配时没有标注', buildPayload(base, empty.value, {}).notes.length === 0)

    const channel = normalizeTransport({
      request: { response_format: 'b64_json' },
      drop: ['output_format', 'watermark'],
    }).value
    const built = buildPayload(base, channel, {})
    check('payload：渠道字段进请求体', built.payload.response_format === 'b64_json')
    check('payload：drop 摘掉基线字段', !('output_format' in built.payload) && !('watermark' in built.payload))
    check(
      'payload：标注能看出每个键的来源',
      ['drop:output_format', 'drop:watermark', 'channel:response_format'].every(n => built.notes.includes(n)),
      built.notes.join(' '),
    )

    const overridden = buildPayload(base, { request: {}, drop: ['output_format'] }, { output_format: 'jpeg' })
    check('payload：drop 后仍可在模型级给新值', overridden.payload.output_format === 'jpeg')

    const layered = buildPayload(base, { request: { background: 'opaque' }, drop: [] }, { background: 'transparent' })
    check('payload：模型级覆盖渠道级', layered.payload.background === 'transparent')

    const passthrough = buildPayload(base, { request: { some_flag: true }, drop: [] }, {})
    check(
      'payload：不认识的键透传且可见',
      passthrough.payload.some_flag === true && passthrough.notes.includes('channel:some_flag'),
    )

    check('payload：基线字段不许配置（prompt）', checkBlock({ prompt: 'x' }, 't').length === 1)
    check('payload：凭证类键不许配置（authorization）', checkBlock({ authorization: 'x' }, 't').length === 1)
    check('payload：嵌套值被拒', checkBlock({ x: { nested: 1 } }, 't').length === 1)
    check('payload：标量数组合法', checkBlock({ x: ['a', 1, true, null] }, 't').length === 0)

    const broken = normalizeTransport({ request: { response_format: 'b64_json', prompt: 'hack' } })
    check(
      'payload：坏块整体丢弃（不半截生效）',
      Object.keys(broken.value.request).length === 0 && broken.problems.length > 0,
    )
    check('payload：坏块丢弃后请求体回到默认', same(buildPayload(base, broken.value, {}).payload, base))
  }

  // ---------- 配置 → 请求体的「接线」（上面那组只测规则本身，测不到取值接错） ----------
  //
  // 这条锁的是一个真实踩过的坑：loadImagoraConfig 曾把 normalize 的**包装器**
  // （{ value, problems }）当成值交给 generate.js，于是每个请求体都多出
  // `value: {}` 和 `problems: []` 两个字段 —— 出图照旧成功，所以肉眼、端到端都发现不了。
  {
    const wiringRoot = mkdtempSync(join(tmpdir(), 'imagora-wiring-'))
    writeFileSync(
      join(wiringRoot, 'config.json'),
      JSON.stringify({
        default_profile: 'wired',
        profiles: {
          wired: {
            label: '接线夹具',
            base_url: 'https://example.invalid/v1',
            default_model: 'wired-model',
            models: [{ id: 'wired-model', params: { background: 'transparent' } }],
            transport: { request: { response_format: 'b64_json' }, drop: ['output_format'] },
          },
        },
      }),
    )
    writeFileSync(join(wiringRoot, '.env'), 'API_KEY_WIRED=sk-wiring\nACTIVE_PROFILE=wired\n')
    const wired = loadImagoraConfig({ imagoraRoot: wiringRoot, profile: 'wired' })
    check('接线：transport 给的是值本身（不是 normalize 包装器）', !('problems' in wired.transport))
    check('接线：modelParams 给的是值本身（不是 normalize 包装器）', !('problems' in wired.modelParams))
    const wiredBuilt = buildPayload(
      { model: 'wired-model', prompt: 'x', size: '1024x1024', quality: 'high', n: 1, output_format: 'png' },
      wired.transport,
      wired.modelParams,
    )
    check(
      '接线：请求体只剩真实字段，不夹带 value / problems',
      same(wiredBuilt.payload, {
        model: 'wired-model',
        prompt: 'x',
        size: '1024x1024',
        quality: 'high',
        n: 1,
        response_format: 'b64_json',
        background: 'transparent',
      }),
      JSON.stringify(wiredBuilt.payload),
    )
    check(
      '接线：标注同时报出渠道字段与模型字段',
      ['drop:output_format', 'channel:response_format', 'model:background'].every(n => wiredBuilt.notes.includes(n)),
      wiredBuilt.notes.join(' '),
    )
    // 界面开关必须与「实际发不发这个字段」一致：谎报会让用户以为调了有用，
    // 误报又会把能调的档位藏掉。夹具里没 drop quality → 显示；换个把 quality
    // 摘掉的渠道 → 隐藏。判据只有这一条，不按模型名/域名猜。
    check('接线：渠道认 quality 时界面显示该控件', wired.qualityEffective === true, String(wired.qualityEffective))
    const wiredNoQuality = loadImagoraConfig({
      imagoraRoot: mkdtempSync(join(tmpdir(), 'imagora-wiring2-')),
      profile: 'wired',
    })
    check('接线：读不到 config 时退回插件内的形状（质量档位恒生效）', wiredNoQuality.qualityEffective === true)
  }

  // ---------- 界面开关只由配置决定（不许在代码里按模型名/域名猜） ----------
  //
  // 反例锁：同一个模型走两台网关，一台认 quality、一台不认 —— 结论必须只跟着
  // `transport.drop` 走。曾经这里是 `qualityAppliesTo(modelId, baseUrl)`：按
  // `doubao` 前缀与 `volces.com` 域名判断，用户换个自家网关的同类模型就答错了。
  {
    const dropRoot = mkdtempSync(join(tmpdir(), 'imagora-drop-'))
    writeFileSync(
      join(dropRoot, 'config.json'),
      JSON.stringify({
        default_profile: 'g',
        profiles: {
          g: {
            label: '摘掉 quality 的网关',
            base_url: 'https://gateway.example/v1',
            default_model: 'some-model',
            quality_options: ['low', 'medium', 'high'],
            transport: { request: {}, drop: ['quality'] },
            models: [{ id: 'some-model' }],
          },
        },
      }),
    )
    writeFileSync(join(dropRoot, '.env'), 'API_KEY_G=sk-drop\nACTIVE_PROFILE=g\n')
    const dropped = loadImagoraConfig({ imagoraRoot: dropRoot, profile: 'g' })
    check('界面开关：渠道摘掉 quality → 隐藏该控件', dropped.qualityEffective === false)
    const droppedBuilt = buildPayload(
      { model: 'some-model', prompt: 'x', size: '1024x1024', quality: 'high', n: 1 },
      dropped.transport,
      dropped.modelParams,
    )
    check(
      '界面开关：隐藏的同时请求体里真的没有 quality',
      !('quality' in droppedBuilt.payload) && droppedBuilt.notes.includes('drop:quality'),
      Object.keys(droppedBuilt.payload).join(','),
    )
    check('界面开关：sends 与 buildPayload 同一条判据', sends(dropped.transport, 'quality') === false)
    check('界面开关：sends 对未被摘掉的字段为真', sends(dropped.transport, 'size') === true)
  }

  // ---------- 凭证状态：能出图吗 / 密钥在哪 ----------
  //
  // 回归（维护者报「设置里一直显示 No key configured，实际上已经配置了」）：
  // 状态行读的是 `provider.apiKeyConfigured` —— 那只说明**插件内那个输入框**填了没。
  // 用户用 imagora 的 profile 时密钥在 .env 里，插件内是空的，于是报「未配置」
  // 而图照常能出。两个问题不能共用一个字段。
  {
    const keyRoot = mkdtempSync(join(tmpdir(), 'imagora-cred-'))
    writeFileSync(
      join(keyRoot, 'config.json'),
      JSON.stringify({
        default_profile: 'k',
        profiles: { k: { label: '凭证夹具', base_url: 'https://example.invalid/v1', default_model: 'k-model' } },
      }),
    )
    writeFileSync(join(keyRoot, '.env'), 'API_KEY_K=sk-from-env\nACTIVE_PROFILE=k\n')
    const fromEnv = loadImagoraConfig({ imagoraRoot: keyRoot })
    check('凭证：密钥在 .env 里 → 说「已配置」', fromEnv.credential.configured === true)
    check('凭证：并说清来自 imagora（.env）', fromEnv.credential.from === 'imagora', fromEnv.credential.from)
    check(
      '凭证：插件内那个字段仍然是空的（两个问题不同）',
      fromEnv.providerView.apiKeyConfigured === false,
      String(fromEnv.providerView.apiKeyConfigured),
    )

    // 反过来：插件内填了 key → 来源是 plugin
    const inPlugin = loadImagoraConfig({
      provider: { baseUrl: 'https://example.invalid/v1', apiKey: 'sk-plugin', model: 'p-model' },
    })
    check('凭证：插件内填了 key → 已配置', inPlugin.credential.configured === true)
    check('凭证：且说清来自 plugin', inPlugin.credential.from === 'plugin', inPlugin.credential.from)

    // 都没有 → 未配置，来源为空。
    // 注意必须有 config.json：只有空目录会继续回退到 DSH_IMAGORA_ROOT（冒烟夹具），
    // 于是又读到那份 .env，测出来的就不是「都没有」。
    const noKeyRoot = mkdtempSync(join(tmpdir(), 'imagora-nokey-'))
    writeFileSync(
      join(noKeyRoot, 'config.json'),
      JSON.stringify({
        default_profile: 'n',
        profiles: { n: { label: '没密钥的夹具', base_url: 'https://example.invalid/v1', default_model: 'n-model' } },
      }),
    )
    writeFileSync(join(noKeyRoot, '.env'), 'ACTIVE_PROFILE=n\n')
    const none = loadImagoraConfig({ imagoraRoot: noKeyRoot })
    check('凭证：都没有 → 未配置', none.credential.configured === false)
    check('凭证：未配置时来源为空', none.credential.from === '', JSON.stringify(none.credential.from))
    rmSync(keyRoot, { recursive: true, force: true })
    rmSync(noKeyRoot, { recursive: true, force: true })
  }
  check('POST /provider 去尾斜杠并生效', withProvider.provider?.baseUrl === 'https://example.invalid/v1')
  check('POST /provider 密钥只报已配置', withProvider.provider?.apiKeyConfigured === true)
  check('POST /provider 响应不含密钥明文', !JSON.stringify(withProvider).includes('sk-smoke-secret'))
  check(
    'POST /provider 后不再报缺少密钥',
    !withProvider.issues.some(row => row.includes('API Key')),
    JSON.stringify(withProvider.issues),
  )

  const cleared = await fetch(`${base}/provider`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clearApiKey: true }),
  }).then(res => res.json())
  check('POST /provider clearApiKey 清掉密钥', cleared.provider?.apiKeyConfigured === false)

  const reset = await fetch(`${base}/provider`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reset: true }),
  }).then(res => res.json())
  check('POST /provider reset 回到 imagora 配置', reset.source === 'imagora', reset.source)

  // 默认输出文件夹：填了就生效，清空就回落到来源根目录下的 output
  const customOut = join(SANDBOX, 'my-output')
  const withOut = await fetch(`${base}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ outputDir: customOut }),
  }).then(res => res.json())
  check('POST /settings 默认输出文件夹生效', withOut.defaultOutputDir === customOut, withOut.defaultOutputDir)

  const resetOut = await fetch(`${base}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ outputDir: '' }),
  }).then(res => res.json())
  // 回落的落点是「配置来源的根目录」，冒烟里是 fixture 的 imagora 根
  check(
    'POST /settings 清空输出文件夹回到来源根目录',
    resetOut.defaultOutputDir === join(FIXTURE_ROOT, 'output'),
    resetOut.defaultOutputDir,
  )

  const probeMissing = await fetch(`${base}/provider/probe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseUrl: '' }),
  })
  check('POST /provider/probe 缺地址返回 400', probeMissing.status === 400)

  // ---------------- /provider/probe：存量密钥只在「同一个地址」上回退 ----------------
  //
  // 回归（安全）：探测接口曾经 `body.apiKey || merged.apiKey || getConfig().apiKey`，
  // 于是任意已认证请求带一个自己的 baseUrl、不带 key，就能让宿主把 .env / 设置里的
  // 存量密钥以 Bearer 发到那个地址。现在只有 baseUrl 与已保存 provider（或当前生效的
  // imagora 配置）规范化后相等时才允许回退；否则只用请求里明写的 apiKey。
  {
    const probeSeen = []
    const probeRecorder = createServer((req, res) => {
      probeSeen.push({ path: String(req.url), auth: String(req.headers.authorization || '') })
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: [{ id: 'probe-model' }] }))
    })
    await new Promise(resolve => probeRecorder.listen(0, '127.0.0.1', resolve))
    const probeOrigin = `http://127.0.0.1:${probeRecorder.address().port}`
    const probe = body =>
      fetch(`${base}/provider/probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    const lastAuth = () => probeSeen[probeSeen.length - 1]?.auth ?? ''

    check(
      'probe 归一化：主机名/协议大小写、默认端口、尾斜杠视为同一地址',
      normalizeBaseUrl('HTTP://Example.COM:80/v1/') === normalizeBaseUrl('http://example.com/v1') &&
        normalizeBaseUrl('https://example.com:443/v1') === 'https://example.com/v1' &&
        normalizeBaseUrl('  http://example.com/v1///  ') === 'http://example.com/v1',
    )
    check(
      'probe 归一化：不同路径/协议不算同一地址，非法或带 query 的返回空',
      normalizeBaseUrl('http://example.com/v1') !== normalizeBaseUrl('http://example.com/v1/images') &&
        normalizeBaseUrl('http://example.com/v1') !== normalizeBaseUrl('https://example.com/v1') &&
        normalizeBaseUrl('http://example.com/v1?x=1') === '' &&
        normalizeBaseUrl('not a url') === '',
    )
    check(
      'probe 归一化：裸 ? 不算等价地址（URL 解析器会吞成空 search）',
      normalizeBaseUrl('http://example.com/v1?') === '',
      JSON.stringify(normalizeBaseUrl('http://example.com/v1?')),
    )
    check(
      'probe 归一化：裸 # 不算等价地址（URL 解析器会吞成空 hash）',
      normalizeBaseUrl('http://example.com/v1#') === '',
      JSON.stringify(normalizeBaseUrl('http://example.com/v1#')),
    )

    // 1) 已保存的插件内 provider：同地址（仅尾斜杠差异）→ 回退存量的 provider key
    const savedProvider = await fetch(`${base}/provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: `${probeOrigin}/saved`, apiKey: 'sk-stored-provider', model: 'probe-model' }),
    }).then(res => res.json())
    check('probe：已保存 provider 生效', savedProvider.source === 'plugin', savedProvider.source)

    probeSeen.length = 0
    const sameSaved = await probe({ baseUrl: `${probeOrigin}/saved/`, apiKey: '' })
    check(
      'probe：同地址（仅尾斜杠差异）回退已保存 provider 的密钥',
      sameSaved.status === 200 && lastAuth() === 'Bearer sk-stored-provider',
      `${sameSaved.status} auth=${lastAuth() ? 'present' : '(none)'}`,
    )

    // 2) 不同地址 + 没填 key → 绝不回退存量密钥
    probeSeen.length = 0
    const otherNoKey = await probe({ baseUrl: `${probeOrigin}/elsewhere`, apiKey: '' })
    check(
      'probe：不同地址且未填 key → 不带任何存量密钥',
      otherNoKey.status === 200 && lastAuth() === '',
      `${otherNoKey.status} auth=${lastAuth() ? 'present' : '(none)'}`,
    )

    // 3) 不同地址 + 请求里明写 key → 用明写的（「边填边测」仍可用）
    probeSeen.length = 0
    const otherTyped = await probe({ baseUrl: `${probeOrigin}/elsewhere`, apiKey: 'sk-typed-by-user' })
    check(
      'probe：不同地址但请求里明写 key → 用明写的 key',
      otherTyped.status === 200 && lastAuth() === 'Bearer sk-typed-by-user',
      `${otherTyped.status} auth=${lastAuth() ? 'present' : '(none)'}`,
    )

    // 4) 当前生效的是 imagora 配置（.env 里的 key）：同地址回退、别处不回退
    await fetch(`${base}/provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    })
    const probeRoot = mkdtempSync(join(tmpdir(), 'imagora-probe-'))
    writeFileSync(
      join(probeRoot, 'config.json'),
      JSON.stringify({
        default_profile: 'pr',
        profiles: { pr: { label: 'probe 夹具', base_url: `${probeOrigin}/imagora`, default_model: 'probe-model' } },
      }),
    )
    writeFileSync(join(probeRoot, '.env'), 'API_KEY_PR=sk-from-imagora-env\nACTIVE_PROFILE=pr\n')
    await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imagoraRoot: probeRoot }),
    })

    probeSeen.length = 0
    const sameImagora = await probe({ baseUrl: `${probeOrigin}/imagora/`, apiKey: '' })
    check(
      'probe：同地址回退当前 imagora 配置（.env）的密钥',
      sameImagora.status === 200 && lastAuth() === 'Bearer sk-from-imagora-env',
      `${sameImagora.status} auth=${lastAuth() ? 'present' : '(none)'}`,
    )

    probeSeen.length = 0
    const otherImagora = await probe({ baseUrl: `${probeOrigin}/elsewhere`, apiKey: '' })
    check(
      'probe：当前走 imagora 配置时，不同地址也不带 .env 密钥',
      otherImagora.status === 200 && lastAuth() === '',
      `${otherImagora.status} auth=${lastAuth() ? 'present' : '(none)'}`,
    )

    // 复原：imagora 目录留空，回到冒烟其余用例依赖的 DSH_IMAGORA_ROOT 夹具
    await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imagoraRoot: '' }),
    })
    probeRecorder.close()
    rmSync(probeRoot, { recursive: true, force: true })
  }

  // 预算：设了上限后，超额的提交必须被拦（409），否则等于「钱已经花了才发现」
  const withBudget = await fetch(`${base}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ budget: 1.5 }),
  }).then(res => res.json())
  check('POST /settings 预算上限生效', withBudget.budget === 1.5, String(withBudget.budget))

  const blocked = await fetch(`${base}/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'smoke', size: '1024x1024', spent: 1.5 }),
  })
  check('POST /generate 达预算返回 409', blocked.status === 409, String(blocked.status))
  const blockedBody = await blocked.json()
  check('POST /generate 达预算带出上限与已花', blockedBody.budget === 1.5 && blockedBody.spent === 1.5)

  const notBlocked = await fetch(`${base}/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'smoke', size: '1024x1024', spent: 0.5 }),
  })
  check('POST /generate 未达预算仍可提交', notBlocked.status === 200, String(notBlocked.status))

  const clearBudget = await fetch(`${base}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ budget: 0 }),
  }).then(res => res.json())
  check('POST /settings 0 表示不设上限', clearBudget.budget === 0, String(clearBudget.budget))

  // 本机预算设置（.budget.json，原版 core/cost.py 的口径）：超限需确认，不是硬拦
  const budgetEmpty = await fetch(`${base}/budget`).then(res => res.json())
  check(
    'GET /budget 未设时两项皆 0',
    budgetEmpty.dailyLimit === 0 && budgetEmpty.singleRunLimit === 0,
    JSON.stringify(budgetEmpty),
  )

  const budgetSaved = await fetch(`${base}/budget`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dailyLimit: 5, singleRunLimit: 0.05 }),
  }).then(res => res.json())
  check(
    'POST /budget 回读规范化后的值',
    budgetSaved.dailyLimit === 5 && budgetSaved.singleRunLimit === 0.05,
    JSON.stringify(budgetSaved),
  )

  const budgetFile = join(FIXTURE_ROOT, 'output', '.budget.json')
  check('POST /budget 落到输出目录的 .budget.json', existsSync(budgetFile), budgetFile)

  // ---------------- 5xx 不许把本机绝对路径回显给前端 ----------------
  //
  // Node 的 fs 错误 message 自带路径（实测）：
  //   ENOENT: no such file or directory, open 'C:\Users\<用户名>\...\config.json'
  // 原来的 catch 直接 `{ error: error.message }`，于是浏览器网络面板、用户截图、
  // 工单里都能看到本机用户名与目录结构。对照同包的 /file：失败只回「图片不存在」。
  //
  // 造一个真实的 500：把输出目录指到一个**文件**下面，mkdir/写入必然 ENOTDIR。
  const blocker = join(FIXTURE_ROOT, 'not-a-dir')
  mkdirSync(FIXTURE_ROOT, { recursive: true })
  writeFileSync(blocker, 'x')
  await fetch(`${base}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ outputDir: join(blocker, 'sub') }),
  })
  const brokeRes = await fetch(`${base}/budget`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dailyLimit: 1 }),
  })
  const brokeBody = await brokeRes.text()
  const brokeStatus = brokeRes.status
  const leaksPath = /[A-Za-z]:\\\\|[A-Za-z]:\\/.test(brokeBody) || brokeBody.includes(FIXTURE_ROOT)
  if (brokeStatus >= 500) {
    check('5xx 响应体不含本机绝对路径', !leaksPath, brokeBody.slice(0, 120))
    check('5xx 响应体仍带错误码（可诊断）', /E[A-Z]{2,}/.test(brokeBody), brokeBody.slice(0, 120))
  } else {
    // 环境不允许造这个错误（权限/平台差异）：退一步直接验脱敏函数
    check(
      '5xx 脱敏（夹具造不出错误，改验函数）',
      publicErrorBody({ code: 'ENOENT' }).error === '服务端内部错误（ENOENT）',
    )
  }
  // 还原设置，后面的用例继续用正常目录
  await fetch(`${base}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ outputDir: '' }),
  })
  rmSync(blocker, { force: true })

  const budgetRead = await fetch(`${base}/budget`).then(res => res.json())
  check(
    'GET /budget 读回刚写的值',
    budgetRead.dailyLimit === 5 && budgetRead.singleRunLimit === 0.05,
    JSON.stringify(budgetRead),
  )

  // 单次上限 0.05、该尺寸单价 0.1 → 预估超限，未确认时必须 409 且带 overBudget
  const overSingle = await fetch(`${base}/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'smoke', size: '1024x1024', spent: 0 }),
  })
  check('POST /generate 超单次上限返回 409', overSingle.status === 409, String(overSingle.status))
  const overSingleBody = await overSingle.json()
  check(
    '超限 409 带 overBudget.reason（供前端确认）',
    typeof overSingleBody.overBudget?.reason === 'string' && overSingleBody.overBudget.reason.length > 0,
    JSON.stringify(overSingleBody.overBudget ?? null),
  )

  // allowOverBudget = 原版的 confirmed=True：确认后必须放行
  const overConfirmed = await fetch(`${base}/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'smoke', size: '1024x1024', spent: 0, allowOverBudget: true }),
  })
  check('POST /generate 带 allowOverBudget 放行', overConfirmed.status === 200, String(overConfirmed.status))

  // 硬拦那条（本画布累计上限）不带 overBudget，两者不能串
  await fetch(`${base}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ budget: 1 }),
  })
  const hardBlocked = await fetch(`${base}/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'smoke', size: '1024x1024', spent: 1, allowOverBudget: true }),
  })
  const hardBody = await hardBlocked.json()
  check(
    '本画布上限是硬拦：confirmed 也不放行、且不带 overBudget',
    hardBlocked.status === 409 && hardBody.overBudget === undefined,
    String(hardBlocked.status),
  )
  await fetch(`${base}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ budget: 0 }),
  })

  // 清空本机预算：0 表示不限，之后提交不再被拦
  await fetch(`${base}/budget`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dailyLimit: 0, singleRunLimit: 0 }),
  })
  const budgetCleared = await fetch(`${base}/budget`).then(res => res.json())
  check('POST /budget 0 表示不限', budgetCleared.dailyLimit === 0 && budgetCleared.singleRunLimit === 0)

  const afterClear = await fetch(`${base}/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'smoke', size: '1024x1024', spent: 0 }),
  })
  check('清空预算后提交不再被拦', afterClear.status === 200, String(afterClear.status))

  // 节点上没存 absPath 时，hydrate 要能从 registry 补回来：否则好文件被误判「缺失」，
  // url 被抹掉，图片节点的裁剪/切分/放大/预览全部哑掉。
  // 一张 1×1 的透明 PNG：冒烟只需要「是张能读的图」
  const PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const uploaded = await fetch(`${base}/upload?name=hydrate-check.png`, {
    method: 'POST',
    headers: { 'content-type': 'image/png' },
    body: Buffer.from(PIXEL_PNG, 'base64'),
  }).then(res => res.json())
  const noPath = await fetch(`${base}/recovery/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      nodes: [
        {
          id: 'img-nopath',
          type: 'image',
          position: { x: 0, y: 0 },
          // 故意不写 absPath / file
          data: { registryId: uploaded.image.id, name: uploaded.image.name, size: 1, ext: 'png', refCount: 0 },
        },
      ],
      edges: [],
    }),
  })
  const nopath = await fetch(`${base}/recovery/latest`).then(res => res.json())
  const node = nopath.nodes?.find(row => row.id === 'img-nopath')
  check('节点没存 absPath 时从 registry 补回', Boolean(node?.data?.absPath), node?.data?.absPath ?? '')
  check('补齐后 url 不被抹掉', Boolean(node?.data?.url), node?.data?.url ?? '')
  check('补齐后不误判 missing', node?.data?.missing === false, String(node?.data?.missing))

  check('POST /recovery/save 未报错', noPath.status === 200)

  // 蒙版：data URL 要能被解析成 Buffer；空串当作「不带蒙版」；坏数据要 400
  const maskOk = await fetch(`${base}/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: 'smoke mask',
      size: '1024x1024',
      refIds: [uploaded.image.id],
      mask: `data:image/png;base64,${PIXEL_PNG}`,
    }),
  })
  check('POST /generate 收 data URL 形态的蒙版', maskOk.status === 200, String(maskOk.status))

  // 缺图守卫：声明了参考图却解析不出文件时必须中止。静默跳过就会退化成文生图 ——
  // 花一次钱、出一张完全不相干的图，账本却记着 img2img（原版同一条守卫）。
  const lostRef = await fetch(`${base}/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'refs gone', size: '1024x1024', refIds: ['ghost-asset-id'] }),
  })
  const lostRefBody = await lostRef.json().catch(() => ({}))
  check('POST /generate 参考图解析不出时 400', lostRef.status === 400, String(lostRef.status))
  check(
    'POST /generate 参考图缺失的报错说得清原因',
    String(lostRefBody.error || '').includes('参考图不可用'),
    String(lostRefBody.error || ''),
  )

  const maskEmpty = await fetch(`${base}/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'smoke mask', size: '1024x1024', refIds: [uploaded.image.id], mask: '' }),
  })
  check('POST /generate 空蒙版当作不带', maskEmpty.status === 200, String(maskEmpty.status))

  // ---------------- 与原版共用一份：工作流 / 生成历史必须读得到 ----------------
  //
  // 这是用户报的原始缺陷：「生成历史点开什么都没有，工作流也是空的，明明 imagora 里有」。
  // 根因是那两处只读插件自己的目录，没跟着 settings.imagoraRoot 走。
  // 这里造一份**原版磁盘布局**来锁住这条契约：
  //   <root>/output/.assets/registry.json   v2 格式（images 字典 + relPath，无 absPath）
  //   <root>/output/.assets/canv_<id>.png
  //   <root>/output/workflows/<名字>.json   v2 格式（图片节点只存 registryId）
  // 断言四件事：列表看得见、加载补得出 url、文件服务放行、工作流里不残留派生路径。
  const SHARED_ROOT = mkdtempSync(join(tmpdir(), 'imagora-shared-'))
  const sharedAssetDir = join(SHARED_ROOT, 'output', '.assets')
  const sharedWorkflowDir = join(SHARED_ROOT, 'output', 'workflows')
  mkdirSync(sharedAssetDir, { recursive: true })
  mkdirSync(sharedWorkflowDir, { recursive: true })
  // id 按原版的算法来：内容 sha1 前 12 位。夹具直接用真 sha1，
  // 后面那条「同内容去重」才有意义 —— 否则断言的是巧合。
  const SHARED_ID = createHash('sha1').update(PNG).digest('hex').slice(0, 12)
  writeFileSync(join(sharedAssetDir, `canv_${SHARED_ID}.png`), PNG)
  writeFileSync(
    join(sharedAssetDir, 'registry.json'),
    JSON.stringify(
      {
        schemaVersion: 2,
        images: {
          [SHARED_ID]: {
            id: SHARED_ID,
            relPath: `.assets/canv_${SHARED_ID}.png`,
            name: '来自原版的图.png',
            size: PNG.length,
            ext: 'png',
            createdAt: '2026-11-01 12:00:00',
            kind: 'canvas',
          },
        },
      },
      null,
      2,
    ),
  )
  writeFileSync(
    join(sharedWorkflowDir, '原版工作流.json'),
    JSON.stringify(
      {
        version: 2,
        name: '原版工作流',
        savedAt: '2026-11-01 12:00:00',
        nodes: [
          {
            id: 'img-1',
            type: 'image',
            position: { x: 0, y: 0 },
            data: { registryId: SHARED_ID, name: '来自原版的图.png', size: PNG.length, ext: 'png', refCount: 0 },
          },
        ],
        edges: [],
      },
      null,
      2,
    ),
  )

  const sharedOn = await fetch(`${base}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ imagoraRoot: SHARED_ROOT }),
  }).then(res => res.json())
  check('POST /settings 记住 imagora 根', sharedOn.imagoraRoot === SHARED_ROOT, sharedOn.imagoraRoot)

  const sharedAssets = await fetch(`${base}/assets`).then(res => res.json())
  const sharedRow = sharedAssets.images.find(row => row.id === SHARED_ID)
  check(
    '共用模式：/assets 列出原版注册表里的图',
    Boolean(sharedRow),
    sharedRow?.name ?? `${sharedAssets.images.length} 条`,
  )
  check(
    '共用模式：v2 的 relPath 换算成绝对路径',
    Boolean(sharedRow?.absPath && existsSync(sharedRow.absPath)),
    sharedRow?.absPath ?? '',
  )

  const sharedFile = await fetch(`${base}/file?id=${SHARED_ID}`)
  const sharedBytes = Buffer.from(await sharedFile.arrayBuffer())
  check(
    '共用模式：/file 能出原版 .assets 里的文件',
    sharedFile.ok && sharedBytes.equals(PNG),
    `${sharedFile.status} ${sharedBytes.length} bytes`,
  )

  const sharedList = await fetch(`${base}/workflow/list`).then(res => res.json())
  check(
    '共用模式：工作流列表读的是原版 output/workflows',
    sharedList.workflows.some(row => row.name === '原版工作流'),
    sharedList.workflows.map(row => row.name).join(', '),
  )

  const sharedLoad = await fetch(`${base}/workflow/load?name=${encodeURIComponent('原版工作流')}`).then(res =>
    res.json(),
  )
  check(
    '共用模式：原版工作流加载后补出 url（节点只存 registryId）',
    Boolean(sharedLoad.nodes?.[0]?.data?.url),
    sharedLoad.nodes?.[0]?.data?.url ?? JSON.stringify(sharedLoad.missing ?? []),
  )
  // 「缺失」必须按**解析结果**算，不能按「节点上有没有 absPath」算：原版存档里图片节点
  // 只存 registryId，解析前看字段必然为空，那样判会把健康存档整批判成缺失
  // （实测一个 12 图的存档报了 12 张，实际全都能取到）。
  check(
    '共用模式：只存 registryId 的存档不误报缺失',
    Array.isArray(sharedLoad.missing) && sharedLoad.missing.length === 0,
    JSON.stringify(sharedLoad.missing ?? []),
  )

  // 存一份回共用目录：必须写进原版那个 workflows/，且图片节点不带派生路径
  const sharedSave = await fetch(`${base}/workflow/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '插件写回的工作流', nodes: sharedLoad.nodes ?? [], edges: [] }),
  }).then(res => res.json())
  check('共用模式：保存落到原版 workflows/', sharedSave.ok === true, sharedSave.path ?? '')
  const written = JSON.parse(readFileSync(join(sharedWorkflowDir, '插件写回的工作流.json'), 'utf8'))
  check('共用模式：写入的是 v2 结构', written.version === 2, String(written.version))
  check(
    '共用模式：落盘剥掉派生路径（url / absPath）',
    !('url' in (written.nodes?.[0]?.data ?? {})) && !('absPath' in (written.nodes?.[0]?.data ?? {})),
    JSON.stringify(Object.keys(written.nodes?.[0]?.data ?? {})),
  )

  // 插件新上传的图也要进原版那张注册表（同内容去重，文件名 canv_<sha1>）
  const sharedUpload = await fetch(`${base}/upload?name=插件上传.png`, { method: 'POST', body: PNG }).then(res =>
    res.json(),
  )
  const sharedRegistry = JSON.parse(readFileSync(join(sharedAssetDir, 'registry.json'), 'utf8'))
  check(
    '共用模式：上传注册进原版 registry.json',
    Boolean(sharedRegistry.images?.[sharedUpload.image?.id]),
    sharedUpload.image?.id ?? '',
  )
  check(
    '共用模式：同内容按 sha1 去重（与原版同 id）',
    sharedUpload.image?.id === SHARED_ID,
    `${sharedUpload.image?.id} vs ${SHARED_ID}`,
  )

  // ---------------- 生成历史：读的是**账本**，不是注册表 ----------------
  //
  // 这一段锁住 core/history.py 的三条语义，它们都是「看起来能简化、简化就错」的地方：
  //   1. 坏行必须跳过（账本 append-only，断电会留半行，一条坏行不能毁掉整个历史）
  //   2. 同参数的**失败**只留最新一条（否则同一张卡失败几次就把历史刷满）
  //   3. 有 outputAssetIds 的行按注册表解析（原文件挪走也还看得见图）；
  //      没有它的旧行回退 output 路径
  const historyDir = join(SHARED_ROOT, 'logs')
  mkdirSync(historyDir, { recursive: true })
  const ledgerRows = [
    // ① 有资产副本：按注册表解析 → 有 url，且带 assetId（导入画布要用）
    {
      time: '2026-11-01 12:00:00',
      mode: 'img2img',
      refs: 1,
      prompt: '账本行 A：有资产副本',
      size: '1024x1024',
      quality: 'high',
      status: 'ok',
      cost: 0.2,
      seconds: 60,
      output: '不存在的导出目录/a.png',
      outputAssetIds: [SHARED_ID],
      inputAssetIds: [SHARED_ID],
    },
    // ② 只有 output 路径（相对 imagora 根），文件真在 output/ 下 → 走 /file?path=
    {
      time: '2026-11-01 11:00:00',
      mode: 'txt2img',
      refs: 0,
      prompt: '账本行 B：只有路径',
      size: '1536x1024',
      quality: 'medium',
      status: 'ok',
      cost: 0,
      seconds: 30,
      output: 'output/plugin-shot.png',
    },
    // ③④ 同参数的两次失败：聚合后只留最新那条
    {
      time: '2026-11-01 10:00:00',
      mode: 'txt2img',
      refs: 0,
      prompt: '账本行 C：同一张卡失败两次',
      size: '1024x1024',
      quality: 'low',
      status: 'error',
      cost: 0,
      seconds: 2,
      output: '',
    },
    {
      time: '2026-11-01 10:05:00',
      mode: 'txt2img',
      refs: 0,
      prompt: '账本行 C：同一张卡失败两次',
      size: '1024x1024',
      quality: 'low',
      status: 'error',
      cost: 0,
      seconds: 3,
      output: '',
    },
  ]
  writeFileSync(
    join(historyDir, 'generation.jsonl'),
    `${ledgerRows.map(row => JSON.stringify(row)).join('\n')}\n{"坏行": 这不是合法 JSON\n`,
  )
  // ② 引用的文件真落一份在 output/ 下（/file?path= 才放行）
  writeFileSync(join(SHARED_ROOT, 'output', 'plugin-shot.png'), PNG)

  const historyPage = await fetch(`${base}/history?limit=60&offset=0`).then(res => res.json())
  check('共用模式：/history 读的是账本', historyPage.source === 'ledger', historyPage.source)
  check(
    '共用模式：账本坏行被跳过（3 条有效记录）',
    Array.isArray(historyPage.items) && historyPage.items.length === 3 && historyPage.total === 3,
    `${historyPage.items?.length} 条 / total ${historyPage.total}`,
  )
  check(
    '共用模式：同参数失败只留最新一条',
    historyPage.items?.filter(row => row.prompt.startsWith('账本行 C')).length === 1,
    String(historyPage.items?.filter(row => row.prompt.startsWith('账本行 C')).length),
  )
  const assetRow = historyPage.items?.find(row => row.prompt.startsWith('账本行 A'))
  check(
    '共用模式：有 outputAssetIds 的行解析出 assetId 与 url',
    Boolean(assetRow?.assetId === SHARED_ID && assetRow?.url),
    `${assetRow?.assetId} ${assetRow?.url}`,
  )
  check(
    '共用模式：参考图按注册表解析成 inputRefs',
    (assetRow?.inputRefs?.length ?? 0) === 1,
    String(assetRow?.inputRefs?.length),
  )
  const pathRow = historyPage.items?.find(row => row.prompt.startsWith('账本行 B'))
  check(
    '共用模式：只有 output 路径的旧行也能出图（/file?path=）',
    Boolean(pathRow?.path && pathRow?.url?.includes('path=')),
    pathRow?.url ?? '(无 url)',
  )

  // 恢复快照落盘：与工作流同一条规则，图片节点剥掉派生路径 url / absPath / missing。
  // 原版 recovery 加载只在 registry 命中时覆盖字段，陈旧 url/missing 写进文件后资产一被删/移
  // 就会出现旧图或错徽标；desk 读取时由 hydrate() 按注册表现算补回。
  const sharedRecSave = await fetch(`${base}/recovery/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nodes: sharedLoad.nodes ?? [], edges: [] }),
  }).then(res => res.json())
  check(
    'P3a：共用模式恢复快照落盘剥掉派生字段（无 url / absPath / missing，仍存 registryId）',
    sharedRecSave.ok === true &&
      sharedLoad.nodes?.[0]?.data?.url &&
      sharedLoad.nodes?.[0]?.data?.absPath &&
      (() => {
        const raw = JSON.parse(
          readFileSync(join(SHARED_ROOT, 'output', 'workflows', '.recovery', `${sharedRecSave.name}.json`), 'utf8'),
        )
        const data = raw.nodes?.[0]?.data ?? {}
        return (
          raw.nodes?.[0]?.type === 'image' &&
          data.registryId === SHARED_ID &&
          !('url' in data) &&
          !('absPath' in data) &&
          !('missing' in data)
        )
      })(),
    (() => {
      try {
        const raw = JSON.parse(
          readFileSync(join(SHARED_ROOT, 'output', 'workflows', '.recovery', `${sharedRecSave.name}.json`), 'utf8'),
        )
        return JSON.stringify(Object.keys(raw.nodes?.[0]?.data ?? {}))
      } catch {
        return '(no file)'
      }
    })(),
  )
  const sharedRecLatest = await fetch(`${base}/recovery/latest`).then(res => res.json())
  const sharedRecImg = sharedRecLatest.nodes?.find(node => node?.type === 'image')
  check(
    'P3a：desk /recovery/latest 加载时重新 hydrate（url/absPath 补回、missing=false）',
    sharedRecLatest.ok === true &&
      sharedRecImg?.data?.registryId === SHARED_ID &&
      typeof sharedRecImg?.data?.url === 'string' &&
      sharedRecImg.data.url.includes(SHARED_ID) &&
      Boolean(sharedRecImg?.data?.absPath && existsSync(sharedRecImg.data.absPath)) &&
      sharedRecImg?.data?.missing === false,
    JSON.stringify({ url: sharedRecImg?.data?.url, missing: sharedRecImg?.data?.missing }),
  )

  const historyStats = await fetch(`${base}/history/stats`).then(res => res.json())
  check(
    '共用模式：/history/stats 按原始行聚合（成功行算费用）',
    historyStats.total === 4 && historyStats.cost >= 0.2,
    `total ${historyStats.total} cost ${historyStats.cost}`,
  )

  // 路径式取图的边界：output/ 之外一律拒绝（账本里可能有别的机器路径）
  const outsideFile = await fetch(`${base}/file?path=${encodeURIComponent(join(FIXTURE_ROOT, 'config.json'))}`)
  check('GET /file?path= 越界路径被拒', outsideFile.status === 403, String(outsideFile.status))

  // 切回去：插件独用，不该再看见原版那份
  const sharedOff = await fetch(`${base}/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ imagoraRoot: '' }),
  }).then(res => res.json())
  check('POST /settings 清空 imagora 根', sharedOff.imagoraRoot === '', sharedOff.imagoraRoot)
  const ownList = await fetch(`${base}/workflow/list`).then(res => res.json())
  check(
    '切回插件独用：不再列出原版工作流',
    !ownList.workflows.some(row => row.name === '原版工作流'),
    ownList.workflows.map(row => row.name).join(', ') || '(空)',
  )

  // ---------------- 账本根目录：没显式设指针也要读得到 ----------------
  //
  // 这条锁的是一个**静默失效**的 bug：`imagoraRoot`（用户显式选的共享目录）为空时，
  // 历史/统计/预算判定都拿空串去拼路径，结果一条记录都读不到 ——
  // 生成历史空着（用户以为图没了），日预算的 todayCost 恒为 0（预算形同不存在）。
  // 而同一个 loadImagoraConfig 里 defaultOutputDir 是拿 root 兜底的，两边取法不一致。
  //
  // 夹具：把账本写进自动探测到的那个目录（fixture 的 logs/），**不设 imagoraRoot**。
  const fixtureLedgerDir = join(FIXTURE_ROOT, 'logs')
  mkdirSync(fixtureLedgerDir, { recursive: true })
  writeFileSync(
    join(fixtureLedgerDir, 'generation.jsonl'),
    `${JSON.stringify({
      time: '2026-11-02 09:00:00',
      mode: 'txt2img',
      refs: 0,
      prompt: '没设指针也要读到的账本行',
      size: '1024x1024',
      quality: 'high',
      status: 'ok',
      cost: 0.3,
      seconds: 20,
      output: '',
    })}\n`,
  )
  const noPointerHistory = await fetch(`${base}/history?limit=60&offset=0`).then(res => res.json())
  check(
    '没设 imagoraRoot 时 /history 仍读到自动探测目录的账本',
    noPointerHistory.source === 'ledger' && noPointerHistory.items?.some(row => row.prompt.includes('没设指针')),
    `${noPointerHistory.source} / ${noPointerHistory.items?.length} 条`,
  )
  check(
    '没设 imagoraRoot 时 /history 给出账本真实路径',
    typeof noPointerHistory.ledgerPath === 'string' && noPointerHistory.ledgerPath.includes('generation.jsonl'),
    noPointerHistory.ledgerPath || '(空)',
  )
  const noPointerStats = await fetch(`${base}/history/stats`).then(res => res.json())
  check(
    '没设 imagoraRoot 时 /history/stats 也读得到（todayCost 不再恒为 0）',
    noPointerStats.total >= 1,
    `total ${noPointerStats.total}`,
  )
  rmSync(fixtureLedgerDir, { recursive: true, force: true })

  // ---------------- 账本写入：插件自己出的图也要进同一个账本 ----------------
  //
  // 「双源并存」那个待办：插件出的图过去只在资产注册表里，账本只有原版写的行，
  // 于是生成历史（读账本）看不到插件出的图。现在按 core/logging.py 的格式追加。
  //
  // 这一段直接测模块，不起真实生成任务 —— 冒烟不许发上游请求（会花钱）。
  const ledgerWriteRoot = mkdtempSync(join(tmpdir(), 'imagora-ledger-'))
  const writeConfig = { imagoraRoot: ledgerWriteRoot, root: ledgerWriteRoot }

  const rec = buildRecord({
    prompt: '插件写的账本行',
    size: '1024x1024',
    quality: 'high',
    refs: 2,
    ok: true,
    cost: 0.1234,
    seconds: 12.34,
    output: join(ledgerWriteRoot, 'output', 'a.png'),
    assetId: 'asset-1',
    root: ledgerWriteRoot,
  })
  check('账本记录：mode 由 refs 推导（有参考图 = img2img）', rec.mode === 'img2img', rec.mode)
  check('账本记录：费用两位小数', rec.cost === 0.12, String(rec.cost))
  check('账本记录：耗时一位小数', rec.seconds === 12.3, String(rec.seconds))
  check('账本记录：time 是本地 YYYY-MM-DD HH:mm:ss', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(rec.time), rec.time)
  check('账本记录：output 相对化成正斜杠', rec.output === 'output/a.png', rec.output)
  check('账本记录：带 outputAssetIds', rec.outputAssetIds?.[0] === 'asset-1')
  check(
    '账本记录：字段顺序与 core/logging.py 一致',
    Object.keys(rec).join(',') === 'time,mode,refs,prompt,size,quality,status,cost,seconds,output,outputAssetIds',
    Object.keys(rec).join(','),
  )

  const wrote = await appendGeneration(writeConfig, rec)
  check('账本写入：返回 true', wrote === true, String(wrote))
  const ledgerBack = await readLedger(ledgerWriteRoot)
  check(
    '账本写入：落到 <root>/logs/generation.jsonl 且能被读回',
    ledgerBack.records.length === 1 && ledgerBack.records[0].prompt === '插件写的账本行',
    `${ledgerBack.file} / ${ledgerBack.records.length} 条`,
  )
  check(
    '账本写入：读回后算得进成本看板',
    summarize(ledgerBack.records, 1).cost === 0.12,
    String(summarize(ledgerBack.records, 1).cost),
  )

  // 写入闸门：只自动探测到 root（没有显式指针）且目录里没有 config.json → 不写。
  // 这条防的是「往一个用户没确认过的目录里 append 日志」。
  const implicitRoot = mkdtempSync(join(tmpdir(), 'imagora-implicit-'))
  const implicitWrote = await appendGeneration({ root: implicitRoot }, rec)
  check('账本写入：只有自动探测 root、且不是 imagora 目录时不写', implicitWrote === false, String(implicitWrote))
  check(
    '账本写入：不写时不产生 logs/generation.jsonl',
    !existsSync(join(implicitRoot, 'logs', LEDGER_NAME)),
    join(implicitRoot, 'logs', LEDGER_NAME),
  )
  rmSync(implicitRoot, { recursive: true, force: true })

  // 反过来：目录里真有 config.json（= 确实是 imagora 安装目录）就允许写
  writeFileSync(join(ledgerWriteRoot, 'config.json'), '{"profiles":{}}')
  const afterDetect = await appendGeneration(
    { root: ledgerWriteRoot },
    {
      ...rec,
      prompt: '自动探测目录里也写',
    },
  )
  check('账本写入：自动探测到真 imagora 目录（含 config.json）时允许写', afterDetect === true, String(afterDetect))

  // 并发：同一进程里 3 条同时写，不许出现半行/交错
  await Promise.all([1, 2, 3].map(i => appendGeneration(writeConfig, { ...rec, prompt: `并发 ${i}` })))
  const concurrent = await readLedger(ledgerWriteRoot)
  check(
    '账本写入：并发 3 条全部完好（无半行、无交错）',
    concurrent.records.length === 5 && concurrent.records.every(row => row.prompt.length > 0),
    `${concurrent.records.length} 条`,
  )
  check(
    '账本写入：ledgerRoot 读写同源（显式指针优先）',
    ledgerRoot({ imagoraRoot: 'A', root: 'B' }) === 'A' && ledgerRoot({ root: 'B' }) === 'B',
    `${ledgerRoot({ imagoraRoot: 'A', root: 'B' })} / ${ledgerRoot({ root: 'B' })}`,
  )
  check(
    '账本写入：displayPath 目录外保留绝对路径（换正斜杠）',
    displayPath('C:\\x', 'D:\\y\\z.png') === 'D:/y/z.png',
    displayPath('C:\\x', 'D:\\y\\z.png'),
  )

  // ---------------- 账本记录参考图（inputAssetIds） ----------------
  //
  // 回归（维护者报「拿参考图生成的图，历史里看不到参考图」）：插件写的账本行只有
  // `refs`（一个计数），没有 `inputAssetIds`。历史行的参考图缩略图按这个字段去注册表
  // 解析，缺了它，一条 img2img 记录永远显示「参考图缺失」。原版在提交阶段就
  // register_input_assets 并把 id 写进账本，插件此前一行都没写。
  const recWithRefs = buildRecord({
    prompt: '带参考图',
    size: '1024x1024',
    quality: 'high',
    refs: 2,
    ok: true,
    cost: 0.2,
    seconds: 30,
    output: join(ledgerWriteRoot, 'output', 'b.png'),
    assetId: 'out-1',
    inputAssetIds: ['ref-1', 'ref-1', '', 'ref-2'],
    root: ledgerWriteRoot,
  })
  check(
    '账本记录：参考图 id 写进 inputAssetIds（去重、去空）',
    JSON.stringify(recWithRefs.inputAssetIds) === JSON.stringify(['ref-1', 'ref-2']),
    JSON.stringify(recWithRefs.inputAssetIds),
  )
  check(
    '账本记录：inputAssetIds 在 outputAssetIds 之前（与 core/logging.py 同序）',
    Object.keys(recWithRefs).join(',') ===
      'time,mode,refs,prompt,size,quality,status,cost,seconds,output,inputAssetIds,outputAssetIds',
    Object.keys(recWithRefs).join(','),
  )
  check(
    '账本记录：没有参考图时不写这个字段（旧行形状不变）',
    !('inputAssetIds' in buildRecord({ prompt: 'p', size: '1', quality: 'high', refs: 0, ok: true })),
  )

  // 端到端：提交 → 跑完 → 账本那行带参考图 id。
  // 上游是**本机**假服务（回一张 1×1 PNG 的 b64），不发真实生图请求、不花钱。
  {
    const fakeUpstream = createServer((req, res) => {
      // multipart（带参考图走 edits）与 JSON（文生图）都只回这一份
      req.resume()
      req.on('end', () => {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }))
      })
    })
    await new Promise(resolve => fakeUpstream.listen(0, '127.0.0.1', resolve))
    const upstreamBase = `http://127.0.0.1:${fakeUpstream.address().port}/v1`

    const runRoot = mkdtempSync(join(tmpdir(), 'imagora-run-ledger-'))
    const runStore = new Store(join(runRoot, 'plugin'))
    await runStore.init()
    // 参考图先作为资产落盘（等价于用户把它拖进画布）
    const refEntry = await runStore.saveAsset(PNG, 'ref.png', { origin: 'upload' })
    const refFile = refEntry.absPath

    const { TaskPool } = await import('../src/host/tasks.js')
    const runConfig = {
      apiKey: 'sk-smoke',
      baseUrl: upstreamBase,
      model: 'fixture-model',
      apiPaths: { generations: '/images/generations', edits: '/images/edits' },
      sizes: [{ value: '1024x1024', label: '1K', cost: 0.05 }],
      imagoraRoot: runRoot,
      root: runRoot,
    }
    const runPool = new TaskPool({ getConfig: () => runConfig, store: runStore, concurrency: 1 })
    const submitted = runPool.submit({
      prompt: '端到端：账本要记参考图',
      size: '1024x1024',
      quality: 'high',
      refs: [refFile],
      refAssetIds: [refEntry.id],
      outputDir: '',
      mask: null,
    })
    let snap = null
    for (let i = 0; i < 100; i += 1) {
      snap = runPool.snapshot(submitted.taskId)
      if (snap && ['done', 'failed', 'cancelled'].includes(snap.status)) break
      await new Promise(r => setTimeout(r, 50))
    }
    check('参考图生成：任务跑完（本机假上游）', snap?.status === 'done', `${snap?.status} ${snap?.error ?? ''}`)

    // 账本是 `void appendGeneration(...)`（写盘不阻塞收尾），轮询到它出现为止
    let runBack = { records: [] }
    for (let i = 0; i < 40; i += 1) {
      runBack = await readLedger(runRoot)
      if (runBack.records.length) break
      await new Promise(r => setTimeout(r, 50))
    }
    const runRow = runBack.records[0]
    check(
      '参考图生成：账本行带 inputAssetIds（历史才解析得出参考图）',
      JSON.stringify(runRow?.inputAssetIds) === JSON.stringify([refEntry.id]),
      JSON.stringify(runRow?.inputAssetIds ?? null),
    )
    check(
      '参考图生成：账本行同时带 outputAssetIds 与 img2img',
      Boolean(runRow?.outputAssetIds?.[0]) && runRow?.mode === 'img2img',
      `${runRow?.mode} / ${runRow?.outputAssetIds?.join(',')}`,
    )

    // 空 outputDir = 用默认输出目录（与原版 server.run_generation 同一条语义）。
    //
    // 回归：插件从前把空串当「只留在画布」，于是 setContent——设过默认路径的用户
    // 跑一张留空的卡片，磁盘上什么都不出现，而界面上还写着「留空 = 只留在画布」。
    // 这里用 runConfig.defaultOutputDir 指到一个**还不存在**的目录，顺带锁住
    // 「写前要先建目录」（原版有 os.makedirs，插件漏了会 ENOENT）。
    const defaultOut = join(runRoot, 'default-out', 'nested')
    check('空 outputDir 用例：默认目录一开始并不存在', !existsSync(defaultOut), defaultOut)
    const runPool2 = new TaskPool({
      getConfig: () => ({ ...runConfig, defaultOutputDir: defaultOut }),
      store: runStore,
      concurrency: 1,
    })
    const submitted2 = runPool2.submit({
      prompt: '端到端：空路径要落到默认目录',
      size: '1024x1024',
      quality: 'high',
      refs: [],
      refAssetIds: [],
      outputDir: '',
      mask: null,
    })
    let snap2 = null
    for (let i = 0; i < 100; i += 1) {
      snap2 = runPool2.snapshot(submitted2.taskId)
      if (snap2 && ['done', 'failed', 'cancelled'].includes(snap2.status)) break
      await new Promise(r => setTimeout(r, 50))
    }
    check('空 outputDir：任务跑完', snap2?.status === 'done', `${snap2?.status} ${snap2?.error ?? ''}`)
    const wroteDefault = snap2?.messages?.some(line => line.includes(defaultOut)) ?? false
    check('空 outputDir：结果真的写进了默认目录', wroteDefault, (snap2?.messages ?? []).join(' | ').slice(0, 200))
    check('空 outputDir：目录是写的时候建的', existsSync(defaultOut), defaultOut)

    // 反过来：卡上写了路径就用卡的，不被默认值盖掉（默认只是兜底）
    const customOut2 = join(runRoot, 'card-out')
    const submitted3 = runPool2.submit({
      prompt: '端到端：卡上路径优先',
      size: '1024x1024',
      quality: 'high',
      refs: [],
      refAssetIds: [],
      outputDir: customOut2,
      mask: null,
    })
    let snap3 = null
    for (let i = 0; i < 100; i += 1) {
      snap3 = runPool2.snapshot(submitted3.taskId)
      if (snap3 && ['done', 'failed', 'cancelled'].includes(snap3.status)) break
      await new Promise(r => setTimeout(r, 50))
    }
    check(
      '卡上路径优先于默认目录',
      snap3?.status === 'done' && (snap3?.messages ?? []).some(line => line.includes(customOut2)),
      (snap3?.messages ?? []).join(' | ').slice(0, 200),
    )
    fakeUpstream.close()
    rmSync(runRoot, { recursive: true, force: true })
  }

  rmSync(ledgerWriteRoot, { recursive: true, force: true })

  // ---------------- 恢复快照：与原版命名共存 ----------------
  // 回归（2026-11-16 实测踩中）：共用模式下插件与原版 Imagora 写同一个 `.recovery/`，
  // 两族文件名不同（`2026-…Z.json` 与 `recovery_<ns>_<seq>.json`）。旧实现按文件名字典序
  // 排序 —— `'2' < 'r'`，插件刚写的快照排在首位、被「留最近 N 份」删掉；而 `latest`
  // 取字典序最大者，永远返回原版那几份旧的。症状：保存返回 200 但目录里不新增文件，
  // 切 tab 回来恢复成很久以前的画布。
  {
    const recoveryRoot = mkdtempSync(join(tmpdir(), 'imagora-recovery-'))
    const recoveryDir = join(recoveryRoot, 'output', 'workflows', '.recovery')
    mkdirSync(recoveryDir, { recursive: true })

    // 原版命名 5 份，mtime 压到 2026-11-09（旧的）
    const oldSeconds = 1_762_688_795
    const oldNames = []
    for (let i = 1; i <= 5; i += 1) {
      const file = join(recoveryDir, `recovery_179421759573960790${i}_0001.json`)
      oldNames.push(`recovery_179421759573960790${i}_0001.json`)
      writeFileSync(
        file,
        JSON.stringify({
          version: 2,
          name: `recovery_old_${i}`,
          savedAt: '2026-11-09 17:46:35',
          nodes: [{ id: `old-${i}`, type: 'prompt', position: { x: 0, y: 0 }, data: {} }],
          edges: [],
        }),
        'utf8',
      )
      utimesSync(file, oldSeconds, oldSeconds)
    }

    const store = new Store(recoveryRoot)
    store.setSharedRoot(recoveryRoot)
    const saved = await store.saveRecovery({
      nodes: [{ id: 'fresh', type: 'prompt', position: { x: 1, y: 2 }, data: { prompt: '新内容' } }],
      edges: [],
    })

    const afterSave = readdirSync(recoveryDir).filter(name => name.endsWith('.json'))
    check(
      '快照：插件刚写的那份没被轮转删掉',
      afterSave.length === 6 && afterSave.includes(`${saved.name}.json`),
      `${afterSave.length} 个：${afterSave.join(',')}`,
    )
    check(
      '快照：原版那 5 份一个没动',
      oldNames.every(name => afterSave.includes(name)) && afterSave.length === 6,
      String(afterSave.filter(name => oldNames.includes(name)).length),
    )

    const latest = await store.latestRecovery()
    check(
      '快照：latest 返回刚写的那份而不是原版旧文件',
      latest?.nodes?.[0]?.id === 'fresh',
      JSON.stringify(latest?.nodes?.[0]?.id),
    )

    // 最新一份损坏 → 跳过它继续往下找（旧实现直接抛，画布表现为打不开）
    // 共用模式改成原版命名后，用 saveRecovery 返回的 name 定位刚写的那份（它是 mtime 最新的）
    const mine = `${saved.name}.json`
    writeFileSync(join(recoveryDir, mine), '{ 半个 JSON', 'utf8')
    const afterBroken = await store.latestRecovery()
    check(
      '快照：最新一份损坏时跳过，继续找可用的',
      afterBroken?.ok === true && Boolean(afterBroken.nodes?.length),
      JSON.stringify(afterBroken?.nodes?.[0]?.id),
    )

    // 版本不认识也跳过（原版只认 v1/v2）
    writeFileSync(
      join(recoveryDir, '2026-11-16T09-99-99-999Z.json'),
      JSON.stringify({ version: 99, nodes: [], edges: [] }),
      'utf8',
    )
    const afterBadVersion = await store.latestRecovery()
    check('快照：版本不认识时跳过', afterBadVersion?.version !== 99, String(afterBadVersion?.version))

    rmSync(recoveryRoot, { recursive: true, force: true })
  }

  // ---------------- 提示词卡片按下去，实际发出的是哪个请求体 ----------------
  //
  // 维护者问的问题：「我在卡片上按的，跟你用代码请求的，是不是同一个请求体？」
  //
  // 卡片按下去走 `POST /imagora/generate`（前端只发 prompt / size / quality /
  // refIds / outputDir / spent / mask，见 src/client/canvas/use-canvas-tasks.ts），
  // **请求体是在 host 侧组装的**。所以只要这个路由发给上游的 body，与拿同一份
  // 配置直接调 buildPayload 的结果一致，两条路就是同一条 —— 不用人去读代码比对。
  //
  // 这里用一个记账假上游把 body 抓下来，逐字比对（键序无关，值必须一模一样）。
  {
    const seen = []
    const recorder = createServer((req, res) => {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        seen.push({
          path: String(req.url),
          type: String(req.headers['content-type'] || ''),
          body: Buffer.concat(chunks).toString('utf8'),
        })
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }))
      })
    })
    await new Promise(resolve => recorder.listen(0, '127.0.0.1', resolve))
    // 不加 /v1：默认 api_paths 本身以 /v1 开头，地址再带一段就会叠成 /v1/v1
    // （AGENTS.md「活跃坑」里那条必然 404 的陷阱）
    const recorderBase = `http://127.0.0.1:${recorder.address().port}`

    const uiRoot = mkdtempSync(join(tmpdir(), 'imagora-ui-body-'))
    writeFileSync(
      join(uiRoot, 'config.json'),
      JSON.stringify({
        default_profile: 'ui',
        profiles: {
          ui: {
            label: '卡片请求体夹具',
            base_url: recorderBase,
            default_model: 'ui-model',
            quality_options: ['low', 'medium', 'high'],
            size_options: [{ value: '1024x1024', label: '1K', cost: 0 }],
            // 渠道不认 quality：请求体不该带、界面也不该显示 —— 两件事必须同步
            transport: { request: { response_format: 'b64_json' }, drop: ['quality'] },
            models: [{ id: 'ui-model' }],
          },
        },
      }),
    )
    writeFileSync(join(uiRoot, '.env'), 'API_KEY_UI=sk-ui\nACTIVE_PROFILE=ui\n')

    // 等价于用户在设置里把 imagora 目录指过去（之后卡片与脚本读同一份配置）
    await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imagoraRoot: uiRoot }),
    })

    // 前端按下去时发的就是这几个字段
    const uiTask = await fetch(`${base}/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: '卡片按下去的提示词',
        size: '1024x1024',
        quality: 'high',
        refIds: [],
        outputDir: '',
        spent: 0,
        mask: '',
      }),
    }).then(res => res.json())
    for (let i = 0; i < 100 && seen.length === 0; i += 1) {
      await new Promise(r => setTimeout(r, 50))
    }
    check('卡片请求体：卡片那条路真的打到了上游', seen.length === 1, `${uiTask.status} / ${seen.length}`)
    check('卡片请求体：走的是 generations 路径', seen[0]?.path === '/v1/images/generations', String(seen[0]?.path))

    // 「代码直连」那边：同一份配置，同一次 buildPayload
    const uiCfg = loadImagoraConfig({ imagoraRoot: uiRoot })
    const expected = buildPayload(
      {
        model: uiCfg.model,
        prompt: '卡片按下去的提示词',
        size: '1024x1024',
        quality: 'high',
        n: 1,
        output_format: 'png',
        watermark: false,
      },
      uiCfg.transport,
      uiCfg.modelParams,
    ).payload

    const got = JSON.parse(seen[0]?.body || '{}')
    check(
      '卡片请求体：与代码直连算出来的逐字段一致',
      same(got, expected),
      `卡片 ${JSON.stringify(got)} / 代码 ${JSON.stringify(expected)}`,
    )
    check('卡片请求体：渠道摘掉的 quality 真的没发出去', !('quality' in got), Object.keys(got).join(','))
    check('卡片请求体：渠道字段进了请求体', got.response_format === 'b64_json', String(got.response_format))
    check('卡片请求体：界面开关与请求体一致（摘掉即隐藏）', uiCfg.qualityEffective === false)

    // 复原指针，别把这份夹具留给后面的用例
    await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imagoraRoot: '' }),
    })
    recorder.close()
    rmSync(uiRoot, { recursive: true, force: true })
  }

  rmSync(SHARED_ROOT, { recursive: true, force: true })

  // ---------------- 注册表并发写入：读-改-写整体串行 + 临时文件唯一 ----------------
  //
  // 回归（H1，进程内部分）：register / removeAsset / saveAsset 曾经在写队列外先
  // readRegistry、再排队 writeRegistry —— 并发完成的任务各自读到同一份旧表，后写的
  // 覆盖先写的，条目静默丢失。另外共用模式下临时文件名固定为 registry.json.tmp，
  // 与原版 Python 的 save_registry 撞名：可能把对方半写的临时文件 rename 成注册表。
  // 这里在临时目录里真并发跑一遍，锁住「一条不丢」与「不碰别人的固定 tmp」。
  {
    const raceRoot = mkdtempSync(join(tmpdir(), 'imagora-registry-race-'))
    const raceStore = new Store(join(raceRoot, 'plugin'))
    raceStore.setSharedRoot(raceRoot)
    await raceStore.init()

    // 模拟原版进程此刻正写到一半的固定临时文件：desk 不得覆盖/rename 它，也不得留下自己的 tmp
    const foreignTmp = join(raceStore.assetsDir, 'registry.json.tmp')
    const foreignBody = '{"images": {"half": "written by python"'
    writeFileSync(foreignTmp, foreignBody, 'utf8')

    // 每张内容不同（只改尾字节，只为让 sha1 不同；这些字节不会被解码）
    const makePng = tag => {
      const bytes = Buffer.from(PNG)
      bytes[bytes.length - 1] = tag
      return bytes
    }

    const N = 12
    const saved = await Promise.all(
      Array.from({ length: N }, (_, i) => raceStore.saveAsset(makePng(i + 1), `race-${i}.png`, { origin: 'upload' })),
    )
    const afterSave = JSON.parse(readFileSync(raceStore.registryPath, 'utf8'))
    const savedIds = saved.map(entry => entry.id)
    check(
      '注册表并发：并发 saveAsset 全部登记（不丢条目）',
      new Set(savedIds).size === N &&
        Object.keys(afterSave.images ?? {}).length === N &&
        savedIds.every(id => id in afterSave.images),
      `${Object.keys(afterSave.images ?? {}).length}/${N} 条`,
    )

    // register 本身（调用方直接登记文件）同样整段串行：N 个不同文件并发登记
    const regDir = join(raceStore.outputDir, 'race-regs')
    mkdirSync(regDir, { recursive: true })
    const regPaths = Array.from({ length: N }, (_, i) => {
      const file = join(regDir, `reg-${i}.png`)
      writeFileSync(file, makePng(100 + i))
      return file
    })
    await Promise.all(regPaths.map(file => raceStore.register(file, { origin: 'upload' })))
    const afterRegister = JSON.parse(readFileSync(raceStore.registryPath, 'utf8'))
    check(
      '注册表并发：并发 register 全部保留',
      Object.keys(afterRegister.images ?? {}).length === 2 * N,
      `${Object.keys(afterRegister.images ?? {}).length}/${2 * N} 条`,
    )

    // 并发删除也走同一条队列：不能互相把「刚删掉的」又写回来
    const removal = await Promise.all(savedIds.map(id => raceStore.removeAsset(id)))
    const afterRemove = JSON.parse(readFileSync(raceStore.registryPath, 'utf8'))
    check(
      '注册表并发：并发 removeAsset 全部生效（不复活已删条目）',
      removal.every(Boolean) &&
        Object.keys(afterRemove.images ?? {}).length === N &&
        savedIds.every(id => !(id in afterRemove.images)),
      `${Object.keys(afterRemove.images ?? {}).length} 剩余`,
    )

    const leftovers = readdirSync(raceStore.assetsDir).filter(name => name.endsWith('.tmp'))
    check(
      '注册表写入：唯一临时名，不碰原版固定 registry.json.tmp、不留自己的 tmp',
      leftovers.length === 1 &&
        leftovers[0] === 'registry.json.tmp' &&
        readFileSync(foreignTmp, 'utf8') === foreignBody,
      leftovers.join(',') || '(none)',
    )
    check(
      '注册表写入：共用模式仍是原版认得的 v2 包装',
      afterRemove.schemaVersion === 2,
      String(afterRemove.schemaVersion),
    )

    rmSync(raceRoot, { recursive: true, force: true })
  }

  // ---------------- 注册表落盘 rename：Windows 并发紧读 → EPERM/EACCES/EBUSY 有界重试 ----------------
  //
  // 回归（P2）：writeRegistryFile 直接 `await rename(tmp, registry)`。Windows 上
  // /assets、workflow assetIndex 在队列外直接 readFile(registry.json)，紧读时覆盖式
  // rename 会偶发 EPERM（复验实测 80 次写 7–10 次）；tasks.js 的 saveAsset 若因此失败
  // 会把已生成的图标 failed、/upload 会 500。这里注入假 rename 确定性地锁住重试策略，
  // 再加一条真实并发读写的集成用例确认写入不丢条目、读者不会读到半截 JSON。
  {
    const transient = code => Object.assign(new Error(`${code}: simulated`), { code })

    const epermCalls = []
    const epermSleeps = []
    let epermLeft = 2
    await renameWithRetry('tmp', 'dst', {
      rename: async () => {
        epermCalls.push(1)
        if (epermLeft-- > 0) throw transient('EPERM')
      },
      sleep: async ms => epermSleeps.push(ms),
    })
    check(
      '注册表 rename 重试：EPERM 两次后第三次成功即止（退避 10,20ms）',
      epermCalls.length === 3 && JSON.stringify(epermSleeps) === JSON.stringify([10, 20]),
      `${epermCalls.length} 次尝试 / 退避 ${epermSleeps.join(',')}ms`,
    )

    const codeResults = []
    for (const code of ['EACCES', 'EBUSY']) {
      let calls = 0
      let left = 1
      const sleeps = []
      await renameWithRetry('tmp', 'dst', {
        rename: async () => {
          calls += 1
          if (left-- > 0) throw transient(code)
        },
        sleep: async ms => sleeps.push(ms),
      })
      codeResults.push(`${code}:${calls === 2 && sleeps.length === 1 ? 'ok' : `${calls}/${sleeps.length}`}`)
    }
    check(
      '注册表 rename 重试：EACCES / EBUSY 同样各重试一次后成功',
      codeResults.every(row => row.endsWith(':ok')),
      codeResults.join(', '),
    )

    const original = transient('EPERM')
    const failSleeps = []
    let failCalls = 0
    let caught = null
    try {
      await renameWithRetry('tmp', 'dst', {
        rename: async () => {
          failCalls += 1
          throw original
        },
        sleep: async ms => failSleeps.push(ms),
      })
    } catch (error) {
      caught = error
    }
    check(
      '注册表 rename 重试：最终失败抛原错、尝试有界（6 次 / 退避 10,20,30,50,50ms）',
      caught === original && failCalls === 6 && JSON.stringify(failSleeps) === JSON.stringify([10, 20, 30, 50, 50]),
      `calls=${failCalls} sleeps=${failSleeps.join(',')}`,
    )

    const noRetryCalls = []
    let noRetrySleeps = 0
    let noRetryError = null
    try {
      await renameWithRetry('tmp', 'dst', {
        rename: async () => {
          noRetryCalls.push(1)
          throw transient('ENOENT')
        },
        sleep: async () => {
          noRetrySleeps += 1
        },
      })
    } catch (error) {
      noRetryError = error
    }
    check(
      '注册表 rename 重试：非瞬时错误（ENOENT）不重试、直接抛',
      noRetryCalls.length === 1 && noRetrySleeps === 0 && noRetryError?.code === 'ENOENT',
      `calls=${noRetryCalls.length} sleeps=${noRetrySleeps}`,
    )

    // 真实并发读写压力：写侧 24 次连续 saveAsset，读侧不停地 readFile + JSON.parse
    // （模拟 /assets 与 assetIndex 的队列外直读）。读者允许碰上瞬时读错误，
    // 但只要解析到一次半截 JSON 就算失败（rename 必须是原子的）。
    const stressRoot = mkdtempSync(join(tmpdir(), 'imagora-registry-stress-'))
    const stressStore = new Store(join(stressRoot, 'plugin'))
    stressStore.setSharedRoot(stressRoot)
    await stressStore.init()
    await stressStore.writeRegistry([])
    const pngWithTag = tag => {
      const bytes = Buffer.from(PNG)
      bytes[bytes.length - 1] = tag
      return bytes
    }
    let reading = true
    let parses = 0
    let badJson = 0
    const reader = (async () => {
      while (reading) {
        try {
          JSON.parse(await readFile(stressStore.registryPath, 'utf8'))
          parses += 1
        } catch (error) {
          if (error instanceof SyntaxError) badJson += 1
        }
      }
    })()
    const stressSaved = await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        stressStore.saveAsset(pngWithTag(200 + i), `stress-${i}.png`, { origin: 'upload' }),
      ),
    )
    reading = false
    await reader
    const stressRegistry = JSON.parse(readFileSync(stressStore.registryPath, 'utf8'))
    check(
      '注册表读写压力：24 个并发写全部成功、读者只看到完整 JSON',
      new Set(stressSaved.map(entry => entry.id)).size === 24 &&
        Object.keys(stressRegistry.images ?? {}).length === 24 &&
        badJson === 0 &&
        parses > 0,
      `写入 24 条 / 读到 ${parses} 次 / 半截 JSON ${badJson} 次`,
    )
    rmSync(stressRoot, { recursive: true, force: true })
  }

  // ---------------- 任务池：终态 TTL + 上限 ----------------
  // 回归：插件早期只有数量上限（200）、没有 TTL，跑完的任务连同它的蒙版 Buffer
  // （原图尺寸的 PNG，MB 级）一直挂在内存里，直到被下一次提交挤掉。上游是
  // 「超 TTL 即清 + 超 500 条再清最旧终态」，这里逐条对齐。
  {
    const { TaskPool } = await import('../src/host/tasks.js')
    const mk = (id, status, ageMs, mask = null) => ({
      id,
      status,
      createdAt: Date.now() - ageMs,
      finishedAt: Date.now() - ageMs,
      mask,
    })

    // 1) 终态过期即清，且 mask 被显式断开
    const expiryPool = new TaskPool({ getConfig: () => ({}), store: {}, terminalTtlMs: 1000 })
    const stale = mk('t_stale', 'done', 5000, Buffer.from('mask-bytes'))
    expiryPool.tasks.set(stale.id, stale)
    check('任务池：终态超 TTL 被清掉', expiryPool.trim() === 1, String(expiryPool.tasks.size))
    check('任务池：清任务时释放蒙版 Buffer', stale.mask === null, String(stale.mask?.length ?? 0))

    // 2) 运行中 / 排队中的任务永远不会被 TTL 清掉
    const livePool = new TaskPool({ getConfig: () => ({}), store: {}, terminalTtlMs: 1 })
    livePool.tasks.set('t_run', { ...mk('t_run', 'running', 99_999), finishedAt: null })
    livePool.tasks.set('t_queued', { ...mk('t_queued', 'queued', 99_999), finishedAt: null })
    check('任务池：运行中/排队中不受 TTL 影响', livePool.trim() === 0, String(livePool.tasks.size))

    // 3) 未过期时按数量清最旧的终态（上限与上游一致，默认 500）
    const capped = new TaskPool({ getConfig: () => ({}), store: {}, maxTasks: 2 })
    // age 越大越旧：让 c_0 最旧、c_3 最新，则超出上限时应删掉 c_0 / c_1
    for (let i = 0; i < 4; i += 1) capped.tasks.set(`c_${i}`, mk(`c_${i}`, 'done', 400 - i * 100))
    capped.trim()
    check(
      '任务池：超上限清最旧的终态（保留最新的）',
      [...capped.tasks.keys()].join(',') === 'c_2,c_3',
      [...capped.tasks.keys()].join(','),
    )

    // 4) 轮询入口惰性清理：过期的任务查不到（前端据此收尾，与 404 同义）
    const pollPool = new TaskPool({ getConfig: () => ({}), store: {}, terminalTtlMs: 10 })
    const gone = mk('t_gone', 'done', 5000, Buffer.from('mask-bytes'))
    pollPool.tasks.set(gone.id, gone)
    check('任务池：轮询到过期任务返回 null', pollPool.snapshot('t_gone') === null)
    check('任务池：惰性清理也释放蒙版', gone.mask === null, String(gone.mask?.length ?? 0))
  }

  // ---------------- L2：API_PATH_<PROFILE> 本机覆盖对齐原版 ----------------
  // 原版 core/config.py 的 _ENV_OVERRIDE_KEYS: api_paths ← API_PATH_<PROFILE>，
  // 单一值同时覆盖 generations 与 edits；空白视为未设置；只对当前 profile 生效。
  {
    const ovRoot = mkdtempSync(join(tmpdir(), 'imagora-apipath-'))
    writeFileSync(
      join(ovRoot, 'config.json'),
      JSON.stringify({
        default_profile: 'ov',
        profiles: {
          ov: {
            label: '覆盖夹具',
            base_url: 'http://127.0.0.1:9/v1',
            api_paths: { generations: '/profile/gen', edits: '/profile/edit' },
            default_model: 'ov-model',
          },
          other: {
            label: '无覆盖夹具',
            base_url: 'http://127.0.0.1:9/v1',
            api_paths: { generations: '/other/gen', edits: '/other/edit' },
            default_model: 'ov-model',
          },
        },
      }),
    )
    writeFileSync(
      join(ovRoot, '.env'),
      ['ACTIVE_PROFILE=ov', 'API_KEY_OV=sk-ov', 'API_PATH_OV=/v1/unified', ''].join('\n'),
    )
    const overridden = loadImagoraConfig({ imagoraRoot: ovRoot })
    check(
      '配置：API_PATH_<PROFILE> 单一覆盖同时作用于 generations 与 edits',
      overridden.apiPaths.generations === '/v1/unified' && overridden.apiPaths.edits === '/v1/unified',
      JSON.stringify(overridden.apiPaths),
    )
    const otherProfile = loadImagoraConfig({ imagoraRoot: ovRoot, profile: 'other' })
    check(
      '配置：API_PATH_<PROFILE> 只影响当前 profile，别的 profile 仍用 profile.api_paths',
      otherProfile.apiPaths.generations === '/other/gen' && otherProfile.apiPaths.edits === '/other/edit',
      JSON.stringify(otherProfile.apiPaths),
    )

    const blankRoot = mkdtempSync(join(tmpdir(), 'imagora-apipath-blank-'))
    writeFileSync(
      join(blankRoot, 'config.json'),
      JSON.stringify({
        default_profile: 'ov',
        profiles: {
          ov: {
            label: '空白覆盖夹具',
            base_url: 'http://127.0.0.1:9/v1',
            api_paths: { generations: '/profile/gen', edits: '/profile/edit' },
            default_model: 'ov-model',
          },
        },
      }),
    )
    writeFileSync(join(blankRoot, '.env'), 'ACTIVE_PROFILE=ov\nAPI_KEY_OV=sk-ov\nAPI_PATH_OV=   \n')
    const blank = loadImagoraConfig({ imagoraRoot: blankRoot })
    check(
      '配置：空白的 API_PATH_<PROFILE> 视为未设置，回落到 profile.api_paths',
      blank.apiPaths.generations === '/profile/gen' && blank.apiPaths.edits === '/profile/edit',
      JSON.stringify(blank.apiPaths),
    )
    rmSync(ovRoot, { recursive: true, force: true })
    rmSync(blankRoot, { recursive: true, force: true })
  }

  // ---------------- M1：预算文件共用模式固定到 <imagoraRoot>/output/.budget.json ----------------
  {
    const budgetRoot = mkdtempSync(join(tmpdir(), 'imagora-budget-shared-'))
    mkdirSync(join(budgetRoot, 'output'), { recursive: true })
    writeFileSync(
      join(budgetRoot, 'config.json'),
      JSON.stringify({
        default_profile: 'b',
        profiles: {
          b: {
            label: '预算夹具',
            base_url: 'http://127.0.0.1:9/v1',
            default_model: 'b-model',
            size_options: [{ value: '1024x1024', label: '1K', cost: 0.1 }],
            models: [{ id: 'b-model' }],
          },
        },
      }),
    )
    writeFileSync(join(budgetRoot, '.env'), 'ACTIVE_PROFILE=b\nAPI_KEY_B=sk-b\n')
    const customBudgetOut = join(budgetRoot, 'my-export')
    mkdirSync(customBudgetOut, { recursive: true })
    await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imagoraRoot: budgetRoot, outputDir: customBudgetOut }),
    })
    await fetch(`${base}/budget`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dailyLimit: 3.5, singleRunLimit: 0.2 }),
    })
    check(
      '预算共用：自定义 outputDir 时仍写到 <imagoraRoot>/output/.budget.json',
      existsSync(join(budgetRoot, 'output', '.budget.json')) && !existsSync(join(customBudgetOut, '.budget.json')),
      `shared=${existsSync(join(budgetRoot, 'output', '.budget.json'))} custom=${existsSync(join(customBudgetOut, '.budget.json'))}`,
    )
    const sharedBudgetGet = await fetch(`${base}/budget`).then(res => res.json())
    check(
      '预算共用：GET /budget 读固定文件并回传实际路径',
      sharedBudgetGet.dailyLimit === 3.5 &&
        sharedBudgetGet.singleRunLimit === 0.2 &&
        sharedBudgetGet.path === join(budgetRoot, 'output', '.budget.json'),
      `${sharedBudgetGet.dailyLimit}/${sharedBudgetGet.singleRunLimit} ${sharedBudgetGet.path}`,
    )
    const sharedStats = await fetch(`${base}/history/stats`).then(res => res.json())
    check(
      '预算共用：/history/stats 的 localBudget 读同一份固定文件',
      sharedStats.localBudget?.dailyLimit === 3.5 && sharedStats.localBudget?.singleRunLimit === 0.2,
      JSON.stringify(sharedStats.localBudget ?? null),
    )
    // 单次上限 0.05、单价 0.1 → /generate 的闸门必须按固定文件拦（409 overBudget）
    await fetch(`${base}/budget`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dailyLimit: 3.5, singleRunLimit: 0.05 }),
    })
    const sharedGate = await fetch(`${base}/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '预算夹具', size: '1024x1024' }),
    })
    const sharedGateBody = await sharedGate.json()
    check(
      '预算共用：/generate 闸门按固定文件拦截（409 overBudget）',
      sharedGate.status === 409 && sharedGateBody.overBudget?.settings?.singleRunLimit === 0.05,
      `${sharedGate.status} ${JSON.stringify(sharedGateBody.overBudget?.settings ?? null)}`,
    )
    await fetch(`${base}/budget`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dailyLimit: 0, singleRunLimit: 0 }),
    })

    // 插件独用模式保持原样：imagoraRoot 清空后，预算跟随当前输出目录
    await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imagoraRoot: '', outputDir: customBudgetOut }),
    })
    await fetch(`${base}/budget`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dailyLimit: 2.25, singleRunLimit: 0 }),
    })
    const soloBudgetGet = await fetch(`${base}/budget`).then(res => res.json())
    check(
      '预算独用：imagoraRoot 为空时仍跟随 settings.outputDir（原行为不变）',
      existsSync(join(customBudgetOut, '.budget.json')) &&
        soloBudgetGet.dailyLimit === 2.25 &&
        soloBudgetGet.path === join(customBudgetOut, '.budget.json'),
      `${soloBudgetGet.dailyLimit} ${soloBudgetGet.path}`,
    )
    await fetch(`${base}/budget`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dailyLimit: 0, singleRunLimit: 0 }),
    })
    await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ outputDir: '' }),
    })
    // 夹具根留下的旧预算也清零，避免影响后面的 /generate 用例
    await fetch(`${base}/budget`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dailyLimit: 0, singleRunLimit: 0 }),
    })
    rmSync(budgetRoot, { recursive: true, force: true })
  }

  // ---------------- L3：蒙版无底图必须 400，不静默走 txt2img ----------------
  {
    const maskRes = await fetch(`${base}/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: '有蒙版但没有参考图',
        mask: `data:image/png;base64,${PNG.toString('base64')}`,
        refIds: [],
      }),
    })
    const maskBody = await maskRes.json()
    check(
      'POST /generate 蒙版无底图返回 400（不静默降级 txt2img）',
      maskRes.status === 400 && /蒙版/.test(maskBody.error || ''),
      `${maskRes.status} ${maskBody.error || ''}`,
    )
  }

  // ---------------- L4：/generate 缺省质量优先 high（与原版一致） ----------------
  {
    const qualitySeen = []
    const qualityRecorder = createServer((req, res) => {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        qualitySeen.push({ path: String(req.url), body: Buffer.concat(chunks).toString('utf8') })
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }))
      })
    })
    await new Promise(resolve => qualityRecorder.listen(0, '127.0.0.1', resolve))
    const qualityOrigin = `http://127.0.0.1:${qualityRecorder.address().port}`
    const qualityRoot = mkdtempSync(join(tmpdir(), 'imagora-quality-default-'))
    const writeQualityFixture = (profile, qualities) => {
      writeFileSync(
        join(qualityRoot, 'config.json'),
        JSON.stringify({
          default_profile: profile,
          profiles: {
            [profile]: {
              label: '质量默认夹具',
              base_url: qualityOrigin,
              default_model: 'q-model',
              quality_options: qualities,
              size_options: [{ value: '1024x1024', label: '1K', cost: 0 }],
              models: [{ id: 'q-model' }],
            },
          },
        }),
      )
      writeFileSync(join(qualityRoot, '.env'), `ACTIVE_PROFILE=${profile}\nAPI_KEY_${profile.toUpperCase()}=sk-q\n`)
    }
    const waitQualityTask = async taskId => {
      for (let i = 0; i < 100; i += 1) {
        const snap = await fetch(`${base}/task?id=${encodeURIComponent(taskId)}`).then(res => res.json())
        if (['done', 'failed', 'cancelled'].includes(snap.status)) return snap
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      return null
    }
    const runQualityCase = async (profile, qualities, prompt) => {
      writeQualityFixture(profile, qualities)
      await fetch(`${base}/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imagoraRoot: qualityRoot }),
      })
      const before = qualitySeen.length
      const submitted = await fetch(`${base}/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt, size: '1024x1024' }),
      }).then(res => res.json())
      await waitQualityTask(submitted.taskId)
      for (let i = 0; i < 60 && qualitySeen.length === before; i += 1)
        await new Promise(resolve => setTimeout(resolve, 30))
      return qualitySeen.length > before ? JSON.parse(qualitySeen[qualitySeen.length - 1].body) : null
    }
    const highBody = await runQualityCase('qh', ['low', 'medium', 'high'], '默认质量：有 high 用 high')
    check(
      '/generate 缺省质量：质量档含 high 时用 high（与原版一致）',
      highBody?.quality === 'high',
      JSON.stringify(highBody ?? null).slice(0, 120),
    )
    const lowBody = await runQualityCase('ql', ['low', 'medium'], '默认质量：无 high 用第一档')
    check(
      '/generate 缺省质量：没有 high 时用第一档（low）',
      lowBody?.quality === 'low',
      JSON.stringify(lowBody ?? null).slice(0, 120),
    )
    await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imagoraRoot: '' }),
    })
    qualityRecorder.close()
    rmSync(qualityRoot, { recursive: true, force: true })
  }

  // ---------------- M3：注册表保真 / kind 归位 / 本地时间 / 原版 v1 裸 dict ----------------
  {
    const fidRoot = mkdtempSync(join(tmpdir(), 'imagora-registry-fidelity-'))
    const fidOut = join(fidRoot, 'output')
    const fidAssets = join(fidOut, '.assets')
    mkdirSync(fidAssets, { recursive: true })
    const richId = 'aaaaaaaaaaaa'
    const legacyUploadId = 'bbbbbbbbbbbb'
    writeFileSync(join(fidAssets, `canv_${richId}.png`), PNG)
    writeFileSync(join(fidAssets, `canv_${legacyUploadId}.png`), PNG)
    writeFileSync(
      join(fidAssets, 'registry.json'),
      JSON.stringify(
        {
          schemaVersion: 2,
          images: {
            [richId]: {
              id: richId,
              relPath: `.assets/canv_${richId}.png`,
              name: 'rich.png',
              size: PNG.length,
              ext: 'png',
              createdAt: '2026-11-01 12:00:00',
              kind: 'result',
              sourceKey: 'sub-12345',
              width: 1,
              height: 1,
              format: 'png',
              customField: { keep: true },
            },
            [legacyUploadId]: {
              id: legacyUploadId,
              relPath: `.assets/canv_${legacyUploadId}.png`,
              name: 'legacy-upload.png',
              size: PNG.length,
              ext: 'png',
              createdAt: '2026-11-01 12:01:00',
              kind: 'upload',
            },
          },
        },
        null,
        2,
      ),
    )
    const fidStore = new Store(join(fidRoot, 'plugin'))
    fidStore.setSharedRoot(fidRoot)
    await fidStore.init()
    const beforeStamp = Date.now()
    const uploadedFile = join(fidOut, 'new-upload.png')
    writeFileSync(uploadedFile, PNG)
    await fidStore.register(uploadedFile, { origin: 'upload' })
    const generatedPng = Buffer.from(PNG)
    generatedPng[generatedPng.length - 1] = 77
    await fidStore.saveAsset(generatedPng, 'gen.png', { origin: 'generate' })
    const afterStamp = Date.now()
    const fidReg = JSON.parse(readFileSync(join(fidAssets, 'registry.json'), 'utf8'))
    const rich = fidReg.images?.[richId]
    check(
      'M3：往返保真——原版条目的 width/height/format/sourceKey 与未知字段写回不丢',
      rich?.sourceKey === 'sub-12345' &&
        rich?.width === 1 &&
        rich?.height === 1 &&
        rich?.format === 'png' &&
        rich?.customField?.keep === true &&
        rich?.createdAt === '2026-11-01 12:00:00' &&
        rich?.kind === 'result',
      JSON.stringify(rich ?? null).slice(0, 160),
    )
    const kinds = Object.values(fidReg.images ?? {})
      .map(row => row.kind)
      .sort()
    check(
      'M3：kind 词表对齐原版——upload→canvas、generate→result，旧值写回归位',
      kinds.join(',') === 'canvas,canvas,result,result',
      kinds.join(','),
    )
    // 新登记条目的 createdAt 是本地时间：按本地时区解析回 Date 应贴近现在（UTC 写法会差时区小时数）
    const newRow = Object.values(fidReg.images ?? {}).find(row => row.name === 'new-upload.png')
    const localMatch = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(newRow?.createdAt ?? '')
    const parsedLocal = localMatch
      ? new Date(
          Number(localMatch[1]),
          Number(localMatch[2]) - 1,
          Number(localMatch[3]),
          Number(localMatch[4]),
          Number(localMatch[5]),
          Number(localMatch[6]),
        ).getTime()
      : NaN
    check(
      'M3：新条目 createdAt 用本地时间（与原版 time.strftime 同口径）',
      Number.isFinite(parsedLocal) && parsedLocal >= beforeStamp - 1500 && parsedLocal <= afterStamp + 1500,
      `${newRow?.createdAt} vs now ${new Date(beforeStamp).toString().slice(0, 24)}`,
    )

    // 插件独用 v1 格式不夹带内部 raw 字段
    const soloStore = new Store(join(fidRoot, 'solo'))
    await soloStore.init()
    await soloStore.saveAsset(PNG, 'solo.png', { origin: 'upload' })
    const soloReg = JSON.parse(readFileSync(soloStore.registryPath, 'utf8'))
    check(
      'M3：插件独用 v1 格式不夹带内部 raw 字段（格式不变）',
      soloReg.version === 1 &&
        soloReg.assets?.length === 1 &&
        !('raw' in soloReg.assets[0]) &&
        soloReg.assets[0].origin === 'upload',
      JSON.stringify(Object.keys(soloReg.assets?.[0] ?? {})),
    )

    // 原版 v1 裸 dict（{ id: entry }，无 schemaVersion/images/assets）：读得出、再写回成原版 v2 且保留
    const v1Root = mkdtempSync(join(tmpdir(), 'imagora-registry-v1-'))
    const v1Out = join(v1Root, 'output')
    mkdirSync(join(v1Out, '.canvas'), { recursive: true })
    mkdirSync(join(v1Out, '.assets'), { recursive: true })
    writeFileSync(join(v1Out, '.canvas', 'canv_v1id.png'), PNG)
    writeFileSync(
      join(v1Out, '.assets', 'registry.json'),
      JSON.stringify({
        v1id: {
          id: 'v1id',
          relPath: '.canvas/canv_v1id.png',
          name: 'v1-old.png',
          size: PNG.length,
          ext: 'png',
          createdAt: '2025-01-02 03:04:05',
        },
      }),
    )
    const v1Store = new Store(join(v1Root, 'plugin'))
    v1Store.setSharedRoot(v1Root)
    await v1Store.init()
    const v1Read = await v1Store.readRegistry()
    check(
      'M3：兼容原版 v1 裸 dict 读取（relPath 相对 output/ 推导绝对路径）',
      v1Read.assets.length === 1 &&
        v1Read.assets[0].id === 'v1id' &&
        v1Read.assets[0].name === 'v1-old.png' &&
        existsSync(v1Read.assets[0].absPath) &&
        v1Read.assets[0].absPath === join(v1Out, '.canvas', 'canv_v1id.png'),
      `${v1Read.assets.length} 条 ${v1Read.assets[0]?.absPath ?? ''}`,
    )
    const v1NewFile = join(v1Out, 'v1-new.png')
    writeFileSync(v1NewFile, PNG)
    await v1Store.register(v1NewFile, { origin: 'upload' })
    const v1After = JSON.parse(readFileSync(join(v1Out, '.assets', 'registry.json'), 'utf8'))
    check(
      'M3：v1 裸 dict 读入后再写回为原版 v2，原有条目与字段保留',
      v1After.schemaVersion === 2 &&
        v1After.images?.v1id?.name === 'v1-old.png' &&
        v1After.images?.v1id?.relPath === '.canvas/canv_v1id.png' &&
        v1After.images?.v1id?.createdAt === '2025-01-02 03:04:05' &&
        Object.keys(v1After.images ?? {}).length === 2,
      JSON.stringify(v1After.images?.v1id ?? null),
    )
    rmSync(fidRoot, { recursive: true, force: true })
    rmSync(v1Root, { recursive: true, force: true })
  }

  // ---------------- M5：共用模式恢复快照用原版命名，原版可按 _recovery_paths 读到 ----------------
  {
    const recRoot = mkdtempSync(join(tmpdir(), 'imagora-recovery-compat-'))
    const recDir = join(recRoot, 'output', 'workflows', '.recovery')
    mkdirSync(recDir, { recursive: true })
    const origName = 'recovery_1700000000000000000_0001.json'
    writeFileSync(
      join(recDir, origName),
      JSON.stringify({
        version: 2,
        name: 'recovery_1700000000000000000_0001',
        savedAt: '2023-11-14 22:13:20',
        nodes: [{ id: 'orig', type: 'prompt', position: { x: 0, y: 0 }, data: {} }],
        edges: [],
      }),
    )
    const recStore = new Store(join(recRoot, 'plugin'))
    recStore.setSharedRoot(recRoot)
    await recStore.init()
    const first = await recStore.saveRecovery({
      nodes: [{ id: 'desk-1', type: 'prompt', position: { x: 0, y: 0 }, data: {} }],
      edges: [],
    })
    await new Promise(resolve => setTimeout(resolve, 5))
    const second = await recStore.saveRecovery({
      nodes: [{ id: 'desk-2', type: 'prompt', position: { x: 0, y: 0 }, data: {} }],
      edges: [],
    })
    const allNames = readdirSync(recDir).filter(name => name.endsWith('.json'))
    const deskNames = allNames.filter(name => name !== origName)
    check(
      'M5：共用模式快照命名为原版可识别的 recovery_<19位纳秒>_<4位序号>.json',
      deskNames.length === 2 && deskNames.every(name => /^recovery_\d{19}_\d{4}\.json$/.test(name)),
      deskNames.join(', '),
    )
    // 原版 core/graphstore.py _recovery_paths(): 只收 recovery_*.json，sorted(names, reverse=True)
    const originalSorted = allNames
      .filter(name => name.startsWith('recovery_') && name.endsWith('.json'))
      .sort()
      .reverse()
    check(
      'M5：按原版 _recovery_paths 的字典序倒排，最新一份是 desk 刚写的（原版 recovery_latest 会读到它）',
      originalSorted[0] === `${second.name}.json` &&
        second.name > first.name &&
        second.name > 'recovery_1700000000000000000_0001',
      `${originalSorted[0]} > ${originalSorted[1]}`,
    )
    const savedBody = JSON.parse(readFileSync(join(recDir, `${second.name}.json`), 'utf8'))
    check(
      'M5：快照内容是原版认得的 v2 结构（version/name/savedAt/nodes/edges）',
      savedBody.version === 2 &&
        savedBody.name === second.name &&
        savedBody.savedAt === second.savedAt &&
        /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(savedBody.savedAt) &&
        Array.isArray(savedBody.nodes) &&
        Array.isArray(savedBody.edges),
      `${savedBody.version} ${savedBody.name} ${savedBody.savedAt}`,
    )
    check(
      'M5：desk latestRecovery 仍返回最新一份（节点 desk-2）',
      (await recStore.latestRecovery())?.nodes?.[0]?.id === 'desk-2',
    )
    // P3a：直接调 Store.saveRecovery 也会剥派生字段（routes 传入的是 hydrate 过的节点）；
    // 文件里只留 registryId，desk latestRecovery 读取时再 hydrate 补回 url/absPath/missing
    const recAsset = await recStore.saveAsset(PNG, 'rec.png', { origin: 'generate' })
    const hydratedRec = recStore.hydrate(
      [
        {
          id: 'img-rec',
          type: 'image',
          position: { x: 0, y: 0 },
          data: {
            registryId: recAsset.id,
            name: recAsset.name,
            size: recAsset.size,
            ext: recAsset.ext,
            refCount: 0,
          },
        },
      ],
      await recStore.assetIndex(),
    )
    const hydratedHasDerived = Boolean(
      hydratedRec[0]?.data?.url && hydratedRec[0]?.data?.absPath && hydratedRec[0]?.data?.missing === false,
    )
    const cleanSaved = await recStore.saveRecovery({ nodes: hydratedRec, edges: [] })
    const cleanRaw = JSON.parse(readFileSync(join(recDir, `${cleanSaved.name}.json`), 'utf8'))
    const cleanData = cleanRaw.nodes?.[0]?.data ?? {}
    check(
      'P3a：Store.saveRecovery 落盘剥掉 url/absPath/missing（hydrate 过的节点也不写入）',
      hydratedHasDerived &&
        cleanRaw.nodes?.[0]?.data?.registryId === recAsset.id &&
        !('url' in cleanData) &&
        !('absPath' in cleanData) &&
        !('missing' in cleanData),
      JSON.stringify(Object.keys(cleanData)),
    )
    const cleanLatest = await recStore.latestRecovery()
    // Store.latestRecovery() 只读盘；/recovery/latest 路由在返回前调 hydrate() 补派生字段
    const cleanImg = recStore
      .hydrate(cleanLatest?.nodes, await recStore.assetIndex())
      .find(node => node?.id === 'img-rec')
    check(
      'P3a：desk latestRecovery 重新 hydrate 后返回完整图片节点',
      cleanLatest?.name === cleanSaved.name &&
        cleanImg?.data?.registryId === recAsset.id &&
        Boolean(cleanImg?.data?.url?.includes(recAsset.id)) &&
        Boolean(cleanImg?.data?.absPath && existsSync(cleanImg.data.absPath)) &&
        cleanImg?.data?.missing === false,
      JSON.stringify({ name: cleanLatest?.name, url: cleanImg?.data?.url, missing: cleanImg?.data?.missing }),
    )
    // 连续写 8 份：desk 只轮转自己的（留最近 5 份），原版那份 recovery_* 不动
    let lastSaved = second
    for (let i = 0; i < 6; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
      lastSaved = await recStore.saveRecovery({
        nodes: [{ id: `desk-more-${i}`, type: 'prompt', position: { x: 0, y: 0 }, data: {} }],
        edges: [],
      })
    }
    const afterRotation = readdirSync(recDir).filter(name => name.endsWith('.json'))
    const deskAfter = afterRotation.filter(name => name !== origName)
    check(
      'M5：desk 轮转只裁自己的快照（留最近 5 份），原版 recovery_* 不动',
      afterRotation.includes(origName) && deskAfter.length === 5 && deskAfter.includes(`${lastSaved.name}.json`),
      `desk=${deskAfter.length} orig=${afterRotation.includes(origName)}`,
    )
    // 插件独用模式仍用 ISO 命名（不碰原版命名规则）
    const soloRec = new Store(join(recRoot, 'solo'))
    await soloRec.init()
    const soloSaved = await soloRec.saveRecovery({ nodes: [], edges: [] })
    const soloFiles = readdirSync(soloRec.recoveryDir)
    check(
      'M5：插件独用模式仍写 ISO 时间戳命名（保持原行为）',
      soloFiles.length === 1 &&
        /^\d{4}-\d{2}-\d{2}T[\d-]+Z\.json$/.test(soloFiles[0]) &&
        soloSaved.name.startsWith('自动恢复 '),
      soloFiles.join(', '),
    )
    rmSync(recRoot, { recursive: true, force: true })
  }

  // ---------------- 注册表跨进程锁协议 v1 + fail-closed ----------------
  // 协议真源：docs/ARCHITECTURE.md「注册表跨进程锁协议 v1」；Python 侧 imagora 必须逐字同协议。
  {
    const lockRoot = mkdtempSync(join(tmpdir(), 'imagora-registry-lock-'))
    const lockAssets = join(lockRoot, 'output', '.assets')
    const lockDir = join(lockAssets, 'registry.json.lock')
    const ownerFile = join(lockDir, 'owner.json')
    mkdirSync(lockAssets, { recursive: true })
    const makeLockedStore = (opts = {}) => {
      const store = new Store(join(lockRoot, 'plugin'), { lock: opts })
      store.setSharedRoot(lockRoot)
      return store
    }

    // 1) 正常 acquire / owner.json 字段 / readRegistry 忽略锁 / release 干净
    {
      const s1 = makeLockedStore()
      const token = await s1.acquireRegistryLock()
      const owner = JSON.parse(readFileSync(ownerFile, 'utf8'))
      check(
        '锁协议 v1：acquire 创建 registry.json.lock/owner.json，字段与取值对齐协议',
        existsSync(lockDir) &&
          owner.v === 1 &&
          owner.owner === 'desk-node' &&
          Number.isInteger(owner.pid) &&
          owner.token === token &&
          /^[0-9a-f]{32}$/.test(owner.token) &&
          Number.isInteger(owner.acquiredAt) &&
          Number.isInteger(owner.expiresAt) &&
          owner.expiresAt - owner.acquiredAt === 10000,
        JSON.stringify(owner),
      )
      const duringLock = await s1.readRegistry()
      check(
        '锁协议 v1：持有锁时 readRegistry 仍只读 registry.json（锁目录/owner.json 不当资产）',
        duringLock.assets.length === 0 && readdirSync(lockAssets).includes('registry.json.lock'),
        readdirSync(lockAssets).join(','),
      )
      const released = await s1.releaseRegistryLock(token)
      check(
        '锁协议 v1：release 校验自己的 token 后清 owner.json 与 lockDir',
        released === true && !existsSync(lockDir) && !existsSync(ownerFile),
        `released=${released}`,
      )
      check(
        '锁协议 v1：release 后无 stale 目录残留',
        readdirSync(lockAssets).every(name => !name.includes('.stale.') && !name.includes('.release.')),
        readdirSync(lockAssets).join(','),
      )
    }

    // 2) token 不匹配：不删别人的锁
    {
      const s2 = makeLockedStore({ token: () => 'a'.repeat(32) })
      const token = await s2.acquireRegistryLock()
      const wrong = await s2.releaseRegistryLock('b'.repeat(32))
      const still = JSON.parse(readFileSync(ownerFile, 'utf8'))
      check(
        '锁协议 v1：release token 不匹配 → 不删他人锁（owner 与目录仍在）',
        wrong === false &&
          still.token === token &&
          existsSync(lockDir) &&
          existsSync(ownerFile) &&
          !existsSync(`${lockDir}.release.${'b'.repeat(32)}`),
        `wrong=${wrong} token=${still.token.slice(0, 4)}…`,
      )
      await s2.releaseRegistryLock(token)
    }

    // 3) 未过期锁：等待并在 deadline 抛明确错误；公开 writeRegistry 同样拿不到锁不落盘
    {
      const clock = { t: 1_800_000_000_000 }
      mkdirSync(lockDir, { recursive: true })
      writeFileSync(
        ownerFile,
        JSON.stringify({
          v: 1,
          owner: 'imagora-py',
          pid: 4242,
          token: 'c'.repeat(32),
          acquiredAt: clock.t,
          expiresAt: clock.t + 5000,
        }),
      )
      const waiter = makeLockedStore({
        now: () => clock.t,
        sleep: async ms => {
          clock.t += ms
        },
        retryMinMs: 5,
        retryMaxMs: 5,
        deadlineMs: 100,
        ttlMs: 1000,
        token: () => 'd'.repeat(32),
      })
      let lockError = null
      try {
        await waiter.acquireRegistryLock()
      } catch (error) {
        lockError = error
      }
      const ownerAfter = JSON.parse(readFileSync(ownerFile, 'utf8'))
      check(
        '锁协议 v1：持有未过期锁时等待并在 deadline 抛明确错误（绝不无锁写）',
        Boolean(lockError) &&
          /注册表正被其他进程写入，请稍后重试（registry\.json\.lock）/.test(lockError.message) &&
          clock.t >= 1_800_000_000_100 &&
          ownerAfter.token === 'c'.repeat(32) &&
          existsSync(ownerFile) &&
          !existsSync(`${lockDir}.stale.${'d'.repeat(32)}`),
        `err=${lockError?.message} clock+${clock.t - 1_800_000_000_000}`,
      )
      const fakeRegistry = join(lockAssets, 'registry.json')
      let writeErr = null
      try {
        await waiter.writeRegistry([])
      } catch (error) {
        writeErr = error
      }
      check(
        '锁协议 v1：公开 writeRegistry 也走跨进程锁（拿不到锁时不落盘）',
        Boolean(writeErr) &&
          /注册表正被其他进程写入/.test(writeErr.message) &&
          !existsSync(fakeRegistry) &&
          JSON.parse(readFileSync(ownerFile, 'utf8')).token === 'c'.repeat(32),
        writeErr?.message ?? 'resolved',
      )
      rmSync(lockDir, { recursive: true, force: true })
    }

    // 4) 过期锁被接管，stale 目录清理
    {
      const clock = { t: 1_800_000_000_000 }
      mkdirSync(lockDir, { recursive: true })
      writeFileSync(
        ownerFile,
        JSON.stringify({
          v: 1,
          owner: 'imagora-py',
          pid: 1,
          token: 'e'.repeat(32),
          acquiredAt: clock.t - 20_000,
          expiresAt: clock.t - 10_000,
        }),
      )
      const taker = makeLockedStore({
        now: () => clock.t,
        sleep: async ms => {
          clock.t += ms
        },
        retryMinMs: 5,
        retryMaxMs: 5,
        deadlineMs: 200,
        ttlMs: 1000,
        token: () => 'f'.repeat(32),
      })
      const token = await taker.acquireRegistryLock()
      const ownerAfter = JSON.parse(readFileSync(ownerFile, 'utf8'))
      const staleDir = `${lockDir}.stale.${'f'.repeat(32)}`
      check(
        '锁协议 v1：过期锁被接管（新 owner 写入，stale 目录已清理）',
        token === 'f'.repeat(32) &&
          ownerAfter.token === token &&
          ownerAfter.owner === 'desk-node' &&
          !existsSync(staleDir),
        JSON.stringify({ token: ownerAfter.token.slice(0, 4), stale: existsSync(staleDir) }),
      )
      await taker.releaseRegistryLock(token)
    }

    // 5) owner 元数据半写：目录仍新（<2s）等待；目录 mtime 老于 2s 按过期接管
    {
      const clock = { t: 1_800_000_000_000 }
      mkdirSync(lockDir, { recursive: true })
      writeFileSync(ownerFile, '{ 半截元数据', 'utf8')
      utimesSync(lockDir, new Date(clock.t), new Date(clock.t))
      const freshWaiter = makeLockedStore({
        now: () => clock.t,
        sleep: async ms => {
          clock.t += ms
        },
        retryMinMs: 5,
        retryMaxMs: 5,
        deadlineMs: 30,
        staleGraceMs: 2000,
        token: () => '1'.repeat(32),
      })
      let freshErr = null
      try {
        await freshWaiter.acquireRegistryLock()
      } catch (error) {
        freshErr = error
      }
      check(
        '锁协议 v1：owner 半写但锁目录仍新（<2s）→ 等待直到 deadline，不抢',
        Boolean(freshErr) &&
          /注册表正被其他进程写入/.test(freshErr.message) &&
          existsSync(lockDir) &&
          readFileSync(ownerFile, 'utf8') === '{ 半截元数据',
        freshErr?.message ?? 'acquired',
      )
      utimesSync(lockDir, new Date(clock.t - 5000), new Date(clock.t - 5000))
      const oldTaker = makeLockedStore({
        now: () => clock.t,
        sleep: async ms => {
          clock.t += ms
        },
        retryMinMs: 5,
        retryMaxMs: 5,
        deadlineMs: 200,
        staleGraceMs: 2000,
        token: () => '2'.repeat(32),
      })
      const oldToken = await oldTaker.acquireRegistryLock()
      check(
        '锁协议 v1：owner 缺失/半写且锁目录 mtime 超 2s → 按过期锁接管并清理 stale',
        oldToken === '2'.repeat(32) &&
          JSON.parse(readFileSync(ownerFile, 'utf8')).token === oldToken &&
          !existsSync(`${lockDir}.stale.${'2'.repeat(32)}`),
      )
      await oldTaker.releaseRegistryLock(oldToken)
    }

    // 6) 观察 token 变化：不误删新主人的锁，原 lockDir 不存在时 rename 回去
    {
      const clock = { t: 1_800_000_000_000 }
      mkdirSync(lockDir, { recursive: true })
      writeFileSync(
        ownerFile,
        JSON.stringify({
          v: 1,
          owner: 'imagora-py',
          pid: 2,
          token: '9'.repeat(32),
          acquiredAt: clock.t - 20_000,
          expiresAt: clock.t - 10_000,
        }),
      )
      let renamed = false
      const newOwner = {
        v: 1,
        owner: 'imagora-py',
        pid: 3,
        token: '8'.repeat(32),
        acquiredAt: clock.t,
        expiresAt: clock.t + 60_000,
      }
      const contender = makeLockedStore({
        now: () => clock.t,
        sleep: async ms => {
          clock.t += ms
        },
        retryMinMs: 5,
        retryMaxMs: 5,
        deadlineMs: 60,
        staleGraceMs: 2000,
        token: () => '7'.repeat(32),
        rename: async (from, to) => {
          // 模拟：读到旧 token 之后、动手 rename 之前，新主人已把自己的 owner 写进来
          if (!renamed && from === lockDir && to === `${lockDir}.stale.${'7'.repeat(32)}`) {
            renamed = true
            writeFileSync(ownerFile, JSON.stringify(newOwner), 'utf8')
          }
          return renameWithRetry(from, to)
        },
      })
      let raceErr = null
      try {
        await contender.acquireRegistryLock()
      } catch (error) {
        raceErr = error
      }
      const ownerNow = JSON.parse(readFileSync(ownerFile, 'utf8'))
      const staleOfContender = `${lockDir}.stale.${'7'.repeat(32)}`
      check(
        '锁协议 v1：接管时发现 token 已换 → 不删对方锁、原 lockDir 不存在则 rename 回去',
        renamed === true &&
          Boolean(raceErr) &&
          /注册表正被其他进程写入/.test(raceErr.message) &&
          ownerNow.token === newOwner.token &&
          existsSync(lockDir) &&
          !existsSync(staleOfContender),
        `renamed=${renamed} token=${ownerNow.token.slice(0, 4)} stale=${existsSync(staleOfContender)}`,
      )
      rmSync(lockDir, { recursive: true, force: true })
    }

    // 6b) 对抗：A 读到过期旧 owner 后、rename 前，新主人 B 刚 mkdir 且尚未写 owner.json。
    // A 不能把 B 的新锁当 stale 删掉——mtime 仍新鲜（<2s）→ 不删、尽量 rename 回、退避到 deadline。
    {
      const clock = { t: Date.now() }
      const staleToken = '5'.repeat(32)
      const contenderToken = '6'.repeat(32)
      const bToken = '4'.repeat(32)
      mkdirSync(lockDir, { recursive: true })
      writeFileSync(
        ownerFile,
        JSON.stringify({
          v: 1,
          owner: 'imagora-py',
          pid: 2,
          token: staleToken,
          acquiredAt: clock.t - 20_000,
          expiresAt: clock.t - 10_000,
        }),
      )
      const staleDirOfContender = `${lockDir}.stale.${contenderToken}`
      let swapped = false
      const sawRestored = []
      const contender = makeLockedStore({
        now: () => clock.t,
        sleep: async ms => {
          clock.t += ms
          if (swapped) sawRestored.push(existsSync(lockDir) && !existsSync(staleDirOfContender))
        },
        retryMinMs: 5,
        retryMaxMs: 5,
        deadlineMs: 25,
        staleGraceMs: 2000,
        token: () => contenderToken,
        rename: async (from, to) => {
          if (!swapped && from === lockDir && to === staleDirOfContender) {
            swapped = true
            // 模拟新主人 B 刚接管并 mkdir 了新锁：旧 owner 已删、目录刚建、owner.json 还没写
            rmSync(ownerFile, { force: true })
            utimesSync(lockDir, new Date(clock.t), new Date(clock.t))
          }
          return renameWithRetry(from, to)
        },
      })
      let freshErr = null
      try {
        await contender.acquireRegistryLock()
      } catch (error) {
        freshErr = error
      }
      const bOwner = {
        v: 1,
        owner: 'imagora-py',
        pid: 5,
        token: bToken,
        acquiredAt: clock.t,
        expiresAt: clock.t + 60_000,
      }
      // A 超时退出后 B 把 owner.json 写完：B 的锁必须完好（单主人），A 没删它
      writeFileSync(ownerFile, JSON.stringify(bOwner), 'utf8')
      const finalOwner = JSON.parse(readFileSync(ownerFile, 'utf8'))
      check(
        '锁协议 v1：fresh 无 owner 目录被接管 → 不误删新主人锁、rename 回去、最终单主人',
        swapped === true &&
          Boolean(freshErr) &&
          /注册表正被其他进程写入/.test(freshErr.message) &&
          sawRestored.length > 0 &&
          sawRestored.every(Boolean) &&
          existsSync(lockDir) &&
          !existsSync(staleDirOfContender) &&
          finalOwner.token === bToken,
        `swapped=${swapped} restored=${sawRestored.length} stale=${existsSync(staleDirOfContender)} token=${finalOwner.token.slice(0, 4)}`,
      )
      // 另一个 store 在 B 持锁（未过期）时抢锁 → deadline 失败且不破坏 B：最终只有 B 一个主人
      const outsider = makeLockedStore({
        now: () => clock.t + 10,
        sleep: async ms => {
          clock.t += ms
        },
        retryMinMs: 5,
        retryMaxMs: 5,
        deadlineMs: 20,
        staleGraceMs: 2000,
        token: () => '3'.repeat(32),
      })
      let outsiderErr = null
      try {
        await outsider.acquireRegistryLock()
      } catch (error) {
        outsiderErr = error
      }
      const afterOutsider = JSON.parse(readFileSync(ownerFile, 'utf8'))
      check(
        '锁协议 v1：fresh 对抗后 B 是唯一主人（外人抢锁 deadline 失败，B 的 owner 不变）',
        Boolean(outsiderErr) &&
          /注册表正被其他进程写入/.test(outsiderErr.message) &&
          afterOutsider.token === bToken &&
          existsSync(lockDir) &&
          readdirSync(lockAssets).filter(name => name.startsWith('registry.json.lock')).length === 1,
        `owner=${afterOutsider.token.slice(0, 4)} entries=${readdirSync(lockAssets)
          .filter(name => name.startsWith('registry.json.lock'))
          .join(',')}`,
      )
      rmSync(lockDir, { recursive: true, force: true })
    }

    // 6c) release TOCTOU：release 先把 lockDir 挪到 .release.<token>；即使读到自己 token 之后
    // 新主人 B 立刻建了新 lockDir 并写 owner，A 删除的也只是自己的 release 目录，不删 B 的锁。
    {
      const aToken = 'ab'.repeat(16)
      const bToken = 'cd'.repeat(16)
      let injectedB = false
      const releaser = makeLockedStore({
        token: () => aToken,
        rename: async (from, to) => {
          await renameWithRetry(from, to)
          if (!injectedB && from === lockDir && to === `${lockDir}.release.${aToken}`) {
            injectedB = true
            mkdirSync(lockDir, { recursive: true })
            writeFileSync(
              ownerFile,
              JSON.stringify({
                v: 1,
                owner: 'imagora-py',
                pid: 77,
                token: bToken,
                acquiredAt: Date.now(),
                expiresAt: Date.now() + 60_000,
              }),
              'utf8',
            )
          }
        },
      })
      const acquiredA = await releaser.acquireRegistryLock()
      const releasedA = await releaser.releaseRegistryLock(acquiredA)
      const bOwnerNow = JSON.parse(readFileSync(ownerFile, 'utf8'))
      check(
        '锁协议 v1：release 只删自己的 .release.<token> 目录；此时新主人新建的 lockDir/owner 不被删',
        acquiredA === aToken &&
          releasedA === true &&
          injectedB === true &&
          bOwnerNow.token === bToken &&
          existsSync(lockDir) &&
          !existsSync(`${lockDir}.release.${aToken}`),
        `released=${releasedA} token=${bOwnerNow.token.slice(0, 4)}`,
      )
      rmSync(lockDir, { recursive: true, force: true })
    }

    // 7) 损坏 registry fail-closed：三条变更路径都抛错、原字节不动、无锁/tmp/孤儿资产
    {
      const corruptRoot = mkdtempSync(join(tmpdir(), 'imagora-registry-corrupt-'))
      const corruptAssets = join(corruptRoot, 'output', '.assets')
      mkdirSync(corruptAssets, { recursive: true })
      const registryFile = join(corruptAssets, 'registry.json')
      const corruptBytes = Buffer.from('{"schemaVersion":2,"images":{"half":', 'utf8')
      writeFileSync(registryFile, corruptBytes)
      const corruptStore = new Store(join(corruptRoot, 'plugin'))
      corruptStore.setSharedRoot(corruptRoot)
      await corruptStore.init()
      const assetSource = join(corruptRoot, 'source.png')
      writeFileSync(assetSource, PNG)
      const errs = []
      for (const [name, fn] of [
        ['register', () => corruptStore.register(assetSource, { origin: 'upload' })],
        ['saveAsset', () => corruptStore.saveAsset(PNG, 'should-not-write.png', { origin: 'upload' })],
        ['removeAsset', () => corruptStore.removeAsset('whatever')],
      ]) {
        try {
          await fn()
          errs.push(`${name}:resolved`)
        } catch (error) {
          errs.push(`${name}:${error?.code || 'ERR'}`)
        }
      }
      const afterBytes = readFileSync(registryFile)
      const leftovers = readdirSync(corruptAssets)
      check(
        'fail-closed：损坏 registry 上 register/saveAsset/removeAsset 均抛错且原文件字节不变',
        errs.every(row => row.endsWith(':EREGISTRYCORRUPT')) && afterBytes.equals(corruptBytes),
        errs.join(', '),
      )
      check(
        'fail-closed：失败后无锁目录、无 .tmp 残留、saveAsset 未写资产文件',
        !existsSync(join(corruptAssets, 'registry.json.lock')) &&
          leftovers.every(name => name !== 'registry.json.lock' && !name.endsWith('.tmp')) &&
          !leftovers.some(name => name.includes('should-not-write')) &&
          leftovers.length === 1,
        leftovers.join(', '),
      )
      const badShape = Buffer.from('{"schemaVersion":2}', 'utf8')
      writeFileSync(registryFile, badShape)
      let shapeErr = null
      try {
        await corruptStore.register(assetSource, { origin: 'upload' })
      } catch (error) {
        shapeErr = error
      }
      check(
        'fail-closed：合法 JSON 但结构非法也拒绝写入（不把坏结构覆盖成单条），无锁残留',
        shapeErr?.code === 'EREGISTRYCORRUPT' &&
          readFileSync(registryFile).equals(badShape) &&
          !existsSync(join(corruptAssets, 'registry.json.lock')),
        shapeErr?.message ?? 'resolved',
      )
      // 合法外壳里的非法 entry：strict 必须整表拒绝，不能静默过滤/跳过
      const badEntries = [
        ['v2 images 非对象（"oops"）', '{"schemaVersion":2,"images":{"bad":"oops"}}'],
        ['v2 images 为 null', '{"schemaVersion":2,"images":{"bad":null}}'],
        ['v2 images 缺 id', '{"schemaVersion":2,"images":{"bad":{"name":"no-id"}}}'],
        ['插件 v1 assets 含非对象（"oops"）', '{"version":1,"assets":["oops"]}'],
        ['插件 v1 assets 缺 id', '{"version":1,"assets":[{"name":"no-id"}]}'],
        ['原版 v1 裸 dict 含非对象（"oops"）', '{"bad":"oops"}'],
      ]
      for (const [label, raw] of badEntries) {
        const bytes = Buffer.from(raw, 'utf8')
        writeFileSync(registryFile, bytes)
        const shapeErrs = []
        for (const [op, fn] of [
          ['register', () => corruptStore.register(assetSource, { origin: 'upload' })],
          ['saveAsset', () => corruptStore.saveAsset(PNG, 'should-not-write-shape.png', { origin: 'upload' })],
          ['removeAsset', () => corruptStore.removeAsset('whatever')],
        ]) {
          try {
            await fn()
            shapeErrs.push(`${op}:resolved`)
          } catch (error) {
            shapeErrs.push(`${op}:${error?.code || 'ERR'}`)
          }
        }
        const leftoverNow = readdirSync(corruptAssets)
        check(
          `fail-closed：${label} → 三条变更路径均抛 EREGISTRYCORRUPT、原字节不动、无锁/tmp 残留`,
          shapeErrs.every(row => row.endsWith(':EREGISTRYCORRUPT')) &&
            readFileSync(registryFile).equals(bytes) &&
            !existsSync(join(corruptAssets, 'registry.json.lock')) &&
            leftoverNow.length === 1 &&
            leftoverNow[0] === 'registry.json' &&
            leftoverNow.every(name => !name.endsWith('.tmp')),
          shapeErrs.join(', '),
        )
      }
      rmSync(corruptRoot, { recursive: true, force: true })
    }

    // 8) 资产与工作流原子写：无 .tmp 残留，内容完整
    {
      const atomicRoot = mkdtempSync(join(tmpdir(), 'imagora-atomic-write-'))
      const atomicStore = new Store(join(atomicRoot, 'plugin'))
      atomicStore.setSharedRoot(atomicRoot)
      await atomicStore.init()
      const entry = await atomicStore.saveAsset(PNG, 'atomic.png', { origin: 'generate' })
      const wf = await atomicStore.saveWorkflow('atomic-wf', { nodes: [], edges: [] })
      const assetsLeft = readdirSync(atomicStore.assetsDir)
      const workflowsLeft = readdirSync(atomicStore.workflowsDir)
      const wfData = JSON.parse(readFileSync(join(atomicStore.workflowsDir, 'atomic-wf.json'), 'utf8'))
      check(
        '原子写：资产与工作流落盘后无 .tmp 残留，工作流内容完整',
        assetsLeft.every(name => !name.endsWith('.tmp')) &&
          workflowsLeft.every(name => !name.endsWith('.tmp')) &&
          wf.ok === true &&
          wfData.version === 2 &&
          wfData.name === 'atomic-wf' &&
          existsSync(entry.absPath),
        `assets=${assetsLeft.join(',')} workflows=${workflowsLeft.join(',')}`,
      )
      rmSync(atomicRoot, { recursive: true, force: true })
    }

    rmSync(lockRoot, { recursive: true, force: true })
  }
} finally {
  server.close()
  for (const dir of [SANDBOX, FIXTURE_ROOT]) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 临时目录删不掉不影响结论
    }
  }
}

const failed = results.filter(row => !row.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length) process.exit(1)

void readFileSync
void join
