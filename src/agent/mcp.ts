import { swap, type Seal } from './seal.ts'

/**
 * 收窄面：`restrict` 按**该 Agent 的作用域**加一层工具掩码，返回释放函数；只声明 `deny`
 * （本插件不用 `allow`）。第二个实参是本插件加的，宿主签名只有 `restrict(filter)`、生效层由被调用
 * 实例的 `ctx` 决定，多出的 `agent` 由 `src/assembly.ts` 的 `makeScopedService` 消费。可选只为
 * 让测试替身忽略它，**生产调用点必须传**，省略时掩码整段不生效并 warn。
 */
export interface ScopedToolsFace {
  restrict(filter: { deny: string[] }, agent?: unknown, resolvedTools?: unknown): () => void
}

/**
 * 一轮 MCP 限制的句柄：`key` 是「隐藏集 + 真正下发的 deny」的指纹，`release` 是本层掩码的
 * 宿主 disposer。交接规则与 prompt 通道共用（见 `seal.ts` 的 `swap`）。
 */
export type RestrictionState = Seal

/**
 * 应用一轮 MCP 限制。
 *
 * 交接协议（同 key 复用 / 空集即释放 / 先装新后放旧 / 装失败不动旧的）全在 `swap` 里；
 * 本函数只负责这个通道的两件私有事实：`deny` 由谁展开（`ServerRoster.expand`，调用方算好传进来）与
 * 什么算「要装」（`deny` 非空）。绝不用空数组调 `restrict`：`{ deny: [] }` 是空掩码，
 * 应表达为「没有限制」——释放旧的、句柄的 `release` 记作 `null`（会抛错的是两个键都不给的 `restrict({})`，
 * 本函数从不那样调用）。本函数也不重跑装配：`agent/created` 的 serial 派发已保证落地早于
 * 该 Agent 首次装配。
 */
export async function applyMcpRestriction(input: {
  tools: ScopedToolsFace
  deny: readonly string[]
  key: string
  owner?: object
  canCommit?: () => boolean
  previous: RestrictionState | null
  /** 决定生效作用域的 Agent（装配层经 `agentService` 解析它的作用域服务）：生产必传。 */
  agent?: unknown
  /** 旧句柄释放失败的上报口。省略时静默吞掉。 */
  onReleaseError?: (error: unknown) => void
}): Promise<RestrictionState> {
  return swap({
    previous: input.previous,
    key: input.key,
    owner: input.owner,
    canCommit: input.canCommit,
    install: () =>
      input.deny.length === 0 ? null : input.tools.restrict({ deny: [...input.deny] }, input.agent),
    onReleaseError: input.onReleaseError,
  })
}
