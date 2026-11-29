# 宿主 API 迁移清单：旧面 → 新版 API

基准：本机 `@deepseek-ai/dsh` **0.2.3-alpha.3**（`/opt/homebrew/lib/node_modules/@deepseek-ai/dsh`），并额外 `npm pack` 复核了 `dsh-tools@0.2.2-rc.5`、`@0.2.3-alpha.1`、`@0.2.3-alpha.2` 三份 `.d.ts` 与运行时实现。

审计日期：2026-11-29（同日落地了 P0/P2 三项改动，见 §6）。范围：`@dotdance/dsh-skill-scope` 调用的每一个宿主服务方法、导入的每一个宿主包、声明面（peer / `dsh.client.inject`）。

## 0. 结论速览

| 档 | 旧面 | 位置 | 新版 API | 状态 |
| --- | --- | --- | --- | --- |
| P0 | `tools.getAll(scope)` 排在 `names()` 之前 | `src/inventory/mcp.ts` `toolNamesOf` | 挪到 `names().known` 之后 | ✅ 已改（见 §2.1） |
| P2 | 只扫 `loader.entries()` 找 `dsh-mcp-client` 行 | `src/assembly.ts` `readConfiguredServers` | 并入 `ctx.mcpManager.list()` | ✅ 已改（见 §4.1） |
| P2 | 段落只给 `replacement: ''` | `src/agent/prompt.ts` | 补 `retirement` 通用文案 | ✅ 已改（见 §4.4） |
| P1 | `tools.visible` / `tools.names` 是 TS `private` | `src/inventory/mcp.ts` | 无公开替代；上游需补 `listVisible(scope)` | 待上游（见 §3.1） |
| P2 | `dsh-client-ui-primitives` 包根导入 | `src/client/parts.tsx:2` | `@deepseek-ai/dsh-client-ui-primitives/client` | ✅ 已改（见 §4.3） |
| P2 | React 18 声明 | `package.json:52`、`:59-60`、`:64-65` | `react`/`react-dom` `^19.3.1`、`@types/react` `~19.3` | ✅ 已改（见 §4.3） |
| P2 | `dsh.client.inject` 缺 `ui-primitives` | `package.json:76-81` | 补包名（peer **不补**，官方包也都不写） | ✅ 已改（见 §4.3） |
| P2 | Settings 里改 MCP server 后要等新会话 | `src/assembly.ts` | `ctx.mcpManager.watch(signal)` 驱动重落地 | ✅ 已改（见 §4.1） |

### 0.1 更正记录（首版审计的两处错误）

首版本清单（同日早些时候）写错了两条，复核后已撤回：

1. **「`tools.view()` / `tools.schemas()` 是死代码」——错。** 当时依据「顶层 `visible` 两代都有」，而逐包 `npm pack` 显示 `0.2.2-rc.5`、`0.2.3-alpha.1`、`0.2.3-alpha.2` **都没有顶层 `visible`**，只有公开 `schemas()` + TS `private view()`。这两档是 `0.2.2-rc.5`（npm `latest`）到 `0.2.3-alpha.2` 上**唯一**能用的路径，删掉等于让最新发布版的 MCP 面板与收窄一起失效。
2. **「`systemPrompt.section` 的两参形态要迁移」——错。** 第二个 `agent` 参数是本插件自己的适配层约定（`makeScopedService(argument, agent)` 用它挑 `agent.ctx` 上的实例），宿主只吃一个参；适配层转发的就是宿主要的那一个。没有迁移项。

另外首版的 `retirement: ''` 建议也不成立：空串会让宿主注册时直接抛错（§4.4）。

## 1. 判定方法：为什么不能只看 `@deprecated`

对本机 367 个 `@deepseek-ai/*` 包做 `.d.ts` 全量扫描，`@deprecated` 只有 7 处，且与本插件零交集：

| 弃用位置 | 内容 | 本插件是否触及 |
| --- | --- | --- |
| `cordis-plugin-timer:13`、`:15` | `ctx.setTimeout`/`ctx.setInterval` → `ctx.timeout()`/`ctx.interval()` | 否 |
| `dsh-session-projection:225`、`:265` | `stateOf`、`cachedSnapshot` | 否 |
| `dsh-api-session-controller:192` | 保留给 Web 调用方的入口 | 否 |
| `dsh-working-directory:50` | 无写入方的事件 | 否 |
| `dsh-session:219`、`:229`、`:238` | 同步读取会话事件（"new calls are prohibited"） | 否 |
| `dsh-agent-tool-presentation:4`、`:17`、`:31`、`:38` | 改挂 `dsh-tool-registry-native/ptc` | 否（插件不注册工具） |
| `dsh-agent/lib/types/runtime-types.d.ts:352` | `agent/request` waterfall | 否（插件不订阅） |

真正的迁移压力来自三类**别的**信号：

```mermaid
flowchart LR
  A["宿主 API 现状"] --> B{"upgrade-guide 列了移除？"}
  B -- 是 --> P0["P0 语义仍在、路径变了<br/>按代探测，别删旧档"]
  B -- 否 --> C{"d.ts 标 private /<br/>包文档写预稳定？"}
  C -- 是 --> P1["P1 能用但会断<br/>收敛 + 兜底 + 上游要 API"]
  C -- 否 --> D{"有官方新路径？"}
  D -- 是 --> P2["P2 平滑迁移<br/>功能等价或更强"]
  D -- 否 --> E["不动<br/>已核对无弃用"]
```

关键一条：`tools.view` / `tools.schemas` 属于「upgrade-guide 列了移除」，但**语义没变、方法名变了**，正确的处置是按代探测而不是删除旧档。

### 1.1 `tools` 服务的真实代际矩阵（逐包实测）

| 版本 | 可见面 | 可收窄面 | 备注 |
| --- | --- | --- | --- |
| `0.2.2-rc.5` … `0.2.3-alpha.2` | `schemas(scope)` 公开；`view(scope)` 是 TS `private`、运行时在 prototype | `view(scope).restrictableNames` | 无顶层 `visible`/`names`/`getAll` |
| `0.2.3-alpha.3` 起 | `visible(scope)`（TS `private`）、`names(scope)`（TS `private`）、`getAll(scope)`（公开，过 root） | `names(scope).restrictable` | `schemas`/`view` 已删 |

证据：`npm pack` 后 `grep` 三份 `dsh-tools/lib/types/index.d.ts`（`0.2.2-rc.5`:110 只有 `schemas(`；`0.2.3-alpha.3`:129 `private visible`），以及 `0.2.2-rc.5/lib/index.js:464`、`:477`（`view(scope)` 里读 `restrictableNames`）。

**注意指南目录名 ≠ 生效版本**：这对方法的删除发生在 `0.2.3-alpha.3`，而 `docs/upgrade-guide/` 里那一篇挂在 `v0.2.3-alpha.2/` 目录下（指南随版本目录发布，描述的是该目录之后的一次移除）。按实际包核对：`0.2.3-alpha.2/lib/index.js` 仍同时有 `view()`、`schemas()`，装机 `0.2.3-alpha.3` 才只剩 `visible()`/`names()`/`getAll()`。

## 2. P0：已改

### 2.1 `getAll` 不再排在 `names().known` 之前

`getAll` 走 `selectRoot`（`dsh-tools/lib/types/index.d.ts:167`、`:206`），PTC root 只绑 `run_code`（`dsh-tools/lib/index.js:663`、`:670-672`）。它返回**非 `null` 的数组**，所以排在前面的档一旦命中，后面的档永远轮不到：

- 改前顺序：`visible` → `view().visible` → `schemas` → **`getAll`** → `names().known`
- 改后顺序：`visible` → `view().visible` → `schemas` → **`names().known`** → `getAll`

失效场景（改前）：顶层 `visible` 一旦不可用（抛错/缺失），PTC profile 上 `getAll` 回 `['run_code']`，`run_code` 没有 `mcp__` 前缀、解析不出 server 名 → 面板显示「这台 server 一个工具都没有」，而 `names().known` 里名字都在。

取舍：`known` 是 restriction 之前的全集，会**偏多**（含被挡掉的名字、含只有别的 Agent 的 inclusion 才可见的名字）；`getAll` 会**偏少**（PTC 下只剩程序入口）。面板的第一职责是让用户看见并关掉它，所以宁多不少。

回归测试：`tests/inventory/tools-face.spec.ts`「names().known 排在 getAll 之前：PTC root 只剩 run_code 时仍能列出 server」。

## 3. P1：能用，但宿主没有承诺

### 3.1 `tools.visible()` / `tools.names()` 是 TS `private`

`dsh-tools/lib/types/index.d.ts:129`、`:136` 都写了 `private`；插件用自定义结构类型 `McpToolFace` 绕过。这与 `tmp/compat-0.2.0-rc.2.md` 记的残余风险同源：类型收紧会打断编译，运行时存在不代表有承诺。

现状可接受之处：探测失败已按「未知代」降级并 warn（`toolNamesOf` 返回 `null`），面板不会变成 `internal`。缺口是**上游没有任何已发布的公开枚举 API**。

动作（未落地，需要上游配合）：

1. 向 DSH 提 issue：需要 `tools.listVisible(scope)`（`string[]` 或 `Map<string, ToolDefinition>`），理由是本插件只做展示与 deny 收窄，不需要 root 语义。
2. `engines.dsh` 已限 `<0.4.0-0`，不必再加区间。

### 3.2 `restrict` 的语义已经放宽（无需改动）

`dsh-tools/lib/types/index.d.ts:121`：`deny` 现在接受**尚无来源提供的名字**，`allow` 仍要求是继承面里的名字，`run_code` 两侧都拒（`dsh-tools/lib/index.js:578`）。

本插件的收敛判定仍在 `names(scope).restrictable` / `view(scope).restrictableNames`（`src/agent/hooks.ts` 用 `restrictableNamesOf` 当门），因为要区分「这个工具现在归我管」和「这个名字以后可能出现」；落地时不需要额外存在性预检。

## 4. P2

### 4.1 MCP 清单：`loader.entries()` ∪ `ctx.mcpManager`（已改）

插件原先只从 loader 行捞 server 名（`options.name === '@deepseek-ai/dsh-mcp-client'`，取 `config.serverName`）。

**这不是风格问题，是功能缺口**：`dsh-mcp-manager` 的 `Config.servers`（Settings 暴露的那条路径）挂在 manager 自己的 fiber 下，**不产生 loader 行**。只读 loader 会把这类 server 当成不存在——既不收窄它的工具，也不撤它的 prompt 段落。

| 方法 | 签名位置 | 本次用法 |
| --- | --- | --- |
| `list()` | `dsh-mcp-manager/lib/types/index.d.ts:88` | 取 `name`（`configured !== false`） |
| `watch(signal)` | `:105` | **已用**：`src/assembly.ts` 的 `watchManagerServers` 订阅它，名字集合变化时重落地 |
| `register(name, entry)` | `:92` | 未用（反向供给会把 server 生命周期收进本插件 fiber） |

实现：`src/assembly.ts` 的 `readConfiguredServers` = `readLoaderServerNames` ∪ `readManagerServerNames`，按首次出现去重；两处都 try/catch，读不到只少几行只读项。`list()` 里 `configured: false` 的是「条目已移除、实例没能确认关闭」的残留记录，必须排除。

**配置变化要能立刻生效**（`watchManagerServers`，`src/assembly.ts`）：`list()` 只保证「读的时候是最新的」，没人通知插件「该重读了」。Settings 新增/删除 server 既不发 `tools/change`（那个事件说的是工具注册表变了），也不产生 loader 行，所以必须订阅 `watch(signal)`。

三条判据（每条都有用例守）：

| 判据 | 做法 | 理由 |
| --- | --- | --- |
| 首个快照不回放 | 订阅前先 `readManagerServerNames(ctx)` 做基线，相等就跳过 | 否则每次插件加载都白做一次全量重落地（重写 prompt 段落 + 重算每个 live agent 的收窄面） |
| 只比名字集合，且**排序后**比较 | `serverNamesOfViews(views).sort().join('\u0000')` | `watch` 的推送时机是「状态或条目变化」（连接中 → 已连接），状态变化与可见性无关；用户在 Settings 里只调条目顺序也不该触发 |
| `configured: false` 不计入 | 复用 `serverNamesOfViews` 的过滤 | 残留清理记录会让「已删掉的 server」反复触发重落地、并重新出现在面板上 |

失败一律 fail-open：`get('mcpManager')` 读不到或没有 `watch`（老 profile / headless）时返回 no-op；流断开且非主动中止时 warn「新增/删除 server 需新会话生效」；`onChange` 抛错只 warn（重落地是收敛动作，不能反过来影响 manager 生命周期）。

### 4.2 按 Agent 精确供给工具（备选，暂不做）

`AgentToolRegistry` + `ctx.tools.include()` + `set(agent, names)`（`dsh-tools/lib/types/agent-tools.d.ts:27`、`index.d.ts:95`）可以让「某 Agent 只看见这几个工具」。`restrict` 只能遮不能加。当前策略模型是「全局默认开、按 Agent 关」，用 `restrict` 是正确表达，记录此路径备查。

### 4.3 客户端三件事（已改）

| 项 | 改动 | 依据 |
| --- | --- | --- |
| 包根导入 | `src/client/parts.tsx:2` → `'@deepseek-ai/dsh-client-ui-primitives/client'`；`tsconfig.json` paths 键、`vitest.config.ts` alias 键、`tsdown.config.ts` 的 `CLIENT_NEVER_BUNDLE` 同步改 `/client` | 宿主**全部 75 个** client 产物无一例外 `require(".../ui-primitives/client")`；包根 `lib/index.js` 只有 797 B（空 apply 的 Host 入口）。`dsh-client-modules/lib/client.js` 的 `resolveModuleId` 对未登记 specifier 走 `stripClientSuffix`（`endsWith('/client')` 就切掉），所以 `/client` 在浏览器侧归一到包 id 可解析 |
| React | peer `^18.2.0` → `^19.3.1`（`package.json:52`）；devDeps `react`/`react-dom` → `^19.3.1`、`@types/react`/`@types/react-dom` → `^19.3.0`；实际装到 19.3.1 / 19.3.1 / 19.3.3 / 19.3.0 | 宿主提供 React 19.3 且**不再支持 18**。仓库里没有 `JSX.Element` 裸用法、`useRef` 也都带初值，`preset-19` codemod 无改动（`typecheck` 直接过） |
| 声明面 | `dsh.client.inject` 追加 `@deepseek-ai/dsh-client-ui-primitives`（`package.json:76-81`）；**peer 不补** | 运行期真的 import 了它，`inject` 决定它先于本插件装载。官方包没有一个把 `ui-primitives` 写进 peerDependencies（都只写 `inject`），跟进官方做法 |

顺带两个只有实测才知道的事实（写进注释与测试，避免以后被"顺手改回去"）：

- 前端静态种子表只剩 **8 项**（`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、`zod`、`@tanstack/react-virtual`、`@deepseek-ai/dsh-client-store`）。`ui-slots`/`ui-primitives`/`ui-dockkit` 已改成 `dsh.client.immediately: true` 的**动态插件包**（`prefetchImmediateTier` 装载），所以「能在种子表里查到才算可用」这条旧判据已失效。
- **StrictMode 是否重放挂载期 effect，在 RTL + React 19.3.1 下探针结论不一致**：一个只有 `useEffect(…, [])` 的探针看到 `setup, cleanup, setup`（确实重放），同一个树里放 `usePolicyPanel` 却只调了一次 `load`。拿不准的行为不能当测试前提，所以 `tests/client/panel-state.spec.tsx` 里原来那条「重放会读两次」的用例**不保留**，改用两条与 React 版本无关的护栏：StrictMode 下能正常加载，以及一次在途读取被 `refresh()` 顶掉（测 hook 自己的 `current` 守卫；变异验证：把 `if (current && alive.current)` 改成只判 `alive.current` 即红）。
- `usePolicyPanel` 的读取 effect 依赖是 `[nonce, load, refresh]`（`src/client/panel-state.ts:159`）⇒ 调用方若把 `load` 写成内联箭头，每次渲染换 identity，会变成**无限重读**（探针实测 1186 次）。这是调用方契约，写进 `docs/dsh-runtime-facts.md` §10，产品代码未改。

### 4.4 段落退役通知：`retirement` 必须非空（已改）

`PromptSection` 有两条互不替代的通知路径（`dsh-system-prompt/lib/types/index.d.ts`）：

| 字段 | 触发条件 | 空串的后果 |
| --- | --- | --- |
| `replacement`（`:85`） | 同名注册仍在、committed 文本变了 | 空串 = **静默**（本插件已用） |
| `retirement`（`:87`） | 一个同名可见注册都不剩 | 空串 = 注册时**抛错**：`TypeError: retirement for prompt section "…" requires nonempty literal text`（`lib/index.js:483`） |

不传 `retirement` 时宿主用默认文案 `The earlier instructions from mcp:<server> no longer apply.`（`lib/index.js:636`）——把内部段落名写进 prompt，与「被隐藏的 server 不留任何字样」直接冲突。

所以本插件给一句不含 server 名、不含内部段落名的通用文案：`This MCP server is no longer available.`（`src/agent/prompt.ts` 的 `RETIREMENT_NOTICE`）。

触发窗口：隐藏期间那个 server **自己也被卸载/禁用**（`mcp-client` 实例消失），而我们又持有一个覆盖注册。这时那段覆盖注册是「最后一个同名可见注册」，它被销毁时宿主按它的 `retirement` 发通知。

**代际限制（已由 `engines.dsh` 下界关掉）**：`retirement` 是 `0.2.3-alpha.1` 才加的字段。`npm pack @deepseek-ai/dsh-system-prompt@0.2.2-rc.5` 里 `grep retirement` = 0 次，`lib/index.js:255-257` 只校验 `order`；在那一代上插件传的 `retirement` 被静默忽略，真到退役那一步仍会印宿主默认的 `The earlier instructions from mcp:<server> no longer apply.`。本插件的 `engines.dsh` 下界已是 `>=0.2.3-alpha.1`，所以这个字段在**所有声明支持的宿主上都生效**，无需额外兜底。

## 5. 已核对、不需要动

| 面 | 调用点 | 宿主现状 |
| --- | --- | --- |
| `sessionQuery.observeSession(id, { projectionMode })` | `src/routes/session.ts` | `dsh-session-query/lib/types/index.d.ts:56`、`observation.d.ts:43`，无弃用。注意 `inspectSession` 已在 0.2.2-rc.5 移除，插件未用 |
| `skills.register` / `snapshot` / `get` | `src/agent/skills.ts`、`src/inventory/skills.ts` | `dsh-skill/lib/types/index.d.ts:258`、`:275`，无弃用；`invocation.modelInvocable` 仍是遮蔽判据（`:40`） |
| `agents.get` / `list` | `src/routes/session.ts` | 无弃用 |
| `slots.inject` / `slots.register` | `src/client/index.tsx` | `dsh-client-ui-renderer/lib/types/client/registry.d.ts:111` |
| `layout.selectPanel` | `src/client/index.tsx` | `dsh-client-ui-layout/lib/types/client/service.d.ts:32` |
| `locale.register` / `bind` | `src/client/index.tsx` | 无弃用 |
| `connection.fetch.register`（Fetch 形） | `src/routes/register.ts` | `dsh-client-connection/lib/types/rpc.d.ts:138`，形状未变 |
| `writeFileAtomic` / `withFileLock` | `src/policy/store.ts` | `dsh-atomic-write/lib/types/index.d.ts:47`、`:98` |
| `dshHomePath` | `src/policy/paths.ts` | `dsh-home-paths/lib/types/index.d.ts:79` |
| `agent/created`、`agent/disposed`、`skills/change`、`tools/change` | `src/agent/hooks.ts` | 无弃用；`tools/change` 在 `setRoot` 选择时也会发 |
| `systemPrompt.section(def, agent)` + `sectionOrder(name, agent)` | `src/agent/prompt.ts` | 第二参是本插件适配层的约定，宿主只吃一个参（`dsh-system-prompt/lib/types/index.d.ts:299`）。`getSectionOrder`（`:305`）的 d.ts 写 `number`，但运行时是查表 `SECTION_ORDERS[name]`（`lib/index.js:503`），未知名返回 `undefined` ⇒ 适配层转成 `null`、调用方退化 `0` 的分支是**活的**。插件只用 `MCP_SERVERS`（`:190` 常量 `3100`）故当前不会踩到 |

## 6. 本次落地（2026-11-29）

| 步 | 内容 | 结果 |
| --- | --- | --- |
| 1 | `toolNamesOf` 里 `getAll` 挪到 `names().known` 之后 | `src/inventory/mcp.ts`；新增回归测试 |
| 2 | 覆盖段落补 `retirement` 通用文案 | `src/agent/prompt.ts`；`tests/agent/prompt.spec.ts` 断言两句都不含 `mcp:` |
| 3 | `readConfiguredServers` 并入 `ctx.mcpManager.list()` | `src/assembly.ts`；新增 2 条测试（合并去重 / `configured: false` 排除 / `list()` 抛错） |
| 4 | 字段改名 `loaderServers` → `configuredServers`（语义已不止 loader） | src 与 tests 共 10 文件、37 处 |
| 5 | 客户端三件事（`/client` 子路径、React 19、`dsh.client.inject`） | §4.3；`tests/client/bundle.spec.ts` 断言产物里 `require(".../client")` 且不含测试替身 |
| 6 | `mcpManager.watch(signal)` 驱动重落地 | `src/assembly.ts` 的 `watchManagerServers`；`tests/assembly.spec.ts` 新增 5 条（基线不回放 / 状态变化不触发 / 顺序变化不触发 / 删除触发 / 残留记录不计 / 释放后静默） |
| 7 | `apply 接线` 用例的 `ctx.effects.length` 3 → 4 | 新增的 watch 订阅是第四条 effect |
| 8 | watch 基线只在 `onChange()` **成功之后**推进；`traceWatch` 写失败一次性 `emitWarning` 后停用 | 此前 `last = next` 早于 `await`，一旦重落地抛错，同一名字集合此后永久跳过（warn 里「下次推送时重试」不成立）。`tests/assembly.spec.ts` 新增变异可验证用例 |
| 9 | `watchCtx` 替身收下并转发 `inject` 回调返回的 disposer；新增「manager 被替换时旧订阅中止、新订阅接管」 | 每代一个 `AbortController` 这条边此前无用例覆盖 |
| 10 | 可收窄集为 `[]`（确定空）与 `null`（读不到）分道 | `tests/agent/hooks.spec.ts` 新增用例：`[]` ⇒ 释放旧 restriction 且不报警；`null` ⇒ 整轮不落地 |
| 11 | 注释与文档里的归因/文案更正 | `src/inventory/mcp.ts` 的 `visible` 不经 root、`schemas` 是 alpha.3 才删；`src/routes/handlers.ts:236` 的 warn 不再只说 loader；`src/agent/hooks.ts` 补「watch 是第二条不经事件的入口」；`tests/client/panel-state.spec.tsx` 不再假设 StrictMode 重放 |

验证：`pnpm run typecheck` 通过；`pnpm run build` 通过（`lib/index.js` 141.96 kB、`lib/client.js` 80 535 B）；`pnpm test` **25 个文件 485 条全绿**。真机验证见 §8。

## 8. 真机验证（2026-11-29，隔离 web 实例）

重启日常 profile 会杀掉当前会话所在的进程，因此验证在**复制出来的 home** 上进行：
`DSH_HOME=/tmp/dsh-verify` + `dsh --profile web --no-open --port 3099`。做法与四个接口事实见
`docs/dsh-runtime-facts.md` §11。

| 项 | 结果 | 证据 |
| --- | --- | --- |
| 插件真机装载 | ✅ | 启动日志无 `skipping … bundle`；`/api/skill-scope/global` 返回本插件的信封 |
| 四条路由可达 | ✅ | `POST /api/skill-scope/global` → 200 + `{ok:true}`；`POST …/workspace` 对假会话回 `{code:'unknown-session'}` |
| MCP 清单读真数据 | ✅ | 3 台 server（`codegraph` / `gbrain` / `stitch`，均来自 loader 行）+ 一台探针 `register()` 进来的 |
| 客户端产物 | ✅ | `__DSH_BOOT__` 里 `entry.inject` 已含 `@deepseek-ai/dsh-client-ui-primitives`；`/plugins/??…/client.js&rev=…` 取回的内容含 1 处 `require("…/client")`、0 处包根。**字节数比磁盘产物多 47 B**（复验：下发 80 582 B vs `lib/client.js` 80 535 B）——差的是宿主追加的尾部 `;\n//# sourceMappingURL=??@dotdance/dsh-skill-scope/client.js.map&rev=…`，正文逐字节相同；同目录的 `.map` 也取得到（135 533 B，`/plugins/??…/client.js.map&rev=…`） |
| 配置变化驱动重落地 | ✅（修复后） | 运行中 `mcpManager.register('probe-watch')` → trace：`push names=[probe-watch] changed=true` → `relaunched` |

复验（同日，`rev=d84cecf5cb29` 的构建）：装载、四条路由、清单（3 台 server / 174 条 skill）、
客户端产物、watch trace（`subscribe: watch=present` → `stream opened` → `push names=[] changed=false`）
逐项复现，启动日志无 unhandled / `TypeError`。

**真机当场抓到一个单测照不出的缺陷**：`watchManagerServers` 原来在 `assemble()` 里同步
`ctx.get('mcpManager')`，而本插件排在 `mcp-manager` **之前**装配 —— 实测 `manager=undefined watch=absent`，
订阅静默不建立（单测替身直接返回 manager，所以 483 条全绿）。改为 `ctx.inject(['mcpManager'], …)`
订阅后建立成功；`tests/assembly.spec.ts` 的替身补上同步 `inject`，并把「待注入项 1 条」改为 2 条
（`connection` + `mcpManager`）。这条缺陷正是「先测量再动手」的价值：现象是「功能像实现了」，
没有任何报错。

装配侧的可观测性：`ctx.logger.info` 在 `dsh web` 常驻形态下**不进 stdout**，因此加了环境变量门控的
`DSH_SKILL_SCOPE_TRACE=<文件>`（`src/assembly.ts` 的 `traceWatch`，未设变量时零成本静默）。

## 7. 残余风险

1. DSH 未发布 0.3/0.4，也没有公开 roadmap；本清单的「即将废弃」全部基于已发布版本的 d.ts、upgrade-guide 与包文档，不含上游未来意图。
2. `tools.visible`/`names`/`private view` 三处都是 TS `private`。若上游改成真正 internal 或删掉，插件会退化到「未知代」（有 warn，不崩）；`0.2.2-rc.5` 上失去 `view()` 就等于失去收窄能力。
3. `mcpManager` 只核对了 web-app（`cordis.patch.yml:164`）与 sdk-app（`:127-128`）两份挂载；headless profile 未实测。代码里 `get('mcpManager')` 读不到时返回空数组，不会抛。
4. `retirement` 只覆盖「段落彻底消失」这一路，且是**通用文案**：若将来要按 server 发不同的退役说明，需要重新设计（且仍不能为空串）。代际风险已关闭：`engines.dsh` 下界为 `>=0.2.3-alpha.1`，而 `retirement` 正是从该版本起存在，声明支持的宿主一律生效。
5. React 19 已装、客户端产物已确认真机可下发（§8），但**没有真机渲染验证**：没有浏览器断言面板真的画出来了，slot 渲染与主题钩子（`useTheme` 等）未实测。
6. `watchManagerServers` 只对 **manager 的 server 清单**敏感。用户在 `~/.dsh/cordis.patch.yml` 里增删 `mcp-client` 行仍需重启（loader 行在启动时确定），这类变更不会触发流——`list()` 会把它们带出来，但没人通知。
7. `watch` 的首个快照被当作基线丢弃：若用户在「订阅完成」与「首个快照到达」之间立刻改配置，那一次变化不会被重落地（下一次变化会补上）。宿主 `lib/index.js:273-300` 的第一个 `yield this.list()` 是在首次 `next()` 内同步求值，窗口比微任务级还窄，实际不可达。
8. 真机验证跑在**复制出来的 home** 上：本例的 `mcpManager` 里没有 `Config.servers`（3 台 server 全部来自 loader 行），所以「Settings 路径」的 server 与 `configured: false` 残留记录仍只有单测覆盖；日常 profile 尚未在有会话的情况下重启验证。
9. `usePolicyPanel` 的读取 effect 依赖 `[nonce, load, refresh]`：调用方把 `load` 写成内联箭头就会无限重读（探针实测 1186 次）。当前调用方都传稳定引用，未改产品代码；这是调用方契约，已记入 `docs/dsh-runtime-facts.md` §10。
10. 探测链的最后一档 `names(scope).known` 是 `restrict` **之前**的全集（含本插件自己挡掉的名字）。当前没问题（`0.2.3-alpha.3` 上第一档 `visible` 就命中；旧代命中 `schemas`），但若上游哪天删掉前四档，只剩 `known` 时被隐藏的名字会重新出现在面板上——`deny` 仍与 `restrictable` 取交集，不会抛错，所以这是**显示回退**而不是崩溃。

## 下一步读什么

- 宿主工具面细节与逐行证据：`docs/dsh-runtime-facts.md` §2
- 0.2.0-rc.2 兼容核对与既有残余风险：`tmp/compat-0.2.0-rc.2.md`
- 上游原文：`/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/docs/upgrade-guide/v0.2.3-alpha.2/tool-registry-roots/guide.zh.md`、`client-packages-dynamic-plugins/guide.zh.md`、`react-19-client-runtime/guide.zh.md`
