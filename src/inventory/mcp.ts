/**
 * MCP 清单分类：把「工具名 / 可收窄名集 / loader 已挂载的 server 名」折算成面板可渲染的行。
 */

import { MCP_SERVER_NAME_MAX } from '../policy/schema.ts'

/**
 * 从工具名反解 server 名，解析不出时返回 `null`。不能取「第一个 `__` 之前」：工具名自身
 * 合法包含 `__`（`mcp__codegraph__codegraph_explore` 属于 `codegraph`），server 名也允许
 * 下划线——给了 `knownServers` 就按 `__` 边界做最长前缀匹配，否则退化为有损的非贪婪启发式。
 * `dsh-tools` 的 `publicToolName` 可能加哈希截断，但始终保留 `mcp__` 前缀。
 */
export function serverNameOf(toolName: string, knownServers?: ReadonlySet<string>): string | null {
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
  const matched = HEURISTIC_SERVER.exec(toolName)
  const server = matched?.[1]
  if (server === undefined || server.length > MCP_SERVER_NAME_MAX) return null
  return server
}

const MCP_PREFIX = 'mcp__'
/**
 * 退化用的启发式：非贪婪取最短 server 段。字符集与长度上限经 `MCP_SERVER_NAME_MAX` 从
 * `MCP_NAME_RE` 派生，server 名的合法形状只留一个定义处。
 */
const SERVER_SHAPE = `[A-Za-z0-9_-]{1,${MCP_SERVER_NAME_MAX}}`
const HEURISTIC_SERVER = new RegExp(`^${MCP_PREFIX}(${SERVER_SHAPE}?)__(.+)$`)

/**
 * `dsh-tools` 服务的最小面：成员全部可选，调用方只用 `toolNamesOf` / `restrictableNamesOf` 探测。
 *
 * 两代接口并存，都不是死代码：0.2.2-rc.5（npm `latest`）到 0.2.3-alpha.2 只有 `schemas`/`view`，
 * 0.2.3-alpha.3 起换成顶层 `visible`/`names`；删掉任一档会让其中一个已发布宿主上的面板或收窄
 * 静默失效。`getAll` 过 `selectRoot`，PTC 下只回 `run_code`，只能当最后兜底。
 */
export interface McpToolFace {
  /** ≥0.2.3-alpha.3：可见名 → 定义，只读 layers、不经 root。TS 上是 `private`，运行时存在。 */
  visible?(scope?: unknown): ReadonlyMap<string, unknown>
  /** ≤0.2.3-alpha.2：可见工具定义（该代唯一的公开工具面 API）。 */
  schemas?(scope?: unknown): ReadonlyArray<{ name: string }>
  /** ≤0.2.3-alpha.2：`visible` 与 `restrictableNames` 在这里（TS 上是 `private`）。 */
  view?(scope?: unknown): { visible?: unknown; restrictableNames?: unknown }
  getAll?(scope?: unknown): ReadonlyArray<{ name: string }>
  /** ≥0.2.3-alpha.3：`restrictable` 在这里（TS 上是 `private`）。 */
  names?(scope?: unknown): { restrictable?: unknown; known?: unknown }
}

function asNameSet(value: unknown): ReadonlySet<string> | null {
  return value instanceof Set ? (value as ReadonlySet<string>) : null
}

function asMapNames(value: unknown): string[] | null {
  if (!(value instanceof Map)) return null
  const names: string[] = []
  for (const name of value.keys()) {
    if (typeof name !== 'string') return null
    names.push(name)
  }
  return names
}

function asToolNames(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const names: string[] = []
  for (const entry of value) {
    const name = (entry as { name?: unknown } | null)?.name
    if (typeof name !== 'string') return null
    names.push(name)
  }
  return names
}

/**
 * 某作用域当前可见的工具名。`null` = 服务面不属于任何已知代，调用方据此降级并 warn，不能
 * 当成空清单——两者对面板的含义不同。
 * 顺序 `visible` → `view().visible` → `schemas` → `names().known` → `getAll`：`known` 是
 * restriction 之前的全集（偏多不偏少），必须排在 `getAll`（过 `selectRoot`、会静默少报，
 * 且返回非 null 数组）之前，否则永远轮不到 `known`。
 */
export function toolNamesOf(tools: McpToolFace, scope?: unknown): string[] | null {
  if (typeof tools.visible === 'function') {
    try {
      const names = asMapNames(tools.visible(scope))
      if (names !== null) return names
    } catch {
      // 作用域已释放、层正在重建时可能抛；退下一档。
    }
  }
  if (typeof tools.view === 'function') {
    try {
      const names = asMapNames((tools.view(scope) as { visible?: unknown } | null)?.visible)
      if (names !== null) return names
    } catch {
      // 同上。
    }
  }
  if (typeof tools.schemas === 'function') {
    try {
      const names = asToolNames(tools.schemas(scope))
      if (names !== null) return names
    } catch {
      // 旧代的 `schemas` 通常不抛；抛了也不该让整个面板变 internal。
    }
  }
  if (typeof tools.names === 'function') {
    try {
      const known = asNameSet((tools.names(scope) as { known?: unknown } | null)?.known)
      if (known !== null) return [...known]
    } catch {
      // 本代读不到：继续试 `getAll`。
    }
  }
  if (typeof tools.getAll === 'function') {
    try {
      const names = asToolNames(tools.getAll(scope))
      if (names !== null) return names
    } catch {
      // 没挂 root registry 或同名多定义时 `getAll` 会抛，交给调用方按未知代处理。
    }
  }
  return null
}

/**
 * 某作用域可被 `restrict` 收窄的工具名（继承面）。`null` = 未知代 / 形状不符。
 * 它只含继承来的工具名（agent 自有层的工具永远不可收窄），比可见面小；缺了只能退化成只读，
 * 但不能用可见面顶替——`restrict` 对未知名字抛错。
 */
export function restrictableNamesOf(tools: McpToolFace, scope?: unknown): ReadonlySet<string> | null {
  // 每档各自兜错：`names` 在但形状不符（混合代服务）时还要试 `view`，否则会被整段跳过。
  if (typeof tools.names === 'function') {
    try {
      const restrictable = asNameSet((tools.names(scope) as { restrictable?: unknown } | null)?.restrictable)
      if (restrictable !== null) return restrictable
    } catch {
      // 探测本身抛错（服务未就绪、作用域已释放）＝ 这一档读不到。
    }
  }
  if (typeof tools.view === 'function') {
    try {
      const restrictable = asNameSet(
        (tools.view(scope) as { restrictableNames?: unknown } | null)?.restrictableNames,
      )
      if (restrictable !== null) return restrictable
    } catch {
      // 同上。
    }
  }
  return null
}

export interface McpRow {
  serverName: string
  toolCount: number
  /**
   * 该 server 的工具名全量，完整形态 `mcp__<server>__<tool>`，已去重并按名升序。
   * 保留完整形态：用户拿它对照日志与 `restrict` 报错文本时必须是同一串字符；loader-only
   * server 为空数组而不是 `undefined`——「没有工具」是确定的事实。
   */
  toolNames: string[]
  source: 'global' | 'scope'
  /** 至少一个工具出现在 `restrictableNames` 里；为 false 时 UI 只读。 */
  restrictable: boolean
  /** `false` 表示 loader 已挂载但尚未产出任何工具（可能仍在连接/启动）。 */
  loaded: boolean
}

/**
 * 把三条原始信号折算成 server 行，按 `serverName` 升序输出。
 *
 * 有工具的 server：`source: 'scope'`、`loaded: true`，`restrictable` 取「至少一个工具可收窄」
 * （同一 server 可同时从继承层与自有层贡献工具）；只在 `configuredServers` 里的 server 补
 * `toolCount: 0` / `loaded: false`，让用户看见「挂了但没起来」。计数与名单按工具名去重。
 */
export function classifyMcp(input: {
  scopeToolNames: readonly string[]
  restrictableNames: ReadonlySet<string>
  configuredServers: readonly string[]
  ownToolNames?: readonly string[]
}): McpRow[] {
  const toolNamesByServer = new Map<string, Set<string>>()
  const knownServers = new Set(input.configuredServers)
  for (const toolName of [...input.scopeToolNames, ...(input.ownToolNames ?? [])]) {
    const serverName = serverNameOf(toolName, knownServers)
    if (serverName === null) continue
    const bucket = toolNamesByServer.get(serverName) ?? new Set<string>()
    bucket.add(toolName)
    toolNamesByServer.set(serverName, bucket)
  }

  const rows: McpRow[] = []
  for (const [serverName, toolNames] of toolNamesByServer) {
    rows.push({
      serverName,
      toolCount: toolNames.size,
      // 排序放服务端：与 `serverName` 升序同理，次序稳定由一处保证，前端不做第二份实现。
      toolNames: [...toolNames].sort(),
      source: 'scope',
      restrictable: [...toolNames].some((toolName) => input.restrictableNames.has(toolName)),
      loaded: true,
    })
  }

  for (const serverName of input.configuredServers) {
    if (toolNamesByServer.has(serverName)) continue
    rows.push({ serverName, toolCount: 0, toolNames: [], source: 'global', restrictable: false, loaded: false })
  }

  return rows.sort((left, right) => (left.serverName < right.serverName ? -1 : left.serverName > right.serverName ? 1 : 0))
}
