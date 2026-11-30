import type { EffectivePolicy } from '../policy/evaluate.ts'
import { deniedNames } from '../policy/evaluate.ts'
import type { PolicyStore } from '../policy/store.ts'
import {
  restrictableNamesOf,
  serverNameOf,
  type McpToolFace,
} from '../inventory/mcp.ts'
import { releaseOnce } from './dispose.ts'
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
 * 事件接线：把宿主事件翻成「重新求值策略 → 重算隐藏集 → 重新落地」，收窄只在
 * `agent/created` 与该会话后续的清单变化时执行，不挂 `agent/pre-step`。
 *
 * `agent/created` 的监听器必须等过滤真正落地才返回（宿主 `announce()` 会 await 它），
 * 这是「落地早于首次装配」的唯一屏障；但 `mcp:<server>` 段落不随工具可见性消失，仍需
 * 在同一轮覆盖同名段落（见 `src/agent/prompt.ts`）。策略不冻结，每轮重读两层并求值。
 */

/** Host 侧 ctx 的最小面：`on` 订阅、`effect` 纳管、`logger`、`get` 取服务。 */
export interface HookContextLike {
  on(event: string, listener: (...args: never[]) => unknown): () => void
  effect(callback: () => unknown): unknown
  get(name: string): unknown
  logger: { warn(message: string): void }
}

/**
 * `installAgentHooks` 的依赖。不 inject `systemPrompt`：段落覆盖走 `scopedPrompt` 惰性
 * 代理（按 Agent 解析，取不到即 fail-open），写进 `inject` 会让无该服务的 profile 停在 waiting。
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
    // 必须原样保留宿主对象本体：`dsh-scope` 的层查找按对象身份索引，上面造的
    // `{ id, ctx, session }` 是新对象，拿它查不到 agent 层，被遮蔽的名字会全部读回
    // `modelInvocable: true`。
    raw: value,
  }
}

/**
 * 取该 Agent 的 cwd；缺失、空串或全空白时返回 `null`（调用方 warn 后放弃本轮）。
 *
 * 判空用 `trim()`、返回值保留原值：全空白串会被 `join` 成相对路径而读进进程当前目录的策略；
 * 反过来 trim 返回值会把 `/p ` 指向别处。路由侧用同一判据，两侧不许各写一套。
 */
function cwdOf(agent: AgentLike): string | null {
  const cwd = agent.session.header?.cwd
  return typeof cwd === 'string' && cwd.trim() !== '' ? cwd : null
}

/**
 * 重读两层策略并求值。读不到工作区策略时按「不进一步收窄」处理，而不是「保持上一次的值」。
 */
async function evaluate(deps: HookDeps, agent: AgentLike): Promise<EffectivePolicy> {
  const cwd = cwdOf(agent)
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
  /** 策略要求关闭、且名册里确实存在的 MCP server 名。 */
  hiddenMcps: string[]
  /** 可收窄工具名全集（来自 upstream 的 inherited-tool 面，不受本插件掩码影响）。 */
  toolNames: string[]
  /**
   * 本轮认哪些名字算现存 server：配置名 ∪ 上轮已隐藏 ∪ 策略名前缀匹配，只增不减；
   * 换成「配置名集合」会因读短让含 `__` 的名字被切短，`deny` 认不出该工具而变空。
   */
  roster: ReadonlySet<string>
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
): Promise<RoundPlan | null> {
  const cwd = cwdOf(agent)
  const scope = agent.raw ?? agent
  // 必须用完整清单（含面板里隐藏的官方 skill），否则已保存的策略会静默失效；
  // `cwd` 为 null 时省略该字段，空串会被解析成进程当前目录。
  const inventory = await readAgentSkills(deps.skills, scope, cwd, { showOfficialSkills: true })
  if (inventory.complete !== true) {
    deps.logger.warn(
      `dsh-skill-scope: skill 清单不完整（incomplete），本轮不改变收窄状态（agent=${agent.id}）`,
    )
    return null
  }
  // 可见面只含当前可见工具，隐藏后会消失并误判成可释放；必须用 upstream 收窄前的
  // inherited-tool 清单。面相按代探测：`deps.tools.view` 在 0.2.3-alpha.3 上不存在，
  // 直接点会抛 TypeError 并被 `drainAgent` 吞成 warn，连 skill shadow 也一起不落地。
  const restrictableNames = restrictableNamesOf(deps.tools, scope)
  if (restrictableNames === null) {
    deps.logger.warn(
      `dsh-skill-scope: 宿主 tools 服务既无 names/view，读不到可收窄工具集；本轮不改变收窄状态（agent=${agent.id}）`,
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
    knownServers = new Set(await deps.configuredServers())
  } catch (error) {
    deps.logger.warn(
      `dsh-skill-scope: 读不到 MCP server 名册（${String(error)}），本轮按上轮已知名册与策略名前缀判定（agent=${agent.id}）`,
    )
    knownServers = new Set()
  }
  const deniedMcps = deniedNames(effective, 'mcps')
  // 第三路：用策略里用户配的名字直接比对 `mcp__<name>__`，绕开会把 `foo__bar` 猜成 `foo` 的启发式。
  const byPrefix = deniedMcps.filter((name) => toolNames.some((tool) => tool.startsWith(`mcp__${name}__`)))
  const roster = new Set([...knownServers, ...state.mcpHidden, ...byPrefix])
  const hiddenMcps = deniedMcps.filter((name) => roster.has(name))
  return {
    deniedSkills: deniedNames(effective, 'skills'),
    presentSkills: inventory.rows.map((row) => row.name),
    hiddenMcps,
    toolNames,
    roster,
  }
}

/**
 * `tools.restrict()` 是否因为 `deny` 里有未知名字而拒绝。
 *
 * `0.2.2` 线的文案含 `names unknown`，只按这条子串判定，别的抛错必须原样冒出来；
 * 本插件从不写 `allow`，该抛错只可能来自 `deny` 校验。
 */
function isUnknownDenyNames(error: unknown): boolean {
  return error instanceof Error && error.message.includes('names unknown')
}

/**
 * Skill 侧：只做逐名 shadow，`changed` 只反映本段是否注册或释放了封条。
 * 不要再套一层 `chain(...)`：`applySkillShadow` 自己用传进去的 `serial` 包住函数体，会自锁。
 */
async function applySkillPhase(
  deps: HookDeps,
  state: AgentState,
  plan: RoundPlan,
  chain: <T>(operation: () => Promise<T>) => Promise<T>,
  isActive: () => boolean,
): Promise<{ changed: boolean }> {
  // 空 cwd 保留 `null`（不是 `''`）：`applySkillShadow` 靠它省略 `cwd` 字段，空串会被当成进程当前目录。
  const cwd = cwdOf(state.agent)
  const scope = state.agent.raw ?? state.agent
  let changed = false
  const before = state.skillShadows
  const result = await applySkillShadow({
    // `applySkillShadow` 要的面比 `HookDeps.skills` 宽且两边各自声明，不为消掉 `as never` 改公开签名。
    skills: deps.skills as never,
    scoped: {
      // 加固（非必要）：异步读定义期间 Agent 可能已卸载，让注册在更早的位置停下。
      register: (definition, agent) => isActive() ? deps.scoped.register(definition, agent) : () => {},
    },
    cwd,
    agent: state.agent,
    denied: plan.deniedSkills,
    present: plan.presentSkills,
    applied: state.skillShadows,
    serial: chain,
    logger: deps.logger,
    // 落地后回读复验：漏网只记 warning，不回滚不抛错——抛错会冒到 catch 而 fail-open，
    // 结果是一个 skill 都关不上。
    verifyStillVisible: true,
    // 复验的 scope 必须是宿主本体：`dsh-scope` 按对象身份查层，替身查不到 agent 层。
    scopeOf: scope,
  })
  if (!isActive()) {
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
  deps: HookDeps,
  state: AgentState,
  plan: RoundPlan,
  chain: <T>(operation: () => Promise<T>) => Promise<T>,
  isActive: () => boolean,
): Promise<{ changed: boolean }> {
  const scope = state.agent.raw ?? state.agent
  let changed = false
  // 入口不判 `isActive()`：`applyRound` 刚判过且中间无 await，段内被 disposed 由下面晚到分支处理。
  // ── MCP 侧：`applyMcpRestriction` 不接收 `serial`，由本层串行化；当轮展开结果并上上轮仍在
  // 隐藏集里的名字、不覆盖——`deny` 只随策略解除变小，而它是「先挂新层、后撤旧层」，覆盖式
  // 写法会让漏掉的工具在窗口内重新可见。解析口径用 `roster` 而非会读短的 `knownServers`。
  // 上轮的名字不要求当前仍可收窄：`deny` 里的未知名字是惰性的，不会抛错。
  const derived = denyFor(plan.toolNames, plan.hiddenMcps, plan.roster)
  const hiddenSet = new Set(plan.hiddenMcps)
  const kept = [...state.mcpDeny].filter((name) => {
    // `serverNameOf` 在当前输入形状下不会返回 `null`，这个分支是防御性的。
    const server = serverNameOf(name, plan.roster)
    return server !== null && hiddenSet.has(server)
  })
  const proposed = [...new Set([...derived, ...kept])].sort()
  // 严格代宿主（见 `AgentState.denyStrict`）连 `deny` 里的名字一起校验、未知名字直接抛，
  // 所以每轮先与当前工具面求交，别让整轮收窄反复失败。
  const knownTools = new Set(plan.toolNames)
  const narrow = (names: string[]): string[] =>
    state.denyStrict ? names.filter((name) => knownTools.has(name)) : names
  const keyOf = (names: string[]): string => `${plan.hiddenMcps.join(',')}|deny=${names.join(',')}`
  // 严格代上「隐藏集非空、求交后不剩名字」＝工具面读不到；下发空 `deny` 等于释放旧层，
  // 所以这一段不下发、`state` 不动，但 prompt 段仍要当轮撤掉。
  const heldBackOnStrictHost = (names: string[]): boolean =>
    state.denyStrict && names.length === 0 && plan.hiddenMcps.length > 0
  const warnHeldBack = (): void => {
    deps.logger.warn(
      'dsh-skill-scope: 严格代宿主（0.2.2 线）上工具面读空，本轮保留旧 restriction 不重建；'
        + '仍在隐藏集里的 server 继续靠旧层挡住已知工具。',
    )
  }
  let deny = narrow(proposed)
  let mcpKey = keyOf(deny)
  if (mcpKey !== state.mcpKey) {
    const attempt = (names: string[], key: string) =>
      chain(() =>
        applyMcpRestriction({
          tools: deps.scopedTools,
          deny: names,
          key,
          previous: mcpRestrictionOf(state),
          agent: scope,
          onReleaseError: (error) => {
            // 措辞必须与 `releaseOne` 的「释放 … 失败」不同，否则「没接线」会被另一条日志掩盖。
            deps.logger.warn(`dsh-skill-scope: 撤销 mcp restriction 失败：${String(error)}`)
          },
        }),
      )
    let next: RestrictionState | null = null
    let heldBack = false
    if (heldBackOnStrictHost(deny)) {
      warnHeldBack()
      heldBack = true
    } else {
      try {
        next = await attempt(deny, mcpKey)
      } catch (error) {
        // 整轮抛错会让新禁的 server 一直没被挡住，比丢掉陈旧名字更糟：改与当前工具面求交
        // 重试一次，并把结论记进 `state.denyStrict`，此后每轮都按严格代处理。
        if (!isUnknownDenyNames(error)) throw error
        state.denyStrict = true
        deny = narrow(proposed)
        mcpKey = keyOf(deny)
        deps.logger.warn(
          `dsh-skill-scope: 宿主校验 deny 里的名字（0.2.2 线），本轮改与当前工具面求交（${proposed.length} → ${deny.length} 个名字）。`
            + '该版本上，暂时读不到工具面的 server 无法保持持续收窄。',
        )
        if (heldBackOnStrictHost(deny)) {
          warnHeldBack()
          heldBack = true
        } else {
          next = await attempt(deny, mcpKey)
        }
      }
    }
    if (!heldBack) {
      if (!isActive()) {
        releaseOne(deps, 'mcp restriction', next?.release ?? null)
        // 旧句柄已被释放（先挂新后撤旧），state 不能继续指着它；`next === null`（隐藏集变空）时同样归零。
        state.mcpKey = ''
        state.mcpDispose = null
        state.mcpDeny = new Set()
        state.mcpHidden = []
        return { changed }
      }
      state.mcpKey = mcpKey
      state.mcpDispose = next === null ? null : next.release
      state.mcpDeny = new Set(deny)
      state.mcpHidden = [...plan.hiddenMcps]
      changed = true
    }
  }
  return { changed }
}

async function applyPromptPhase(
  deps: HookDeps,
  state: AgentState,
  plan: RoundPlan,
  chain: <T>(operation: () => Promise<T>) => Promise<T>,
  isActive: () => boolean,
): Promise<{ changed: boolean }> {
  const scope = state.agent.raw ?? state.agent
  let changed = false
  // ── Prompt 侧：`mcp:<server>` 的 text 是无参闭包、不随工具消失，必须覆盖同名段落；同样由本层串行化。
  if (!isActive()) return { changed }
  const promptKey = plan.hiddenMcps.join(',')
  if (promptKey !== state.promptKey) {
    const next = await chain(() =>
      applyPromptSuppression({
        prompt: deps.prompt,
        servers: plan.hiddenMcps,
        key: promptKey,
        previous: promptSuppressionOf(state),
        agent: scope,
        onReleaseError: (error) => {
          deps.logger.warn(`dsh-skill-scope: 撤销 prompt 段落失败：${String(error)}`)
        },
      }),
    )
    if (!isActive()) {
      releaseOne(deps, 'prompt suppression', next?.release ?? null)
      state.promptKey = ''
      state.promptDispose = null
      return { changed }
    }
    state.promptKey = promptKey
    state.promptDispose = next === null ? null : next.release
    // 普通轮里通常冗余；但严格代 held-back 轮整段跳过 MCP、不置 `changed`，此处是唯一真落了东西的地方。
    changed = true
  }
  return { changed }
}

/**
 * 落地一轮：逐名 shadow → restriction → prompt 段落撤销，并把 disposer 记进状态。
 * 三段共用本轮这条 `serial()` 链；跨轮串行由外层 `chainFor` 提供，不要把那条链传进来。
 * 返回 `changed`：注册会改变宿主 revision，调用方据此决定是否再跑一轮。
 */
async function applyRound(
  deps: HookDeps,
  state: AgentState,
  plan: RoundPlan,
  isActive: () => boolean = () => true,
): Promise<{ changed: boolean }> {
  const chain = serial()
  const skill = await applySkillPhase(deps, state, plan, chain, isActive)
  if (!isActive()) return { changed: skill.changed }
  const mcp = await applyMcpPhase(deps, state, plan, chain, isActive)
  const prompt = await applyPromptPhase(deps, state, plan, chain, isActive)
  return { changed: skill.changed || mcp.changed || prompt.changed }
}

/** 把状态里的 key 与 release 拼回 `applyMcpRestriction` 需要的 `RestrictionState`。 */
function mcpRestrictionOf(state: AgentState): RestrictionState | null {
  if (state.mcpDispose === null) return null
  return { key: state.mcpKey, release: state.mcpDispose }
}

function promptSuppressionOf(state: AgentState): SuppressionState | null {
  if (state.promptDispose === null) return null
  return { key: state.promptKey, release: state.promptDispose }
}

/**
 * 释放一个状态上剩下的全部封条、restriction 与 prompt 覆盖；失败只 warn。
 * skill 侧必须逐个释放：逐名维护下没有整组句柄，释放失败的名字直接丢弃。
 */
function releaseState(deps: HookDeps, state: AgentState): void {
  for (const dispose of state.skillShadows.values()) releaseOne(deps, 'skill shadow', dispose)
  releaseOne(deps, 'mcp restriction', state.mcpDispose)
  releaseOne(deps, 'prompt suppression', state.promptDispose)
  state.skillShadows = new Map()
  state.mcpDeny = new Set()
  state.mcpHidden = []
  state.mcpDispose = null
  state.promptDispose = null
  state.mcpKey = ''
  state.promptKey = ''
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
 * 装好四个监听器，返回停止函数与「保存后重新落地」入口。
 *
 * - `agent/created`：创建时落地。整个函数体包 try/catch——事件是 serial 派发的，监听器
 *   抛错会让会话创建失败，异常必须降级成「按空策略运行」+ warn。
 * - `agent/disposed`：释放该会话的全部 shadow/restriction 并摘掉状态。
 * - `skills/change` / `tools/change`：先重读策略再按差分重算对应一侧；名称用斜杠。
 *
 * 返回值经 `ctx.effect` 纳管。另有两条不经事件的入口：`reapply` 由路由层显式调用——策略
 * 保存只写文件、不发事件，不补这一步同会话改策略要等新会话才生效；另一条是
 * `src/assembly.ts` 的 `watchManagerServers`，MCP server 配置变化只能由 `watch()` 流驱动。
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
     * 本轮 drain 的完成信号；`null` 表示没有 drain 在跑。并发调用方必须共享它，否则「已有
     * 过滤在跑」时会拿到已结算的 Promise 直接返回，自己请求的那次过滤还没发生。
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
    // 读不全的 provider 不得让 agent/created 永久挂起：一次有限重读后等后续通知。
    let retriedUnreadable = false
    try {
      do {
        schedule.pending = false
        try {
          await chainFor(state.agent.id)(async () => {
            const effective = await evaluate(deps, state.agent)
            if (!isActive()) return
            const computed = await planRound(deps, state.agent, effective, state)
            if (!isActive()) return
            if (computed === null) {
              if (!retriedUnreadable) {
                retriedUnreadable = true
                schedule.pending = true
              }
              return
            }
            reground(state, effective)
            const { changed } = await applyRound(deps, state, computed, isActive)
            // 注册会改变宿主 revision，落地后即使没收到通知也再读一次清单；`changed` 就是精确信号。
            if (changed) schedule.pending = true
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
    // 外层 do/while 只兜「请求落在 drain 退出判定之后」这个窗口。`inFlight` 必须在 drain
    // 收尾的同一同步段里清空并结算，否则窗口内的请求会拿到已结算的 Promise 并丢掉 `pending`。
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
      // 空 cwd 的会话仍然建 state：创建期跳过，但此后每次通知都要为它求值（此时只读全局策略）。
      deps.states.ensure(agent)
      ctx.logger.warn(`dsh-skill-scope: agent/created 缺少 cwd，跳过落地（agent=${agent.id}）`)
      return
    }
    const state = deps.states.ensure(agent)
    // 必须等过滤落地：宿主 announce() 会 await 本 Promise，提前返回会让首个 agent/pre-step 读到完整目录。
    await requestAgentApply(state, 'agent/created')
  }

  const onDisposed = (value: unknown): void => {
    // 取载荷里的 `agent` 而非 `value` 本身：后者没有 `session`，`asAgentLike` 恒为 null，整段释放变死代码。
    const payload = typeof value === 'object' && value !== null ? (value as { agent?: unknown }) : null
    const agent = asAgentLike(payload?.agent)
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
  // 事件名必须带斜杠：cordis 的 `EventsService` 用事件名做精确字符串键，无任何归一化，
  // 写成点号的 `skills.change` 不报错也永远不会被调用。
  const offSkills = ctx.on('skills/change', onChange as never)
  const offTools = ctx.on('tools/change', onChange as never)

  /**
   * 释放全部存活状态（插件卸载）。必须同时退订四个监听器：`ctx.on` 的返回值是退订函数，
   * 不退订就是监听器泄漏，下次 `agent/created` 会同时跑新旧两份执行层。每个退订各自
   * try/catch，一个失败不影响其余。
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

  ctx.effect(() => stopAll)
  return { stopAll, reapply: onChange }
}
