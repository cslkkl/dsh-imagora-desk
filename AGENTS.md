# dsh-imagora-desk — 维护索引

## 全局规则

- 每完成一处修改就单独提交并推送一次，不攒批。
- 提交信息用 `<type>(<scope>): <subject>`；scope 取目录名（`host` / `client` / `deps` / `docs` / `hooks` / `tooling`）。
- **标题只写一行、说清改了什么**：`fix(client): 缩放后文字模糊（节点卡被提升成合成层）`。
  不要罗列问题细节、不要用「」或破折号串一串症状，也不要写「修三个问题」这种计数器。
  排查过程、根因、实测数据全放正文。PR 标题同理（squash 后它就是 main 上的提交标题）。
- 改代码前先查 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 的不变量与防错清单。
- 构建产物 `dist/client.js` 必须与源码在同一个提交里更新。
- `src/client/lib/` 是移植区，不按本项目风格改写；格式检查已排除。

## 常用命令

```powershell
pnpm install              # 首次、或改了依赖之后
pnpm run build            # 打 dist/client.js（改完源码必须重跑）
pnpm run dev              # 同上的 watch 模式
pnpm run lint             # eslint
pnpm run format           # prettier --write
pnpm run format:check     # prettier --check（CI 用）
pnpm run typecheck        # tsc --noEmit
pnpm run test             # 两套冒烟：host 接口 + bundle/包名/插槽
pnpm run test:ui          # 自动化 UI 冒烟（真实浏览器跑验收台，找不到浏览器打 SKIP）
pnpm run harness          # 渲染验收台 http://127.0.0.1:4319/（mock 数据，不花钱）
uv tool run pre-commit run --all-files   # 手动跑一遍全部本地钩子
```

检查选择：

- 改 `src/host/` → `pnpm run test`（内含 host 冒烟）、`pnpm run lint`
- 改请求体拼装（`src/host/payload.js`）→ 规则真源在 Imagora 的 `core/payload.py`，**两边同名断言必须同时绿**（那边 `pytest tests/test_core_payload.py`）
- 改 `src/client/` → `typecheck` + `lint` + `build` + `test`，必要时 `pnpm run harness`
- 改文档 → 链接校验（见下）
- 装插件或改包名 → 重装后刷新页面，确认侧边栏出现「自由画布」

## 验证快照

- 本地钩子（commit 前）：文本卫生、prettier、eslint、tsc、host 冒烟、bundle 冒烟，全绿。
- CI：`.github/workflows/ci.yml`，只读；末段 `git diff --exit-code -- dist/client.js` 守住产物同步。
- CI 状态以 Actions 徽章为准，不在这里抄结论；最近一次 main 的 push 为绿。
- 冒烟数字：host 165 项、client 32 项、UI 117 项（host 侧含路由准入 2 项（锁「auth: required」与「不许再在 handler 里自查鉴权」）、预算两层 13 项、账本读写 22 项、请求体规则 14 项 + 接线 4 项（锁「配置解析给的是值而不是 normalize 包装器」）+ 界面开关 5 项 + 凭证状态 8 项 + 卡片请求体 6 项（假上游抓 body，锁「卡片按下去」与「代码直连」同一条路），其中 3 条走本机假上游做「提交→跑完→账本带参考图 id」的端到端，另有 5 条锁「空 outputDir 落到默认目录 + 写前建目录 + 卡上路径优先」；client 侧含文案图层 6 项：inject 含 locale、词典已注册、中英两份齐全、键集一致、main 声明 locale 座位、侧栏 label 是 thunk；UI 侧用真实浏览器跑验收台，`pnpm run test:ui`，其中右键菜单/框选 9 条、自动整理 3 条、缩略图 3 条、快照不写蒙版 4 条、重新认领 4 条、生成历史版面 5 条、坏数据与错误边界 7 条、设置弹窗版面 10 条（含状态行按生效来源报密钥）、切分预设/手填 5 条、对齐线坐标系 3 条、控件坞不被裁 5 条、图片组操作栏 1 条、删除不删文件 4 条、输出文件夹三入口 7 条（含图标语义 3 条）、生成回流版面 5 条（落图 / 居中 / 两轮不重叠 / 整组居中 / 同一行））。
- 验收台示例图是仓库里的 `harness/sample.png`（1600×1200）：内嵌兜底只有 64×64，会让所有尺寸相关验收失去意义。
- 渲染验收台：`scripts/harness-server.mjs` + 真实浏览器，实测建卡→运行→回流、四个对话框、Del 删除、粘贴导入、生成历史、滚轮缩放、左键平移、拖拽吸附与对齐线、锁定画布、成本徽章与预算闸门、裁剪/切分/放大/蒙版四个对话框。
- 真实出图链路验证过两次（火山 Seedream 5.0 pro，1024x1024，单张 0.20 元）：一次走 imagora 配置，一次走插件内配置。

## 待办

- [x] 市场可搜索：自托管索引 + GitHub Pages，实测搜到并安装成功。发 npm 只是可选增强（`dsh plugin add dsh-imagora-desk` 直接装）
- [x] 自动化 UI 测试：`pnpm run test:ui` 用真实浏览器跑 117 条断言；host 侧另有 6 条任务池 TTL 断言（弹窗结构 / 提示词浮层 / 蒙版底图 / 预算输入 / 生成历史版面 / 右键菜单与框选 / 自动整理 / 中文输入法 / 重新认领 / 删除不删文件 / 输出文件夹三入口 / 无页面异常）。浏览器找不到时打 SKIP 退 0，CI 仍只跑 `pnpm run test`
- [x] 生成历史「双源并存」：插件出的图现在按 `core/logging.py` 的格式追加进同一份账本（`src/host/ledger.js`），历史里能看见；写入闸门见下
- [x] 生成历史成本条的「每日上限 / 单次上限」输入框（原版 CostBoard）：共用模式固定落 `<imagoraRoot>/output/.budget.json`（对齐原版 `core/cost.py`，不跟随默认输出文件夹），插件独用模式落 `<输出目录>/.budget.json`；语义是「超限需确认」，见 [决策](.agents/notes/2026-11-08-budget-two-layers.md)
- [x] 生成历史里提示词的鼠标悬浮：改用原版 `PromptCell`（2 行截断，真被截断才出跟随鼠标的深色浮层）
- [x] 设置弹窗改原版结构：两个下拉 +「生效中」只读表（照 `ConfigEditorModal`，未恢复三页签）。2026-11-16 再改一轮：三组一屏、草稿 + footer 一次提交（删掉字段自带的 4 个提交按钮）、两列栅格、接口字段按来源渐进披露；顺带修好「模型下拉初值取到空串」与「切模型保存不了」两个 bug
- [x] 其余弹窗收口：比例与涂/擦模式用原版 `chip--sm`、粘贴导入换原版预览卡、帮助弹窗照原版文案

功能对照全表 → [docs/FEATURE-PARITY.md](docs/FEATURE-PARITY.md)

## 活跃坑

只留跨模块、致命的那几条；局部坑写进对应子目录的 `AGENTS.md`（进入即自动注入）。

- 包名改了一处没改全 → 页面静默不出现插件。四处一起改：`package.json`、`cordis.patch.yml`、`build.mjs` 的 loader id、host 导出名。
- 把 React 打进 bundle → 两份 React，hooks 直接报错。`react` / `react-dom` / `react/jsx-runtime` 必须 external。
- 本机 pre-commit 装远端 hook 环境会失败（setuptools 取不到），钩子只用 `language: system`。
- 设计层 CSS 少一个 `}` 会**静默**让它之后的所有规则失效，页面只是变丑、没有任何报错。冒烟里有一条括号平衡断言兜住；改完样式块一定要跑 `pnpm run test`。
- 提示统一用原生 `title`，不要引入宿主气泡组件：两种并存会出现「有的秒出黑框、有的等 1~2 秒」。见 [决策](.agents/notes/2026-11-07-native-title-only.md)。
- 索引别用 jsDelivr：JSON 请求实测 4 次挂 1 次（ECONNRESET），宿主读不到就在界面报「Could not fetch」。用 GitHub Pages（`pages.yml`），同一份文件连测 4 次全通。
- 索引里的 commit 不能写「刚提交的 HEAD」：索引文件本身是提交的一部分，写进去那次提交又产生新 HEAD，永远落后一格。现在指向 v<version> tag 指向的提交，`market:fresh` 兜住存在性。
- 全局事件监听（点外部关闭、快捷键）如果目标区域可能是**画布**，必须用**捕获阶段**：React Flow 在 `mousedown` 上会 `stopPropagation`，冒泡阶段的 `document` 监听收不到。表现为「点画布空白关不掉下拉/浮层」。上游 Imagora 踩过同一条（2026-11-18 已同步改成捕获阶段），两边现在一致——改 `select.tsx` 时别把它改回去。
- **「怎么算」的活不许在组件里另写一份**：回流的坐标曾经在 `use-canvas-tasks.ts` 里自己算 `index * 172`，而上游走 `lib/layout.ts` 的 `layoutPromptResults`。后果是第二轮生成与上一轮**坐标完全相同**（UI 冒烟量到两次都是 `x=450`），用户看到「排不整齐、还叠在一起」。凡是移植区已有的纯逻辑（`layout` / `contextMenu` / `cost` / `rankByName` …），组件只负责摆和画，算的一律回去调它。
- 布局里写 `flex: 1` 的占位元素，选择器**不能带父级作用域**：`.im-toolbar .im-spacer` 管不到页头里的同名 span，表现为「按钮全挤左边、右侧空着」。`width` 与 `padding` 同时写时别忘了 `box-sizing: border-box`，否则宽度会多出两倍内边距。
- **改了 `src/host/` 后「界面上没变化」不等于改漏了**：插件是软链装的，但宿主进程**只在启动时加载 host 模块**，软链只省掉重装、不省掉重载。判据是「这个产物在什么时候被读」——host 代码**启动时读一次**，client 代码按指纹在浏览器里换。所以改完 host 要 `dsh_hot_reload`（entryId 是 `include:imagora`；热重载失败会回滚）或重启宿主，改完 client 要重建 `dist/client.js` 再刷新页面。用户报过「你改了吗？为什么还是没有」——那次就是只改了文件、进程还拿着旧模块。**验证 host 侧的改动要用真实数据走一遍完整 HTTP 路径**（假 ctx 挂起 host 半端，像 `scripts/smoke-host.mjs` 那样），别只看源码。
- **鉴权归 Web 服务，插件不许在 handler 里自查**：DSH 0.2.2 起 `connection.requestRejection` 已被
  `webserver/authorize` → `Connection.admit` 取代。还按旧 API 自查的插件会对**每个** `/imagora/*`
  请求回 403「未授权」——用户看到的是「选不了文件夹（No folder dialog appeared: 未授权）」+「手动输入也保存不了」
  两个不相干的症状，其实是同一根因。路由声明 `auth: 'required'` 即可，没有鉴权提供方时 Web 服务回 503。
  排查手法：带签名 cookie 直接打 `/imagora/config`，403 且错误体是我们自己的「未授权」就说明是这条路。
- **不要把 Markdown 正文塞进 PowerShell 变量再交给 `gh`**：反引号在 pwsh 里是转义符（`` `b `` → 退格、`` `0 `` → NUL），正文会被吃掉或变成乱码，GitHub 收到的是一条残缺评论/PR 描述（踩过两次：一次评论只剩一句、一次 `border-box` 变成 `\order-box` 且中文变 `图��`）。**一律用 `write` 工具写成 UTF-8 文件再 `gh pr create/edit --body-file <路径>`**。另外本机 `gh` 2.96.0 没有 `--attach`，别用它挂图。
- **CSS 里引用不存在的 `var()` 会让整条声明作废，且不报错**：`stroke: var(--x)` 在 `--x` 未定义时计算值是 `none`，元素直接消失，控制台一片安静。用户报过「新存的工作流加载后看不见线、旧的却能看见」—— 根因就是从原版存档里读进来的 `stroke: var(--edge-stroke-idle)`，而插件早把变量名收口成了 `--im-*`。所以：每条 `var()` 要么给兜底值，要么保证变量存在；从上游读进来的表现层字段一律在加载时清掉。见 [ARCHITECTURE](docs/ARCHITECTURE.md#存档与本层的边界)。
- **节点数据是外部数据，任何读取都可能撞上 `undefined`**：工作流文件与恢复快照都可以是手改的、旧版本写的、写一半断电留下的。同一周栽了两次白屏（缺 `size` 字段、节点只剩 `{ id }`）。三层防线缺一不可：① 加载时补全/跳过（`lib/workflow.ts`）② 保存前收敛形状（`lib/recovery.ts`）③ 错误边界（`canvas/error-boundary.tsx`）。**只加字段校验不够** —— 它只能枚举已知形状，边界才兜得住未知缺陷。见 [决策](.agents/notes/2026-11-16-error-boundaries.md)。
- **改界面文字只能动 `src/client/locales.ts`**：文案全部集中在那一个文件，`zh` 是键集真源、`en` 用 `Record<LocaleKey, string>` 兜完整性。漏译、拼错键名都是**编译错误**，那是这套结构存在的理由。三处配套别忘：① 组件里用 `useT()` 取 `t`，不在 JSX 里写中文；② `src/client/lib/` 是 A 档移植区，**不许**往里塞 `t()` —— 它产出的界面文字在消费处换（见 [ARCHITECTURE](docs/ARCHITECTURE.md#a-档移植件与文案层之间只有一道缝)）；③ 插件页标题与说明在 [locale/](locale/README.md)，与界面文案是两条独立的路。
- **英文标签比中文长得多，会实际影响版面**：`Generation history` 压成 `History`、`New prompt card` 压成 `Prompt card` 都是因为整行排不下。改英文短标签或加新按钮后，**去验收台里看它是否还放得下**，别只看字符串长度。控件坞的行宽就栽在这一点上：钉死 64px（按中文两字算），英文直接溢出到列外。
- **`CANVAS_CSS` 是模板字面量，注释里不能出现反引号**：一个反引号就等于提前结束字符串，之后整个文件语法崩掉，报错还会指到别处（TS1005 / TS1351 / TS1443 一串）。写 CSS 注释时把代码片段的反引号换成普通引号或全角引号。
- **节点卡不许有 `will-change`，入场动画必须按类门控**：两者都会把卡提升成合成层，而合成层按提升那一刻的倍率栅格化 —— 画布缩放改的是 viewport 的 `scale`，合成层不跟着重栅格，结果就是「缩小再放大后文字一直是糊的，点一下才清晰」，卡片多了还会「加载很慢」。真宿主里量到过 22/22 张卡同时带 `will-change: transform` 和永久挂着的 `im-enter-up`。上游 Imagora 全文件 0 处 `will-change`，动画只挂在 `.enter-up` / `.node-enter` 上。三条冒烟断言锁住。见 [ARCHITECTURE](docs/ARCHITECTURE.md#画布节点不许提升成合成层)。
- **插件是软链到主检出（`D:\ProjectSomething\dsh-imagora-desk`）的**：在工作树（`git worktree`）里构建 `dist/client.js`，真实宿主页面读不到 —— 它仍然加载主检出那份。要在真页面里验证就得在主检出上构建（或用工作树时把 dist 复制过去）。本次排查就因此白跑了一轮：改在工作树、验在主检出，看到的是没改之前的状态。
- **共享注册表写入必须走跨进程锁协议 v1**：desk（`src/host/store.js` 的 `serialize` → `withRegistryLock`）与 imagora Python 端（`owner: "imagora-py"`）共用 `<assetsDir>/registry.json.lock/owner.json` 协议（TTL 10000ms、deadline 15000ms、重试 20–80ms、stale rename `<lockDir>.stale.<myToken>`：**只有挪走后 owner token 仍相同、或 owner 缺失且 staleDir mtime 已超 2s 才可删；新鲜无 owner 目录必须 rename 回去不删**；释放先 `rename(lockDir, <lockDir>.release.<myToken>)` 校验 token 再只删自己那份）。字段与步骤以 [ARCHITECTURE](docs/ARCHITECTURE.md#注册表跨进程锁协议-v1desk--imagora-必须逐字一致) 为准；**任何会写 registry.json 的新路径都必须包在 `serialize` + `withRegistryLock` 里，变更路径读注册表只用 `readRegistryStrict`（损坏/非法 entry fail-closed，不覆盖原文件），不许改回无条件覆盖写**；`writeRegistry(assets)` 仅低层测试/初始化整表覆盖，生产写只用 `register` / `saveAsset` / `removeAsset`；锁目录/`owner.json` 不得被当资产。

## 文档地图

- 设计圣经（不变量、契约、数据流）→ [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 与 Imagora 的功能对照 → [docs/FEATURE-PARITY.md](docs/FEATURE-PARITY.md)
- 接一家新渠道 / 加一个能力不同的模型（插件侧落点；规则真源在上游）→ [docs/provider-config.md](docs/provider-config.md)
- 市场收录与安装方式（对外）→ [docs/PUBLISHING.md](docs/PUBLISHING.md)
- 发版操作与回滚（维护者）→ [docs/RELEASE.md](docs/RELEASE.md)
- 决策与依据 → [.agents/notes/](.agents/notes/README.md)
- host 半端手册 → [src/host/README.md](src/host/README.md)
- client 半端手册 → [src/client/README.md](src/client/README.md)
- 脚本与验收台 → [scripts/README.md](scripts/README.md)
- 渲染验收台 → [harness/README.md](harness/README.md)
- 插件页展示元数据（标题 / 说明）→ [locale/README.md](locale/README.md)
- 第三方声明 → [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- 对外门面 → [README.md](README.md)
