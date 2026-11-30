import type { EffectivePolicy } from '../policy/evaluate.ts'
import type { Seal } from './seal.ts'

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
  /**
   * 上一轮 MCP 限制的句柄（`key` 为 `hidden|deny=…`）；`null` 表示尚未装配或已释放。
   *
   * 存句柄而不是「key + dispose 两个字段」：交接协议（`src/agent/seal.ts` 的 `swap`）要求
   * 「这一轮装了什么」与「怎么撤掉它」同生共死，分成两个字段时这个不变量只能靠注释维持。
   */
  mcpSeal: Seal | null
  /**
   * 宿主是否**校验 `deny` 里的名字**（0.2.2 线为真）。
   *
   * `0.2.3-alpha.3` 只校验 `allow`（`dsh-tools/lib/index.js:580`），`deny` 里的未知名字
   * 是惰性的；更早的一代（`0.2.2` 线）连 `deny` 一起校验，未知名字直接抛
   * `tools.restrict() names unknown global tool(s)`（项目依赖里装的就是这个版本：
   * `dsh-tools/lib/index.js:464-466` 的 `[...allow ?? [], ...deny ?? []].filter(...)`）。
   *
   * 这条分支落在**声明范围之外**：`package.json` 的 `engines.dsh` 是
   * `>=0.2.3-alpha.1 <0.4.0-0`，而 `engines.dsh` 一旦声明就单独决定、`peerDependencies`
   * 的 dsh 项被忽略（见 `docs/design.md` §12 与 `docs/dsh-runtime-facts.md`），所以 `0.2.2` 线不在支持范围内。
   * 保留它的理由是防御：用户若自行放宽区间，整轮 `restrict` 会一直抛错，结果是「新禁的
   * server 根本没被挡住」——比丢掉陈旧名字糟得多。
   *
   * 该标志**一次性置位、不回收**（随 `AgentState` 生命周期）：本插件只写 `deny`、从不写
   * `allow`，所以 `restrict` 因未知名抛错只可能来自 `deny` 校验；误判的代价是该会话此后
   * 每轮多一次求交（更保守），不会多关或少关策略以外的名字。
   */
  denyStrict: boolean
  /** 上一轮 prompt 段落撤销的句柄（`key` 为隐藏 server 名列表）；`null` 表示尚未装配或已释放。 */
  promptSeal: Seal | null
  /**
   * 上一轮真正下发的 `deny` 工具名。
   *
   * 与当轮展开结果取并集后才下发：可收窄集读短了不能自动缩小 `deny`，
   * 否则「读短 → deny 变少 → 建新层撤旧层 → 那批工具短暂重开」。
   */
  mcpDeny: Set<string>
  /**
   * 上一轮真正**下发 deny** 的隐藏 server 名（`heldBack` 那轮不更新）。
   *
   * 两个用途：① `planRound` 的 roster 在配置名读空时据此保持不缩；② 与说明段落的
   * 撤销集合（`promptSeal.key`）是**两件事**，不要拿它当「已撤说明段落」的记录。
   */
  mcpHidden: string[]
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
  disposed: boolean
  /**
   * 本轮 drain 的完成信号；`null` 表示没有 drain 在跑。并发调用方必须共享它，否则「已有
   * 过滤在跑」时会拿到已结算的 Promise 直接返回，自己请求的那次过滤还没发生。
   */
  inFlight: Promise<void> | null
}

/**
 * 一个 Agent 的执行记录（设计 5.3）：状态、串行链、调度标记。
 *
 * 三样东西必须**一起建、一起摘**——这就是把它们放在同一条记录里的理由。分开存时
 * 「释放时删哪几张表」要在每个出口各写一遍（`agent/disposed` 与插件卸载两条），
 * 漏一张的行为是「下轮为已释放的 Agent 重装封条」，只在时序上偶发。
 */
export interface AgentRecord {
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
  /** 上一轮下发 deny 的隐藏 server 名。 */
  hiddenMcps: string[]
  /** 段落覆盖的安装指纹（隐藏 server 名的规范化字符串）；`null` 表示没有覆盖。 */
  promptKey: string | null
  /** 宿主是否校验 `deny` 里的名字（见 {@link AgentState.denyStrict}）。 */
  denyStrict: boolean
}

/** 把一条记录投影成可读结论。纯函数：不复制可变容器，只复制对外可见的那几项。 */
export function inspectAgent(state: AgentState): AgentInspection {
  return {
    agent: state.agent,
    policy: state.policy,
    sealedSkills: [...state.skillShadows.keys()].sort(),
    mcpKey: state.mcpSeal === null ? null : state.mcpSeal.key,
    deniedTools: [...state.mcpDeny].sort(),
    hiddenMcps: [...state.mcpHidden],
    promptKey: state.promptSeal === null ? null : state.promptSeal.key,
    denyStrict: state.denyStrict,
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
  private readonly byId = new Map<string, AgentRecord>()

  /** 幂等：同一个 Agent（同对象或同 id）永远拿到同一条记录。 */
  record(agent: AgentLike): AgentRecord {
    const existing = this.byId.get(agent.id)
    if (existing !== undefined) return existing
    const created: AgentRecord = {
      state: {
        agent,
        policy: null,
        skillShadows: new Map(),
        mcpSeal: null,
        denyStrict: false,
        promptSeal: null,
        mcpDeny: new Set(),
        mcpHidden: [],
      },
      chain: serial(),
      schedule: { applying: false, pending: false, disposed: false, inFlight: null },
    }
    this.byId.set(agent.id, created)
    return created
  }

  /** {@link record} 的状态那一半；调用方只需要状态时用它。 */
  ensure(agent: AgentLike): AgentState {
    return this.record(agent).state
  }

  get(agentId: string): AgentState | undefined {
    return this.byId.get(agentId)?.state
  }

  /** 该 Agent 的只读投影；`null` 表示没有这条记录（尚未创建或已摘除）。 */
  inspect(agentId: string): AgentInspection | null {
    const record = this.byId.get(agentId)
    return record === undefined ? null : inspectAgent(record.state)
  }

  /** 全部记录（遍历重落地用）。摘除请走 {@link take} / {@link takeAll}。 */
  records(): AgentRecord[] {
    return [...this.byId.values()]
  }

  /** 取出并摘除：调用方拿到记录后负责释放句柄，不需要（也不能）再删表。 */
  take(agentId: string): AgentRecord | undefined {
    const record = this.byId.get(agentId)
    if (record === undefined) return undefined
    this.byId.delete(agentId)
    return record
  }

  /** 同上，一次取走全部（插件卸载）。 */
  takeAll(): AgentRecord[] {
    const all = [...this.byId.values()]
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
