import type { SkillSummary } from '@deepseek-ai/dsh-skill'
import type { EffectivePolicy } from '../policy/evaluate.ts'
import { deniedNames } from '../policy/evaluate.ts'
import type { PolicyStore } from '../policy/store.ts'
import {
  knownLoaders,
  restrictableNamesOf,
  type ConfiguredServer,
  type McpToolFace,
} from '../inventory/mcp.ts'
import { rosterOf, type ServerRoster } from '../inventory/roster.ts'
import { releaseOnce } from './dispose.ts'
import {
  readAgentSkills,
  sameSkillPlace,
  type SkillLookup,
  type SkillSnapshotSummary,
  type SkillsServiceLike,
} from '../inventory/skills.ts'
import { asRecord, readFunction, readString } from '../shared/unknown.ts'
import { applyMcpRestriction, type ScopedToolsFace } from './mcp.ts'
import { applyPromptSuppression, type ScopedPromptFace } from './prompt.ts'
import { isInheritedSummary, lookupBatch, ShadowProviders, type Registry } from './shadow-provider.ts'
import {
  applySkillShadow,
  releaseShadow,
  type ScopedSkillsFace,
  type ShadowSkillsFace,
  type ShadowVerification,
} from './skills.ts'
import {
  cwdOf,
  currentPlace,
  lookupOf,
  placeOfEvent,
  placeOfLookup,
  samePlace,
  shadowSkillsOf,
  skillsOf,
  toolsOf,
  type ServiceGetter,
} from './lookup.ts'
import {
  AgentStates,
  reground,
  serial,
  type AgentLike,
  type AgentRecord,
  type ScanBudget,
  type AgentState,
} from './state.ts'

/**
 * 事件接线：把宿主事件翻成「重新求值策略 → 重算隐藏集 → 重新落地」，收窄只在
 * `agent/created` 与该会话后续的清单变化时执行，不挂 `agent/pre-step`。
 *
 * `agent/created` 的监听器必须等过滤真正落地才返回（宿主 `announce()` 会 await 它），
 * 这是「落地早于首次装配」的唯一屏障；但 `mcp:<server>` 段落不随工具可见性消失，仍需
 * 在同一轮覆盖同名段落（见 `src/agent/prompt.ts`）。策略不冻结，每轮重读两层并求值。
 */

/** Host 侧 ctx 的最小面：`on` 订阅、`effect` 纳管、`logger`（服务读取走 `HookDeps.getService`）。 */
export interface HookContextLike {
  on(event: string, listener: (...args: never[]) => unknown): () => void
  effect(callback: () => unknown): unknown
  logger: { warn(message: string): void }
}

/**
 * `installAgentHooks` 的依赖。不 inject `systemPrompt`：段落覆盖走 `scopedPrompt` 惰性
 * 代理（按 Agent 解析，取不到即 fail-open），写进 `inject` 会让无该服务的 profile 停在 waiting。
 */
export interface HookDeps {
  store: PolicyStore
  states: AgentStates
  /** 插件根 ctx 的服务读取面：按 Agent 解析 preset 隔离服务时用（根服务只作降级）。 */
  getService: ServiceGetter
  skills: SkillsServiceLike
  tools: McpToolFace
  configuredServers: () => Promise<readonly ConfiguredServer[]>
  /** 当前 Agent 作用域上的 skill 注册面（shadow 用）。 */
  scoped: ScopedSkillsFace
  /** 当前 Agent 作用域上的工具收窄面（restriction 用）。 */
  scopedTools: ScopedToolsFace
  /** 当前 Agent 作用域上的 prompt 段落注册面（覆盖被隐藏 server 的说明段）。 */
  prompt: ScopedPromptFace
  logger: { warn(message: string): void }
  /** 仅在宿主 HMR 事务正在替换此插件时为 true。 */
  isHmrReloading?: () => boolean
}

interface AgentCreatedPayload {
  agent?: unknown
  /** 工厂初始化取消信号（宿主 `announce` 透传）。 */
  signal?: AbortSignal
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
    // 必须原样保留宿主对象本体：`dsh-scope` 的层查找按对象身份索引，上面造的
    // `{ id, ctx, session }` 是新对象，拿它查不到 agent 层，被遮蔽的名字会全部读回
    // `modelInvocable: true`。
    raw: value,
  }
}

function isSkillRegistry(value: unknown): value is Registry {
  return readFunction(value, 'snapshot') !== null
    && readFunction(value, 'get') !== null
    && readFunction(value, 'registerProvider') !== null
}

function isSkillSummary(value: unknown): value is SkillSummary {
  const record = asRecord(value)
  const invocation = asRecord(record?.['invocation'])
  return readString(record, 'name') !== null
    && readString(record, 'description') !== null
    && readString(record, 'source') !== null
    && readString(record, 'provider') !== null
    && typeof invocation?.['modelInvocable'] === 'boolean'
    && typeof invocation['userInvocable'] === 'boolean'
}

/**
 * 重读两层策略并求值。读不到工作区策略时按「不进一步收窄」处理，而不是「保持上一次的值」。
 *
 * 工作目录与 skill/tools 查找同源：`cwdOf` 先读 `workingDirectory.get(session)`，服务缺失
 * 或会话没有工作区时才退回会话头 `cwd`；判空与路由侧共用 `nonBlankString`。
 */
async function evaluate(deps: HookDeps, cwd: string | null): Promise<EffectivePolicy> {
  const global = await deps.store.loadGlobal()
  if (cwd === null) return { global: global.policy, workspace: null }
  const workspace = await deps.store.loadWorkspace(cwd)
  return { global: global.policy, workspace: workspace.policy }
}

/** 一轮落地的输入：策略侧目标（稳定）与清单侧现状（易变）分开给，求交会变成每次重扫全量拆装。 */
interface RoundPlan {
  /** 策略要求关闭的 skill 名（稳定侧）。只有它决定释放。 */
  deniedSkills: string[]
  /** 本轮清单里出现的 skill 名（易变侧）。只决定「现在能不能注册」。 */
  presentSkills: string[]
  onDemandServers: Set<string>
  tools: McpToolFace
  registry: SkillsServiceLike
  writer: ReturnType<typeof shadowSkillsOf>
  providers: ShadowProviders
  layers?: object
  hasInventory: boolean
  verification: ShadowVerification
  summaries?: ReadonlyMap<string, SkillSnapshotSummary>
  /** 策略要求关闭、且名册里确实存在的 MCP server 名。 */
  hiddenMcps: string[]
  /** 本轮 skill 查找参数（`lookupOf` 的结果）：plan 算一次，shadow/复验原样复用。 */
  lookup: SkillLookup
  /**
   * 本轮名册（配置名 ∪ 上轮已隐藏 ∪ 策略名前缀匹配，只增不减）。它同时拥有解析、展开与
   * 「上轮还挡着谁」——三处调用点不再各自拼 `serverNameOf` 的入参，口径只有一本。
   */
  roster: ServerRoster
}

/**
 * 读当前清单与策略，产出本轮计划。
 *
 * 清单不完整或读不到可收窄集时返回 `null`，调用方放弃本轮：`deny` 退化成空集会释放旧
 * restriction，让策略里关掉的 server 静默重开。skill 侧只交两份名单，求交留到 shadow 侧做。
 */
async function planRound(
  deps: HookDeps,
  agent: AgentLike,
  effective: EffectivePolicy,
  state: AgentState,
  lookup: SkillLookup,
  retry: boolean,
  budget: ScanBudget,
  limit: number,
): Promise<RoundPlan | null> {
  const scope = lookup.scope
  // 必须用完整清单（含面板里隐藏的官方 skill），否则已保存的策略会静默失效。
  // 复验快照可以覆盖注册引发的通知。只消费一次，
  // 仅限同一位置、同一取消信号，新的 skills/change 会将其作废。
  const resolved = skillsOf(deps.getService, deps.skills, agent)
  const layers = registryLayers(resolved)
  const verified = budget.verified
  delete budget.verified
  const reuse = verified && !budget.skillsChanged && verified.layers === layers
    && verified.lookup.scope === lookup.scope && sameSkillPlace(verified.lookup, lookup)
    && verified.lookup.signal === lookup.signal
  // 连续换目录或宿主写入时，不能让最后一次扫描之后的事件穿过创建屏障。
  // 上轮清单完整时只逐名查询尚缺的策略项，并重新读取工具面。缺席不代表解除。
  const targeted = !reuse && budget.snapshots >= limit
  if (targeted && !budget.lastComplete) return null
  // 新读取可能抛错，后续 pending 不能沿用上一次完整清单的标记。
  if (!targeted) {
    budget.lastComplete = false
    if (!reuse) budget.snapshots++
  }
  const replacing = layers && state.skillLayers && layers !== state.skillLayers
  const providers = replacing && layers
    ? state.priorShadows?.get(layers)?.providers ?? new ShadowProviders()
    : state.shadowProviders
  // 隔离缓存只供查询。写入保留本轮实际解析出的宿主服务，避免异步扫描后重新选中另一层。
  const writer = readFunction(resolved, 'get')
    ? resolved as NonNullable<ReturnType<typeof shadowSkillsOf>>
    : shadowSkillsOf(deps.getService, deps.skills, agent)
  let registry = providers.forRound(resolved, lookup)
  const skills = reuse ? { snapshot: () => verified.snapshot } : registry
  const summaries = new Map<string, SkillSnapshotSummary>()
  const deniedSkills = deniedNames(effective, 'skills')
  const invalidated = budget.skillsChanged
  budget.skillsChanged = false
  if (targeted && (invalidated || replacing || !samePlace(placeOfLookup(lookup), state.lastLookup)
    || deniedSkills.some(name => !state.skillShadows.has(name)))) {
    budget.lastComplete = false
    const batch = await lookupBatch(registry, lookup)
    if (!batch) {
      deps.logger.warn('dsh-skill-scope: 定向补查不完整，保留已有遮蔽')
      return null
    }
    budget.lastComplete = true
    registry = batch
  }
  const inventory = targeted ? undefined : await readAgentSkills(skills, lookup, {
    showOfficialSkills: true,
    onSnapshot: ({ skills }) => {
      if (lookup.host === undefined) return
      const pending = new Set(deniedSkills.filter(name => replacing || !state.skillShadows.has(name)))
      for (const item of skills) {
        if (pending.has(item.name) && isInheritedSummary(registry, scope, item)) summaries.set(item.name, item)
      }
    },
  })
  if (inventory) budget.lastComplete = inventory.complete === true
  if (inventory && inventory.complete !== true) {
    deps.logger.warn(
      `dsh-skill-scope: skill 清单不完整（incomplete），本轮不改变收窄状态（agent=${agent.id}）`,
    )
    return null
  }
  const mcp = await planMcp(deps, state, lookup, deniedNames(effective, 'mcps'))
  if (!mcp) return null
  return {
    ...mcp,
    deniedSkills,
    summaries,
    registry,
    writer,
    providers,
    layers,
    presentSkills: inventory ? inventory.rows.map(row => row.name) : deniedSkills,
    hasInventory: inventory !== undefined,
    verification: {
      verifyPrevious: state.verifyOnRead,
      visibleOnRetry: retry || state.verifyOnRead
        ? inventory?.rows.filter(row => row.modelInvocable).map(row => row.name) : undefined,
    },
  }
}

type McpPlan = Pick<RoundPlan, 'lookup' | 'tools' | 'roster' | 'hiddenMcps' | 'onDemandServers'>

async function planMcp(
  deps: HookDeps, state: AgentState, lookup: SkillLookup, deniedMcps: readonly string[],
): Promise<McpPlan | null> {
  const agent = state.agent
  const scope = lookup.scope
  // 可见面只含当前可见工具，隐藏后会消失并误判成可释放；必须用 upstream 收窄前的
  // inherited-tool 清单，即 `tools.names(scope).restrictable`。读不到整轮跳过，
  // 不拿可见面顶替（`restrict` 对未知名字只校验 `allow`，但收窄面会因此变小）。
  const tools = toolsOf(deps.getService, deps.tools, agent)
  const restrictableNames = restrictableNamesOf(tools, scope)
  if (restrictableNames === null) {
    deps.logger.warn(
      `dsh-skill-scope: 宿主 tools 服务读不到可收窄工具集；本轮不改变收窄状态（agent=${agent.id}）`,
    )
    return null
  }
  const toolNames = [...restrictableNames]
  // 「策略里的名字现在存不存在」由三路并集判：配置名 ∪ 上轮已隐藏 ∪ 策略名前缀匹配。
  // 每路都会单独失手，缺口会把已关的 server 判成不存在 ⇒ 隐藏集缩 ⇒ restriction 重建：
  // 配置名两路各自 try/catch 会读短；`state.mcpHidden` 不许被放开；preset 挂载的 server
  // 只在工具面出现且名字可能被启发式切短。名册读失败不放弃整轮，另两路会兜底。
  // ACP 每会话 MCP 挂在 agent 自己的 own 层，写进策略只会「显示了但关不掉」。
  let knownServers: ReadonlySet<string>
  try {
    knownServers = new Set((await deps.configuredServers()).map((server) => server.name))
  } catch (error) {
    deps.logger.warn(
      `dsh-skill-scope: 读不到 MCP server 名册（${String(error)}），本轮按上轮已知名册与策略名前缀判定（agent=${agent.id}）`,
    )
    knownServers = new Set()
  }
  // 隐藏后 loader 从可见面与 getRegistration 消失，面板无法再反查 on-demand，所以在这里
  // （限制落地前）记下。只有仍在继承面且被本插件隐藏的 loader 才需要沿用旧判定。
  const onDemandServers = knownLoaders(tools, scope, toolNames, state, restrictableNames)
  const roster = rosterOf({
    configuredServers: [...knownServers, ...onDemandServers],
    lastHidden: state.mcpHidden,
    previousOwners: state.mcpDeny,
    policyNames: deniedMcps,
    toolNames,
  })
  const hiddenMcps = roster.hiddenOf(deniedMcps)
  return { tools, lookup, roster, hiddenMcps, onDemandServers }
}

// Cordis 可能为同一个服务返回不同代理，实际持有各作用域注册的是 layers。
function registryLayers(service: unknown): object | undefined {
  return asRecord(asRecord(service)?.['layers']) ?? undefined
}

interface RoundContext {
  deps: HookDeps
  state: AgentState
  plan: RoundPlan
  chain: ReturnType<typeof serial>
  canKeepSeals: () => boolean
}

/**
 * Skill 侧：只做逐名 shadow，`changed` 只反映本段是否注册或释放了封条。
 * 不要再套一层 `chain(...)`：`applySkillShadow` 自己用传进去的 `serial` 包住函数体，会自锁。
 */
async function applySkillPhase(
  { deps, state, plan, chain, canKeepSeals }: RoundContext,
  canRegister: () => boolean,
): Promise<{ changed: boolean }> {
  let changed = false
  const skills = plan.writer
  if (skills === null) {
    deps.logger.warn(
      `dsh-skill-scope: 宿主 skills 服务缺少 snapshot() 或 get()，跳过 skill 遮蔽（agent=${state.agent.id}）`,
    )
    return { changed }
  }
  const layers = plan.layers
  if (layers && state.skillLayers && layers !== state.skillLayers) {
    const prior = state.priorShadows ??= new Map()
    if (state.skillShadows.size) {
      prior.set(state.skillLayers, { applied: state.skillShadows, providers: state.shadowProviders })
    }
    // 新表未接管完就切回时，继续使用该层原有的句柄。
    state.skillShadows = prior.get(layers)?.applied ?? new Map()
    prior.delete(layers)
    state.shadowProviders = plan.providers
  }
  if (layers) state.skillLayers = layers
  const before = state.skillShadows
  const result = await applySkillShadow({
    skills: readFunction(plan.registry, 'get') ? plan.registry as typeof skills : skills,
    scoped: {
      // 加固（非必要）：异步读定义期间 Agent 可能已卸载，让注册在更早的位置停下。
      register: (definition, agent) => {
        if (!canKeepSeals()) return () => {}
        if (typeof agent === 'object' && agent !== null
          && isSkillRegistry(skills) && isSkillSummary(definition)) {
          return state.shadowProviders.register(
            skills, agent, definition,
          )
        }
        return deps.scoped.register(definition, agent)
      },
    },
    lookup: plan.lookup,
    agent: state.agent,
    denied: plan.deniedSkills,
    present: plan.presentSkills,
    applied: state.skillShadows,
    serial: chain,
    logger: deps.logger,
    // 落地后回读复验：漏网只记 warning，不回滚不抛错——抛错会冒到 catch 而 fail-open，
    // 结果是一个 skill 都关不上。
    verifyStillVisible: true,
    verification: plan.verification,
    summaries: plan.summaries,
    canRegister,
  })
  if (!canKeepSeals()) {
    for (const dispose of result.applied.values()) releaseOne(deps, 'skill shadow', dispose)
    // 防御性清空：正常路径下 `agent/disposed` 已删掉 state；留着防漏 delete 时旧句柄被当成「还封着」。
    state.skillShadows = new Map()
    return { changed: false }
  }
  state.skillShadows = result.applied
  changed = result.registered.length > 0 || result.released.length > 0

  // 不变量守卫：策略要关且清单里有的名字，上轮已封就不许凭空消失，把静默泄漏变成带名字的告警。
  const desired = new Set(plan.deniedSkills)
  const present = new Set(plan.presentSkills)
  if (state.priorShadows) {
    for (const [owner, prior] of state.priorShadows) {
      for (const name of prior.applied.keys()) {
        if (desired.has(name) && !state.skillShadows.has(name)) continue
        // 复验和前一个释放回调都可能触发切回旧表。失效计划不再回收句柄。
        if (!canRegister()) return { changed }
        releaseShadow(prior.applied, name, deps.logger)
      }
      if (!prior.applied.size) state.priorShadows.delete(owner)
    }
    if (!state.priorShadows.size) delete state.priorShadows
  }
  const vanished = [...before.keys()].filter(
    (name) => desired.has(name) && present.has(name) && !state.skillShadows.has(name),
  )
  if (vanished.length > 0) {
    deps.logger.warn(
      `dsh-skill-scope: 遮蔽不变量被破坏，${vanished.length} 个名字在策略与清单都没变的情况下失去封条：`
        + `${vanished.slice(0, 10).join(', ')}${vanished.length > 10 ? ' …' : ''}`,
    )
  }
  return { changed }
}

async function applyMcpPhase(
  { deps, state, plan, chain, canKeepSeals }: Omit<RoundContext, 'plan'> & { plan: McpPlan },
): Promise<{ changed: boolean }> {
  const scope = plan.lookup.scope
  let changed = false
  // 入口不判 `canKeepSeals()`：`applyRound` 刚判过且中间无 await，段内被 disposed 由下面晚到分支处理。
  // ── MCP 侧：`applyMcpRestriction` 不接收 `serial`，由本层串行化；当轮展开结果并上上轮仍在
  // 隐藏集里的名字、不覆盖——`deny` 只随策略解除变小，而它是「先挂新层、后撤旧层」，覆盖式
  // 写法会让漏掉的工具在窗口内重新可见。解析口径与展开都由 `plan.roster` 提供（同一本名册）。
  // 上轮的名字不要求当前仍可收窄：`deny` 里的未知名字是惰性的，不会抛错。
  const derived = plan.roster.expand(plan.hiddenMcps)
  const kept = plan.roster.keptOf(state.mcpDeny.keys(), new Set(plan.hiddenMcps))
  const proposed = [...new Set([...derived, ...kept])].sort()
  const denyEntries: Array<[string, string]> = []
  for (const name of proposed) {
    const server = plan.roster.serverOf(name)
    if (server === null) {
      deps.logger.warn(`dsh-skill-scope: 无法解析被限制工具「${name}」的 server 归属，本轮不改变收窄状态`)
      return { changed }
    }
    denyEntries.push([name, server])
  }
  const mcpKey = `${plan.hiddenMcps.join(',')}|deny=${proposed.join(',')}`
  const owner = registryLayers(plan.tools)
  if (mcpKey !== state.mcpSeal?.key || owner !== state.mcpSeal?.owner) {
    const next = await chain(() =>
      applyMcpRestriction({
        tools: { restrict: (filter, agent) => deps.scopedTools.restrict(filter, agent, plan.tools) },
        deny: proposed,
        key: mcpKey,
        canCommit: () => owner === registryLayers(toolsOf(deps.getService, deps.tools, state.agent)),
        owner,
        previous: state.mcpSeal,
        agent: scope,
        onReleaseError: (error) => {
          // 措辞必须与 `releaseOne` 的「释放 … 失败」不同，否则「没接线」会被另一条日志掩盖。
          deps.logger.warn(`dsh-skill-scope: 撤销 mcp restriction 失败：${String(error)}`)
        },
      }),
    )
    if (!canKeepSeals()) {
      releaseOne(deps, 'mcp restriction', next.release)
      // 旧句柄已被释放（先挂新后撤旧），state 不能继续指着它。
      state.mcpSeal = null
      state.mcpDeny = new Map()
      state.mcpHidden = []
      return { changed }
    }
    state.mcpSeal = next
    state.mcpDeny = new Map(denyEntries)
    state.mcpHidden = [...plan.hiddenMcps]
    changed = true
  }
  state.onDemandServers = plan.onDemandServers
  return { changed }
}

async function applyPromptPhase(
  { deps, state, plan, chain, canKeepSeals }: RoundContext,
): Promise<{ changed: boolean }> {
  const scope = plan.lookup.scope
  let changed = false
  // ── Prompt 侧：`mcp:<server>` 的 text 是无参闭包、不随工具消失，必须覆盖同名段落；同样由本层串行化。
  if (!canKeepSeals()) return { changed }
  const promptKey = plan.hiddenMcps.join(',')
  const resolved = plan.hiddenMcps.length ? deps.prompt.resolve?.(scope) : undefined
  const owner = registryLayers(resolved)
  if (promptKey !== state.promptSeal?.key || owner !== state.promptSeal?.owner) {
    const next = await chain(() =>
      applyPromptSuppression({
        prompt: deps.prompt,
        servers: plan.hiddenMcps,
        key: promptKey,
        canCommit: () => !plan.hiddenMcps.length || owner === registryLayers(deps.prompt.resolve?.(scope)),
        owner,
        resolved,
        previous: state.promptSeal,
        agent: scope,
        onReleaseError: (error) => {
          deps.logger.warn(`dsh-skill-scope: 撤销 prompt 段落失败：${String(error)}`)
        },
      }),
    )
    if (!canKeepSeals()) {
      releaseOne(deps, 'prompt suppression', next.release)
      state.promptSeal = null
      return { changed }
    }
    state.promptSeal = next
    changed = true
  }
  return { changed }
}

/**
 * 落地一轮：逐名 shadow → restriction → prompt 段落撤销，并把 disposer 记进状态。
 * 三段共用本轮这条 `serial()` 链；跨轮串行由记录上的 `chain`（`AgentRecord.chain`）提供，
 * 不要把那条链传进来（会把三段排到自己后面而自锁）。
 * 返回 `changed`：注册会改变宿主 revision，调用方据此决定是否再跑一轮。
 */
async function applyRound(
  deps: HookDeps,
  state: AgentState,
  plan: RoundPlan,
  canKeepSeals: () => boolean,
  canContinue: () => boolean,
): Promise<{ changed: boolean }> {
  const round = { deps, state, plan, chain: serial(), canKeepSeals }
  const skill = await applySkillPhase(round, canContinue)
  if (!canContinue()) return { changed: skill.changed }
  const mcp = await applyMcpPhase(round)
  if (!canContinue()) return { changed: skill.changed || mcp.changed }
  const prompt = await applyPromptPhase(round)
  return { changed: skill.changed || mcp.changed || prompt.changed }
}

/**
 * 释放一个状态上剩下的全部封条、restriction 与 prompt 覆盖；失败只 warn。
 * skill 侧必须逐个释放：逐名维护下没有整组句柄，释放失败的名字直接丢弃。
 */
function releaseState(deps: HookDeps, state: AgentState): void {
  for (const prior of state.priorShadows?.values() ?? []) {
    for (const dispose of prior.applied.values()) releaseOne(deps, 'skill shadow', dispose)
  }
  delete state.priorShadows
  for (const dispose of state.skillShadows.values()) releaseOne(deps, 'skill shadow', dispose)
  releaseOne(deps, 'mcp restriction', state.mcpSeal?.release ?? null)
  releaseOne(deps, 'prompt suppression', state.promptSeal?.release ?? null)
  state.skillShadows = new Map()
  state.mcpDeny = new Map()
  state.mcpHidden = []
  state.mcpSeal = null
  state.promptSeal = null
  state.lastLookup = null
  state.lastPolicyCwd = null
}

function releaseOne(deps: HookDeps, label: string, dispose: (() => void) | null): void {
  if (dispose === null) return
  try {
    releaseOnce(dispose)
  } catch (error) {
    deps.logger.warn(`dsh-skill-scope: 释放 ${label} 失败：${String(error)}`)
  }
}

/**
 * 装好五个监听器，返回停止函数与「保存后重新落地」入口。
 *
 * - `agent/created`：创建时落地。整个函数体包 try/catch——事件是 serial 派发的，监听器
 *   抛错会让会话创建失败，异常必须降级成「按空策略运行」+ warn。载荷里的 `signal` 透传到
 *   `lookupOf`，创建期的工作目录检查可被取消。
 * - 安装时 `reapplyLiveAgents`：枚举当前 live Agent 并等待逐个重新落地，覆盖插件热重载时
 *   旧实例释放的状态；先装事件监听器再取快照，避免漏掉枚举期间新创建的 Agent。
 * - `agent/disposed`：释放该会话的全部 shadow/restriction 并摘掉状态。
 * - `skills/change` / `tools/change`：先重读策略再按差分重算对应一侧；名称用斜杠。
 * - `session/event` 的 `workspace-root/change`：工作目录变化后重新落地，策略按新目录重读；
 *   不订阅这个事件会一直停在创建时的目录。
 *
 * 返回值经 `ctx.effect` 纳管。另有两条不经事件的入口：`reapply` 由路由层显式调用——策略
 * 保存只写文件、不发事件，不补这一步同会话改策略要等新会话才生效；另一条是
 * `src/assembly.ts` 的 `watchManagerServers`，MCP server 配置变化只能由 `watch()` 流驱动。
 */
export function installAgentHooks(
  ctx: HookContextLike,
  deps: HookDeps,
): { stopAll: () => void; reapply: () => Promise<void>; reapplyLiveAgents: () => Promise<void> } {
  /** 插件级开关：卸载后所有记录都不再落地。每 Agent 的标记在 `deps.states` 的记录里。 */
  let stopped = false
  const movedDuringApply = new WeakSet<AgentRecord>()

  // 用预算对象的身份区分两次独立请求，位置相同也不能把旧复验带到新一轮。
  const active = new WeakMap<AgentRecord, ScanBudget>()

  const scheduleVerification = (record: AgentRecord, budget: ScanBudget, verify: () => Promise<void>): void => {
    const schedule = record.schedule
    setTimeout(() => {
      void record.chain(async () => {
        if (stopped || schedule.disposed || record.schedule !== schedule || active.get(record) !== budget) return
        await verify()
      }).catch(error => deps.logger.warn(`dsh-skill-scope: 延迟复验失败：${String(error)}`))
    }, 0)
  }

  const needsPolicyBatch = (record: AgentRecord, steady: ScanBudget): boolean =>
    record.schedule.policyPending === true && !record.creation && steady.snapshots >= 2 && !steady.lastComplete

  const locationChangedFor = (
    record: AgentRecord,
    place: ReturnType<typeof placeOfLookup>,
    policyCwd: string | null,
    servicesChanged: () => boolean,
  ): (() => boolean) => () => {
    if (servicesChanged()) return true
    if (policyCwd !== cwdOf(deps.getService, record.state.agent)) return true
    const current = currentPlace(deps.getService, record.state.agent)
    // HMR 退订后仍可能完成创建，远端切换不能依赖事件。纯本地 ensure 的
    // 返回值可能尚未反映在 get 上，此时策略目录变化已由上面的检查覆盖。
    return current !== null
      && (place.host !== null || current.host !== null || movedDuringApply.has(record))
      && !samePlace(current, place)
  }

  const configureRoundVerification = (
    record: AgentRecord,
    budget: ScanBudget,
    computed: RoundPlan,
    lookup: SkillLookup,
    place: ReturnType<typeof placeOfLookup>,
    servicesChanged: () => boolean,
    isActive: () => boolean,
    limit: number,
  ): void => {
    const { state } = record
    // 定向补查未取得新快照，不能结清上一轮的复验。
    if (computed.hasInventory) delete state.verifyOnRead
    if (budget.snapshots >= limit) {
      // 本次仍须同步落地。只延后写后诊断。
      computed.verification.deferVerification = (verify) => {
        if (!record.creation) {
          // 稳态两次读取都已用完。复用下次请求的首份完整快照，不排第三次扫描。
          state.verifyOnRead = true
          return
        }
        // 创建监听器可能属于已停用的旧实例。实际写入者持有当前调度表。
        budget.scheduleVerification = () => scheduleVerification(record, budget, async () => {
          if (isActive() && !servicesChanged() && !lookup.signal?.aborted && samePlace(place, state.lastLookup)) {
            await verify()
          }
        })
      }
      return
    }

    computed.verification.onVerify = (snapshot) => {
      budget.snapshots++
      const verified = { lookup, snapshot, layers: computed.layers }
      budget.verified = verified
      const discard = (): void => {
        budget.lastComplete = false
        if (budget.verified === verified) delete budget.verified
      }
      void snapshot.then(result => { if (result.complete !== true) discard() }, discard)
    }
  }

  const applyPendingToolChangeWithoutSkillRescan = async (
    record: AgentRecord,
    lookup: SkillLookup,
    budget: ScanBudget,
    isActive: () => boolean,
    locationChanged: () => boolean,
    canKeepSeals: () => boolean,
  ): Promise<boolean> => {
    if (budget.snapshots < (record.creation ? 4 : 2) || budget.lastComplete || record.state.mcpHidden.length === 0) {
      return false
    }
    const plan = await planMcp(deps, record.state, lookup, record.state.mcpHidden)
    if (plan && isActive() && !locationChanged()) {
      await applyMcpPhase({ deps, state: record.state, plan, chain: serial(), canKeepSeals })
    }
    return true
  }

  const runScheduledRound = async (
    record: AgentRecord,
    steady: ScanBudget,
    round: { discardedSnapshot: boolean; locationChanged: () => boolean },
    isActive: () => boolean,
    canKeepSeals: () => boolean,
  ): Promise<void> => {
    const { state, schedule } = record
    // ensure 可能恢复工作目录，先定位再读策略，避免按旧目录扫描一轮。
    const lookup = await lookupOf(deps.getService, state.agent, record.creation?.signal)
    if (!isActive()) return
    const policyCwd = cwdOf(deps.getService, state.agent)
    const place = placeOfLookup(lookup)
    let servicesChanged = (): boolean => false
    round.locationChanged = locationChangedFor(record, place, policyCwd, servicesChanged)
    const effective = await evaluate(deps, policyCwd)
    if (!isActive()) return
    if (round.locationChanged()) {
      schedule.pending = true
      return
    }

    const budget = record.creation ?? steady
    const limit = record.creation ? 4 : 2
    active.set(record, budget)
    const toolsPending = schedule.toolsPending
    schedule.toolsPending = false
    // 复验失败不能吞掉同时到达的工具通知。只扩展已生效的隐藏集，
    // 不采用新策略，不解除任何已有 deny，也不额外扫描技能目录。
    if (toolsPending) {
      const handled = await applyPendingToolChangeWithoutSkillRescan(
        record,
        lookup,
        budget,
        isActive,
        round.locationChanged,
        canKeepSeals,
      )
      if (handled) return
    }

    const retry = round.discardedSnapshot || budget.snapshots >= 2
    const computed = await planRound(deps, state.agent, effective, state, lookup, retry, budget, limit)
    if (!isActive()) return
    if (computed === null) {
      round.discardedSnapshot = true
      if (!budget.retriedUnreadable) {
        budget.retriedUnreadable = true
        schedule.pending = true
      }
      return
    }

    // 换目录和切换 preset 注册表都会使已读清单失效。比较底层对象，忽略代理变化。
    const toolsLayers = registryLayers(computed.tools)
    servicesChanged = () =>
      computed.layers !== registryLayers(skillsOf(deps.getService, deps.skills, state.agent))
      || toolsLayers !== registryLayers(toolsOf(deps.getService, deps.tools, state.agent))
    round.locationChanged = locationChangedFor(record, place, policyCwd, servicesChanged)
    if (round.locationChanged()) {
      round.discardedSnapshot = true
      schedule.pending = true
      return
    }

    state.lastLookup = place
    state.lastPolicyCwd = policyCwd
    reground(state, effective)
    // HMR 只停止排程，允许已开始的阶段提交句柄。真正销毁时新旧轮都要停止。
    const canContinue = (): boolean => isActive() && !round.locationChanged()
    configureRoundVerification(record, budget, computed, lookup, place, servicesChanged, isActive, limit)
    const { changed } = await applyRound(deps, state, computed, canKeepSeals, canContinue)
    // 写后复验允许再求值一次，不增加扫描。真实外部通知仍会设置 pending。
    if (changed && (budget.snapshots < limit || budget.verified)) schedule.pending = true
  }

  const runDrainIteration = async (
    record: AgentRecord,
    source: string,
    steady: ScanBudget,
    discardedSnapshot: boolean,
    isActive: () => boolean,
    canKeepSeals: () => boolean,
  ): Promise<{ stop: boolean; discardedSnapshot: boolean }> => {
    const { state, schedule, chain } = record
    if (needsPolicyBatch(record, steady)) return { stop: true, discardedSnapshot }
    schedule.policyPending = false
    schedule.pending = false
    movedDuringApply.delete(record)
    const round = { discardedSnapshot, locationChanged: (): boolean => false }
    try {
      await chain(async () => {
        if (isActive()) await runScheduledRound(record, steady, round, isActive, canKeepSeals)
      })
    } catch (error) {
      ctx.logger.warn(`dsh-skill-scope: ${source} 落地失败（agent=${state.agent.id}）：${String(error)}`)
    }
    // ensure 初始化时会为自己的目录提交一条事件。相同位置是日志写入，不重跑整轮；
    // 真实位置变化才重排，并丢弃这次读取结果。
    if (isActive() && round.locationChanged()) {
      round.discardedSnapshot = true
      schedule.pending = true
    }
    return { stop: false, discardedSnapshot: round.discardedSnapshot }
  }

  const drainAgent = async (record: AgentRecord, source: string, steady: ScanBudget): Promise<void> => {
    const { schedule } = record
    if (schedule.disposed || schedule.applying || stopped) return
    schedule.applying = true
    // HMR 时首轮不能在尚无封条时放行。未接管前由旧实例完成创建；已接管则由
    // onCreated 继续等待新实例的 flight。普通销毁在任何阶段都优先。
    const canKeepSeals = (): boolean => !record.schedule.disposed
    const isActive = (): boolean =>
      canKeepSeals() && (!stopped || (record.creation !== undefined && record.schedule === schedule))
    // 读不全的 provider 不得让 agent/created 永久挂起：一次有限重读后等后续通知。
    let discardedSnapshot = false
    try {
      do {
        const result = await runDrainIteration(record, source, steady, discardedSnapshot, isActive, canKeepSeals)
        if (result.stop) return
        discardedSnapshot = result.discardedSnapshot
      } while (schedule.pending && isActive())
    } finally {
      schedule.applying = false
    }
  }

  /**
   * 请求为一条记录落地。入参是**记录**而不是状态：串行链与调度标记都在记录上，而「已摘除的
   * 记录」根本拿不到（摘除只发生在 `take` / `takeAll`），所以这一路不会为已释放的 Agent 重装。
   */
  const requestAgentApply = (record: AgentRecord, source: string): Promise<void> => {
    const applyState = record.schedule
    if (stopped || applyState.disposed) return Promise.resolve()
    applyState.pending = true
    const running = applyState.inFlight
    if (running !== null) return running
    // 外层 do/while 只兜「请求落在 drain 退出判定之后」这个窗口。`inFlight` 必须在 drain
    // 收尾的同一同步段里清空并结算，否则窗口内的请求会拿到已结算的 Promise 并丢掉 `pending`。
    let settle: () => void = () => {}
    const flight = new Promise<void>((resolve) => {
      settle = resolve
    })
    applyState.inFlight = flight
    let steady: ScanBudget = { snapshots: 0, retriedUnreadable: false }
    active.set(record, record.creation ?? steady)
    void (async () => {
      try {
        do {
          if (needsPolicyBatch(record, steady)) {
            steady = { snapshots: 0, retriedUnreadable: false }
            active.set(record, steady)
          }
          await drainAgent(record, source, steady)
        } while (applyState.pending && !stopped && !applyState.disposed)
      } catch (error) {
        ctx.logger.warn(`dsh-skill-scope: ${source} 调度失败（${String(error)}）`)
      } finally {
        applyState.inFlight = null
        delete steady.verified
        settle()
      }
    })()
    return flight
  }

  const onCreated = async (payload: AgentCreatedPayload): Promise<void> => {
    try {
      if (stopped) return
      const agent = asAgentLike(payload?.agent)
      if (agent === null) {
        ctx.logger.warn('dsh-skill-scope: agent/created 负载形状不符，跳过落地')
        return
      }
      let cwd: string | null = null
      try {
        cwd = cwdOf(deps.getService, agent)
      } catch (error) {
        ctx.logger.warn(`dsh-skill-scope: agent/created 工作目录查询失败，按全局策略落地（${String(error)}）`)
      }
      if (cwd === null) {
        // 空 cwd 的会话仍要落地（此时只按全局策略求值）：宿主 announce() 只等这个 Promise，
        // 提前返回会让首个 pre-step 读到未收窄的清单。
        ctx.logger.warn(`dsh-skill-scope: agent/created 缺少工作目录，按全局策略落地（agent=${agent.id}）`)
      }
      const signal = payload?.signal
      // 必须等过滤落地：宿主 announce() 会 await 本 Promise，提前返回会让首个 agent/pre-step 读到未收窄的清单。
      const record = deps.states.record(agent)
      const creation: NonNullable<AgentRecord['creation']> = record.creation ??= { waiters: 0, snapshots: 0, retriedUnreadable: false }
      creation.waiters++
      if (signal !== undefined) creation.signal = signal
      try {
        let schedule = record.schedule
        await requestAgentApply(record, 'agent/created')
        while (record.schedule !== schedule) {
          schedule = record.schedule
          await schedule.inFlight
        }
      } finally {
        if (--creation.waiters === 0) {
          delete record.creation
          delete creation.verified
          const schedule = creation.scheduleVerification
          delete creation.scheduleVerification
          schedule?.()
        }
      }
    } catch (error) {
      ctx.logger.warn(`dsh-skill-scope: agent/created 落地失败，按空策略继续（${String(error)}）`)
    }
  }

  let retryEnumeration = false
  const enumerateLiveAgents = (): AgentRecord[] => {
    if (stopped) return []
    retryEnumeration = true
    try {
      const agents = deps.getService.get('agents')
      const list = readFunction(agents, 'list')
      if (list === null) {
        ctx.logger.warn('dsh-skill-scope: 宿主 agents 服务没有 list()，无法恢复存量 Agent 的收窄状态')
        return []
      }
      const liveAgents = list.call(agents)
      if (!Array.isArray(liveAgents)) {
        ctx.logger.warn('dsh-skill-scope: 宿主 agents.list() 未返回数组，无法恢复存量 Agent 的收窄状态')
        return []
      }
      const records: AgentRecord[] = []
      const unreadable = new Set<unknown>()
      for (const value of liveAgents) {
        try {
          const agent = asAgentLike(value)
          if (agent !== null) records.push(deps.states.record(agent))
          else unreadable.add(value)
        } catch (error) {
          unreadable.add(value)
          ctx.logger.warn(`dsh-skill-scope: 跳过形状异常的存量 Agent（${String(error)}）`)
        }
      }
      retryEnumeration = unreadable.size > 0
      for (const stale of deps.states.handoffs.takeUnclaimed(unreadable)) {
        stale.schedule.disposed = true
        releaseState(deps, stale.state)
      }
      return records
    } catch (error) {
      ctx.logger.warn(`dsh-skill-scope: 枚举或恢复存量 Agent 失败（${String(error)}）`)
      return []
    }
  }

  const reapplyLiveAgents = async (): Promise<void> => {
    await Promise.all(enumerateLiveAgents().map(record => requestAgentApply(record, '插件装配后恢复存量 Agent')))
  }

  // 枚举失败不能让交接表永久脱离调度。先同步接管，再统一调度，避免同一记录跑两遍。
  const recordsForChange = (): AgentRecord[] => {
    if (retryEnumeration) enumerateLiveAgents()
    return deps.states.records()
  }

  const onDisposed = (value: unknown): void => {
    const agent = asRecord(value)?.['agent']
    if (!agent || typeof agent !== 'object') return
    const record = deps.states.takeDisposed(agent)
    if (record === undefined) return
    record.schedule.disposed = true
    record.schedule.pending = false
    releaseState(deps, record.state)
  }

  const reapply = async (): Promise<void> => {
    await Promise.all(recordsForChange().map(record => {
      record.schedule.policyPending = true
      return requestAgentApply(record, '策略变化后重新')
    }))
  }

  const onChange = async (): Promise<void> => {
    await Promise.all(recordsForChange().map(record => requestAgentApply(record, '清单变化后重新')))
  }

  const onSessionEvent = (session: unknown, event: unknown): void => {
    if (stopped) return
    const eventRecord = asRecord(event)
    if (eventRecord === null || eventRecord['type'] !== 'workspace-root/change') return
    const sessionId = readString(asRecord(session), 'id')
    if (sessionId === null) return
    if (retryEnumeration) {
      void onChange()
      return
    }
    const data = asRecord(eventRecord['data'])
    const place = placeOfEvent(data)
    for (const record of deps.states.records()) {
      const { id, session: agentSession } = record.state.agent
      if (id !== sessionId && agentSession.id !== sessionId) continue
      // 落地期间到达的事件不排程：`workingDirectory.ensure` 会为自己的初始化提交同一条
      // 事件；drainAgent 收尾会用投影再比一次位置，真实变化不会漏。
      if (record.schedule.applying) {
        movedDuringApply.add(record)
        continue
      }
      // host 事件比 host 的 id 与 host.cwd，本机事件比 cwd；与本轮 lookup 相同说明这个位置
      // 已经求过值，跳过，不重跑整轮（快照预算）。
      if (place !== null && samePlace(place, record.state.lastLookup)
        && cwdOf(deps.getService, record.state.agent) === record.state.lastPolicyCwd) continue
      // 不串行等：事件分发不该被落地拖住；requestAgentApply 已把错误收进 warn 并共享 inFlight。
      void requestAgentApply(record, '工作目录变化后重新')
    }
  }

  const offCreated = ctx.on('agent/created', onCreated)
  const offDisposed = ctx.on('agent/disposed', onDisposed)
  // 事件名必须带斜杠：cordis 的 `EventsService` 用事件名做精确字符串键，无任何归一化，
  // 写成点号的 `skills.change` 不报错也永远不会被调用。
  const offSkills = ctx.on('skills/change', () => {
    return Promise.all(recordsForChange().map(record => {
      const budget = record.creation ?? active.get(record)
      const own = record.state.shadowProviders.consumeRegistrationNotice?.()
      // 自身同步注册的通知由本轮写后复验覆盖。其他来源的通知仍必须重排。
      if (own && record.schedule.applying) return
      if (budget) {
        delete budget.verified
        budget.skillsChanged = true
      }
      return requestAgentApply(record, '清单变化后重新')
    }))
  })
  const offTools = ctx.on('tools/change', () => Promise.all(recordsForChange().map(record => {
    record.schedule.toolsPending = true
    return requestAgentApply(record, '工具变化后重新')
  })))
  const offSessionEvent = ctx.on('session/event', onSessionEvent)

  /**
   * 释放全部存活状态（插件卸载）。必须同时退订五个监听器：`ctx.on` 的返回值是退订函数，
   * 不退订就是监听器泄漏，下次 `agent/created` 会同时跑新旧两份执行层。每个退订各自
   * try/catch，一个失败不影响其余。
   */
  const stopAll = (): void => {
    if (stopped) return
    stopped = true
    // 先摘记录再退订：退订会拦住 `releaseState` 释放途中由宿主回调进来的新一轮落地。
    const reloading = deps.isHmrReloading?.() === true
    const records = deps.states.takeAll()
    // 枚举失败时旧记录仍在交接表；普通卸载也必须回收这些记录。
    if (!reloading) records.push(...deps.states.handoffs.takeUnclaimed())
    for (const { schedule } of records) {
      schedule.disposed = !reloading
      schedule.pending = false
    }
    for (const off of [offCreated, offDisposed, offSkills, offTools, offSessionEvent]) {
      try {
        off()
      } catch (error) {
        ctx.logger.warn(`dsh-skill-scope: 退订监听器失败：${String(error)}`)
      }
    }
    if (reloading) {
      deps.states.handoffs.leave(records)
    } else {
      for (const { state } of records) releaseState(deps, state)
    }
  }

  ctx.effect(() => stopAll)
  return { stopAll, reapply, reapplyLiveAgents }
}
