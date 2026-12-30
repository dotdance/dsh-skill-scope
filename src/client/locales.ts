/** 面板共用的词条与占位符替换。两个面板共用 `NS` 与这里的字典，否则同一句话会两处不同。 */

import type { Translate } from './types.ts'

/** locale 命名空间，须与 `ctx.locale.register(NS, ...)` 一致。 */
export const NS = 'skill-scope'

/**
 * 把 `{key}` 占位符替换成 `params` 里的值；`params` 缺失时原样返回。
 * 宿主 i18n 的 `t` 与兜底词条都过这一层，替换规则只该有一份实现。
 * 缺参时保留可见的 `{key}`，比静默吞掉更好排查。
 */
export function withParams(template: string, params?: Record<string, string>): string {
  if (params === undefined) return template
  return Object.entries(params).reduce(
    (text, [key, value]) => text.replaceAll(`{${key}}`, value),
    template,
  )
}

/** 中文词条（权威文案；英文是它的对照翻译）。 */
export const zh = {
  'panel.label': '全局 Skills',
  'global.title': '全局默认设置 · 对所有工作区生效',
  'workspace.title': '当前工作区设置 · 只影响 {project}',
  'view.all': '全部',
  'view.enabled': '已启用',
  'view.disabled': '已禁用',
  'view.overridden': '与全局不同',
  // 视图条右端的展示开关（两个面板都有）：只改「列不列」，不改「开不开」，缺省关。
  // 视图条只有一行，所以可见文案用短句，完整解释（默认隐藏、这是全局开关）放进 title。
  'panel.showOfficialSkills': '显示官方 Skill',
  'panel.showOfficialSkillsTitle': '全局开关：显示 @deepseek-ai 官方包自带的 Skill（默认隐藏；打开后可逐项关闭）',
  'section.skills': 'Skill',
  'section.mcps': 'MCP',
  'search.placeholder': '搜索',
  'action.retry': '重试',
  'action.close': '关闭',
  'action.open': '工作区 Skills',
  'state.notLive': '非实时',
  'state.notLiveHint': '该会话当前没有实时 Agent，下面显示的是全局清单，不是本作用域的完整集合。',
  'state.loading': '加载中…',
  'state.empty': '没有条目',
  'state.global': '全局',
  'state.scope': '本作用域',
  'state.enabled': '已启用',
  'state.disabled': '已禁用',
  'state.overridden': '与全局不同',
  // 上游自己禁用模型调用的行（frontmatter 写了 `disable-model-invocation: true`）。
  // 短文案必须自己交代「谁禁的」，否则收起态与「用户亲手关掉的行」无法区分，且不能只放在
  // `title` 里。只读来源有三种（loader-only MCP、`restrictable: false`、上游自禁用），
  // 只有第三种需要文案，前两种由「没有开关」体现。
  'state.locked': 'skill 内已禁用',
  'state.lockedHint': '这个 skill 自己的 SKILL.md 里写了 disable-model-invocation: true，模型无法调用它；本面板只能关闭它，无法把它打开。',
  'action.expand': '展开',
  'action.collapse': '收起',
  'detail.state': '状态',
  'detail.source': '来源',
  // 展开详情里「工具」这一行的键名（MCP 行专用，值是逐条的工具名清单）。
  'detail.tools': '工具',
  'detail.notice': '提示',
  // on-demand MCP：已加载工具在 agent 自有层、豁免 restrict，关闭 server 只能挡住之后的加载。
  'mcps.onDemandNotice': '按需加载（on-demand）：已加载到本会话的工具不会被关闭动作撤销，关闭只阻止之后加载；要让已加载工具消失，请新开一个会话。',
  // 详情行的「来源」值。与 `group.ungrouped` 分开：那条是分组头文案，这条是值的位置。
  'detail.originRuntime': '运行时注入（无磁盘文件）',
  'count.unit': '项',
  'group.ungrouped': '运行时注入',
  // 与用户确认过的措辞，不要按「已有会话的下一回合也会生效」这类未实测的推论改写。
  'workspace.intro': '初始默认继承全局配置；你可以在这里修改 skill 开关，逐项覆盖全局配置，改动只对本 workspace 新开的会话生效。',
} as const

/** 英文词条。键必须与 `zh` 完全一致（少一条就是一段只显示 key 的界面）。 */
export const en: Record<keyof typeof zh, string> = {
  'panel.label': 'Global Skills',
  'global.title': 'Global default settings · applies to all workspaces',
  'workspace.title': 'Current workspace settings · affects {project} only',
  'view.all': 'All',
  'view.enabled': 'Enabled',
  'view.disabled': 'Disabled',
  'view.overridden': 'Differs from global',
  'panel.showOfficialSkills': 'Show official skills',
  'panel.showOfficialSkillsTitle':
    'Global switch: show skills bundled by @deepseek-ai packages (hidden by default; switch them off one by one once shown)',
  'section.skills': 'Skills',
  'section.mcps': 'MCP',
  'search.placeholder': 'Search',
  'action.retry': 'Retry',
  'action.close': 'Close',
  'action.open': 'Workspace Skills',
  'state.notLive': 'Not live',
  'state.notLiveHint': 'This session has no live agent, so the list below is the global inventory, not this scope’s full set.',
  'state.loading': 'Loading…',
  'state.empty': 'No entries',
  'state.global': 'Global',
  'state.scope': 'This scope',
  'state.enabled': 'Enabled',
  'state.disabled': 'Disabled',
  'state.overridden': 'Differs from global',
  'state.locked': 'set in skill',
  'state.lockedHint': 'This skill’s own SKILL.md sets disable-model-invocation: true, so the model cannot invoke it; this panel can only switch it off, never on.',
  'action.expand': 'Expand',
  'action.collapse': 'Collapse',
  'detail.state': 'State',
  'detail.source': 'Source',
  'detail.tools': 'Tools',
  'detail.notice': 'Notice',
  'mcps.onDemandNotice': 'On-demand loading: tools already loaded into this session are not revoked when you switch the server off; switching off only blocks later loads. Open a new session to drop already loaded tools.',
  'detail.originRuntime': 'Runtime-injected (no file on disk)',
  'count.unit': 'items',
  'group.ungrouped': 'Runtime-injected',
  'workspace.intro': 'By default everything inherits the global configuration; you can override individual skill switches here. Changes apply only to new sessions in this workspace.',
}

/** 一段能力列表要的两类词条：分区标题按领域变，其余十三条与领域无关。 */
export type ListDomain = 'skills' | 'mcps'

/**
 * 一段列表自己的文案包。
 *
 * 为什么放在词条模块而不是调用方：这些串的键名只有列表自己知道用在哪（开关状态 tag、
 * 展开区四个键、两个无障碍标签），调用方拼一整份对象只是在替列表记键名——漏传一条
 * 的症状是界面上出现裸 key，而两处调用方各拼一份就可能一处对一处错。领域只决定标题。
 */
export interface ListCopy {
  title: string
  countUnit: string
  empty: string
  enabled: string
  disabled: string
  overridden: string
  detailState: string
  detailSource: string
  detailTools: string
  detailNotice: string
  expand: string
  collapse: string
  ungrouped: string
  ungroupedOrigin: string
}

/** 取一段列表的完整文案包。 */
export function listCopy(t: Translate, domain: ListDomain): ListCopy {
  return {
    title: t(domain === 'skills' ? 'section.skills' : 'section.mcps'),
    countUnit: t('count.unit'),
    empty: t('state.empty'),
    enabled: t('state.enabled'),
    disabled: t('state.disabled'),
    overridden: t('state.overridden'),
    detailState: t('detail.state'),
    detailSource: t('detail.source'),
    detailTools: t('detail.tools'),
    detailNotice: t('detail.notice'),
    expand: t('action.expand'),
    collapse: t('action.collapse'),
    ungrouped: t('group.ungrouped'),
    ungroupedOrigin: t('detail.originRuntime'),
  }
}

/** 无宿主 i18n 时的兜底词条；与宿主 i18n 的取值器共用 `withParams`，两条路径行为一致。 */
export function createDefaultTranslate(): Translate {
  const dictionary: Record<string, string> = zh
  return (key, params) => withParams(dictionary[key] ?? key, params)
}
