// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../../src/client/index.tsx'
import { GlobalPanel } from '../../src/client/GlobalPanel.tsx'
import { makeFakeClientCtx } from '../support/fake-client-ctx.ts'

/**
 * GlobalPanel：注册形状（侧栏 + main 两段式 `slots.inject`）、只列清单里已有的名字、
 * loader-only MCP 只读无开关、保存失败回滚、只列 `snapshot({})` 的行（绝不出现工程 skill）。
 */

/** `Response` 形替身：`post` 只读 `ok` 与 `json()`。 */
function jsonOk(body: unknown, status = 200): Response {
  return { ok: status < 300, status, json: async () => body } as unknown as Response
}

const globalValue = {
  policy: { mode: 'blacklist' as const, skills: [], mcps: [], showOfficialSkills: false },
  revision: 'r1',
  inventory: {
    skills: [
      { name: 'academic-verify', description: '验证学术断言', source: 'global', modelInvocable: true },
      { name: 'md-word-count', description: '统计词数', source: 'global', modelInvocable: true },
    ],
    mcps: [
      {
        serverName: 'gbrain',
        toolCount: 12,
        toolNames: ['mcp__gbrain__search', 'mcp__gbrain__put_page'],
        source: 'global' as const,
        restrictable: true,
        loaded: true,
      },
      // loader 里挂了但没产出任何 tool：只读行，不带开关。
      { serverName: 'ghost', toolCount: 0, toolNames: [], source: 'global' as const, restrictable: true, loaded: false },
      {
        serverName: 'builtin',
        toolCount: 3,
        toolNames: ['mcp__builtin__a', 'mcp__builtin__b', 'mcp__builtin__c'],
        source: 'scope' as const,
        restrictable: false,
        loaded: true,
      },
    ],
  },
}

const fetchMock = vi.fn()
const confirmMock = vi.fn()
let user: ReturnType<typeof userEvent.setup>
/** `apply` 期间收到的槽位注册（形状取自官方两段式 `slots.register`）。 */
let slotRegistrations: Array<Record<string, unknown>>
let selectPanelCalls: string[]

beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockResolvedValue(jsonOk({ ok: true, value: globalValue }))
  vi.stubGlobal('fetch', fetchMock)
  confirmMock.mockReset()
  confirmMock.mockReturnValue(true)
  vi.stubGlobal('confirm', confirmMock)
  user = userEvent.setup()
  slotRegistrations = []
  selectPanelCalls = []
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('GlobalPanel slot registration', () => {
  it('registers the panel into sidebar.panellist and main with the panel id', () => {
    apply(
      makeFakeClientCtx({
        onSlotRegister: (options) => slotRegistrations.push(options),
        onSelectPanel: (panelId) => selectPanelCalls.push(panelId),
      }),
    )

    // 不用 `toEqual` 钉死整个列表：`apply` 还会注册工作区 chip 与弹层，`toEqual` 会把「不许有
    // 其他槽位」也钉死。要钉的是：两条都在、侧栏那条在前、两处用**同一个** id（少注册 `main`
    // 会让侧栏按钮指向不存在的面板）。
    expect(slotRegistrations.map((r) => [r['name'], r['id'] ?? r['key']])).toEqual(
      expect.arrayContaining([
        ['sidebar.panellist', 'skill-scope'],
        ['main', 'skill-scope'],
      ]),
    )
    expect(slotRegistrations[0]?.['name']).toBe('sidebar.panellist')
  })
})

describe('GlobalPanel', () => {
  it('lists only the names the inventory contains, with no add-by-name input', async () => {
    render(<GlobalPanel />)

    expect(await screen.findByText('academic-verify')).toBeTruthy()
    expect(screen.queryByPlaceholderText(/添加|add/i)).toBeNull()
  })

  it('shows a read-only row with no switch for a loader-only MCP server', async () => {
    // 只读语义由「没有开关」承载，不由原因文案承载（见 `src/client/parts.tsx` 的 `readonly`
    // 字段注释）。断言文案为 null，守卫它不会作为「解释」被加回来。
    render(<GlobalPanel />)

    const row = await screen.findByTestId('mcp-ghost')
    expect(within(row).queryByText('未加载')).toBeNull()
    expect(within(row).queryByRole('switch')).toBeNull()
  })

  // 右上角 revision 与「本会话首个回合生效」提示都是低信息密度的装饰：哈希不可操作，无对比
  // 对象时那句话只是噪声。策略仍按回合生效——那是服务端行为，与本提示无关。
  it('renders neither the revision string nor the turn-boundary notice', async () => {
    render(<GlobalPanel />)

    await screen.findByRole('region', { name: 'Skill' })
    expect(screen.queryByText(/^rev /)).toBeNull()
    expect(screen.queryByText('本会话首个回合生效')).toBeNull()
    expect(screen.queryByText('当前回合不受影响，下一回合生效')).toBeNull()
    expect(screen.queryByTestId('lock-notice')).toBeNull()
  })

  it('rolls the local state back and shows a retryable error when a save fails', async () => {
    render(<GlobalPanel />)
    await user.click(await screen.findByRole('switch', { name: 'academic-verify' }))

    // 第二次保存失败：失败后必须回滚到「已启用」。
    fetchMock.mockRejectedValueOnce(new Error('boom'))
    await user.click(screen.getByRole('switch', { name: 'academic-verify' }))

    expect(await screen.findByRole('alert')).toBeTruthy()
    await waitFor(() => {
      // 必须 `getAttribute(...)` + `toBe`：`aria-checked` 是特性不是 JS 属性，`el['aria-checked']`
      // 恒为 undefined，`toHaveProperty` 永远失败（写 `not.toHaveProperty` 就是假绿）。也不用
      // `toHaveAttribute`：`getAttribute` 先取真实值再比较，失败信息直接印出 `"false"` / `null`。
      expect(screen.getByRole('switch', { name: 'academic-verify' }).getAttribute('aria-checked')).toBe('true')
    })
  })

  // 批量按钮已移除，本用例是**反向守卫**：两个分段都不该再有批量按钮，加载完不触发任何 `confirm`。
  it('renders no batch buttons in any segment', async () => {
    render(<GlobalPanel />)

    const skillsSection = await screen.findByRole('region', { name: 'Skill' })
    const mcpsSection = await screen.findByRole('region', { name: 'MCP' })

    expect(within(skillsSection).queryByRole('button', { name: '全部启用' })).toBeNull()
    expect(within(skillsSection).queryByRole('button', { name: '全部禁用' })).toBeNull()
    expect(within(mcpsSection).queryByRole('button', { name: '全部启用' })).toBeNull()
    expect(within(mcpsSection).queryByRole('button', { name: '全部禁用' })).toBeNull()
    // 没有批量动作，就没有需要二次确认的操作。
    expect(confirmMock).not.toHaveBeenCalled()
  })

  // 名单视图（全部 / 已启用 / 已禁用）取代了模式选择器，核心区别：**切换视图不得调用任何保存
  // 接口**。切模式会重写名单（同一数组在不同模式下含义相反），是真实写入；视图只是 `setView`。
  describe('名单视图', () => {
    it('renders the three view buttons and defaults to 全部', async () => {
      render(<GlobalPanel />)
      const row = await screen.findByTestId('view-row')
      expect(within(row).getByTestId('view-all').getAttribute('aria-pressed')).toBe('true')
      expect(within(row).getByTestId('view-enabled').getAttribute('aria-pressed')).toBe('false')
      expect(within(row).getByTestId('view-disabled').getAttribute('aria-pressed')).toBe('false')
      // 全局层没有「上一层」，「与全局不同」在这里无定义 ⇒ 不渲染这个按钮。
      expect(within(row).queryByTestId('view-overridden')).toBeNull()
    })

    it('filters the list without sending a save request', async () => {
      // 夹具：academic-verify 被全局关闭（在 blacklist 名单里），md-word-count 启用。
      fetchMock.mockResolvedValue(
        jsonOk({
          ok: true,
          value: { ...globalValue, policy: { mode: 'blacklist', skills: ['academic-verify'], mcps: [] } },
        }),
      )
      render(<GlobalPanel />)
      await screen.findByText('md-word-count')
      const savesBefore = fetchMock.mock.calls.filter((call) => String(call[0]).includes('save')).length

      await user.click(screen.getByTestId('view-disabled'))
      expect(screen.getByText('academic-verify')).toBeTruthy()
      expect(screen.queryByText('md-word-count')).toBeNull()

      await user.click(screen.getByTestId('view-enabled'))
      expect(screen.getByText('md-word-count')).toBeTruthy()
      expect(screen.queryByText('academic-verify')).toBeNull()

      await user.click(screen.getByTestId('view-all'))
      expect(screen.getByText('md-word-count')).toBeTruthy()
      expect(screen.getByText('academic-verify')).toBeTruthy()

      // 关键断言：三次切换视图，保存请求数一次也没变。
      const savesAfter = fetchMock.mock.calls.filter((call) => String(call[0]).includes('save')).length
      expect(savesAfter).toBe(savesBefore)
    })

    // 官方展示开关是全局面板独有的入口（值存在全局策略里，工作区面板只读同一个值）：
    // 既钉「开关在」，也钉「提交带上了它」。
    it('renders the official-skills switch in the view bar and submits it with the policy', async () => {
      render(<GlobalPanel />)
      // 开关挂在视图条右端（`trailing`），不是单独一行。
      const bar = await screen.findByTestId('view-row')
      const toggle = within(bar).getByRole('switch', { name: '显示官方 Skill' })
      // 用属性读法而不是 `toHaveProperty`，理由见回滚用例里的说明。
      expect(toggle.getAttribute('aria-checked')).toBe('false')

      await user.click(toggle)

      const saves = fetchMock.mock.calls.filter((call) => String(call[0]).includes('save'))
      expect(saves.length).toBeGreaterThan(0)
      const body = JSON.parse(String((saves.at(-1)?.[1] as RequestInit | undefined)?.body ?? '{}')) as {
        showOfficialSkills?: boolean
        skills: string[]
      }
      // 只改展示开关，不动名单：打开它不会关闭任何官方 skill。
      expect(body.showOfficialSkills).toBe(true)
      expect(body.skills).toEqual([])
    })

    it('writes the name into the list when disabling, and removes it when enabling', async () => {
      render(<GlobalPanel />)
      await user.click(await screen.findByRole('switch', { name: 'academic-verify' }))

      const saves = fetchMock.mock.calls.filter((call) => String(call[0]).includes('save'))
      expect(saves.length).toBeGreaterThan(0)
      const body = JSON.parse(String((saves.at(-1)?.[1] as RequestInit | undefined)?.body ?? '{}')) as {
        mode: string
        skills: string[]
      }
      // 名单里存的就是被关掉的项，语义只有一种。
      expect(body.mode).toBe('blacklist')
      expect(body.skills).toEqual(['academic-verify'])
    })
  })

  it('never renders a project skill, because the global read passes no cwd', async () => {
    render(<GlobalPanel />)

    await screen.findByText('academic-verify')
    const calls = fetchMock.mock.calls.filter((call) => String(call[0]) === '/api/skill-scope/global')
    expect(calls.length).toBeGreaterThan(0)
    // 请求体里不得出现 cwd / scope（不变量 4：全局清单只来自 snapshot({})）。
    const body = JSON.parse(String((calls[0]?.[1] as RequestInit | undefined)?.body ?? '{}')) as Record<string, unknown>
    expect(body).not.toHaveProperty('cwd')
    expect(body).not.toHaveProperty('scope')
  })

  it('shows each section count as enabled/total, so disabled items stay visible in the number', async () => {
    // 夹具：2 个 skill（`academic-verify` 被关）、3 个 MCP 全开。断言的是两数不相等的 `1/2`
    // 串而不是单个数字——只显示总数也会渲染出 `2`。两段共用 `countText`，这条同时守口径一致。
    fetchMock.mockResolvedValue(
      jsonOk({
        ok: true,
        value: { ...globalValue, policy: { mode: 'blacklist', skills: ['academic-verify'], mcps: [] } },
      }),
    )
    render(<GlobalPanel />)
    await screen.findByText('academic-verify')

    expect(screen.getByTestId('skill-count').textContent).toBe('1/2 项')
    expect(screen.getByTestId('mcp-count').textContent).toBe('3/3 项')
  })

  it('counts MCP servers disabled by policy in the MCP section, not just skills', async () => {
    // 关掉 `gbrain` 后 MCP 段变成 `2/3`：证明 MCP 段真的读了策略，不是渲染常量。
    fetchMock.mockResolvedValue(
      jsonOk({
        ok: true,
        value: { ...globalValue, policy: { mode: 'blacklist', skills: [], mcps: ['gbrain'] } },
      }),
    )
    render(<GlobalPanel />)
    await screen.findByText('gbrain')

    expect(screen.getByTestId('mcp-count').textContent).toBe('2/3 项')
    // skill 段不受 MCP 策略影响，仍是全开。
    expect(screen.getByTestId('skill-count').textContent).toBe('2/2 项')
  })
})
