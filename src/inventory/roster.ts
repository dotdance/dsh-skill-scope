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

import { MCP_NAME_RE, MCP_SERVER_NAME_MAX } from '../policy/schema.ts'

export const LOADER_TOOL_SUFFIX = '__load_tools'

/**
 * 从工具名反解 server 名，解析不出时返回 `null`。不能取「第一个 `__` 之前」：工具名自身
 * 合法包含 `__`（`mcp__codegraph__codegraph_explore` 属于 `codegraph`），server 名也允许
 * 下划线——给了 `knownServers` 就按 `__` 边界做最长前缀匹配，否则退化为有损的非贪婪启发式。
 * `dsh-tools` 的 `publicToolName` 可能加哈希截断，但始终保留 `mcp__` 前缀。
 */
export function serverNameOf(
  toolName: string,
  knownServers?: ReadonlySet<string>,
  confirmedLoader = false,
): string | null {
  if (!toolName.startsWith(MCP_PREFIX)) return null
  if (knownServers !== undefined) {
    for (
      let boundary = toolName.lastIndexOf('__');
      boundary >= MCP_PREFIX.length;
      boundary = toolName.lastIndexOf('__', boundary - 1)
    ) {
      // 逐字符后退以保留重叠的 `__`；从长到短检查完整的 server 边界。
      const server = toolName.slice(MCP_PREFIX.length, boundary)
      if (knownServers.has(server)) return server
    }
  }
  if (confirmedLoader && toolName.endsWith(LOADER_TOOL_SUFFIX)) {
    const loaderServer = toolName.slice(MCP_PREFIX.length, -LOADER_TOOL_SUFFIX.length)
    if (MCP_NAME_RE.test(loaderServer)) {
      return loaderServer
    }
    return null
  }
  const matched = HEURISTIC_SERVER.exec(toolName)
  const server = matched?.[1]
  if (server === undefined || server.length > MCP_SERVER_NAME_MAX) return null
  return server
}

export const MCP_PREFIX = 'mcp__'
/**
 * 退化用的启发式：非贪婪取最短 server 段。字符集与长度上限经 `MCP_SERVER_NAME_MAX` 从
 * `MCP_NAME_RE` 派生，server 名的合法形状只留一个定义处。
 */
const SERVER_SHAPE = `[A-Za-z0-9_-]{1,${MCP_SERVER_NAME_MAX}}`
const HEURISTIC_SERVER = new RegExp(`^${MCP_PREFIX}(${SERVER_SHAPE}?)__(.+)$`)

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
 * 执行层的 `toolNames` 必须是**可收窄集**（`names().restrictable`）：直接注册
 * 在 Agent 自己层上的工具天生不可收窄。`policyNames` 是本轮策略要求关闭的 server 名，`lastHidden`
 * 是上轮实际挡住的 server 名。
 */
export function rosterOf(input: {
  configuredServers: readonly string[]
  lastHidden: readonly string[]
  policyNames: readonly string[]
  toolNames: readonly string[]
  previousOwners?: ReadonlyMap<string, string>
}): ServerRoster {
  const byPrefix = input.policyNames.filter((name) =>
    input.toolNames.some((toolName) => toolName.startsWith(`mcp__${name}__`)),
  )
  const names = new Set<string>([...input.configuredServers, ...input.lastHidden, ...byPrefix])
  // 只有原策略解除后才按最新名册重新分配。面板也要把已屏蔽工具放在原开关下。
  const hidden = new Set(input.policyNames)
  // 历史名用于防止短读。策略解除后，只有当下仍有来源的长前缀才能参与重新分配。
  const owners = new Set([...input.configuredServers, ...input.policyNames])
  const serverOf = (toolName: string): string | null => {
    const previous = input.previousOwners?.get(toolName)
    if (previous !== undefined && hidden.has(previous)) return previous
    const resolved = serverNameOf(toolName, owners)
    // 没有当前来源时，面板仍可用上次实际下发的归属，避免退化为启发式短名。
    return resolved !== null && owners.has(resolved) ? resolved : previous ?? resolved
  }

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
