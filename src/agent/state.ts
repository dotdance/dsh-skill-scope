import type { SkillLookup, SkillsServiceLike } from '../inventory/skills.ts'
import type { EffectivePolicy } from '../policy/evaluate.ts'
import type { Seal } from './seal.ts'
import { scopeOf, type LookupPlace } from './lookup.ts'
import { ShadowProviders } from './shadow-provider.ts'
import { handoffsFor } from './handoff.ts'

/**
 * 执行层看到的 Agent 最小面（设计 5.1）。
 * 刻意只声明本层真正用到的四个成员（`raw` 是第四个：层查找要传宿主对象**本体**，
 * 重新构造的 `{ id, … }` 读不到 agent 层），避免把 `dsh-agent` 的具体实现拉进类型依赖。
 */
export interface AgentLike {
  id: string
  ctx: { get(name: string): unknown }
  session: { id: string; header?: { cwd?: string } }
  /**
   * 宿主的原始 Agent 对象本体（由 `asAgentLike` 原样保存）。
   *
   * **承重字段，不能删**：`dsh-scope` 的层查找按**对象身份**索引
   * （`peek(scope)` 用 `this.scoped.get(scope)`；`scopeChainOf(key)` 用 `scopeParents`
   * WeakMap）。`asAgentLike` 返回的是新造的 `{ id, ctx, session }`，字段相同但
   * `!==` 本体；拿它当 `snapshot({ scope })` 会查不到 agent 层，退化成只读全局层，
   * 于是**每个已遮蔽的名字都读回 `modelInvocable: true`**（实测 137 个全部误报
   * 为「漏网」）。要读 agent 层，必须传这个本体。
   *
   * 测试替身可以省略；省略时读取方退回用替身自身。
   */
  raw?: unknown
}

/** 一个 Agent 的执行层状态（设计 5.3）。 */
export interface AgentState {
  agent: AgentLike
  /**
   * 当前生效的两层策略；装配前为 `null`。
   *
   * 生产路径只写不读（`reground` 写、面板与执行层各自重新读盘/读载荷）——它是留给
   * 测试与将来排查的观察窗：断言「这一轮确实按新策略重新接地了」。别据此做决策。
   */
  policy: EffectivePolicy | null
  /**
   * 当前生效的 skill 遮蔽：名字 → 该名字自己的释放函数。
   *
   * **逐名维护，不是整组句柄**：整组句柄只能「全放再全装」，那会把清单抖动
   * 变成一次全量遮蔽失效（2026-11-29）。逐名之后，释放的唯一理由是策略解除
   * （见 `src/agent/skills.ts`）。
   */
  skillShadows: Map<string, () => void>
  shadowProviders: ShadowProviders
  skillLayers?: object
  /** 注册表切换后，待新层成功接管再释放的旧句柄。 */
  priorShadows?: Map<object, { applied: Map<string, () => void>; providers: ShadowProviders }>
  /** 稳态重试写入后，由下一份完整清单复验。 */
  verifyOnRead?: boolean
  /**
   * 上一轮 MCP 限制的句柄（`key` 为 `hidden|deny=…`）；`null` 表示尚未装配或已释放。
   *
   * 存句柄而不是「key + dispose 两个字段」：交接协议（`src/agent/seal.ts` 的 `swap`）要求
   * 「这一轮装了什么」与「怎么撤掉它」同生共死，分成两个字段时这个不变量只能靠注释维持。
   */
  mcpSeal: Seal | null
  /** 上一轮 prompt 段落撤销的句柄（`key` 为隐藏 server 名列表）；`null` 表示尚未装配或已释放。 */
  promptSeal: Seal | null
  /**
   * 上一轮下发的 `deny` 工具名 → 限制它的 server。
   *
   * 与当轮展开结果取并集后才下发：可收窄集读短了不能自动缩小 `deny`，
   * 否则「读短 → deny 变少 → 建新层撤旧层 → 那批工具短暂重开」。
   */
  mcpDeny: Map<string, string>
  /**
   * 上一轮真正**下发 deny** 的隐藏 server 名。
   *
   * 两个用途：① `planRound` 的 roster 在配置名读空时据此保持不缩；② 与说明段落的
   * 撤销集合（`promptSeal.key`）是**两件事**，不要拿它当「已撤说明段落」的记录。
   */
  mcpHidden: string[]
  /**
   * 最近一轮 `lookupOf` 解析出的工作目录位置（没有工作目录时 `cwd: null`；远程 host 时记录
   * host id 与 host.cwd）。
   *
   * 用来区分「已经按这个位置求过值」与「真的换了目录」：`workingDirectory.ensure` 在初始化时
   * 会自己提交 `workspace-root/change`，事件位置与这里相同就不重跑整轮（快照预算）。
   */
  lastLookup: LookupPlace | null
  /** 远端位置不变时，会话策略目录仍可能单独变化。 */
  lastPolicyCwd: string | null
  /**
   * 历轮从 loader 工具反查到的 on-demand server 名。隐藏后 loader 会从可见面与
   * `getRegistration` 消失，面板无法再反查，只在可收窄面仍有该 loader 时保留。
   */
  onDemandServers: Set<string>
}

/**
 * 按提交顺序执行操作的串行链（设计 5.3）。
 */
export type Chain = <T>(operation: () => Promise<T>) => Promise<T>

/**
 * 一次 drain 的调度标记（设计 5.3）。与 {@link AgentState} 同生共死：它描述的正是「这个
 * Agent 的状态此刻在做什么」，分成两张表时两者会在某一侧漏删。
 */
export interface ApplySchedule {
  applying: boolean
  pending: boolean
  policyPending?: boolean
  toolsPending?: boolean
  disposed: boolean
  /**
   * 本轮 drain 的完成信号；`null` 表示没有 drain 在跑。并发调用方必须共享它，否则「已有
   * 过滤在跑」时会拿到已结算的 Promise 直接返回，自己请求的那次过滤还没发生。
   */
  inFlight: Promise<void> | null
}

/** 同一批并发请求共享扫描次数、一次复验结果与有限重读机会。 */
export interface ScanBudget {
  snapshots: number
  lastComplete?: boolean
  skillsChanged?: boolean
  scheduleVerification?: () => void
  verified?: { layers?: object; lookup: SkillLookup; snapshot: ReturnType<SkillsServiceLike['snapshot']> }
  retriedUnreadable: boolean
}

/**
 * 一个 Agent 的执行记录（设计 5.3）：状态、串行链、调度标记。
 *
 * 三样东西必须**一起建、一起摘**——这就是把它们放在同一条记录里的理由。分开存时
 * 「释放时删哪几张表」要在每个出口各写一遍（`agent/disposed` 与插件卸载两条），
 * 漏一张的行为是「下轮为已释放的 Agent 重装封条」，只在时序上偶发。
 */
export interface AgentRecord {
  /** 创建监听器跨 HMR 等待同一条记录，直到最后一个并发创建请求返回。 */
  creation?: ScanBudget & { waiters: number; signal?: AbortSignal }
  state: AgentState
  /** 该 Agent 的串行链：保证「创建」与「清单变化」不交叉（见 {@link Chain}）。 */
  chain: Chain
  schedule: ApplySchedule
}

/**
 * 一条执行记录的**只读投影**（设计 5.3）：这一轮封了什么、挡了哪些工具、盖了哪些段落。
 *
 * 每个字段对应一个可以被问出来的问题，而不是记录里的一个存储位置——所以测试（以及将来的
 * 观测入口）不必知道 `Seal` 与 Map 的内部形状，也不会随状态字段的搬动一起改。测试直接读
 * `state.mcpSeal?.key` 时，字段一改名就有 59 处要跟着动；读投影时改的是这一个函数。
 *
 * `null` 一律表示**尚未装配或已释放**；空串/空数组表示「已装配，但这一轮没有东西要装」——
 * 这两种状态必须能分开（`mcpKey: ''` 与 `mcpKey: null` 的差别正是「已知的空」与「还不知道」）。
 */
export interface AgentInspection {
  /** 这条记录对应的 Agent 本体（断言「注册用的是宿主本体」时用它）。 */
  agent: AgentLike
  /** 最近一次求值出的策略；`null` 表示还没读过。 */
  policy: EffectivePolicy | null
  /** 已生效的 skill 封条名（升序）。 */
  sealedSkills: string[]
  /** 本轮 MCP 掩码的安装指纹；`null` 表示尚未装配或已释放。 */
  mcpKey: string | null
  /** 真正下发给 `restrict` 的工具名（升序）。 */
  deniedTools: string[]
  mcpDeny: ReadonlyMap<string, string>
  /** 上一轮下发 deny 的隐藏 server 名。 */
  hiddenMcps: string[]
  onDemandServers: string[]
  /** 段落覆盖的安装指纹（隐藏 server 名的规范化字符串）；`null` 表示没有覆盖。 */
  promptKey: string | null
}

/** 把一条记录投影成可读结论。纯函数：不复制可变容器，只复制对外可见的那几项。 */
export function inspectAgent(state: AgentState): AgentInspection {
  return {
    agent: state.agent,
    policy: state.policy,
    sealedSkills: [...state.skillShadows.keys()].sort(),
    mcpKey: state.mcpSeal === null ? null : state.mcpSeal.key,
    mcpDeny: new Map(state.mcpDeny),
    deniedTools: [...state.mcpDeny.keys()].sort(),
    hiddenMcps: [...state.mcpHidden],
    onDemandServers: [...state.onDemandServers].sort(),
    promptKey: state.promptSeal === null ? null : state.promptSeal.key,
  }
}

/**
 * 按 Agent id 归档的执行记录（设计 5.3）。
 * 用对象实例持有 Map 而非模块级单例：宿主可以按 profile 建多份，测试也能互不干扰。
 *
 * **摘除只走 `take` / `takeAll`**：`Map.delete` 只出现在这两个方法里，所以「记录从哪来、
 * 到哪去」各只有一个答案。
 */
export class AgentStates {
  // 同 id 的新对象可能早于旧对象的 disposed 事件到达。各自持有句柄直到自身销毁。
  private readonly byId = new Map<string, Map<unknown, AgentRecord>>()

  private find(id: string, agent?: AgentLike): AgentRecord | undefined {
    const scopes = this.byId.get(id)
    if (!scopes) return undefined
    return agent ? scopes.get(scopeOf(agent)) : [...scopes.values()].at(-1)
  }

  readonly handoffs: ReturnType<typeof handoffsFor>

  constructor(root: object = globalThis) {
    this.handoffs = handoffsFor(root)
  }

  /** 幂等：同一个 Agent 本体永远拿到同一条记录。 */
  record(agent: AgentLike): AgentRecord {
    const scopes = this.byId.get(agent.id) ?? new Map<unknown, AgentRecord>()
    const scope = scopeOf(agent)
    const existing = scopes.get(scope)
    if (existing !== undefined) return existing
    this.byId.set(agent.id, scopes)
    const schedule: ApplySchedule = {
      applying: false, pending: false, disposed: false, inFlight: null,
    }
    const adopted = this.handoffs.take(scope)
    if (adopted !== undefined) {
      // 旧 drain 持有自己的 schedule；复用同一记录和串行链，旧轮提交完才可启动新轮。
      adopted.state.agent = agent
      adopted.schedule = schedule
      scopes.set(scope, adopted)
      return adopted
    }
    const created: AgentRecord = {
      state: {
        agent,
        policy: null,
        skillShadows: new Map(),
        shadowProviders: new ShadowProviders(),
        mcpSeal: null,
        promptSeal: null,
        mcpDeny: new Map(),
        mcpHidden: [],
        lastLookup: null,
        lastPolicyCwd: null,
        onDemandServers: new Set(),
      },
      chain: serial(),
      schedule,
    }
    scopes.set(scope, created)
    return created
  }

  /** {@link record} 的状态那一半；调用方只需要状态时用它。 */
  ensure(agent: AgentLike): AgentState {
    return this.record(agent).state
  }

  get(agentId: string, agent?: AgentLike): AgentState | undefined {
    return this.find(agentId, agent)?.state
  }

  /** 该 Agent 的只读投影；`null` 表示没有这条记录（尚未创建或已摘除）。 */
  inspect(agentId: string, agent?: AgentLike): AgentInspection | null {
    const record = this.find(agentId, agent)
    return record === undefined ? null : inspectAgent(record.state)
  }

  /** 全部记录（遍历重落地用）。摘除请走 {@link take} / {@link takeAll}。 */
  records(): AgentRecord[] {
    return [...this.byId.values()].flatMap(scopes => [...scopes.values()])
  }

  /** 取出并摘除：调用方拿到记录后负责释放句柄，不需要（也不能）再删表。 */
  take(agentId: string, agent?: AgentLike): AgentRecord | undefined {
    const scopes = this.byId.get(agentId)
    const record = this.find(agentId, agent)
    if (!record || !scopes) return undefined
    scopes.delete(scopeOf(record.state.agent))
    if (scopes.size === 0) this.byId.delete(agentId)
    return record
  }

  /** 销毁载荷可能已无法读取 session 或 id，按宿主对象本体匹配。 */
  takeDisposed(scope: object): AgentRecord | undefined {
    for (const [id, scopes] of this.byId) {
      const record = scopes.get(scope)
      if (record) return this.take(id, record.state.agent)
    }
    return this.handoffs.take(scope)
  }

  /** 同上，一次取走全部（插件卸载）。 */
  takeAll(): AgentRecord[] {
    const all = this.records()
    this.byId.clear()
    return all
  }

  ids(): string[] {
    return [...this.byId.keys()]
  }
}

/**
 * 用最新求值出的策略覆盖状态（设计 v1.4）。
 *
 * 策略**不冻结**：无论这次是首次装配还是任何一次变更通知，调用方都会重新读取
 * 全局层与工作区层并求值，然后在这里无条件覆盖。因此不存在「首个快照获胜」的规则——
 * 一次保存会重新接地所有存活 Agent，变化在下一个回合边界生效。
 */
export function reground(state: AgentState, policy: EffectivePolicy): void {
  state.policy = policy
}

/**
 * 建一条按提交顺序执行的串行链（设计 5.3）。
 *
 * 每个操作都接在同一条 `tail` 之后，`finally` 里释放。释放用的是「忽略结果的续接」，
 * 因此某个操作 reject 不会把链打断——后续操作照常排在前一个的 `finally` 之后执行。
 */
export function serial(): <T>(operation: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(operation, operation)
    // 链尾吞掉结果与错误，只保留「前一个已完成」这一事实；调用方拿到的仍是 result 本身。
    tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}
