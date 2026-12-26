/**
 * 面板的数据模型（纯函数与常量，无 React/JSX）：名单视图谓词 + 行派生。
 * 两个面板只在取值函数（`isOpen` / `isOverridden`）上不同，渲染看到同一批 `CapabilityRow`。
 */
import type { CapabilityRow } from './parts.tsx'
import type { McpRowValue, SkillRowValue, Translate } from './types.ts'

/** 名单视图：只决定列表里显示哪些行，不改开关，也不落盘。 */
export type PolicyView = 'all' | 'enabled' | 'disabled' | 'overridden'

/** 视图按钮的呈现顺序，`ViewBar` 按它渲染。 */
export const VIEW_ORDER: readonly PolicyView[] = ['all', 'enabled', 'disabled']

/** 工作区层的视图按钮，多一个「与全局不同」。不放进 `VIEW_ORDER`：全局层没有上一层，
 * 它在那里无定义，只会得到永远空着的列表。 */
export const WORKSPACE_VIEW_ORDER: readonly PolicyView[] = [...VIEW_ORDER, 'overridden']

/** 视图按钮的 `data-testid`。 */
export const viewTestId = (view: PolicyView): string => `view-${view}`

/** 两个域的稳定名字。 */
export type Domain = 'skills' | 'mcps'

/** 取一层的「某项是否打开」。两层形状不同（黑名单数组 / 逐项表），所以只接收取值函数。 */
type OpenLookup = (name: string) => boolean

type OverrideLookup = (name: string) => boolean

/** 全局层的取值规则：名单里列的就是被关掉的。 */
export function isEnabled(names: readonly string[], name: string): boolean {
  return !names.includes(name)
}

/**
 * Skill 行派生。分组与出处字段必须原样透传：`CapabilityList` 靠「每行都有 `group`」决定是否
 * 分组，前端补默认值会把「服务端没给」伪装成空组；`origin` 只在有值时挂，`null`/`undefined`
 * 都表示无磁盘出处，挂空串会破坏下游判断。
 */
export function toSkillRows(
  skills: readonly SkillRowValue[],
  isOpen: OpenLookup,
  t: Translate,
  isOverridden: OverrideLookup = () => false,
): CapabilityRow[] {
  return skills.map((skill) => {
    // 上游自己禁用了模型调用的行：开关只做减法，打不开它，所以渲染成「关闭 + 置灰只读 + 标注」。
    // 判定必须用 `upstreamModelInvocable`：`modelInvocable` 在本插件遮蔽时同样是 `false`，
    // 用它判会把用户自己关掉的行误标成上游禁用，并把开关锁死。
    const locked = skill.upstreamModelInvocable === false
    return {
      name: skill.name,
      description: skill.description,
      source: skill.source,
      // 上游禁用的行一律显示为关闭，即使策略上是「开」的：模型调不到它，显示成开是假的。
      enabled: locked ? false : isOpen(skill.name),
      ...(locked
        ? { readonly: true, locked: true, lockedLabel: t('state.locked'), lockedHint: t('state.lockedHint') }
        : {}),
      // 上游禁用的行不挂「与全局不同」：本工程对它没有主张，挂上去会让人以为差异是本工程造成的。
      ...(!locked && isOverridden(skill.name) ? { overridden: true } : {}),
      ...(skill.group === undefined ? {} : { group: skill.group }),
      ...(skill.groupLabel === undefined ? {} : { groupLabel: skill.groupLabel }),
      ...(skill.sourceLabel === undefined || skill.sourceLabel === null
        ? {}
        : { origin: skill.sourceLabel }),
    }
  })
}

/**
 * MCP 行派生。不排除任何行：全局关掉的 server 也要留在列表里，否则在工程里没有入口打开它。
 * `tools` 原样透传服务端 `toolNames`（不排序/去重/改前缀），展开区显示的必须是用户能在日志里
 * 对得上的完整名字；空数组也照传，由 `CapabilityCard` 决定不渲染工具段。
 */
export function toMcpRows(
  mcps: readonly McpRowValue[],
  isOpen: OpenLookup,
  t: Translate,
  isOverridden: OverrideLookup = () => false,
): CapabilityRow[] {
  return mcps.map((server) => {
    const readonly = !server.restrictable || !server.loaded
    return {
      name: server.serverName,
      description: `${server.toolCount} tools`,
      tools: server.toolNames,
      source: server.source === 'global' ? t('state.global') : t('state.scope'),
      enabled: isOpen(server.serverName),
      ...(isOverridden(server.serverName) ? { overridden: true } : {}),
      ...(readonly ? { readonly: true } : {}),
      ...(server.toolLoading === 'on-demand' ? { notice: t('mcps.onDemandNotice') } : {}),
    }
  })
}
