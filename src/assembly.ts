import { PolicyStore as Store, type LockLike, type PolicyStore } from './policy/store.ts'
import { AgentStates } from './agent/state.ts'
import { installAgentHooks, type HookContextLike, type HookDeps } from './agent/hooks.ts'
import { agentService, readAgentRef, type AgentServiceName, type ServiceGetter } from './agent/lookup.ts'
import type { SkillsServiceLike } from './inventory/skills.ts'
import type { ScopedSkillsFace } from './agent/skills.ts'
import type { ScopedToolsFace } from './agent/mcp.ts'
import type { ScopedPromptFace } from './agent/prompt.ts'
import type { ConfiguredServer, McpToolFace } from './inventory/mcp.ts'
import { registerRoutes, type FetchRegisterFace } from './routes/register.ts'
import type { RouteDeps } from './routes/handlers.ts'
import { asRecord, readFunction } from './shared/unknown.ts'
import { appendFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'

/**
 * 可选追踪：设了 `DSH_SKILL_SCOPE_TRACE=<路径>` 才写文件，否则完全静默。
 *
 * 用同步 `appendFileSync` 是因为事件顺序是这段追踪唯一的价值，异步排队会打散「先订阅后推送」的证据。
 * 写失败第一次报 `process.emitWarning` 后整体停用，避免「开关生效了却一个字没写」。
 */
let traceFailed = false
function traceWatch(line: string): void {
  if (traceFailed) return
  const path = process.env['DSH_SKILL_SCOPE_TRACE']
  if (path === undefined || path === '') return
  try {
    appendFileSync(path, `${new Date().toISOString()} watch ${line}\n`)
  } catch (error) {
    // 追踪失败不能影响装配，但也不能假装写成功了。
    traceFailed = true
    process.emitWarning(
      `dsh-skill-scope: DSH_SKILL_SCOPE_TRACE 写入失败，追踪已停用：${String(error)}`,
    )
  }
}

/**
 * Host 半边的装配。
 *
 * 单独成模块：`src/index.ts` 的 `apply()` 拿到的 `Context` 是 cordis 的服务注入代理，读未在
 * `inject` 声明的服务属性会抛错，`ctx.get(name)` 才是可选依赖的读法。这里集中「怎么从宿主 ctx
 * 取服务」，其余模块只依赖结构性最小面，可被纯对象替身直接驱动。
 *
 * 装配顺序有依赖：先建 `PolicyStore` 与 `AgentStates`（纯内存），再装 Agent 钩子（订 `agent/created`、
 * `agent/disposed`、`skills/change`、`tools/change`（后两个是斜杠）与 `session/event`），最后用
 * `ctx.inject(['connection'], …)` 注册
 * 路由，headless profile 没有 `connection` 时只跳过路由。
 *
 * `inject = ['skills','tools','agents']` 是硬依赖；`connection` / `sessionQuery` / `agentPresets`
 * 可选，缺了只降级对应功能。
 */

/** 装配所需的宿主 ctx 最小面。**只声明本模块真正调用的成员。** */
export interface AssemblyContext extends ServiceGetter {
  readonly [Context.root]?: object
  on(event: string, listener: (...args: never[]) => unknown): () => void
  effect(callback: () => unknown): unknown
  /**
   * 回调**可以返回 disposer**，这条返回值是「服务 churn 不重复注册」的全部依靠：cordis 先调旧
   * disposer 再重跑回调，不 return 就没有收手时机，同 path 二次注册会被宿主 `webserver` 以
   * `duplicate exact route` 拒绝。返回值类型必须显式写出，写成 `() => void` 会让 `tsc` 对「删掉
   * return」失明。
   */
  inject(names: readonly string[], callback: () => () => unknown): void
  logger: { info(message: string): void; warn(message: string): void }
}

/**
 * 读**已配置**的 MCP server（只读）。以 `mcpManager.list()` 为主，loader 行兜底：
 *
 * - manager 给出主要名册（Settings 暴露的 `Config.servers` 挂在 manager 自己 fiber 下、不产生
 *   loader 行，只读 loader 会把它们当成不存在）；`configured: false` 是已移除但清理失败的残留，
 *   必须排除。
 * - loader 行的 `@deepseek-ai/dsh-mcp-client` 只补 manager 没给出的名字（manager 未挂载，或
 *   该行不在 `list()` 里），并给同名条目补上 `toolLoading` 元数据。
 *
 * 任一来源读不到就少几行只读项，**绝不抛错**：异常冒到路由层会让整条接口变成「路由处理失败」。
 */
export function readConfiguredServers(getter: ServiceGetter): () => Promise<ConfiguredServer[]> {
  return async (): Promise<ConfiguredServer[]> => {
    const loaderServers = readLoaderServers(getter)
    const loaderByName = new Map(loaderServers.map((server) => [server.name, server]))
    const managerLoading = readManagerToolLoadings(getter)
    const ordered = new Map<string, ConfiguredServer>()
    for (const name of readManagerServerNames(getter)) {
      if (ordered.has(name)) continue
      const toolLoading = loaderByName.get(name)?.toolLoading ?? managerLoading.get(name) ?? null
      ordered.set(name, { name, toolLoading })
    }
    for (const server of loaderServers) {
      if (ordered.has(server.name)) continue
      ordered.set(server.name, server)
    }
    return [...ordered.values()]
  }
}

/** loader 行里的 MCP client server；`loader` 缺失或形状不符时返回空数组。 */
function readLoaderServers(getter: ServiceGetter): ConfiguredServer[] {
  try {
    const loader = getter.get('loader')
    const entries = readFunction(loader, 'entries')
    if (entries === null) return []
    const rows = entries.call(loader) as unknown
    if (rows === null || typeof rows !== 'object' || typeof (rows as Iterable<unknown>)[Symbol.iterator] !== 'function') {
      return []
    }
    const servers: ConfiguredServer[] = []
    for (const entry of rows as Iterable<unknown>) {
      const options = asRecord(asRecord(entry)?.['options'])
      if (options === null) continue
      if (options['name'] !== '@deepseek-ai/dsh-mcp-client') continue
      const config = asRecord(options['config'])
      const serverName = config?.['serverName']
      if (typeof serverName !== 'string' || serverName === '') continue
      const toolLoading = config?.['toolLoading'] === 'on-demand' ? 'on-demand' : 'eager'
      servers.push({ name: serverName, toolLoading })
    }
    return servers
  } catch {
    // loader 不可读只少几行只读项，不影响可关闭项的正确性；绝不抛错。
    return []
  }
}

/** `mcpManager.list()` 里仍被配置的 server 名；manager 未挂载时返回空数组。 */
function readManagerServerNames(getter: ServiceGetter): string[] {
  try {
    const manager = getter.get('mcpManager')
    const list = readFunction(manager, 'list')
    if (list === null) return []
    return serverNamesOfViews(list.call(manager))
  } catch {
    // manager 不可读同上：少几行只读项，绝不抛错。
    return []
  }
}

/**
 * manager 自己管的 server 的 `toolLoading`：Settings 写的 `Config.servers` 挂在 manager 下，
 * 只有 `config.servers.get()` 能读到；`list()` 视图不含这个字段。读不到返回空表。
 */
function readManagerToolLoadings(getter: ServiceGetter): Map<string, ConfiguredServer['toolLoading']> {
  const loadings = new Map<string, ConfiguredServer['toolLoading']>()
  try {
    const manager = asRecord(getter.get('mcpManager'))
    const config = asRecord(manager?.['config'])
    const servers = asRecord(config?.['servers'])
    const get = readFunction(servers, 'get')
    if (get === null) return loadings
    const entries = asRecord(get.call(servers))
    if (entries === null) return loadings
    for (const [name, entry] of Object.entries(entries)) {
      const toolLoading = asRecord(entry)?.['toolLoading']
      if (toolLoading === 'eager' || toolLoading === 'on-demand') loadings.set(name, toolLoading)
    }
  } catch {
    // manager 配置不可读只少几行提示，绝不抛错。
  }
  return loadings
}

/** 从 `list()` / `watch()` 的视图数组里取 server 名，跳过 `configured === false` 的残留记录。 */
function serverNamesOfViews(views: unknown): string[] {
  if (!Array.isArray(views)) return []
  const names: string[] = []
  for (const view of views) {
    const record = asRecord(view)
    if (record === null) continue
    if (record['configured'] === false) continue
    const name = record['name']
    if (typeof name === 'string') names.push(name)
  }
  return names
}

/**
 * 订阅 `mcpManager.watch(signal)`，在**配置的 server 名集合**变化时回调一次。
 *
 * 必要性：只读函数保证读到的是最新值，但没人告诉插件该重读了。Settings 里增删 MCP server 只改
 * manager 的 `Config`，既不产生 loader 行也不发 `tools/change`（那是工具注册表事件），没有这条边
 * 就要等新会话才生效。只在名字集合真的变了才落地：`watch()` 也推「连接中 → 已连接」这类与可见性
 * 无关的变化，而重落地要重写 prompt 段落、重算每个 live agent 的收窄面；首个快照作基线，相等不回调。
 *
 * **必须用 `ctx.inject(['mcpManager'], …)` 订阅**：本插件在 profile 里排在 `mcp-manager` 之前装配，
 * 同步 `ctx.get('mcpManager')` 永远读到 `undefined`，订阅会静默不建立。取不到 manager 或它没有
 * `watch` 时返回 no-op；`onChange` 异常只 warn，不能反过来影响 manager 生命周期。
 */
export function watchManagerServers(ctx: AssemblyContext, onChange: () => Promise<void>): () => void {
  // 每次订阅都有自己的 controller：共用 signal 时，旧的一 abort 新的也跟着哑掉。
  const controllers = new Set<AbortController>()
  ctx.inject(['mcpManager'], () => {
    const manager = asRecord(ctx.get('mcpManager'))
    const watch = readFunction(manager, 'watch')
    traceWatch(`subscribe: watch=${watch === null ? 'absent' : 'present'}`)
    if (watch === null) return () => {}

    const controller = new AbortController()
    controllers.add(controller)
    // 比较键排序：`watch()` 推的是配置文档顺序的全量列表，调条目顺序不改变可见性。
    const key = (views: unknown): string => serverNamesOfViews(views).sort().join('\u0000')
    let last = readManagerServerNames(ctx).sort().join('\u0000')
    void (async () => {
      try {
        const stream = watch.call(manager, controller.signal) as AsyncIterable<unknown>
        traceWatch('stream opened')
        for await (const views of stream) {
          const next = key(views)
          traceWatch(`push: names=[${serverNamesOfViews(views).join(',')}] changed=${next !== last}`)
          if (next === last) continue
          try {
            await onChange()
            // **成功之后才推进基线**：抛错时 `last` 保持旧值、下次推送重试；先推进再回调会把
            // 一次失败永久标成「已落地」。
            last = next
            traceWatch('relaunched')
          } catch (error) {
            ctx.logger.warn(
              `dsh-skill-scope: MCP server 配置变化后重新落地失败（下次推送时重试）：${String(error)}`,
            )
          }
        }
      } catch (error) {
        // 中止是自己主动收手，不是异常；其余情况说明订阅断了，配置变化不再即时生效。
        if (!controller.signal.aborted) {
          ctx.logger.warn(
            `dsh-skill-scope: 订阅 mcpManager 配置变化失败，新增/删除 server 需新会话生效：${String(error)}`,
          )
        }
      }
    })()
    return () => {
      controllers.delete(controller)
      controller.abort()
    }
  })
  return () => {
    for (const controller of controllers) controller.abort()
    controllers.clear()
  }
}

/** 取 `fetch.register` 面。`connection` 是可选服务，**用 `ctx.get` 读**（读属性会抛错）；拿不到返回 `null`。 */
function readFetchRegister(ctx: AssemblyContext): FetchRegisterFace | null {
  const connection = asRecord(ctx.get('connection'))
  if (connection === null) return null
  const fetchFace = asRecord(connection['fetch'])
  if (fetchFace === null) return null
  const register = readFunction(fetchFace, 'register')
  if (register === null) return null
  return {
    register: (spec) => register.call(fetchFace, spec) as () => Promise<void>,
  }
}

/**
 * 造一个**按 Agent 惰性解析作用域**的服务面代理（skill 注册面与工具收窄面同形）。
 *
 * 必须推迟到每次调用：`dsh-skill` 的 `register()` 用 `scopeOf(this.ctx)` 决定落到哪一层，作用域由
 * **被调用的服务实例**决定，注册期还不知道是哪个 agent；三个面除服务名与方法名外逐段相同，用一份
 * 实现参数化。取不到服务时抛给 swap 保留旧句柄，外层记录警告。**绝不能**让 `agent/created` 的监听器抛错（抛错会让
 * 会话创建失败），降级的是功能。
 */
function makeScopedService(
  getter: ServiceGetter,
  serviceName: AgentServiceName,
  methodName: 'register' | 'restrict' | 'section',
): (argument: unknown, agent?: unknown, resolved?: unknown) => () => void {
  return (argument, agent, resolved) => {
    const target = resolved ?? readScopedService(getter, agent, serviceName)
    const method = readFunction(target, methodName)
    if (!method) throw new Error(`Agent 作用域的 ${serviceName} 服务缺少 ${methodName}`)
    const dispose = method.call(target, argument)
    if (typeof dispose !== 'function') throw new Error(`${serviceName}.${methodName} 未返回释放函数`)
    return dispose as () => void
  }
}

/** skill 注册面（`register(skill, agent)`）。 */
function makeScopedSkills(getter: ServiceGetter): ScopedSkillsFace {
  const register = makeScopedService(getter, 'skills', 'register')
  return { register }
}

/** MCP 收窄面（`restrict({ deny }, agent)`），与 skill 侧同形。 */
function makeScopedTools(getter: ServiceGetter): ScopedToolsFace {
  const restrict = makeScopedService(getter, 'tools', 'restrict')
  return { restrict }
}

/**
 * prompt 段落面（`section(definition, agent)` + `sectionOrder(name, agent)`）。
 *
 * `sectionOrder` 是本插件唯一从宿主**读值**的方法：`order` 必须取自 `getSectionOrder`，硬编码宿主
 * 常量会在 `SECTION_ORDERS` 调整后静默错位。读不到返回 `null`，调用方退化为 `0`。
 */
function makeScopedPrompt(getter: ServiceGetter): ScopedPromptFace {
  return {
    resolve: agent => readScopedService(getter, agent, 'systemPrompt'),
    section: makeScopedService(getter, 'systemPrompt', 'section'),
    sectionOrder: (name, agent, resolved) => {
      const target = resolved ?? readScopedService(getter, agent, 'systemPrompt')
      const read = readFunction(target, 'getSectionOrder')
      if (read === null) return null
      try {
        const value = read.call(target, name) as unknown
        return typeof value === 'number' && Number.isFinite(value) ? value : null
      } catch {
        return null
      }
    },
  }
}

/**
 * 按 Agent 取一个服务实例：preset 隔离实现优先，再试 agent 自己的 ctx，最后根 ctx。
 *
 * preset 可以把 `skills`/`tools`/`systemPrompt` isolate 进自己的 realm，根 `ctx.get` 读不到；
 * `agentService` 用 `agentPresets.serviceFor` 找到隔离实现并用 `getTraceable` 绑回 agent.ctx，
 * 这样 `register`/`restrict`/`section` 的 `scopeOf(this.ctx)` 才落在 agent 层。
 * `agent` 形状不符时返回 `null`，由调用方降级。
 */
function readScopedService(getter: ServiceGetter, agent: unknown, serviceName: AgentServiceName): unknown {
  const ref = readAgentRef(agent)
  if (ref === null) return null
  try {
    return agentService(getter, ref, serviceName) ?? null
  } catch {
    return null
  }
}

/** 装配的产物。 */
interface Assembly {
  store: PolicyStore
  states: AgentStates
  disposeHooks: () => void
  disposeRoutes: () => Promise<void>
  /**
   * 「策略保存后立刻重新落地」入口：保存走 `PolicyStore.writeLocked`（`writeFileAtomic` +
   * `withFileLock`），不发 `skills/change` / `tools/change`，所以必须由保存成功的一方显式调用。
   * 实现方吞掉异常只 warn，不能把「策略已写入磁盘」回报成保存失败。
   */
  reapplyAfterSave: () => Promise<void>
  /** 插件装配后重新覆盖所有当前 live Agent，恢复热重载前释放的状态。 */
  reapplyLiveAgents: () => Promise<void>
}

/** `assemble` 的可注入依赖；缺省时用真实实现。生产只传 `ctx`。 */
interface AssembleDeps {
  store?: PolicyStore
  lock?: LockLike
}

/**
 * 装配 Host 半边，返回可释放的句柄（`disposeHooks` / `disposeRoutes`）。
 *
 * **失败一律 fail-open**：可选环节（loader / connection / sessionQuery）不可用时只降级并 warn，
 * 不让插件加载失败。只有硬依赖缺失（`skills` / `tools` / `agents`）才算错，那由 `inject` 保证不会发生。
 */
export function assemble(ctx: AssemblyContext, deps: AssembleDeps = {}): Assembly {
  const store = deps.store ?? new Store({ logger: ctx.logger, ...(deps.lock === undefined ? {} : { lock: deps.lock }) })
  const states = new AgentStates(ctx[Context.root])

  const skills = ctx.get('skills') as SkillsServiceLike | undefined
  const tools = ctx.get('tools') as McpToolFace | undefined

  // 硬依赖缺失时只 warn 不抛错：`inject` 已保证到场，但测试替身与降级 profile 可能不带。
  const safeSkills: SkillsServiceLike = skills ?? { snapshot: async () => ({ skills: [], complete: false }) }
  // 空对象而不是造一代假面：`McpToolFace` 成员全部可选（宿主跨代漂移），缺省即「本代一个都没有」。
  const safeTools: McpToolFace = tools ?? {}

  const configuredServers = readConfiguredServers(ctx)
  const isHmrReloading = (): boolean => {
    try {
      // 可选服务可能在插件装配后才启用，卸载时读取当前事务。
      const executing = asRecord(ctx.get('hmr'))?.['executing']
      return readFunction(executing, 'getStore')?.call(executing) === true
    } catch {
      return false
    }
  }

  // --- Agent 钩子：创建、清单变化与插件装配后的存量恢复都会落地 ---
  const hookCtx: HookContextLike = {
    on: (event, listener) => ctx.on(event, listener as (...args: never[]) => unknown),
    effect: (callback) => ctx.effect(callback),
    logger: ctx.logger,
  }
  const hookDeps: HookDeps = {
    store,
    states,
    getService: ctx,
    skills: safeSkills,
    tools: safeTools,
    configuredServers,
    // 三个 scoped 面都按 agent 惰性解析：注册期还不知道 agent（见 makeScopedService）。
    scoped: makeScopedSkills(ctx),
    scopedTools: makeScopedTools(ctx),
    prompt: makeScopedPrompt(ctx),
    logger: ctx.logger,
    isHmrReloading,
  }
  const disposeHooks = installAgentHooks(hookCtx, hookDeps)

  // 保存后重新落地的**尽力而为**包装：两个保存路由需要同一份语义。失败只 warn，策略**已经**落盘。
  const reapplyAfterSave = async (): Promise<void> => {
    try {
      await disposeHooks.reapply()
    } catch (error) {
      ctx.logger.warn(`dsh-skill-scope: 保存后重新落地失败（策略已写入，下一回合重试）：${String(error)}`)
    }
  }

  // 配置变化驱动：与 `reapplyAfterSave` 分开写，那条的 warn 文案说「保存后」，混用会误报成保存路径。
  ctx.effect(() =>
    watchManagerServers(ctx, async () => {
      ctx.logger.info('dsh-skill-scope: MCP server 配置变化，重新落地可见性')
      await disposeHooks.reapply()
    }),
  )

  // --- 路由：connection 可选嵌套注入 ---
  const routeDeps: RouteDeps = {
    store,
    states,
    skills: safeSkills,
    tools: safeTools,
    configuredServers,
    logger: ctx.logger,
    // `resolveSession` 只需 `get` + `logger.warn`，`ctx` 本身即满足该接口。
    ctx,
    // 保存路由写入成功后调用，补齐「策略变化由保存驱动」这条边。
    reapplyAfterSave,
  }

  let disposeRoutes: () => Promise<void> = async () => {}
  ctx.inject(['connection'], () => {
    const fetchRegister = readFetchRegister(ctx)
    if (fetchRegister === null) {
      ctx.logger.warn(`dsh-skill-scope: connection 服务在册但没有 fetch.register，路由未注册（策略仍生效）`)
      // 类型要求回调必须返回 disposer（见 `AssemblyContext.inject`）：fail-open 分支返回 no-op。
      return () => {}
    }
    const release = registerRoutes(ctx, routeDeps, fetchRegister)
    /*
     * **必须 return 这个释放函数**：cordis 在服务 churn 时先调旧 disposer 再重跑回调，
     * 不 return 就等于同 path 二次注册，宿主 webserver 直接抛 `webserver: duplicate exact route`。
     * 幂等包一层是因为 `src/index.ts` 的 effect 卸载时也会调它，可能撞在一次卸载上。
     * `released` **必须留在回调体内**：每次 churn 都是新闭包，提到外层就只有第一次生效。
     */
    let released = false
    const dispose = async (): Promise<void> => {
      if (released) return
      released = true
      await release()
    }
    disposeRoutes = dispose
    return dispose
  })

  /*
   * `disposeRoutes` 必须是**转发函数**，不能直接返回这个 `let` 的值：`ctx.inject` 的回调在
   * 微任务里才跑，同步 return 时它还是初始的 no-op。直接交值等于永久交出 no-op ⇒ 卸载不释放路由，
   * 重载时同 path 二次注册被宿主拒绝，面板整片 404 到重启。
   */
  return {
    store,
    states,
    disposeHooks: disposeHooks.stopAll,
    disposeRoutes: () => disposeRoutes(),
    reapplyAfterSave,
    reapplyLiveAgents: disposeHooks.reapplyLiveAgents,
  }
}
