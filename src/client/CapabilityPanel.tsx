/**
 * 全局面板与工作区弹层的共享展示层：视图条 + 搜索框 + 错误条 + 两段 `CapabilityList`。
 * 两壳只保留外壳差异（容器、标题、说明文案、保存请求体与响应合并）。
 * 不可为「复用」抹平的两条：视图按钮只是列表谓词，不发保存请求；工作区保存后只合并
 * `revision` 与 `workspace`，绝不整体替换视图（响应里的 `exists` 是写文件之前采集的旧值）。
 */
import type { ReactNode } from 'react'
import {
  CapabilityList,
  ErrorAlert,
  SearchIcon,
  Switch,
  type CapabilityRow,
} from './parts.tsx'
import styles from './styles.module.css'
import { VIEW_ORDER, viewTestId, type PolicyView } from './panel-model.ts'
import type { PolicyPanelState } from './panel-state.ts'
import type { Translate } from './types.ts'
import { asRecord } from '../shared/unknown.ts'


// --- 视图条 ---

/**
 * 视图按钮。切换只改组件状态，不触发保存。按钮集合由 `views` 注入（工作区多一个「与全局
 * 不同」）。`trailing` 渲染在同一行右端靠 `margin-left: auto` 贴右；窄容器里整行换行。
 */
export function ViewBar({
  view,
  onChange,
  t,
  views = VIEW_ORDER,
  trailing,
}: {
  view: PolicyView
  onChange: (next: PolicyView) => void
  t: Translate
  views?: readonly PolicyView[]
  /** 行尾的附加控件（官方 skill 展示开关）。 */
  trailing?: ReactNode
}): ReactNode {
  return (
    <div className={styles.modeRow} data-testid="view-row">
      {views.map((candidate) => (
        <button
          key={candidate}
          type="button"
          className={`${styles.modeButton} ${view === candidate ? styles.modeButtonActive : ''}`}
          aria-pressed={view === candidate}
          data-testid={viewTestId(candidate)}
          onClick={() => {
            onChange(candidate)
          }}
        >
          {t(`view.${candidate}`)}
        </button>
      ))}
      {trailing === undefined ? null : <div className={styles.modeRowTrailing}>{trailing}</div>}
    </div>
  )
}

/**
 * 「显示官方 Skill」开关（全局层状态，两个面板共用）。它只是展示开关：只决定官方
 * （`@deepseek-ai`）行列不列，不关闭任何东西。值存在全局策略里，故两处同口径（写入由调用方
 * 注入：全局走 `global/save`，工作区附带在 `workspace/save` 上）。行内短句，解释放 `title`。
 */
export function OfficialSkillsToggle({
  checked,
  onChange,
  t,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  t: Translate
}): ReactNode {
  return (
    <span className={styles.toggleRow} title={t('panel.showOfficialSkillsTitle')}>
      <Switch checked={checked} label={t('panel.showOfficialSkills')} onChange={onChange} />
      <span className={styles.toggleLabel}>{t('panel.showOfficialSkills')}</span>
    </span>
  )
}

// --- 面板主体 ---

/** 两段列表共用的词条包，避免改文案时两处漂移。 */
function listLabels(t: Translate): {
  searchPlaceholder: string
  emptyText: string
  enabledLabel: string
  disabledLabel: string
  overriddenLabel: string
  detailStateKey: string
  detailSourceKey: string
  detailToolsKey: string
  expandLabel: string
  collapseLabel: string
  ungroupedLabel: string
  ungroupedOriginLabel: string
} {
  return {
    searchPlaceholder: t('search.placeholder'),
    emptyText: t('state.empty'),
    enabledLabel: t('state.enabled'),
    disabledLabel: t('state.disabled'),
    overriddenLabel: t('state.overridden'),
    detailStateKey: t('detail.state'),
    detailSourceKey: t('detail.source'),
    detailToolsKey: t('detail.tools'),
    expandLabel: t('action.expand'),
    collapseLabel: t('action.collapse'),
    ungroupedLabel: t('group.ungrouped'),
    ungroupedOriginLabel: t('detail.originRuntime'),
  }
}

/**
 * 面板主体的数据与回调。接口只声明真正会被用到的成员：多出的字段是假接口，会让读代码的
 * 人去找不存在的分支。搜索框由本组件渲染，`searchInputId` 由外壳给出、各自唯一。
 */
type CapabilityPanelBodyProps<TValue> = {
  t: Translate
  panel: PolicyPanelState<TValue>
  skills: readonly CapabilityRow[]
  mcps: readonly CapabilityRow[]
  onRetry: () => void
  /** MCP 段的 testid 前缀。两壳都用 `mcp-`，同名项因此可按前缀唯一定位。 */
  mcpTestIdPrefix: string
  /** Skill 段的 testid 前缀。**两壳不同**：全局是 `skill-`，工作区是 `ws-skill-`（同一批 skill 名会同时出现在两个面板）。 */
  skillTestIdPrefix: string
  /** 搜索框的 DOM id。两壳各自唯一（全局 `skill-scope-global-search`、工作区 `skill-scope-ws-search`）。 */
  searchInputId: string
}

/** 搜索框 + 错误条 + 两段列表：查询值只有一个（`panel.query`），经 `externalQuery` 喂给两段。 */
export function CapabilityPanelBody<TValue>(props: CapabilityPanelBodyProps<TValue>): ReactNode {
  const { t, panel } = props
  const labels = listLabels(t)
  // 视图过滤在此统一做，避免两壳各写一份漂移；视图只筛行，不碰开关，也不发保存请求。
  const visible = (rows: readonly CapabilityRow[]): readonly CapabilityRow[] => {
    if (panel.view === 'all') return rows
    /*
     * 「与全局不同」问的是跨层差异（`row.overridden`），不是开关位置：被本工程打开的全局
     * 关闭项 `enabled` 为 true，却正是这个视图要展示的行，因此不能共用 `enabled === …`。
     */
    if (panel.view === 'overridden') return rows.filter((row) => row.overridden === true)
    return rows.filter((row) => row.enabled === (panel.view === 'enabled'))
  }
  return (
    <>
      <SearchRow id={props.searchInputId} value={panel.query} onChange={panel.setQuery} t={t} />
      {panel.error === null ? null : (
        <ErrorAlert
          message={panel.error}
          retryLabel={t('action.retry')}
          onRetry={props.onRetry}
        />
      )}

      <CapabilityList
        title={t('section.skills')}
        sectionTitleId="skill-scope-skills-title"
        rows={visible(props.skills)}
        {...labels}
        externalQuery={panel.query}
        testIdPrefix={props.skillTestIdPrefix}
        countLabel={t('count.unit')}
        onToggle={(name, next) => {
          panel.toggle(name, next, 'skills')
        }}
      />
      <CapabilityList
        title={t('section.mcps')}
        sectionTitleId="skill-scope-mcps-title"
        rows={visible(props.mcps)}
        {...labels}
        externalQuery={panel.query}
        testIdPrefix={props.mcpTestIdPrefix}
        countLabel={t('count.unit')}
        onToggle={(name, next) => {
          panel.toggle(name, next, 'mcps')
        }}
      />
    </>
  )
}

/** 顶部统一搜索框：一份输入同时过滤技能与 MCP 两段。 */
function SearchRow({
  id,
  value,
  onChange,
  t,
}: {
  id: string
  value: string
  onChange: (next: string) => void
  t: Translate
}): ReactNode {
  return (
    <div className={styles.searchRow}>
      <span className={styles.searchIcon}>
        <SearchIcon />
      </span>
      <input
        id={id}
        className={styles.search}
        type="search"
        value={value}
        placeholder={t('search.placeholder')}
        aria-label={t('search.placeholder')}
        onChange={(event) => {
          onChange(readInputValue(event.target))
        }}
      />
    </div>
  )
}

/** 从受控输入框读值：`EventTarget` 上没有 `value`，需先收窄类型（`noUncheckedIndexedAccess`）。 */
function readInputValue(target: EventTarget | null): string {
  const record = asRecord(target)
  const value = record?.['value']
  return typeof value === 'string' ? value : ''
}
