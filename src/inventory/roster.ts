/**
 * MCP 名册：`server 名 ⇄ 工具名` 的唯一解析者。
 *
 * 为什么需要这个值对象：三处代码各自需要一个答案——「这个工具属于哪个 server」「这个隐藏的
 * server 该 deny 哪些工具」「上轮 deny 里哪些名字还要继续挡」——而它们共用同一个前提：
 * **名册是哪一本**。这个前提原先只写在 `src/inventory/mcp.ts` 的一条注释里（「`roster` 必须与
 * `planRound` 用同一个集合」），靠人记得把同一个 `Set` 传两遍。现在名册自己解析、自己展开：
 * 调用方只交一次工具面与三个名字来源，之后问问题即可，传错口径在类型上就不成立。
 *
 * 名册的名字来源是**三路并集**（设计 §4.3 / §5.3），每路都会单独失手，不许换成单一路：
 *
 * 1. 配置名：loader 行 + `mcpManager.list()` 给的 server 名；
 * 2. 上轮已隐藏：`state.mcpHidden`——名册读短时它兜底，否则隐藏集缩小 ⇒ 限制层重建 ⇒ 已关的
 *    server 在窗口内重新可见；
 * 3. 策略名前缀：用户配的名字直接在工具名里比对 `mcp__<name>__`，绕开会把 `foo__bar` 猜成
 *    `foo` 的启发式。
 *
 * 解析本身（最长前缀匹配 + 退化启发式）仍在 `serverNameOf`——`classifyMcp` 的分组也用它，
 * 两份实现会让面板与执行层对同一个工具名给出不同 server。
 */

import { serverNameOf } from './mcp.ts'

export interface ServerRoster {
  /** 名册里的 server 名（只增不减）。 */
  readonly names: ReadonlySet<string>
  /** 名册里是否有这个名字。 */
  has(server: string): boolean
  /** 工具名 → server 名；解析不出返回 `null`。 */
  serverOf(toolName: string): string | null
  /** 策略要求关闭、且名册里确实存在的名字（求交，避免画/挡不存在的 server）。 */
  hiddenOf(closedNames: readonly string[]): string[]
  /** 隐藏的 server 名 → 要下发给 `restrict` 的工具名（升序去重）。 */
  expand(hiddenServers: readonly string[]): string[]
  /**
   * 上一轮下发的 deny 里，其 server 仍在隐藏集里的名字——这些必须继续挡住（`deny` 只随策略
   * 解除变小；漏掉会在「先挂新层、后撤旧层」的窗口里让工具重新可见）。
   */
  keptOf(denied: Iterable<string>, hiddenServers: ReadonlySet<string>): string[]
}

/**
 * 建一本名册。
 *
 * `toolNames` 必须是**可收窄集**（`names().restrictable` / `view().restrictableNames`）：直接注册
 * 在 Agent 自己层上的工具天生不可收窄。`policyNames` 是本轮策略要求关闭的 server 名，`lastHidden`
 * 是上轮实际挡住的 server 名。
 */
export function rosterOf(input: {
  configuredServers: readonly string[]
  lastHidden: readonly string[]
  policyNames: readonly string[]
  toolNames: readonly string[]
}): ServerRoster {
  const byPrefix = input.policyNames.filter((name) =>
    input.toolNames.some((toolName) => toolName.startsWith(`mcp__${name}__`)),
  )
  const names = new Set<string>([...input.configuredServers, ...input.lastHidden, ...byPrefix])
  const serverOf = (toolName: string): string | null => serverNameOf(toolName, names)

  return {
    names,
    has: (server) => names.has(server),
    serverOf,
    hiddenOf: (closedNames) => closedNames.filter((name) => names.has(name)),
    expand: (hiddenServers) => {
      const hidden = new Set(hiddenServers)
      const deny = new Set<string>()
      for (const toolName of input.toolNames) {
        const server = serverOf(toolName)
        if (server !== null && hidden.has(server)) deny.add(toolName)
      }
      return [...deny].sort()
    },
    keptOf: (denied, hiddenServers) => {
      const kept: string[] = []
      for (const toolName of denied) {
        const server = serverOf(toolName)
        // 解析不出就当「不属于」：`deny` 里只会有 `mcp__<server>__<tool>` 形状，这里的是防御分支。
        if (server !== null && hiddenServers.has(server)) kept.push(toolName)
      }
      return kept
    },
  }
}
