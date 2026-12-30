/**
 * MCP 清单分类：把「工具名 / 可收窄名集 / loader 已挂载的 server 名」折算成面板可渲染的行。
 */

import { LOADER_TOOL_SUFFIX, MCP_PREFIX, rosterOf, serverNameOf } from './roster.ts'
export { serverNameOf } from './roster.ts'
import { asRecord, readString } from '../shared/unknown.ts'

const LOADER_DESCRIPTION_PREFIX = 'Add tools from MCP server '

/**
 * `dsh-tools` 服务的最小面：成员全部可选，调用方只用 `toolNamesOf` / `restrictableNamesOf` 探测。
 *
 * 三个成员在宿主类型里分别是 `visible(scope)`、`names(scope).restrictable` 与 `getAll`；前两个
 * 在 TS 上是 `private`，运行时存在。`getAll` 过 `selectRoot`，PTC 下只回 `run_code`，只能当最后兜底。
 */
export interface McpToolFace {
  /** 可见名 → 定义，只读 layers、不经 root。 */
  visible?(scope?: unknown): ReadonlyMap<string, unknown>
  getAll?(scope?: unknown): ReadonlyArray<{ name: string }>
  /** `restrictable` 在这里（TS 上是 `private`）。 */
  names?(scope?: unknown): { restrictable?: unknown; known?: unknown }
  /** 按名字读工具定义（公开方法，返回带 `description` 的 `ToolDefinition`）；见 `onDemandServersOf`。 */
  getRegistration?(name: string, scope?: unknown): unknown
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
 * 某作用域当前可见的工具名。`null` = 服务面读不到已知成员，调用方据此降级并 warn，不能
 * 当成空清单——两者对面板的含义不同。
 * 顺序 `visible` → `names().known` → `getAll`：`known` 是 restriction 之前的全集（偏多不偏少），
 * 必须排在 `getAll`（过 `selectRoot`、会静默少报，且返回非 null 数组）之前，否则永远轮不到 `known`。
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
  if (typeof tools.names === 'function') {
    try {
      const known = asNameSet((tools.names(scope) as { known?: unknown } | null)?.known)
      if (known !== null) return [...known]
    } catch {
      // `names` 读不到：继续试 `getAll`。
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
 * 某作用域可被 `restrict` 收窄的工具名（继承面）。`null` = 读不到 / 形状不符。
 * 它只含继承来的工具名（agent 自有层的工具永远不可收窄），比可见面小；缺了只能退化成只读，
 * 但不能用可见面顶替：`restrict` 只校验 `allow` 里的未知名（保留名 `run_code` 在 `deny` 中也会被拒绝），
 * 其余 `deny` 名字惰性接受。
 */
export function restrictableNamesOf(tools: McpToolFace, scope?: unknown): ReadonlySet<string> | null {
  if (typeof tools.names === 'function') {
    try {
      const restrictable = asNameSet((tools.names(scope) as { restrictable?: unknown } | null)?.restrictable)
      if (restrictable !== null) return restrictable
    } catch {
      // 探测本身抛错（服务未就绪、作用域已释放）＝ 这一档读不到。
    }
  }
  return null
}

/**
 * 当前可见面上以 on-demand 加载的 server 名。
 *
 * 宿主为每个 on-demand server 只注册一个 loader 工具（`mcp__<server>__load_tools`，description
 * 以 `Add tools from MCP server ` 开头），加载出来的工具另在 agent 自己层。preset/ACP 挂载的
 * server 没有配置条目，只能从可见面反查，否则 `toolLoading` 恒为 `null`、面板不提示。
 * 读不到 `getRegistration` 时无法把 loader 与同名的普通工具分开，返回空集（不乱猜）。
 */
export function onDemandServersOf(
  tools: McpToolFace,
  scope?: unknown,
  names?: readonly string[],
): ReadonlySet<string> {
  const servers = new Set<string>()
  const toolNames = names ?? toolNamesOf(tools, scope)
  if (toolNames === null || typeof tools.getRegistration !== 'function') return servers
  for (const name of toolNames) {
    if (!name.startsWith(MCP_PREFIX) || !name.endsWith(LOADER_TOOL_SUFFIX)) continue
    try {
      const registration = asRecord(tools.getRegistration(name, scope))
      const description = readString(registration, 'description')
      if (description === null || !description.startsWith(LOADER_DESCRIPTION_PREFIX)) continue
      const server = serverNameOf(name, undefined, true)
      if (server !== null) servers.add(server)
    } catch {
      // 这个工具读不到定义：不据此判 on-demand。
    }
  }
  return servers
}

/** 只保留仍在继承面、因本插件 deny 才无法反查注册信息的 loader。 */
export function hiddenLoaders(
  state: { onDemandServers: Iterable<string>; mcpDeny: ReadonlyMap<string, string> } | undefined,
  restrictable: ReadonlySet<string> | null,
): string[] {
  if (!state || !restrictable) return []
  return [...state.onDemandServers].filter((name) => {
    const loader = MCP_PREFIX + name + LOADER_TOOL_SUFFIX
    return restrictable.has(loader) && state.mcpDeny.has(loader)
  })
}

/** 面板与执行层共享 loader 记忆，只对各自可见的工具做注册信息探测。 */
export function knownLoaders(tools: McpToolFace, scope: unknown, names: readonly string[] | undefined,
  state: Parameters<typeof hiddenLoaders>[0], restrictable: ReadonlySet<string> | null): Set<string> {
  return new Set([...hiddenLoaders(state, restrictable), ...onDemandServersOf(tools, scope, names)])
}

/** 工具加载方式：`eager` 启动时注册全部工具；`on-demand` 只注册 loader 工具、按需加载；`null` = 未知。 */
export type ToolLoading = 'eager' | 'on-demand' | null

/**
 * 一条已配置的 MCP server：名字与它的工具加载方式。
 *
 * `toolLoading` 来自配置本身：loader 行取 `options.config.toolLoading`（缺省 `eager`），
 * manager 管理的 server 取 `manager.config.servers.get()` 的条目；两处都读不到时记 `null`。
 */
export interface ConfiguredServer {
  name: string
  toolLoading: ToolLoading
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
  /**
   * 工具加载方式。`'on-demand'` 时当前已加载的工具注册在 agent 自有层，**豁免 restrict**：
   * 关掉 server 只阻止之后的加载，不能撤销已加载工具（新开会话才消失）。`null` = 未知。
   */
  toolLoading: ToolLoading
}

/**
 * 把三条原始信号折算成 server 行，按 `serverName` 升序输出。
 *
 * 有工具的 server：`source: 'scope'`、`loaded: true`，`restrictable` 取「至少一个工具可收窄」
 * （同一 server 可同时从继承层与自有层贡献工具）；只在 `configuredServers` 里的 server 补
 * `toolCount: 0` / `loaded: false`，让用户看见「挂了但没起来」。计数与名单按工具名去重。
 * `toolLoading` 在这里一次填好：配置行优先，配置里没有的 server 由 `onDemandServers`
 * （从 loader 工具反查）补 `'on-demand'`；调用方不再二次覆盖。
 */
export function classifyMcp(input: {
  scopeToolNames: readonly string[]
  restrictableNames: ReadonlySet<string>
  configuredServers: readonly ConfiguredServer[]
  ownToolNames?: readonly string[]
  /** 已隐藏的 preset server 可能没有配置行，恢复其工具时仍要按原名分组。 */
  hiddenServers?: readonly string[]
  policyNames?: readonly string[]
  previousOwners?: ReadonlyMap<string, string>
  onDemandServers?: ReadonlySet<string>
}): McpRow[] {
  const toolNamesByServer = new Map<string, Set<string>>()
  const configured = new Map(input.configuredServers.map((server) => [server.name, server]))
  const toolNames = [...input.scopeToolNames, ...(input.ownToolNames ?? [])]
  const roster = rosterOf({
    configuredServers: [...configured.keys(), ...(input.onDemandServers ?? [])],
    lastHidden: input.hiddenServers ?? [],
    policyNames: input.policyNames ?? [],
    previousOwners: input.previousOwners,
    toolNames,
  })
  for (const toolName of toolNames) {
    const serverName = roster.serverOf(toolName)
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
      toolLoading:
        configured.get(serverName)?.toolLoading
        ?? (input.onDemandServers?.has(serverName) === true ? 'on-demand' : null),
    })
  }

  for (const [serverName, server] of configured) {
    if (toolNamesByServer.has(serverName)) continue
    rows.push({
      serverName,
      toolCount: 0,
      toolNames: [],
      source: 'global',
      restrictable: false,
      loaded: false,
      toolLoading: server.toolLoading,
    })
  }

  return rows.sort((left, right) => (left.serverName < right.serverName ? -1 : left.serverName > right.serverName ? 1 : 0))
}
