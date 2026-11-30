import type { EffectivePolicy } from '../policy/evaluate.ts'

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
  /** 上一轮 MCP 限制的 `key`（`hidden|deny=…`）；空串表示尚未装配。 */
  mcpKey: string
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
  /** 上一轮 prompt 段落撤销对应的隐藏集 `key`；空串表示尚未装配。 */
  promptKey: string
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
   * 撤销集合（`promptKey`）是**两件事**，不要拿它当「已撤说明段落」的记录。
   */
  mcpHidden: string[]
  /** 上一轮 MCP 限制的释放函数。 */
  mcpDispose: (() => void) | null
  /** 上一轮 prompt 段落撤销的释放函数。 */
  promptDispose: (() => void) | null
}

/**
 * 按 Agent id 归档的执行层状态（设计 5.3）。
 * 用对象实例持有 Map 而非模块级单例：宿主可以按 profile 建多份，测试也能互不干扰。
 */
export class AgentStates {
  private readonly byId = new Map<string, AgentState>()

  /** 幂等：同一个 Agent（同对象或同 id）永远拿到同一个状态。 */
  ensure(agent: AgentLike): AgentState {
    const existing = this.byId.get(agent.id)
    if (existing !== undefined) return existing
    const state: AgentState = {
      agent,
      policy: null,
      skillShadows: new Map(),
      mcpKey: '',
      denyStrict: false,
      promptKey: '',
      mcpDeny: new Set(),
      mcpHidden: [],
      mcpDispose: null,
      promptDispose: null,
    }
    this.byId.set(agent.id, state)
    return state
  }

  get(agentId: string): AgentState | undefined {
    return this.byId.get(agentId)
  }

  delete(agentId: string): AgentState | undefined {
    const state = this.byId.get(agentId)
    if (state === undefined) return undefined
    this.byId.delete(agentId)
    return state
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