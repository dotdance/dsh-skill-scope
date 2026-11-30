import { serverNameOf } from '../inventory/mcp.ts'
import { releaseOnce } from './dispose.ts'

/**
 * 收窄面：`restrict` 按**该 Agent 的作用域**加一层工具掩码，返回释放函数；只声明 `deny`
 * （本插件不用 `allow`）。第二个实参是本插件加的，宿主签名只有 `restrict(filter)`、生效层由被调用
 * 实例的 `ctx` 决定，多出的 `agent` 由 `src/assembly.ts` 的 `makeScopedService` 消费。可选只为
 * 让测试替身忽略它，**生产调用点必须传**，省略时掩码整段不生效并 warn。
 */
export interface ScopedToolsFace {
  restrict(filter: { deny: string[] }, agent?: unknown): () => void
}

/** 一轮 MCP 限制的句柄。**契约**：`key` 恒等于入参 `input.key`，本模块只回传、不重算。 */
export interface RestrictionState {
  key: string
  release: () => void
}

/**
 * 把「隐藏的 server 名」展开成可以交给 `restrict` 的工具名。
 *
 * `toolNames` 必须是**可收窄集**（`names().restrictable` / `view().restrictableNames`）：直接注册
 * 在 Agent 自己层上的工具天生不可收窄。`deny` 里留着已消失的名字是惰性的（`dsh-tools` 的
 * `restrict` 只校验 `allow` 的名字），不会让收窄动作失败。
 *
 * `roster` 是**本轮名册**，透传给 `serverNameOf` 做最长前缀匹配，**必须与 `planRound` 用同一个
 * 集合**：口径不一致会让求值层认为某 server 被关、这边却展开不出它的工具，表现为开关没反应、
 * 旧 restriction 被释放、工具重新可见。升序去重保证同一隐藏集产出同一个数组。
 */
export function denyFor(
  toolNames: readonly string[],
  hiddenServers: readonly string[],
  roster?: ReadonlySet<string>,
): string[] {
  const hidden = new Set(hiddenServers)
  const deny = new Set<string>()
  for (const toolName of toolNames) {
    const serverName = serverNameOf(toolName, roster)
    if (serverName === null || !hidden.has(serverName)) continue
    deny.add(toolName)
  }
  return [...deny].sort()
}

/**
 * 应用一轮 MCP 限制。
 *
 * `key` 相同即隐藏集合没变：直接复用上一轮句柄，**不重注册**。这是语义要求——重新 `restrict`
 * 会追加一层新掩码，旧层 disposer 又不在手里，释放会不完整。绝不用空数组调 `restrict`：
 * `{ deny: [] }` 是空掩码，应表达为「没有限制」——返回 `null` 并释放旧的（会抛错的是两个键
 * 都不给的 `restrict({})`，本函数从不那样调用）。本函数也不重跑装配：`agent/created` 的 serial
 * 派发已保证落地早于该 Agent 首次装配。
 */
export async function applyMcpRestriction(input: {
  tools: ScopedToolsFace
  deny: readonly string[]
  key: string
  previous: RestrictionState | null
  /** 决定生效作用域的 Agent（装配层靠它取 `agent.ctx.get('tools')`）：生产必传。 */
  agent?: unknown
  /** 旧句柄释放失败的上报口。省略时静默吞掉。 */
  onReleaseError?: (error: unknown) => void
}): Promise<RestrictionState | null> {
  if (input.previous !== null && input.previous.key === input.key) {
    return input.previous
  }
  if (input.deny.length === 0) {
    releasePrevious(input)
    return null
  }
  // **先注册新的、再释放旧的**（顺序承重）：反过来时新层一旦注册失败，旧限制已解除、被禁工具
  // 立刻重新可见，而调用方仍指着**已释放**的句柄，下轮 key 相同会复用它，该 server 此后永不再被禁。
  const release = input.tools.restrict({ deny: [...input.deny] }, input.agent)
  releasePrevious(input)
  return { key: input.key, release }
}

/**
 * 释放旧句柄，**失败只上报、不抛**：`release()` 会同步 emit `tools/change`，监听器抛错时异常会
 * 从 `release()` 冒出来，裸调用会让调用方停在「新层已挂、旧层已撤但仍指着死句柄」的状态。
 */
function releasePrevious(input: {
  previous: RestrictionState | null
  onReleaseError?: (error: unknown) => void
}): void {
  if (input.previous === null) return
  try {
    // 走一次性释放：`agent/disposed` 可能在本轮落地途中已经放过同一个句柄。
    releaseOnce(input.previous.release)
  } catch (error) {
    input.onReleaseError?.(error)
  }
}
