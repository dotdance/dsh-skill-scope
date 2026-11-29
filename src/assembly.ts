import { PolicyStore as Store, type LockLike, type PolicyStore } from './policy/store.ts'
import { AgentStates } from './agent/state.ts'
import { installAgentHooks, type HookContextLike, type HookDeps } from './agent/hooks.ts'
import type { SkillsServiceLike } from './inventory/skills.ts'
import type { ScopedSkillsFace } from './agent/skills.ts'
import type { ScopedToolsFace } from './agent/mcp.ts'
import type { ScopedPromptFace } from './agent/prompt.ts'
import type { McpToolFace } from './inventory/mcp.ts'
import { registerRoutes, type FetchRegisterFace } from './routes/register.ts'
import type { RouteDeps } from './routes/handlers.ts'
import { asRecord, readFunction } from './shared/unknown.ts'
import { appendFileSync } from 'node:fs'

/**
 * 真机排查用的可选追踪：设了 `DSH_SKILL_SCOPE_TRACE=<路径>` 才写文件，否则完全静默。
 *
 * 存在理由：`ctx.logger.info` 在 daemon 形态下不进 stdout（本机实测），
 * 而「订阅是否真的建起来」这类判断只能靠外部可观测的落点。
 *
 * 同步写（`appendFileSync`）是刻意的：事件顺序是这段追踪唯一有价值的信息，
 * 异步排队会把「先订阅后推送」这类顺序证据打散。代价是每次写阻塞事件循环一瞬，
 * 因此仅在显式设了环境变量时启用。
 * 写失败**不静默**：第一次失败报一次 `process.emitWarning` 后整体停用，
 * 免得「开关看着生效、其实一个字都没写下来」。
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
 * Host 半边的装配（设计 5.3 / 6.1 / 8.5）。
 *
 * ## 为什么单独一个模块，而不是全塞进 `src/index.ts`
 *
 * `src/index.ts` 的 `apply()` 拿到的 `Context` 是 cordis 的服务注入代理：
 * 读一个未在 `inject` 声明的服务属性会**抛错**，`ctx.get(name)` 才是可选依赖的读法。
 * 这里把「怎么从宿主 ctx 取服务」全部收在一个函数里，剩下四个模块
 * （policy / inventory / agent / routes）都只依赖**结构性最小面**，
 * 于是它们既能在真实宿主里跑，也能被纯对象替身直接驱动（现有单测就是这么做的）。
 *
 * ## 装配顺序（有依赖，勿打乱）
 *
 * 1. 先建 `PolicyStore` 与 `AgentStates`：两者都是纯内存对象，不读服务。
 * 2. 再装 Agent 钩子（`installAgentHooks`）：它要订 `agent/created`、`agent/disposed`、
 *    `skills/change`、`tools/change` 四个事件（后两个是**斜杠**，与宿主 emit 一致）。
 * 3. 最后注册路由：**用可选嵌套注入**（`ctx.inject(['connection'], …)`）。
 *    headless profile 没有 `connection` 时只跳过路由（设计 6.1），策略照旧生效。
 *
 * ## 设计依据
 *
 * - `inject = ['skills','tools','agents']` 是**硬依赖**：清单与执行都取不到替代（设计 5.1）。
 * - `connection` / `sessionQuery` / `agentPresets` 都是**可选**：缺了只降级对应功能。
 */

/** 取服务的函数面（cordis `ctx.get`）。 */
export interface ServiceGetter {
  get(name: string): unknown
}

/** 装配所需的宿主 ctx 最小面。**只声明本模块真正调用的成员。** */
export interface AssemblyContext extends ServiceGetter {
  on(event: string, listener: (...args: never[]) => unknown): () => void
  effect(callback: () => unknown): unknown
  /**
   * 回调**可以返回 disposer**，而且这条返回值是「服务 churn 不重复注册」的全部依靠：
   * cordis 在 `_unload` 里 `_disposables.clear().map(runDisposable)`（`lib/index.js:1397`）
   * 先调它、再由 `_reload()`（`:1373`）重跑回调；不 return 就没有收手时机，同 path 二次注册
   * 会被宿主 `webserver` 以 `duplicate exact route` 拒绝。
   *
   * 类型里必须显式写出返回值：写成 `() => void` 会让 `tsc` 对「删掉 return」毫无反应
   * （实测 `tsc --noEmit` 仍 exit 0），等于把唯一要害从类型系统里抹掉。
   */
  inject(names: readonly string[], callback: () => () => unknown): void
  logger: { info(message: string): void; warn(message: string): void }
}

/**
 * 读**已配置**的 MCP server 名（设计 4.3，**只读**）。两个来源合并、按首次出现去重：
 *
 * 1. `loader` 行：`options.name === '@deepseek-ai/dsh-mcp-client'` 时的
 *    `options.config.serverName`。本插件历史上只有这一个来源。
 * 2. `mcpManager`：`list()` 里 `configured !== false` 的条目名。**这一条不是锦上添花**：
 *    manager 的 `Config.servers`（Settings 暴露的那条路径）直接挂在 manager 自己 fiber 下，
 *    **不产生 loader 行**，所以只读 loader 会把这类 server 当成不存在——既不收窄它的工具，
 *    也不撤它的 prompt 段落。`list()` 返回「配置项 → 注册项 → 已移除但残留清理失败的记录」，
 *    最后一类 `configured: false`，必须排除，否则会画出用户早就删掉的 server。
 *
 * 两处都只读；任一来源读不到就少几行只读项，不影响可关闭项的正确性。
 * **绝不抛错**：这条异常会冒到路由层，让整条只读接口变成 `路由处理失败`。
 */
export function readConfiguredServers(getter: ServiceGetter): () => Promise<string[]> {
  return async (): Promise<string[]> => {
    const names: string[] = []
    const seen = new Set<string>()
    const push = (name: unknown): void => {
      if (typeof name !== 'string' || name === '' || seen.has(name)) return
      seen.add(name)
      names.push(name)
    }
    for (const name of readLoaderServerNames(getter)) push(name)
    for (const name of readManagerServerNames(getter)) push(name)
    return names
  }
}

/** loader 行里的 server 名；`loader` 缺失或形状不符时返回空数组。 */
function readLoaderServerNames(getter: ServiceGetter): string[] {
  try {
    const loader = getter.get('loader')
    const entries = readFunction(loader, 'entries')
    if (entries === null) return []
    const rows = entries.call(loader) as unknown
    if (rows === null || typeof rows !== 'object' || typeof (rows as Iterable<unknown>)[Symbol.iterator] !== 'function') {
      return []
    }
    const names: string[] = []
    for (const entry of rows as Iterable<unknown>) {
      const options = asRecord(asRecord(entry)?.['options'])
      if (options === null) continue
      if (options['name'] !== '@deepseek-ai/dsh-mcp-client') continue
      const config = asRecord(options['config'])
      const serverName = config?.['serverName']
      if (typeof serverName === 'string') names.push(serverName)
    }
    return names
  } catch {
    // loader 不可读只少几行只读项，不影响可关闭项的正确性；绝不抛错。
    return []
  }
}

/**
 * `mcpManager.list()` 里仍被配置的 server 名；manager 未挂载（headless 老配置）时返回空数组。
 *
 * 只取 `configured !== false`：`list()` 还会带出「条目已移除、但实例没能确认关闭」的残留记录，
 * 那些名字不该出现在面板里，也不该被当成可收窄对象。
 */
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
 * ## 为什么需要这条订阅
 *
 * 只读函数（`readConfiguredServers`）保证「读的时候一定是最新的」，但没人告诉插件「该重读了」。
 * Settings 里新增/删除 MCP server 只改 manager 的 `Config`：不产生 loader 行，
 * 也不发 `tools/change`（那个事件说的是工具注册表变了，不是 server 配置变了）。
 * 没有这条边，用户加完 server 要等新会话才生效——面板上却已经能看到它，是明显的自相矛盾。
 *
 * ## 为什么只比「名字集合」而不是每次通知都重落地
 *
 * `watch()` 的推送时机是「状态或条目变化」（连接中 → 已连接 → 重连），状态变化与可见性无关。
 * 重落地会重写 prompt 段落、重算每个 live agent 的收窄面，代价不小；
 * 只在名字集合真的变了（新增/删除 server）才做一次。
 *
 * ## 约定
 *
 * - 首个快照视为「订阅时的现状」：先读一次 `list()` 做基线，相等就不回调 ——
 *   否则每次插件加载都会白做一次全量重落地。
 * - **必须用 `ctx.inject(['mcpManager'], …)` 订阅**，不能在 `assemble()` 里直接
 *   `ctx.get('mcpManager')`：本插件在 profile 里排在 `mcp-manager` 之前装配，
 *   同步读到的永远是 `undefined`（真机实测：`manager=undefined watch=absent`，
 *   而同一时刻后挂载的探针插件已经能 `get` 到 object）。那样订阅会**静默不建立**，
 *   功能看起来"实现了"、测试也全绿（替身直接返回 manager），线上却毫无作用。
 * - 取不到 `mcpManager` 或它没有 `watch`（老 profile / headless）：返回 no-op，静默降级。
 * - `onChange` 的异常只 warn：这是收敛动作，不能反过来影响 manager 的生命周期。
 *
 * @param ctx - 装配 ctx（只用 `get` 与 `logger`）
 * @param onChange - 名字集合变化后的回调；同一时刻最多一个在跑
 * @returns 中止订阅的 disposer
 */
export function watchManagerServers(ctx: AssemblyContext, onChange: () => Promise<void>): () => void {
  /*
   * 每一代订阅一个自己的 controller：`mcpManager` 被替换时 cordis 会先跑旧回调的 disposer
   * 再跑新的，两代不能共用同一个 signal（旧的一 abort，新的订阅就跟着哑掉）。
   */
  const controllers = new Set<AbortController>()
  ctx.inject(['mcpManager'], () => {
    const manager = asRecord(ctx.get('mcpManager'))
    const watch = readFunction(manager, 'watch')
    traceWatch(`subscribe: watch=${watch === null ? 'absent' : 'present'}`)
    if (watch === null) return () => {}

    const controller = new AbortController()
    controllers.add(controller)
    // 用**排序后**的名字拼接做比较键：`watch()` 推的是「配置文档顺序 + 注册项」的全量列表，
    // 用户在 Settings 里调整条目顺序不会改变可见性，不该触发重落地。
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
            /*
             * **成功之后才推进基线**：`onChange` 抛错时 `last` 保持旧值，下一次同名推送会重试。
             * 反过来（先推进再回调）会让一次失败把这个名字集合永久标成「已落地」，
             * 而 warn 里承诺的重试永远不会发生。
             */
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

/**
 * 取 `fetch.register` 面（设计 6.1）。
 *
 * `connection` 是可选服务：headless profile 里没有它。**用 `ctx.get` 读**，
 * 不能读属性（未声明的服务属性会抛错）。拿不到就返回 `null`，路由整体跳过。
 */
export function readFetchRegister(ctx: AssemblyContext): FetchRegisterFace | null {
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
 * 为什么必须是代理而不能一次性取好：`dsh-skill` 的 `register()` 用 `scopeOf(this.ctx)`
 * 决定落到哪一层（`dsh-skill/lib/index.js:195`）。作用域由**被调用的服务实例**决定，
 * 因此只有 `agent.ctx.get('skills')` 取到的实例才是该 Agent 的作用域层。
 * 注册期还不知道会是哪个 agent，所以这里把解析推迟到每次调用。
 *
 * skill 侧调 `register(skill)`、工具侧调 `restrict({ deny })`、prompt 侧调 `section(definition)`，
 * 三者除了服务名与方法名之外**逐段相同**（连两条 fail-open 警告的措辞都对齐），
 * 所以用一份实现参数化：三份副本一旦分叉，会出现「skill 落不下去但工具收窄安静地落到
 * 错的层」这类只在一侧复现的缺陷。
 *
 * 取不到 agent 作用域服务时返回 no-op disposer 并记 warning：
 * 落地失败是功能降级，但**绝不能**让 `agent/created` 的监听器抛错
 * （该事件的监听器抛错会让会话创建失败）。
 */
function makeScopedService(
  logger: { warn(message: string): void },
  serviceName: string,
  methodName: string,
): (argument: unknown, agent?: unknown) => () => void {
  return (argument, agent) => {
    const target = readScopedService(agent, serviceName)
    if (target === null) {
      logger.warn(
        `dsh-skill-scope: 取不到 agent 作用域的 ${serviceName} 服务，本轮 ${serviceName} 变更未落地（fail-open）`,
      )
      return () => {}
    }
    const method = readFunction(target, methodName)
    if (method === null) {
      logger.warn(
        `dsh-skill-scope: agent 作用域的 ${serviceName} 服务没有 ${methodName}，本轮变更未落地（fail-open）`,
      )
      return () => {}
    }
    const dispose = method.call(target, argument) as unknown
    return typeof dispose === 'function' ? (dispose as () => void) : () => {}
  }
}

/** skill 注册面（`register(skill, agent)`）。 */
function makeScopedSkills(logger: { warn(message: string): void }): ScopedSkillsFace {
  const register = makeScopedService(logger, 'skills', 'register')
  return { register }
}

/** MCP 收窄面（`restrict({ deny }, agent)`），与 skill 侧同形。 */
function makeScopedTools(logger: { warn(message: string): void }): ScopedToolsFace {
  const restrict = makeScopedService(logger, 'tools', 'restrict')
  return { restrict }
}

/**
 * prompt 段落面（`section(definition, agent)` + `sectionOrder(name, agent)`）。
 *
 * `section` 与另外两个面逐段相同，直接复用 `makeScopedService`；`sectionOrder` 是本插件
 * 唯一需要从宿主**读值**的服务方法（段落 `order` 必须取自 `getSectionOrder('MCP_SERVERS')`，
 * 硬编码 `3100` 会在宿主调整 `SECTION_ORDERS` 后静默错位）。
 *
 * 读不到就返回 `null` 而不抛：调用方退化为 `0`，段落位置变但文本仍然顶掉全局那份——
 * 覆盖是功能本体，排序只是修饰。
 */
function makeScopedPrompt(logger: { warn(message: string): void }): ScopedPromptFace {
  return {
    section: makeScopedService(logger, 'systemPrompt', 'section'),
    sectionOrder: (name, agent) => {
      const target = readScopedService(agent, 'systemPrompt')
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
 * 从 agent 的 ctx 取一个服务实例。
 * `agent` 形状不符（缺 `ctx.get`）时返回 `null`，由调用方降级。
 */
function readScopedService(agent: unknown, serviceName: string): unknown {
  const agentCtx = asRecord(agent)?.['ctx']
  const get = readFunction(agentCtx, 'get')
  if (get === null) return null
  try {
    // `ctx.get` 必须绑定接收者：cordis 的实现走 `this.registry`，丢 `this` 会抛错。
    return get.call(agentCtx, serviceName)
  } catch {
    return null
  }
}

/** 装配的产物，便于测试与调用方复用。 */
export interface Assembly {
  store: PolicyStore
  states: AgentStates
  disposeHooks: () => void
  disposeRoutes: () => Promise<void>
  /**
   * 「策略保存后对该会话立刻重新落地」入口（设计 `docs/design.md` §3.7「保存驱动」那条边）。
   *
   * 保存走 `fs.writeFile`，不发 `skills/change` / `tools/change`，所以这条路径**必须**由
   * 保存成功的一方显式调用；否则同一会话里改策略只有等新会话才生效（用户实测缺陷）。
   * 实现方（路由）必须吞掉它的异常并 warn：重新落地是**尽力而为**的收敛动作，
   * 绝不能因为它的异常把「策略已成功写入磁盘」这个事实回报成保存失败。
   */
  reapplyAfterSave: () => Promise<void>
}

/** `assemble` 的可注入依赖；缺省时用真实实现。生产只传 `ctx`。 */
export interface AssembleDeps {
  store?: PolicyStore
  lock?: LockLike
}

/**
 * 装配 Host 半边。返回可释放的句柄（`disposeHooks` / `disposeRoutes`）。
 *
 * **失败一律 fail-open**：任一可选环节（loader / connection / sessionQuery）不可用时
 * 只降级该环节并记 warning，绝不让插件加载失败——否则一个诊断信息会把整个 harness 拖下水。
 * 唯一允许抛错的是硬依赖缺失（`skills` / `tools` / `agents`），那由 `inject` 保证不会发生。
 */
export function assemble(ctx: AssemblyContext, deps: AssembleDeps = {}): Assembly {
  const store = deps.store ?? new Store({ logger: ctx.logger, ...(deps.lock === undefined ? {} : { lock: deps.lock }) })
  const states = new AgentStates()

  const skills = ctx.get('skills') as SkillsServiceLike | undefined
  const tools = ctx.get('tools') as McpToolFace | undefined

  // 硬依赖缺失时只记 warning 并继续：`inject` 已保证它们到场，
  // 但测试替身与未来的降级 profile 可能不带，此处不抛错（fail-open）。
  const safeSkills: SkillsServiceLike = skills ?? { snapshot: async () => ({ skills: [], complete: false }) }
  // 空对象而不是造一代假面：`McpToolFace` 的成员全部可选（宿主跨代漂移，见
  // `src/inventory/mcp.ts`），缺省即「本代成员一个都没有」，探测层随后按未知代降级并 warn。
  const safeTools: McpToolFace = tools ?? {}

  const configuredServers = readConfiguredServers(ctx)

  // --- Agent 钩子（设计 5.3：只在 agent/created 与清单变化时落地） ---
  const hookCtx: HookContextLike = {
    on: (event, listener) => ctx.on(event, listener as (...args: never[]) => unknown),
    effect: (callback) => ctx.effect(callback),
    get: (name) => ctx.get(name),
    logger: ctx.logger,
  }
  const hookDeps: HookDeps = {
    store,
    states,
    skills: safeSkills,
    tools: safeTools,
    configuredServers,
    // 两个 scoped 面都**按 agent 惰性解析**：作用域由被调用的服务实例决定，
    // 注册期还不知道 agent，见 makeScopedSkills 的说明。
    scoped: makeScopedSkills(ctx.logger),
    scopedTools: makeScopedTools(ctx.logger),
    prompt: makeScopedPrompt(ctx.logger),
    logger: ctx.logger,
  }
  const disposeHooks = installAgentHooks(hookCtx, hookDeps)

  /**
   * 保存后重新落地的**尽力而为**包装。
   *
   * 为什么在这里兜底而不是让路由自己 try/catch：两个保存路由（global / workspace）
   * 都需要同一份语义，漏掉一处就会让「保存成功但没生效」重新出现。失败只 warn：
   * 策略**已经**写进磁盘了，把重新落地的异常上报成保存失败会让用户重试，
   * 而重试的是同一个已经成功的写入。
   */
  const reapplyAfterSave = async (): Promise<void> => {
    try {
      await disposeHooks.reapply()
    } catch (error) {
      ctx.logger.warn(`dsh-skill-scope: 保存后重新落地失败（策略已写入，下一回合重试）：${String(error)}`)
    }
  }

  /*
   * 配置变化驱动：Settings 里新增/删除 MCP server 之后立刻重新落地一次。
   *
   * 与 `reapplyAfterSave` 分开写而不是复用它：那条的 warn 文案说「保存后」，
   * 而这里根本没有保存动作，混用会让日志把「用户在 Settings 改了 server」误报成保存路径。
   */
  ctx.effect(() =>
    watchManagerServers(ctx, async () => {
      ctx.logger.info('dsh-skill-scope: MCP server 配置变化，重新落地可见性')
      await disposeHooks.reapply()
    }),
  )

  // --- 路由（设计 6.1：connection 可选嵌套注入） ---
  const routeDeps: RouteDeps = {
    store,
    states,
    skills: safeSkills,
    tools: safeTools,
    configuredServers,
    logger: ctx.logger,
    // `resolveSession` 只需 `get` + `logger.warn`；`AssemblyContext` 两者都有，
    // 因此 `ctx` 本身就直接满足该接口，不必再包一层转发对象。
    ctx,
    // 保存路由在写入成功后调用它，补齐设计 `docs/design.md` §3.7 那条「策略变化由保存驱动」的边。
    reapplyAfterSave,
  }

  let disposeRoutes: () => Promise<void> = async () => {}
  ctx.inject(['connection'], () => {
    const fetchRegister = readFetchRegister(ctx)
    if (fetchRegister === null) {
      ctx.logger.warn(`dsh-skill-scope: connection 服务在册但没有 fetch.register，路由未注册（策略仍生效）`)
      // 类型要求回调**必须**返回 disposer（见 `AssemblyContext.inject` 的注释）：这条
      // fail-open 分支没有东西可释放，返回 no-op 也胜过返回 undefined —— 后者会让
      // `tsc` 对整条契约失明。
      return () => {}
    }
    const release = registerRoutes(ctx, routeDeps, fetchRegister)
    /*
     * **必须 return 这个释放函数**（cordis 会收下回调的返回值）。
     *
     * 归因要说准：**释放**发生在 `_setEpoch` → `_unload()`（`lib/index.js:1396-1416`：
     * `this._disposables.clear().map(runDisposable)`），**重跑**发生在 `_reload()`
     * （`:1373-1395`：`await Promise.resolve()` → 比对 `this._runner.epoch` → `_execute`）。
     * 两者由 `this.inertia` 串行化，顺序是「先调旧 disposer，再跑新回调」（真 cordis
     * + 本文件实现的探针日志：`disposer(#1) invoked` 先于 `run#2`）。
     *
     * 不 return 的话，`connection` 重连一次就等于同 path 二次注册，宿主 webserver 直接抛
     * `webserver: duplicate exact route "…"`（`dsh-host-webserver/lib/index.js:375`）。
     *
     * 幂等包一层：`src/index.ts` 的 `ctx.effect(() => assembly.disposeRoutes)` 也会在卸载
     * 时调它，与 cordis 的自动调用可能撞在一次卸载上。宿主对重复 dispose 是否幂等不该
     * 成为我们的依赖（实测第二次是 no-op，但那是实现细节）。
     *
     * `released` **必须留在回调体内**：每次 churn 重跑都是新闭包，旧闭包的 `released` 已由
     * `_unload` 置真。把它提到 `assemble` 作用域就只有第一次生效 —— churn 后新注册的 4 条
     * 路由永远释放不掉（`tests/assembly.spec.ts` 的 `survives a connection churn` 守这条）。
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
   * `disposeRoutes` 必须是**转发函数**，不能直接返回这个 `let` 的值：
   * `ctx.inject` 的回调在微任务里才跑（cordis `Fiber._reload()` 首句
   * `await Promise.resolve()`），所以本函数同步 return 时它还是初始的 no-op。
   * 交出去的是值就等于永久交出 no-op ⇒ 卸载不释放路由，重载时同 path 二次注册被宿主
   * 拒绝，新实例一条路由都没有（面板整片 404 到重启）。转发函数在调用时才读 `let`。
   */
  return {
    store,
    states,
    disposeHooks: disposeHooks.stopAll,
    disposeRoutes: () => disposeRoutes(),
    reapplyAfterSave,
  }
}
