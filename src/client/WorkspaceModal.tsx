import { useCallback, useState, type ReactNode } from 'react'
import { ApiError, post, ROUTES } from './api.ts'
import { CapabilityPanelBody, OfficialSkillsToggle, ViewBar } from './CapabilityPanel.tsx'
import { createDefaultTranslate } from './locales.ts'
import {
  WORKSPACE_VIEW_ORDER,
  isEnabled,
  toMcpRows,
  toSkillRows,
  type Domain,
} from './panel-model.ts'
import { usePolicyPanel } from './panel-state.ts'
import { Chevron, CloseIcon, CloverIcon } from './parts.tsx'
import type { Translate, UseSessionLike, WorkspaceValue } from './types.ts'
import styles from './styles.module.css'

/**
 * 工作区入口：输入框右侧的 chip + 点击后打开的弹层（外壳；行派生与列表主体在 `CapabilityPanel.tsx`）。
 * 清单必须由服务端以 `scope: agent` 读、客户端只传 `sessionId`；无 live Agent 时必须出现「非实时」。
 */

/**
 * 三态取值：本层表里有这个键就听表，没有就跟随全局——与服务端 `openResolver`（`src/policy/evaluate.ts`）
 * 同一公式。不 import 宿主实现：两端是两份构建，跨端 import 会把服务端模块拖进浏览器包。
 */
function isOpen(value: WorkspaceValue, which: Domain, name: string): boolean {
  const local = value.workspace[which]
  return (Object.hasOwn(local, name) ? local[name] : undefined) ?? isEnabled(value.global[which], name)
}

/** 是否与全局不同：无键（跟随全局）或同向（保存时会被服务端剔除）都不算，只有反向才算。 */
function isOverridden(value: WorkspaceValue, which: Domain, name: string): boolean {
  const map = value.workspace[which]
  const local = Object.hasOwn(map, name) ? map[name] : undefined
  return local !== undefined && local !== isEnabled(value.global[which], name)
}

export interface WorkspaceModalProps {
  sessionId: string
  onClose: () => void
  /** 取值器；缺省时查内置中文词条。 */
  t?: Translate
}

/** 取工程名：`cwd` 的 basename。`/` 与 `\` 都切，避免 Windows 路径让整条标题变成完整路径。 */
function projectNameOf(cwd: string): string {
  const parts = cwd.split(/[/\\]/).filter((part) => part !== '')
  return parts[parts.length - 1] ?? cwd
}

/** 读工作区路由。只传 `sessionId`，scope 由服务端给。 */
async function loadWorkspace(sessionId: string): Promise<WorkspaceValue> {
  const value = await post<WorkspaceValue>(ROUTES.workspace, { sessionId })
  if (value === null || typeof value !== 'object' || value.inventory === null || typeof value.inventory !== 'object') {
    throw new ApiError('network', '工作区视图形状非法')
  }
  return value
}

export function WorkspaceModal(props: WorkspaceModalProps): ReactNode {
  const [fallbackTranslate] = useState(createDefaultTranslate)
  const t = props.t ?? fallbackTranslate
  const sessionId = props.sessionId

  /**
   * 保存：只合并 `revision` 与 `workspace`，绝不整体替换视图。读取路由返回的是「读取那一刻」的快照
   * （`exists` / `inventory` / `live` 等），而 `src/routes/handlers.ts` 回吐整个 `WorkspaceValue`
   * 且 `exists` 是写文件前的旧值；界面应继续显示用户做出本次保存所依据的状态。
   */
  const save = useCallback(
    async (current: WorkspaceValue, next: WorkspaceValue): Promise<WorkspaceValue> => {
      const body: Record<string, unknown> = {
        sessionId,
        expectedCwd: current.cwd,
        workspace: next.workspace,
        revision: current.revision,
      }
      /* 展示开关是全局状态，只在真的变了才带上：快照可能已被别的面板改过，回传即用旧值覆盖。 */
      if (next.global.showOfficialSkills !== current.global.showOfficialSkills) {
        body['showOfficialSkills'] = next.global.showOfficialSkills
      }
      return await post<WorkspaceValue>(ROUTES.workspaceSave, body)
    },
    [sessionId],
  )

  /**
   * 翻转一项：改表，且只在「与全局不同」时写键。回到全局状态时删键而非写同向值，以保持
   * 「表里的键 = 用户的显式决定」，避免磁盘上残留将被服务端静默剔除的条目。
   */
  const toggle = useCallback(
    (current: WorkspaceValue, which: Domain, name: string, open: boolean): WorkspaceValue | null => {
      const base = isEnabled(current.global[which], name)
      // 计算属性会定义自有键；直接 next[name] 赋值会触发 __proto__ setter。
      const next: Record<string, boolean> = { ...current.workspace[which], [name]: open }
      if (open === base) delete next[name]
      return { ...current, workspace: { ...current.workspace, [which]: next } }
    },
    [],
  )

  const mergeSaved = useCallback(
    (previous: WorkspaceValue, saved: WorkspaceValue): WorkspaceValue => ({
      ...previous,
      revision: saved.revision,
      ...(saved.workspace === undefined ? {} : { workspace: saved.workspace }),
    }),
    [],
  )

  const load = useCallback(async (): Promise<WorkspaceValue> => loadWorkspace(sessionId), [sessionId])

  const panel = usePolicyPanel<WorkspaceValue>({ load, save, toggle, mergeSaved })

  /**
   * 官方 skill 展示开关（全局状态，本面板也展示）。走 `panel.commit`，但 `mergeSaved` 不合并
   * `inventory` 而开关会改清单，故成功后再 `refresh()` 一次；失败由 `commit` 回滚并写 error。
   */
  const setShowOfficialSkills = useCallback(
    (open: boolean) => {
      void panel
        .commit((current) =>
          current.global.showOfficialSkills === open
            ? null
            : { ...current, global: { ...current.global, showOfficialSkills: open } },
        )
        .then((saved) => { if (saved) return panel.refresh() })
    },
    [panel.commit, panel.refresh],
  )

  const refresh = (): void => {
    void panel.refresh()
  }

  const value = panel.value

  if (value === null) {
    return (
      <div className={styles.overlay} role="dialog" aria-modal="true" data-testid="workspace-modal">
        <div className={styles.modal}>
          <div className={styles.panelHead}>
            {panel.loadFailed ? (
              <p className={styles.empty} role="alert">
                {panel.error}
              </p>
            ) : (
              <p className={styles.empty}>{t('state.loading')}</p>
            )}
          </div>
        </div>
      </div>
    )
  }

  /* 行派生：一项都不摘除，最终状态按三态取值、跨层差异单独标记。全局关闭的项必须留在列表里，
   * 否则用户在本工程找不到入口打开它；名字已被卸载的行本就不在 `inventory` 里。 */
  const skillRows = toSkillRows(
    value.inventory.skills,
    (name) => isOpen(value, 'skills', name),
    t,
    (name) => isOverridden(value, 'skills', name),
  )
  const mcpRows = toMcpRows(
    value.inventory.mcps,
    (name) => isOpen(value, 'mcps', name),
    t,
    (name) => isOverridden(value, 'mcps', name),
  )
  const project = projectNameOf(value.cwd)

  return (
    <div className={styles.overlay} role="dialog" aria-modal="true" data-testid="workspace-modal">
      <div className={styles.modal}>
        <div className={styles.panelHead}>
          <div className={styles.header}>
            <h2 className={styles.title}>{t('workspace.title', { project })}</h2>
            <button
              type="button"
              className={styles.closeButton}
              aria-label={t('action.close')}
              data-testid="workspace-close"
              onClick={() => {
                props.onClose()
              }}
            >
              <CloseIcon />
            </button>
          </div>

          {/*
            说明段兼任「非实时」告知：无 live Agent 时必须给出理由，不能只挂一个徽章让用户猜；
            实时用中性说明，非实时追加那条提示。
          */}
          <p className={styles.intro}>
            {value.live ? (
              t('workspace.intro')
            ) : (
              <>
                {/*
                  「非实时」必须是独立可定位的文本节点：写进同一个字符串插值会让
                  `findByText('非实时')` 永远匹配不到（text is broken up by multiple elements）。
                */}
                <strong className={styles.introWarn} data-testid="workspace-not-live">
                  {t('state.notLive')}
                </strong>{' '}
                {t('state.notLiveHint')} {t('workspace.intro')}
              </>
            )}
          </p>
          {value.live ? <span hidden data-testid="workspace-live" /> : null}

          {/* 视图过滤器只筛列表，不写策略。官方 skill 展示开关与全局面板同一位置、同一个全局开关。 */}
          <ViewBar
            view={panel.view}
            onChange={panel.setView}
            t={t}
            views={WORKSPACE_VIEW_ORDER}
            trailing={
              <OfficialSkillsToggle
                checked={value.global.showOfficialSkills}
                onChange={setShowOfficialSkills}
                t={t}
              />
            }
          />
        </div>

        <div className={styles.panelBody}>
          <div className={styles.body}>
            <CapabilityPanelBody
              t={t}
              panel={panel}
              skills={skillRows}
              mcps={mcpRows}
              onRetry={refresh}
              mcpTestIdPrefix="mcp-"
              skillTestIdPrefix="ws-skill-"
              searchInputId="skill-scope-ws-search"
            />
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * 输入框右侧的 chip。只在空白会话出现：会话有内容后就不再给「为这个工程配策略」的入口，
 * 否则用户会以为改动只影响当前对话。会话状态取槽位标准 props 的 `useSession`（渲染期注入）。
 */
export interface WorkspaceChipProps {
  sessionId?: string
  /** 会话订阅钩子；由 `conversation.input.right` 槽位的标准 props 提供。 */
  useSession?: UseSessionLike
  t?: Translate
  /** 是否有可用会话；没有会话时 chip 不渲染。 */
  hasSession: boolean
  onOpen: () => void
}

export function WorkspaceChip(props: WorkspaceChipProps): ReactNode {
  const [fallbackTranslate] = useState(createDefaultTranslate)
  const t = props.t ?? fallbackTranslate
  // 默认「不空白」：拿不到会话状态时不渲染入口（误开入口比少一个入口更糟）。
  const blank = props.useSession === undefined ? false : props.useSession((state) => state.blank)
  if (!props.hasSession || !blank) return null
  return (
    <button type="button" className={styles.chip} data-testid="workspace-chip" onClick={props.onOpen}>
      {/* 与侧栏「全局 Skills」条目同一个图标；14px 与右侧输入栏控件对齐。 */}
      <CloverIcon size={14} />
      <span className={styles.chipLabel}>{t('action.open')}</span>
      <Chevron size={12} className={styles.chipChevron} />
    </button>
  )
}
