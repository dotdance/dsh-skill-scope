/**
 * 客户端共用的类型叶子：只放类型，不放运行时代码——外壳之间互相 import 类型会成环。
 * 形状与宿主 `src/routes/handlers.ts` 的返回体同形，但不 import 宿主代码：跨端 import 会把
 * 服务端模块拖进浏览器包。
 */

/** 词条取值器。缺省实现见 `CapabilityPanel.tsx` 的 `createDefaultTranslate`。 */
export type Translate = (key: string, params?: Record<string, string>) => string

/** 工具加载方式（服务端 `inventory/mcp.ts` 同名字段的客户端副本；跨端不 import 服务端模块）。 */
export type ToolLoading = 'eager' | 'on-demand' | null

/** 会话订阅钩子（槽位标准 props 的 `useSession`）：注册方与消费方共用，否则两侧无法互相校验。 */
export type UseSessionLike = (selector: (state: { blank: boolean }) => boolean) => boolean

/** 服务端返回的一行 skill（`src/routes/handlers.ts` 的 `GroupedSkillRow`）。 */
export interface SkillRowValue {
  name: string
  description: string
  source: string
  modelInvocable: boolean
  /** 上游真相：skill 自己是否声明了模型不可调用。与 `modelInvocable`（当前生效值，会被本插件
   * 遮蔽写成 `false`）分开；旧服务端不给此字段时按「不知道」处理，判成只读会让整表点不动。 */
  upstreamModelInvocable?: boolean
  /** 来源分组的稳定 key 与显示名，由服务端算好，前端不重算；缺失时卡片退回扁平渲染。 */
  group?: string
  groupLabel?: string
  /** 真实来源（插件名或磁盘注册根绝对路径），由服务端算好。`null` = 无磁盘出处（runtime 注入）；
   * 旧服务端的 `undefined` 与 `null` 同样处理，都渲染成本地化文案。 */
  sourceLabel?: string | null
}

/** 服务端返回的一行 MCP server（宿主 `McpRow`）。 */
export interface McpRowValue {
  serverName: string
  toolCount: number
  /** 该 server 的完整工具名 `mcp__<server>__<tool>`；服务端已去重排序。 */
  toolNames: string[]
  source: 'global' | 'scope'
  restrictable: boolean
  loaded: boolean
  /** 工具加载方式；`'on-demand'` 时已加载工具无法通过关闭开关撤销，面板给出提示。 */
  toolLoading: ToolLoading
}

/** 一个视图里带的完整清单。 */
export interface InventoryValue {
  skills: SkillRowValue[]
  mcps: McpRowValue[]
}

/** 全局层的策略形状（宿主 `LayerPolicy`），除两份名单外还带展示开关。 */
export interface GlobalPolicyValue {
  mode: 'blacklist'
  skills: string[]
  mcps: string[]
  /** 面板是否展示官方（`@deepseek-ai`）skill。缺省 `false`。 */
  showOfficialSkills: boolean
}

/** 全局路由的返回体，字段与宿主 `GlobalValue` 逐一对应。 */
export interface GlobalValue {
  policy: GlobalPolicyValue
  revision: string | null
  inventory: InventoryValue
}

/**
 * 工作区路由的返回体，字段与宿主 `WorkspaceValue` 逐一对应。不继承 `GlobalValue`：它带的是
 * 两份策略（`global` 只读、`workspace` 是本工程的决定）而不是一份本层名单。
 * `workspace` 里键不存在 = 跟随全局，最终状态 = `workspace[名字] ?? !global.includes(名字)`，
 * 与服务端 `openResolver` 同一公式。
 */
export interface WorkspaceValue {
  global: GlobalPolicyValue
  workspace: { skills: Record<string, boolean>; mcps: Record<string, boolean> }
  revision: string | null
  cwd: string
  policyPath: string
  exists: boolean
  /** 该会话当前是否有 live Agent；`false` ⇒ 必须显示「非实时」。 */
  live: boolean
  inventory: InventoryValue
}
