/**
 * MCP 清单分类（设计 4.4）。把「工具名 / 可收窄名集 / loader 已挂载的 server 名」
 * 三种原始信号，折算成面板可以直接渲染的三态：
 * 有工具且可收窄、有工具但只读（agent 自有层）、loader 挂着但尚未产出工具。
 */

import { MCP_SERVER_NAME_MAX } from '../policy/schema.ts'

/**
 * 从工具名反解 server 名。取「紧跟 `mcp__` 前缀之后的那一段」，**非贪婪**。
 *
 * 不能用「第一个 `__` 之前的文本」：工具名自身合法地包含 `__`，
 * 例如 `mcp__codegraph__codegraph_explore` 属于 server `codegraph`，
 * 而第一个 `__` 之前只有 `mcp`——那是前缀的一部分，不是 server 名。
 *
 * `dsh-tools` 的 `publicToolName` 可能因超长而加哈希后缀截断，
 * 但它始终保留 `mcp__` 前缀，所以解析入口不变。
 * 前缀缺失或 server 段形状不合法时返回 `null`，由调用方决定如何处理该名字。
 *
 * `input.knownServers` 给出**已知 server 名集合**（来自 loader 行，有权威来源）时，
 * 改为**最长前缀匹配**：这是设计 4.3 的要求。它的必要性在于 server 名允许下划线
 * （`MCP_NAME_RE` 的 `[A-Za-z0-9_-]`），所以 `mcp__` 之后「第一个 `__`」并不必然是
 * 边界——`server_na__me` 这种名字会让非贪婪正则切错。有已知集合时不需要猜：
 * 从工具名末尾向前检查每个 `__` 边界，用已知集合查找候选名，首个命中就是最长前缀。
 * 检查次数取决于工具名中的分隔符数量，不随已知服务器数量增加。
 *
 * 没有已知集合（或集合里没有命中项）时退化为非贪婪启发式，即设计 4.3 说的
 * 「只有遇到未知 server 时才退化」。退化是**有损**的，所以调用方应当把这种情形
 * 视为诊断信号（`classifyMcp` 目前只把它当普通结果，不额外记日志）。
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
 * 退化用的启发式：非贪婪取最短 server 段。
 *
 * 字符集与长度上限**从 `MCP_NAME_RE` 派生**（去掉其 `^`/`$` 锚点），
 * 这样 server 名的合法形状仍然只有一个定义处。不用 `MCP_NAME_RE.source.slice(1,-1)`
 * 再拼：那种「切字符串当正则」的写法对正则的书写形式有隐含依赖，读代码的人
 * 必须先算出切片结果才能确定这个正则匹配什么。
 */
const SERVER_SHAPE = `[A-Za-z0-9_-]{1,${MCP_SERVER_NAME_MAX}}`
const HEURISTIC_SERVER = new RegExp(`^${MCP_PREFIX}(${SERVER_SHAPE}?)__(.+)$`)

/**
 * `dsh-tools` 服务的最小面。成员全部可选，调用方一律走本文件底部的
 * `toolNamesOf` / `restrictableNamesOf` 探测，不直接点成员。
 *
 * ## 代际矩阵（逐版 `npm pack` 实测到的真实形状，别再凭印象改）
 *
 * | 版本 | 可见面 | 可收窄面 |
 * | --- | --- | --- |
 * | 0.2.2-rc.5 … 0.2.3-alpha.2 | `schemas(scope)` 公开；`view(scope)` 是 TS `private`、运行时在 prototype，返回 `{ visible, registrations, knownNames, restrictableNames }` | `view(scope).restrictableNames` |
 * | 0.2.3-alpha.3 起 | 顶层 `visible(scope)`（TS `private`）、`names(scope)`；`schemas`/`view` **已删** | `names(scope).restrictable` |
 *
 * 所以 `schemas` / `view` **不是死代码**：在 0.2.2-rc.5（npm `latest`）到 0.2.3-alpha.2
 * 这段区间里它们是唯一能用的路径，顶层 `visible` 只存在于 0.2.3-alpha.3 之后。
 * 删掉任何一档，都会让其中一个已发布宿主上的面板或收窄静默失效。
 *
 * **可见面与 `getAll` 不等价**：`visible(scope)` 是纯层视图（已应用 restriction，
 * 不经 root），`getAll(scope)` 还要过 `selectRoot`——`dsh-tools/lib/index.js:663`
 * 写明「a PTC root only its program entry」，所以 PTC profile 下 `getAll` 只回程序
 * 入口，MCP 工具全部看不见。
 *
 * restrictable = **只含继承来的（非 agent 自有层）工具名**，因为直接注册在 agent
 * 自己层上的工具永远不可被收窄，不能拿可见面当「可收窄」全集。
 */
export interface McpToolFace {
  /** ≥0.2.3-alpha.3：可见名 → 定义。只读 layers，**不经 root**（与 `getAll` 的区别就在这）。TS 上是 `private`，运行时存在。 */
  visible?(scope?: unknown): ReadonlyMap<string, unknown>
  /** ≤0.2.3-alpha.2：可见工具定义（本代唯一的公开工具面 API）。宿主在 0.2.3-alpha.3 删除。 */
  schemas?(scope?: unknown): ReadonlyArray<{ name: string }>
  /** ≤0.2.3-alpha.2：`visible` 与 `restrictableNames` 在这里（TS 上是 `private`）。 */
  view?(scope?: unknown): { visible?: unknown; restrictableNames?: unknown }
  /**
   * ≥0.2.3-alpha.3：可见工具定义，**经 root 解析**（`callRoot` + `selectRoot`）：
   * PTC root 下只回 `run_code` 一条，因此它只能当**最后**一档兜底。
   */
  getAll?(scope?: unknown): ReadonlyArray<{ name: string }>
  /** ≥0.2.3-alpha.3：`restrictable` 在这里（TS 上是 `private`）。 */
  names?(scope?: unknown): { restrictable?: unknown; known?: unknown }
}

/** 把某代 `names()` 的返回值收成名字集；形状不符时返回 `null`。 */
function asNameSet(value: unknown): ReadonlySet<string> | null {
  return value instanceof Set ? (value as ReadonlySet<string>) : null
}

/** 把 `visible()` 的名字表收成名字；非 `Map` 时返回 `null`。 */
function asMapNames(value: unknown): string[] | null {
  if (!(value instanceof Map)) return null
  const names: string[] = []
  for (const name of value.keys()) {
    if (typeof name !== 'string') return null
    names.push(name)
  }
  return names
}

/** 把工具定义数组收成名字；非数组或元素无 `name` 时返回 `null`。 */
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
 * 某作用域**当前可见**的工具名。
 *
 * 返回 `null` 表示服务面不属于任何已知代（本代成员一个都没有，或每次探测都抛错、形状
 * 都不对）——调用方据此降级并 warn，**不要**把它当成空清单：两者对面板的含义不同。
 *
 * 探测顺序按「离 `schemas` 的语义有多远」排：`visible` → `view().visible` →
 * `schemas` → `names().known` → `getAll`。
 *
 * 前四档里前两档是「可见面」本义；第三档是旧代唯一公开的同义物；`names().known`
 * 是 restriction 之前的全集（含被挡掉的名字、含别的 Agent 的 inclusion 才可见的名字），
 * 会偏多，但**不会偏少**，所以它排在 `getAll` 之前。
 *
 * `getAll` 放最后一档，因为它会**静默地少报**：它过 `selectRoot`，PTC profile 下只回
 * 程序入口（`run_code`），而 `run_code` 没有 `mcp__` 前缀、解析不出 server 名，
 * 面板会得到「这台 server 一个工具都没有」。它返回的是**非 null**的数组，
 * 所以只要它排在 `known` 之前，`known` 这一档就永远轮不到——那正是本文件要避免的
 * 「面板说没有，其实有」。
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
      // 同上：旧代的 `schemas` 读的是层，通常不抛；抛了也不该让整个面板变 internal。
    }
  }
  if (typeof tools.names === 'function') {
    try {
      const known = asNameSet((tools.names(scope) as { known?: unknown } | null)?.known)
      if (known !== null) return [...known]
    } catch {
      // 本代也读不到：继续试 `getAll`。
    }
  }
  if (typeof tools.getAll === 'function') {
    try {
      const names = asToolNames(tools.getAll(scope))
      if (names !== null) return names
    } catch {
      // 没有挂 root registry（`TOOL_REGISTRY_UNAVAILABLE`）或同名多定义
      // （`ToolCompositionError`）时 `getAll` 会抛——交给调用方按未知代处理。
    }
  }
  return null
}

/**
 * 某作用域**可被 `restrict` 收窄**的工具名（继承面）。
 *
 * 同 `toolNamesOf`：`null` = 未知代 / 形状不符。这个名字集比可见面小，缺了它
 * 开关只能退化成只读，但**不能**用可见面顶替——`restrict` 会对未知名字抛错。
 */
export function restrictableNamesOf(tools: McpToolFace, scope?: unknown): ReadonlySet<string> | null {
  // 每档各自兜错：`names` 在但形状不符（混合代服务）时不能就此判定「未知代」，
  // 还要试 `view`——否则同一台宿主上「新代签名 + 旧代实现」会被整段跳过。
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

/** 面板渲染的一行 MCP server。 */
export interface McpRow {
  serverName: string
  toolCount: number
  /**
   * 该 server 的工具名**全量**，完整形态 `mcp__<server>__<tool>`，已去重并按名升序。
   *
   * 与 `toolCount` 是同一批名字的两种呈现：计数用于收起态的一行摘要，名单用于展开区
   * 逐条展示。**保留完整形态**而不是剥掉 `mcp__<server>__` 前缀：面板同时给出 server 名，
   * 前缀看似冗余，但用户拿这个名字去对照日志、源码与 `restrict` 报错文本时，必须是同一串字符。
   *
   * loader-only server（只配置了、没产出工具）为**空数组**，不是 `undefined`：
   * 「没有工具」是一种确定的事实，与「这个字段不存在」不该混为一谈。
   */
  toolNames: string[]
  source: 'global' | 'scope'
  /** 至少一个工具出现在 `restrictableNames` 里；为 false 时 UI 只读。 */
  restrictable: boolean
  /** `false` 表示 loader 已挂载但尚未产出任何工具（可能仍在连接/启动）。 */
  loaded: boolean
}

/**
 * 把三条原始信号折算成 server 行。
 *
 * 分组依据是 `scopeToolNames` ∪ `ownToolNames` 里能解析出的 server 名：
 * - 拥有工具的 server：`source: 'scope'`、`loaded: true`；`restrictable` 取
 *   「该 server **至少一个**工具出现在 `restrictableNames`」——用「至少一个」而不是「全部」，
 *   因为同一 server 可以同时从继承层与 agent 自有层贡献工具，只要有一条继承工具就该允许收窄。
 * - 只在 `configuredServers` 里出现、没产出任何工具的 server：补一行 `toolCount: 0`、
 *   `source: 'global'`、`restrictable: false`、`loaded: false`，让用户看见「挂了但没起来」。
 *
 * `toolCount` 按工具名去重——同一工具可能同时出现在两个入参里（继承+自有），重复计入会虚高。
 * `toolNames` 是同一批去重后的名字，供展开区逐条展示（见该字段的注释）。
 * 输出按 `serverName` 升序，保证 UI 渲染次序稳定。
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
      // 排序放服务端：与下面的 `serverName` 升序同理，次序稳定由一处保证，
      // 前端不做第二份排序实现。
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
