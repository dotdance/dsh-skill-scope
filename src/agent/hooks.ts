import type { EffectivePolicy } from '../policy/evaluate.ts'
import { hiddenNames } from '../policy/evaluate.ts'
import type { PolicyStore } from '../policy/store.ts'
import {
  classifyMcp,
  restrictableNamesOf,
  serverNameOf,
  type McpToolFace,
} from '../inventory/mcp.ts'
import { readAgentSkills, type SkillsServiceLike } from '../inventory/skills.ts'
import { applyMcpRestriction, denyFor, type RestrictionState, type ScopedToolsFace } from './mcp.ts'
import {
  applyPromptSuppression,
  type ScopedPromptFace,
  type SuppressionState,
} from './prompt.ts'
import { applySkillShadow, type ScopedSkillsFace } from './skills.ts'
import { AgentStates, reground, serial, type AgentLike, type AgentState } from './state.ts'

/**
 * 事件接线（设计 5.1、v1.4 的「创建时落地 + 回合边界生效」）。
 *
 * 本层是插件的**执行入口**：把宿主事件翻成「重新求值策略 → 重算隐藏集 → 重新落地」。
 *
 * 关键时序（勿改）：
 * - 收窄动作**只在 `agent/created` 与该会话后续的清单变化时**执行；本层**不挂**
 *   `agent/pre-step` 或 `system-prompt/assemble`。因此不需要「装配内重建 + 重跑一次装配」
 *   那条链，也不必接管装配瀑布（实测依据见 `docs/dsh-runtime-facts.md` §4）。
 * - 但「不接管装配瀑布」**不等于**「不碰 system prompt」：MCP server 的说明文字由宿主
 *   注册成 `mcp:<server>` 段落，`text` 是无参闭包（`server-context.ts:47`），不随工具
 *   可见性消失。本层因此在同一轮里**覆盖同名段落**（`src/agent/prompt.ts`，设计 5.4）——
 *   注册段落不是装配瀑布，仍然是「创建时落地、回合边界生效」的同一条时序。
 * - 但这条设计**依赖 `agent/created` 的监听器等到过滤真正落地才返回**：宿主
 *   `announce()` 会 `await ctx.serial(carrier, 'agent/created', …)`，那个 Promise 是
 *   「落地早于首次装配」的唯一屏障。提前返回（`void` 掉）会让首个 `agent/pre-step`
 *   读到**未过滤的完整目录**，随后再收到一份「catalog changed」整份替换——模型上下文里
 *   于是同时留下大目录与小目录（2026-11-19 竞态复盘）。
 * - 策略**不冻结**：每一次重新落地前都重读全局层与工作区层并重新求值。于是保存的效果
 *   落在**下一个回合边界**——当前回合已经装配完的 schema 不受影响（不变量 18）。
 */

/** Host 侧的 ctx 最小面：`on` 订阅、`effect` 纳管、`logger`、`get` 取服务。 */
export interface HookContextLike {
  on(event: string, listener: (...args: never[]) => unknown): () => void
  effect(callback: () => unknown): unknown
  get(name: string): unknown
  logger: { warn(message: string): void }
}

/**
 * `installAgentHooks` 的依赖。
 *
 * 仍然**不 inject `systemPrompt`**（`src/index.ts` 的 `inject` 只有三件硬依赖）：
 * 段落覆盖走 `scopedPrompt` 这个**惰性代理**，它按 Agent 解析
 * `agent.ctx.get('systemPrompt')`，取不到就 fail-open（见 `src/assembly.ts`）。
 * 写进 `inject` 反而会让无 `systemPrompt` 的 profile 停在 waiting 状态。
 */
export interface HookDeps {
  store: PolicyStore
  states: AgentStates
  skills: SkillsServiceLike
  tools: McpToolFace
  configuredServers: () => Promise<string[]>
  /** 当前 Agent 作用域上的 skill 注册面（shadow 用）。 */
  scoped: ScopedSkillsFace
  /** 当前 Agent 作用域上的工具收窄面（restriction 用）。 */
  scopedTools: ScopedToolsFace
  /** 当前 Agent 作用域上的 prompt 段落注册面（覆盖被隐藏 server 的说明段）。 */
  prompt: ScopedPromptFace
  logger: { warn(message: string): void }
}

/** `agent/created` 的事件负载（只用到 `agent`）。 */
interface AgentCreatedPayload {
  agent?: unknown
}

/** 收成 `AgentLike`；形状不符时返回 `null`（宿主不保证负载形状）。 */
function asAgentLike(value: unknown): AgentLike | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const session = record['session']
  if (typeof session !== 'object' || session === null) return null
  const sessionRecord = session as Record<string, unknown>
  if (typeof record['id'] !== 'string' || typeof sessionRecord['id'] !== 'string') return null
  const header = sessionRecord['header']
  const cwd =
    typeof header === 'object' && header !== null
      ? (header as Record<string, unknown>)['cwd']
      : undefined
  return {
    id: record['id'],
    ctx: record['ctx'] as AgentLike['ctx'],
    session: {
      id: sessionRecord['id'],
      ...(typeof cwd === 'string' ? { header: { cwd } } : {}),
    },
    // **必须原样保留宿主对象本体**：`dsh-scope` 的层查找（`peek(scope)` /
    // `scopeChainOf(key)` 的 `scopeParents` WeakMap）全部**按对象身份**索引。
    // 上面造的 `{ id, ctx, session }` 是**新对象**，虽字段相同却 `!==` 本体，
    // 拿它当 `snapshot({ scope })` 会查不到 agent 层，只落到全局层——
    // 于是**每个被遮蔽的名字都读回 `modelInvocable: true`**（实测 137 个全部误报）。
    raw: value,
  }
}

/** 取该 Agent 的 cwd；缺失或空串时返回 `null`（调用方 warn 后放弃本轮）。 */
function cwdOf(agent: AgentLike): string | null {
  const cwd = agent.session.header?.cwd
  return typeof cwd === 'string' && cwd !== '' ? cwd : null
}

/**
 * 重读两层策略、求值、并写入状态（策略不冻结，见文件头）。
 *
 * 工作区策略读不出来（例如 cwd 下没有文件）时用 `EMPTY_POLICY`——「没有工作区策略」
 * 的正确语义就是「不进一步收窄」，而不是「保持上一次的值」。
 */
async function evaluate(deps: HookDeps, agent: AgentLike): Promise<EffectivePolicy> {
  const cwd = cwdOf(agent)
  const global = await deps.store.loadGlobal()
  if (cwd === null) return { global: global.policy, workspace: null }
  const workspace = await deps.store.loadWorkspace(cwd)
  return { global: global.policy, workspace: workspace.policy }
}

/**
 * 读当前清单并算隐藏集。
 *
 * 两条路都返回 `null` 让调用方放弃本轮，绝不降级成「按残缺清单执行」：
 *
 * - `complete !== true`：服务没能枚举完整，清单是残缺的，用它重算隐藏集会把
 *   「本来关着的名字」当成「清单里不存在」而悄悄放行；
 * - `restrictableNamesOf` 为 `null`：可收窄集读不到，`deny` 会退化成空集，
 *   `applyMcpRestriction` 随即释放旧 restriction（`src/agent/mcp.ts:100-103`）
 *   ⇒ 策略里关掉的 server **静默重开**。宁可这一轮什么都不落地，也不能放行。
 */
async function computeHidden(
  deps: HookDeps,
  agent: AgentLike,
  effective: EffectivePolicy,
): Promise<{
  hidden: { skills: string[]; mcps: string[]; key: string }
  toolNames: string[]
  knownServers: ReadonlySet<string>
} | null> {
  const cwd = cwdOf(agent)
  const scope = agent.raw ?? agent
  // The hidden set must use the complete inventory, even when official skills are
  // hidden from the panel; otherwise a saved policy could silently stop applying.
  const inventory = await readAgentSkills(deps.skills, scope, cwd ?? '', { showOfficialSkills: true })
  if (inventory.complete !== true) {
    deps.logger.warn(
      `dsh-skill-scope: skill 清单不完整（incomplete），本轮不改变收窄状态（agent=${agent.id}）`,
    )
    return null
  }
  // 可见面（`schemas` / `getAll`）only contains currently visible tools. After this
  // plugin hides an MCP server, those tools disappear from that view and the next
  // `tools/change` pass would incorrectly release the restriction. 可收窄集
  // （`view().restrictableNames` / `names().restrictable`）是 upstream
  // pre-restriction inherited-tool inventory and remains stable.
  //
  // 面相按代探测（见 `src/inventory/mcp.ts`）：`deps.tools.view` 在 0.2.3-alpha.3
  // 上不存在，直接点它会抛 TypeError——那个异常会顺着 `drainAgent` 的 try/catch
  // 变成一条 warn，**连本轮的 skill shadow 也一起不落地**，所以两侧都必须探测。
  const restrictableNames = restrictableNamesOf(deps.tools, scope)
  if (restrictableNames === null) {
    deps.logger.warn(
      `dsh-skill-scope: 宿主 tools 服务既无 names/view，读不到可收窄工具集；本轮不改变收窄状态（agent=${agent.id}）`,
    )
    return null
  }
  const toolNames = [...restrictableNames]
  // loader 行给出的 server 名是**权威命名来源**（用户配了什么就是什么），
  // 用它做最长前缀匹配，避免全靠启发式切分。`configuredServers` 读不到时返回空集，
  // `serverNameOf` 会退化为启发式（见其注释），此时行为与旧版一致。
  const knownServers = new Set(await deps.configuredServers())
  const hidden = hiddenNames(
    { skills: inventory.rows.map((row) => row.name), mcps: toolNames.map((name) => serverNameOrTool(name, knownServers)) },
    effective,
  )
  return { hidden, toolNames, knownServers }
}

/**
 * MCP 隐藏集的口径转换：`hiddenNames` 吃的是 **server 名**，
 * 而工具名单是 `mcp__<server>__<tool>`。这里把工具名折成它所属的 server 名，
 * 使求值层与 UI 层（`classifyMcp` 也是按 server 名收窄）口径一致。
 *
 * **复用 `serverNameOf`，不再在这里手写一份正则**：本函数原先自带
 * `/^mcp__([A-Za-z0-9_-]{1,32}?)__/`，与 `inventory/mcp.ts` 的那份重复，
 * 且把 32 这个数字又写了一遍。两份实现一旦分叉，UI 分组与收窄判定会按不同的
 * server 名行事——同一台 server 在一处算「codegraph」、在另一处算别的名字。
 *
 * 传 `knownServers`（loader 行给出的权威 server 名集合）以获得最长前缀匹配；
 * 解析不出 server 的裸工具名原样保留（它们不会被任何 server 名命中）。
 */
function serverNameOrTool(toolName: string, knownServers: ReadonlySet<string>): string {
  return serverNameOf(toolName, knownServers) ?? toolName
}

/**
 * 落地一轮收窄：先 shadow，再 restriction，最后 prompt 段落撤销，并把 disposer 记进状态。
 *
 * 三件事都经 `serial` 串行，避免同一 Agent 的两个触发源交叉注册；
 * shadow 的成功名单只在 `applied` 非空时替换 `skillDispose`（`null` 释放器表示「本轮没有任何遮蔽」）。
 */
async function applyRound(
  deps: HookDeps,
  state: AgentState,
  hidden: { skills: string[]; mcps: string[]; key: string },
  toolNames: readonly string[],
  knownServers: ReadonlySet<string>,
  isActive: () => boolean = () => true,
): Promise<void> {
  const cwd = cwdOf(state.agent) ?? ''
  const scope = state.agent.raw ?? state.agent
  const chain = serial()

  // ── Skill 侧：key 未变则不动（差分维护，不变量 23）。
  //
  // **不要把这次调用再套一层 `chain(...)`**：`applySkillShadow` 自己就会用传进去的
  // `serial` 包住函数体。外面再包一次，同一个链上就会出现「操作排在自己后面」的自锁，
  // promise 永不 resolve（挂起时症状是测试超时，而不是报错）。
  const skillKey = hidden.skills.join(',')
  if (skillKey !== state.skillKey) {
    const result = await applySkillShadow({
      skills: deps.skills as never,
      scoped: {
        // 异步定义读取结束前 Agent 可能已卸载；禁止后续注册产生残留。
        register: (definition, agent) => isActive() ? deps.scoped.register(definition, agent) : () => {},
      },
      cwd,
      agent: state.agent,
      hidden: hidden.skills,
      serial: chain,
      logger: deps.logger,
      // 落地后回读复验：发现漏网只记 warning，**不回滚、不抛错**。
      // 抛错会冒到本文件的 catch 而 fail-open ⇒ **一个 skill 都关不上**，
      // 所以失败降级为警告、保留其余生效项。详见 `src/agent/skills.ts` 的复验段注释。
      verifyStillVisible: true,
      // 复验必须用**宿主本体**当 scope：`dsh-scope` 按对象身份查层，
      // 替身查不到 agent 层。详见 `src/agent/skills.ts` 复验段注释。
      scopeOf: scope,
      ...(state.skillDispose === null ? {} : { previous: state.skillDispose }),
    })
    if (!isActive()) {
      releaseOne(deps, 'skill shadow', result.release)
      // 旧 shadow 在 `applySkillShadow` 内部已被释放，`state` 若继续留着「旧 key +
      // 死句柄」，agent 被复用时 `previousSkillKey === skillKey` 会判定「没变」而
      // 跳过重注册 —— 掩码永远不落地。这里把 state 归零，下一轮必然重算。
      //
      // **这两行目前没有用例守着**（实测删掉后 hooks.spec 仍 18/18 全绿）：能让
      // `isActive()` 变 false 的只有 `agent/disposed`（它接着 `states.delete`，state
      // 随即消失）与 `stopAll()`（此后不再有回合）。留着是因为防线在
      // `AgentStates` 那一侧：`ensure` 按 id 复用旧对象，一旦将来释放改成「保留对象」，
      // 这里就是唯一的归零点。
      state.skillKey = ''
      state.skillDispose = null
      return
    }
    state.skillDispose = result.release
    state.skillKey = skillKey
  }

  // ── MCP 侧：隐藏的 server 名展开成可收窄工具名后比较 key。
  // `applyMcpRestriction` **不**接收 `serial`，所以这次必须由本层串行化。
  if (!isActive()) return
  // 直接复用本轮 `computeHidden` 探到的名字集，不再二次探测：同一次调用、同一个
  // scope 必然得到同一结果，重复探测只会多一条失败路径（且两档结论一旦分叉，
  // `deny` 与 `hidden.mcps` 就会按不同口径算）。
  const restrictable: ReadonlySet<string> = new Set(toolNames)
  // 与 `computeHidden` 同一个 `knownServers`（本函数由它算出隐藏集后调用），
  // 两边口径必须一致，否则会出现「隐藏集里有这个 server，却展开不出它的工具」。
  const deny = denyFor(toolNames, restrictable, hidden.mcps, knownServers)
  const mcpKey = `${hidden.mcps.join(',')}|deny=${deny.join(',')}`
  if (mcpKey !== state.mcpKey) {
    const next = await chain(() =>
      applyMcpRestriction({
        tools: deps.scopedTools,
        deny,
        key: mcpKey,
        previous: mcpRestrictionOf(state),
        agent: scope,
        onReleaseError: (error) => {
          // 文案必须与 `releaseOne` 的 `释放 ${label} 失败` **不同**：两处都在同一轮里可能
          // 触发，用同一句话会让「onReleaseError 没接线」这类缺陷被另一条日志掩盖。
          deps.logger.warn(`dsh-skill-scope: 撤销 mcp restriction 失败：${String(error)}`)
        },
      }),
    )
    if (!isActive()) {
      releaseOne(deps, 'mcp restriction', next?.release ?? null)
      // 同上：`applyMcpRestriction` 已经释放了旧句柄（先挂新层、后撤旧层），state 不能
      // 继续指着死句柄。`next === null`（隐藏集变空）时旧句柄同样已释放，一并归零。
      state.mcpKey = ''
      state.mcpDispose = null
      return
    }
    state.mcpKey = mcpKey
    state.mcpDispose = next === null ? null : next.release
  }

  // ── Prompt 侧：被隐藏 server 的说明文字**不随工具消失**（`mcp:<server>` 的 text 是
  // 无参闭包，宿主无法按 Agent 过滤），所以必须覆盖同名段落把它顶掉（设计 5.4）。
  // `applyPromptSuppression` 同样不接收 `serial`，这次也由本层串行化。
  if (!isActive()) return
  const promptKey = hidden.mcps.join(',')
  if (promptKey !== state.promptKey) {
    const next = await chain(() =>
      applyPromptSuppression({
        prompt: deps.prompt,
        servers: hidden.mcps,
        key: promptKey,
        previous: promptSuppressionOf(state),
        agent: scope,
        onReleaseError: (error) => {
          // 与另外两条释放日志措辞必须不同：同句会让「哪一侧没接线」变得不可判。
          deps.logger.warn(`dsh-skill-scope: 撤销 prompt 段落失败：${String(error)}`)
        },
      }),
    )
    if (!isActive()) {
      releaseOne(deps, 'prompt suppression', next?.release ?? null)
      // 与 mcp 侧同理：旧覆盖层已被释放，state 不能继续指着死句柄。
      state.promptKey = ''
      state.promptDispose = null
      return
    }
    state.promptKey = promptKey
    state.promptDispose = next === null ? null : next.release
  }
}

/**
 * 把状态里存的释放函数重新包成 `RestrictionState`。
 * `applyMcpRestriction` 的 `previous` 需要 `{key, release}`；状态只存了 key 与 release，
 * 两者拼回去即可（`key` 用于「相同则直接复用」的判定）。
 */
function mcpRestrictionOf(state: AgentState): RestrictionState | null {
  if (state.mcpDispose === null) return null
  return { key: state.mcpKey, release: state.mcpDispose }
}

/** 同上，用于 prompt 段落撤销的 `previous`。 */
function promptSuppressionOf(state: AgentState): SuppressionState | null {
  if (state.promptDispose === null) return null
  return { key: state.promptKey, release: state.promptDispose }
}

/** 释放一个状态上剩下的 list shadow、restriction 与 prompt 覆盖；任何失败只 warn。 */
function releaseState(deps: HookDeps, state: AgentState): void {
  releaseOne(deps, 'skill shadow', state.skillDispose)
  releaseOne(deps, 'mcp restriction', state.mcpDispose)
  releaseOne(deps, 'prompt suppression', state.promptDispose)
  state.skillDispose = null
  state.mcpDispose = null
  state.promptDispose = null
  state.skillKey = ''
  state.mcpKey = ''
  state.promptKey = ''
}

/** 释放单个 disposer；`null` 表示本轮没有落地任何东西，直接跳过。 */
function releaseOne(deps: HookDeps, label: string, dispose: (() => void) | null): void {
  if (dispose === null) return
  try {
    dispose()
  } catch (error) {
    deps.logger.warn(`dsh-skill-scope: 释放 ${label} 失败：${String(error)}`)
  }
}

/**
 * 装好四件监听器并返回停止函数与「保存后重新落地」入口。
 *
 * 注册的事件（**只有这四个**，见文件头）：
 * - `agent/created`：创建时落地。整个函数体包 try/catch —— 该事件是 serial 派发的，
 *   监听器抛错**会让会话创建失败**，所以任何异常都必须降级成「本会话按空策略运行」+ warn。
 * - `agent/disposed`：释放该会话的全部 shadow/restriction 并摘掉状态（不变量 15）。
 * - `skills/change` / `tools/change`：清单变化时**先重读策略**（v1.4：跨回合重读，不冻结），
 *   再按差分重算对应一侧。名称用**斜杠**，与宿主的 `emit` 逐字一致（见下方注册处的注释）。
 *
 * 返回值同时经 `ctx.effect` 纳管：插件卸载时释放全部存活状态。
 *
 * **两条不经事件的入口**：`reapply` 由路由层显式调用（承重），
 * 另一条是 `src/assembly.ts` 的 `watchManagerServers` —— MCP server 配置变化同样不发
 * `tools/change`（那个事件说的是工具注册表变了），只能由 manager 的 `watch()` 流驱动。
 *
 * `reapply` 这条路：策略保存走 `Store` 的 `fs.writeFile`，
 * 既不触碰 Skill 注册表也不触碰 Tool 注册表，因此**不会**发出 `skills/change` /
 * `tools/change`——保存这个动作在事件面**没有任何监听者**。设计 `docs/design.md` §3.7
 * 写明的「策略变化由保存驱动」这条边必须由路由层**显式调用** `reapply` 补齐，
 * 否则同一会话里改策略只有等新会话才生效（用户实测缺陷）。
 * 它复用 `onChange`：行为与「清单变化」完全一致（重读策略 → 差分重算 → 只动变化的那一侧）。
 */
export function installAgentHooks(
  ctx: HookContextLike,
  deps: HookDeps,
): { stopAll: () => void; reapply: () => Promise<void> } {
  /** 每个 Agent 一条串行链，保证「创建」与「清单变化」不交叉。 */
  const chains = new Map<string, <T>(operation: () => Promise<T>) => Promise<T>>()
  const chainFor = (agentId: string): (<T>(operation: () => Promise<T>) => Promise<T>) => {
    const existing = chains.get(agentId)
    if (existing !== undefined) return existing
    const chain = serial()
    chains.set(agentId, chain)
    return chain
  }

  interface ApplyState {
    applying: boolean
    pending: boolean
    disposed: boolean
    /**
     * 本轮 drain 的完成信号；`null` 表示没有 drain 在跑。
     *
     * 并发的调用方必须共享这个 Promise，否则「已有过滤在跑」时会拿到一个已结算的
     * Promise 直接返回，而它自己请求的那次过滤还没发生。
     */
    inFlight: Promise<void> | null
  }
  let stopped = false
  const applyStates = new Map<string, ApplyState>()
  const applyStateFor = (agentId: string): ApplyState => {
    const existing = applyStates.get(agentId)
    if (existing !== undefined) return existing
    const created: ApplyState = { applying: false, pending: false, disposed: false, inFlight: null }
    applyStates.set(agentId, created)
    return created
  }

  const drainAgent = async (state: AgentState, schedule: ApplyState, source: string): Promise<void> => {
    if (schedule.disposed || schedule.applying || stopped) return
    schedule.applying = true
    const isActive = (): boolean => !stopped && !schedule.disposed
    // 持续读不全的 provider 不得让 agent/created 永久挂起；一次有限重读后等后续通知。
    // 「读不全」含两种：skill 清单 `complete !== true`，与宿主 tools 面读不到可收窄集。
    let retriedUnreadable = false
    try {
      do {
        schedule.pending = false
        try {
          await chainFor(state.agent.id)(async () => {
            const effective = await evaluate(deps, state.agent)
            if (!isActive()) return
            const computed = await computeHidden(deps, state.agent, effective)
            if (!isActive()) return
            if (computed === null) {
              if (!retriedUnreadable) {
                retriedUnreadable = true
                schedule.pending = true
              }
              return
            }
            reground(state, effective)
            const previousSkillKey = state.skillKey
            const previousMcpKey = state.mcpKey
            await applyRound(deps, state, computed.hidden, computed.toolNames, computed.knownServers, isActive)
            // 注册会改变宿主 revision。即使未收到通知，也在落地后重新读一次完整清单。
            if (previousSkillKey !== state.skillKey || previousMcpKey !== state.mcpKey) schedule.pending = true
          })
        } catch (error) {
          ctx.logger.warn(`dsh-skill-scope: ${source} 落地失败（agent=${state.agent.id}）：${String(error)}`)
        }
      } while (schedule.pending && isActive())
    } finally {
      schedule.applying = false
    }
  }

  const requestAgentApply = (state: AgentState, source: string): Promise<void> => {
    const applyState = applyStateFor(state.agent.id)
    if (stopped || applyState.disposed) return Promise.resolve()
    applyState.pending = true
    const running = applyState.inFlight
    if (running !== null) return running
    // 外层 do/while 只兜「同批请求落在 drain 退出判定之后」这个窗口：drainAgent 自带
    // 同名循环，正常情况下一轮就消费完。`inFlight` 必须在 drain 真正收尾的同一个同步段里
    // 清空并结算，否则窗口内到达的请求会拿到已结算的 Promise——既不等待过滤完成，
    // 也把自己的 `pending` 丢掉（2026-11-19 复盘：这就是创建期竞态的第二半）。
    let settle: () => void = () => {}
    const flight = new Promise<void>((resolve) => {
      settle = resolve
    })
    applyState.inFlight = flight
    void (async () => {
      try {
        do {
          await drainAgent(state, applyState, source)
        } while (applyState.pending && !stopped && !applyState.disposed)
      } finally {
        applyState.inFlight = null
        settle()
      }
    })()
    return flight
  }

  const onCreated = async (payload: AgentCreatedPayload): Promise<void> => {
    if (stopped) return
    const agent = asAgentLike(payload?.agent)
    if (agent === null) {
      ctx.logger.warn('dsh-skill-scope: agent/created 负载形状不符，跳过落地')
      return
    }
    if (cwdOf(agent) === null) {
      ctx.logger.warn(`dsh-skill-scope: agent/created 缺少 cwd，跳过落地（agent=${agent.id}）`)
      return
    }
    const state = deps.states.ensure(agent)
    // 必须等过滤落地：宿主 announce() 会 await 本监听器返回的 Promise。
    // 提前返回会让首个 agent/pre-step 读到未过滤的完整目录，随后再被整份替换。
    await requestAgentApply(state, 'agent/created')
  }

  const onDisposed = (value: unknown): void => {
    // 宿主发的是 `{ agent }`（`dsh-agent` 的 `emitDisposed`），裸 agent 只出现在旧测试里。
    // 直接 `asAgentLike(value)` 会因为 `value.session` 不存在而恒为 null ⇒ 下面整段释放
    // 逻辑变成死代码（状态 Map 只增不减、每次清单变化都对历史 agent 空跑一遍）。
    const payload = typeof value === 'object' && value !== null ? (value as { agent?: unknown }) : null
    const agent = asAgentLike(payload?.agent ?? value)
    if (agent === null) return
    const applyState = applyStates.get(agent.id)
    if (applyState !== undefined) {
      applyState.disposed = true
      applyState.pending = false
    }
    const state = deps.states.get(agent.id)
    if (state === undefined) return
    releaseState(deps, state)
    deps.states.delete(agent.id)
    chains.delete(agent.id)
    applyStates.delete(agent.id)
  }

  const onChange = async (): Promise<void> => {
    await Promise.all(deps.states.ids().flatMap((agentId) => {
      const state = deps.states.get(agentId)
      return state === undefined ? [] : [requestAgentApply(state, '清单变化后重新')]
    }))
  }

  const offCreated = ctx.on('agent/created', onCreated as never)
  const offDisposed = ctx.on('agent/disposed', onDisposed as never)
  // 事件名**必须带斜杠**：宿主发出的是 `skills/change`（`dsh-skill` 的 `notifyChange()`）
  // 与 `tools/change`（`dsh-tools` 的 `ScopedLayers` 变更回调）。cordis 的 `EventsService`
  // 用事件名做**精确字符串键**（`on()` 写 `_hooks[name]`、`dispatch()` 读 `_hooks[name]`，
  // 无任何归一化），所以写成点号的 `skills.change` **不会报错、也永远不会被调用**。
  const offSkills = ctx.on('skills/change', onChange as never)
  const offTools = ctx.on('tools/change', onChange as never)

  /**
   * 释放全部存活状态（插件卸载）。
   *
   * **必须同时退订四个监听器**：`ctx.on` 的返回值是退订函数，不退订就是监听器泄漏——
   * 下次 `agent/created` 会同时跑新旧两份执行层，收窄被叠加两次。
   * 宿主自身的 ctx 生命周期可能顺带清掉监听器，但本函数是设计里承诺的释放点，
   * 不能依赖宿主代劳（设计不变量 15：卸载不留残留）。
   *
   * 每个退订各自 try/catch：一个失败不影响其余，也不影响 `chains.clear()`。
   */
  const stopAll = (): void => {
    if (stopped) return
    stopped = true
    for (const schedule of applyStates.values()) {
      schedule.disposed = true
      schedule.pending = false
    }
    for (const off of [offCreated, offDisposed, offSkills, offTools]) {
      try {
        off()
      } catch (error) {
        ctx.logger.warn(`dsh-skill-scope: 退订监听器失败：${String(error)}`)
      }
    }
    for (const agentId of deps.states.ids()) {
      const state = deps.states.get(agentId)
      if (state !== undefined) releaseState(deps, state)
      deps.states.delete(agentId)
    }
    chains.clear()
    applyStates.clear()
  }

  // `ctx.effect` 的契约是「回调返回释放函数」，所以传 `stopAll` 本身即可，
  // 不必再包一层 `() => stopAll` 的同义包装。
  ctx.effect(() => stopAll)
  return { stopAll, reapply: onChange }
}
