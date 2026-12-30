// @vitest-environment jsdom
import { cleanup, render, screen, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../../src/client/index.tsx'
import { WorkspaceChip, WorkspaceModal } from '../../src/client/WorkspaceModal.tsx'
import { makeFakeClientCtx } from '../support/fake-client-ctx.ts'

/**
 * 工作区入口 chip 与 WorkspaceModal：注册时机、三态策略、卡片版式与分组渲染。
 *
 * 守的产品约束：chip 只在空白会话出现（已有内容时不提供工程策略入口）；`live: false` 必须标
 * 「非实时」；工作区读取由服务端带 scope: agent 解析。
 */

/** `Response` 形替身：`post` 只读 `ok` 与 `json()`。 */
function jsonOk(body: unknown, status = 200): Response {
  return { ok: status < 300, status, json: async () => body } as unknown as Response
}

const workspaceValue = {
  /*
   * 三态夹具：`workspace` 是逐项表，键不存在 = 跟随全局。全局关了 MCP `gbrain`，本工程关了
   * skill `md-word-count`（与全局不同 ⇒ 标红），段头两数因此不相等，「只显示总数」的实现过不了。
   * `workspace` 里不要放清单里没有的名字：分组用例自带三行 skill 夹具，那里才有 `gbrain-status`。
   */
  global: { mode: 'blacklist' as const, skills: [], mcps: ['gbrain'], showOfficialSkills: false },
  workspace: { skills: { 'md-word-count': false }, mcps: {} },
  revision: 'r1',
  cwd: '/home/user/proj/demo',
  policyPath: '/home/user/proj/demo/.dsh-scope.json',
  exists: true,
  live: true,
  inventory: {
    skills: [
      {
        name: 'md-word-count',
        description: '统计词数',
        source: 'custom',
        provider: 'filesystem',
        modelInvocable: true,
        group: '/home/user/node_modules/gbrain/skills',
        groupLabel: 'gbrain',
        sourceLabel: '/home/user/node_modules/gbrain/skills',
      },
      {
        name: 'academic-verify',
        description: '验证学术断言',
        source: 'custom',
        provider: 'filesystem',
        modelInvocable: true,
        group: '/home/user/node_modules/gbrain/skills',
        groupLabel: 'gbrain',
        sourceLabel: '/home/user/node_modules/gbrain/skills',
      },
    ],
    mcps: [
      {
        serverName: 'gbrain',
        toolCount: 12,
        toolNames: ['mcp__gbrain__search'],
        source: 'global' as const,
        restrictable: true,
        loaded: true,
      },
      {
        serverName: 'local-db',
        toolCount: 4,
        toolNames: ['mcp__local-db__query', 'mcp__local-db__tables', 'mcp__local-db__insert', 'mcp__local-db__drop'],
        source: 'scope' as const,
        restrictable: true,
        loaded: true,
      },
      // loader 挂了但没产出工具：`toolNames` 必须是空数组，展开后不得出现空「工具」段。
      { serverName: 'ghost', toolCount: 0, toolNames: [], source: 'global' as const, restrictable: true, loaded: false },
    ],
  },
}

const fetchMock = vi.fn()
let user: ReturnType<typeof userEvent.setup>
let slotRegistrations: Array<Record<string, unknown>>

beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockResolvedValue(jsonOk({ ok: true, value: workspaceValue }))
  vi.stubGlobal('fetch', fetchMock)
  user = userEvent.setup()
  slotRegistrations = []
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('WorkspaceModal chip registration', () => {
  // 入口必须无条件注册：注册期读 `ctx.get('sessionState')` 恒为 undefined（DSH 无该服务），
  // 那样入口从不注册。是否渲染由渲染期 `useSession(s => s.blank)` 决定。
  it('registers the workspace entry unconditionally, with no registration-time session read', () => {
    const ctx = makeFakeClientCtx({ onSlotRegister: (options) => slotRegistrations.push(options) })
    apply(ctx)

    const names = slotRegistrations.map((r) => r['name'])
    expect(names).toContain('conversation.input.right')
    expect(names).toContain('shell.overlay')
    expect(ctx.get('sessionState')).toBeUndefined()
  })

  it('gates rendering on blank, not registration: the chip renders only while blank', () => {
    const { unmount } = render(
      <WorkspaceChip hasSession t={() => '打开'} useSession={(selector) => selector({ blank: true })} onOpen={() => {}} />,
    )
    const chip = screen.getByTestId('workspace-chip')
    expect(chip).toBeTruthy()
    expect(chip.querySelector('svg[width="12"]')).not.toBeNull()
    unmount()

    render(<WorkspaceChip hasSession t={() => '打开'} useSession={(selector) => selector({ blank: false })} onOpen={() => {}} />)
    expect(screen.queryByTestId('workspace-chip')).toBeNull()
  })

  it('registers the workspace modal overlay alongside the chip', () => {
    apply(makeFakeClientCtx({ onSlotRegister: (options) => slotRegistrations.push(options) }))

    const names = slotRegistrations.map((r) => [r['name'], r['id'] ?? r['key']])
    expect(names).toContainEqual(['conversation.input.right', 'skill-scope-workspace'])
    expect(names).toContainEqual(['shell.overlay', 'skill-scope-workspace-modal'])
  })
})

describe('WorkspaceModal own-key policy semantics', () => {
  const cases = (['skills', 'mcps'] as const).flatMap((domain) =>
    ['constructor', '__proto__'].map((name) => ({ domain, name })),
  )
  const specialValue = (domain: 'skills' | 'mcps', name: string, denied: boolean) => ({
    ...workspaceValue,
    global: {
      ...workspaceValue.global,
      skills: domain === 'skills' && denied ? [name] : [],
      mcps: domain === 'mcps' && denied ? [name] : [],
    },
    workspace: { skills: {}, mcps: {} },
    inventory: {
      skills: domain === 'skills' ? [{ ...workspaceValue.inventory.skills[0]!, name }] : [],
      mcps: domain === 'mcps' ? [{ ...workspaceValue.inventory.mcps[0]!, serverName: name }] : [],
    },
  })

  it.each(cases)('follows global denial for absent $domain / $name without marking an override', async ({ domain, name }) => {
    const value = specialValue(domain, name, true)
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)
    const row = await screen.findByTestId(domain === 'skills' ? `ws-skill-${name}` : `mcp-${name}`)
    expect(within(row).getByRole('switch', { name }).getAttribute('aria-checked')).toBe('false')
    expect(within(row).queryByTestId('ws-overridden')).toBeNull()
  })

  it.each(cases)('does not mark absent $domain / $name as different from an enabled global default', async ({ domain, name }) => {
    const value = specialValue(domain, name, false)
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)
    const row = await screen.findByTestId(domain === 'skills' ? `ws-skill-${name}` : `mcp-${name}`)
    expect(within(row).queryByTestId('ws-overridden')).toBeNull()
  })

  it.each(cases)('saves and restores a JSON own-key override for $domain / $name', async ({ domain, name }) => {
    const value = specialValue(domain, name, false)
    // JSON.parse 必须创建真正的 __proto__ 自有键，不能用对象字面量的特殊语法。
    const explicit = JSON.parse(`{"skills":{},"mcps":{},"${domain}":{"${name}":false}}`)
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value }))
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: { ...value, workspace: explicit, revision: 'r2' } }))
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: { ...value, revision: 'r3' } }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)
    const row = await screen.findByTestId(domain === 'skills' ? `ws-skill-${name}` : `mcp-${name}`)
    await user.click(within(row).getByRole('switch', { name }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    const body = JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body))
    expect(Object.hasOwn(body.workspace[domain], name)).toBe(true)
    expect(body.workspace[domain][name]).toBe(false)
    await waitFor(() => expect(within(row).getByRole('switch', { name }).getAttribute('aria-checked')).toBe('false'))
    expect(within(row).getByTestId('ws-overridden')).toBeTruthy()
    await user.click(within(row).getByRole('switch', { name }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    const restored = JSON.parse(String((fetchMock.mock.calls[2]?.[1] as RequestInit).body))
    expect(Object.hasOwn(restored.workspace[domain], name)).toBe(false)
  })
})

describe('WorkspaceModal', () => {
  it('marks the view as not live when the route says live:false', async () => {
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: { ...workspaceValue, live: false } }))

    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    expect(await screen.findByText('非实时')).toBeTruthy()
  })

  it('renders a live view for a blank session', async () => {
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: { ...workspaceValue, live: true } }))

    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    expect(await screen.findByTestId('workspace-live')).toBeTruthy()
    expect(screen.queryByText('非实时')).toBeNull()
  })

  /**
   * 「继承自全局：N 项」这行已删除，本用例守它的**缺席**：JSX、`between` 接线与 `inherited`
   * 读取都不能留下，否则下次有人接回去就复活。
   * 不能只断言 `queryByText('继承自全局')`：React 把 `继承自全局：` 与数字渲染成两个文本节点，
   * 整串匹配本就命中不了，那条断言是假守卫。
   */
  it('no longer renders the inherited-from-global summary line', async () => {
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    // 等面板加载完：空查询恒为 null，下面的缺席断言才有意义。
    await screen.findByTestId('mcp-local-db')
    expect(screen.queryByTestId('mcp-inherited')).toBeNull()
    expect(document.body.textContent).not.toContain('继承自全局')
    expect(document.body.textContent).not.toContain('全局已关闭')
  })

  /**
   * 全局关闭的项仍然列在清单里：否则用户在本工程**没有入口**把它打开（按钮不存在，不是点不动）。
   * 但不得出现「被全局关闭 N 项」的计数或只读名单：完整列表不等于把内部记账摊给用户。
   */
  it('lists a globally closed MCP row without marking it and reports no closed count', async () => {
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    // 等面板加载完，否则空查询恒为 null。
    await screen.findByTestId('mcp-local-db')

    const gbrain = screen.getByTestId('mcp-gbrain')
    // 本工程没在 `workspace` 里表过态，所以开关跟着全局（全局关了它）。
    expect(within(gbrain).getByRole('switch', { name: 'gbrain' }).getAttribute('aria-checked')).toBe('false')
    expect(within(gbrain).queryByTestId('ws-overridden')).toBeNull()

    expect(screen.queryByTestId('globally-closed')).toBeNull()
    expect(document.body.textContent).not.toContain('被全局关闭')
    expect(document.body.textContent).not.toContain('另有')
    expect(screen.queryByText('被全局关闭（不可在此启用）')).toBeNull()
  })

  /** 反向对照：改过全局的那一项必须标红，否则上一条「不标红」在没有标记实现时也会通过。 */
  it('marks a row whose state differs from the global setting', async () => {
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const overridden = await screen.findByTestId('ws-skill-md-word-count')
    expect(within(overridden).getByTestId('ws-overridden').textContent).toBe('与全局不同')
    // 跟随全局的那一项不标。
    expect(within(screen.getByTestId('ws-skill-academic-verify')).queryByTestId('ws-overridden')).toBeNull()
  })

  // 文案是独立 `t()` 值、没有 `{n}` 插值，React 只渲染一个文本节点，所以可以整句 `findByText`。
  it('renders the final top intro wording', async () => {
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    expect(
      await screen.findByText(
        '初始默认继承全局配置；你可以在这里修改 skill 开关，逐项覆盖全局配置，改动只对本 workspace 新开的会话生效。',
      ),
    ).toBeTruthy()
  })

  /**
   * 「与全局不同」按**跨层差异**筛选（判据 `row.overridden`），不是按开关位置：
   * 夹具里只有 `md-word-count` 与全局不一致，`gbrain` 跟随全局因而不入列表。
   */
  it('filters down to items that differ from the global setting', async () => {
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    // 先等清单到齐，否则「点完不存在」与「本来就没有」分不清。
    await screen.findByTestId('ws-skill-academic-verify')

    await user.click(screen.getByTestId('view-overridden'))

    // 改过全局的那一项还在。
    expect(screen.getByTestId('ws-skill-md-word-count')).toBeTruthy()
    expect(screen.queryByTestId('ws-skill-academic-verify')).toBeNull()
    expect(screen.queryByTestId('mcp-gbrain')).toBeNull()

    // 切回「全部」应恢复两者：视图只是谓词，不是删除。
    await user.click(screen.getByTestId('view-all'))
    expect(screen.getByTestId('ws-skill-academic-verify')).toBeTruthy()
    expect(screen.getByTestId('mcp-gbrain')).toBeTruthy()
  })

  // 全局层没有「上一层」，「与全局不同」在那里只会是永远空的列表。
  it('renders the overridden view button in the workspace bar only', async () => {
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const bar = await screen.findByTestId('view-row')
    expect(within(bar).getByTestId('view-overridden').textContent).toBe('与全局不同')
  })

  it('shows the official-skills switch in the view bar and saves it with the workspace policy', async () => {
    // 这个开关是全局展示状态，但随 `workspace/save` 提交；`mergeSaved` 不合并 `inventory`，
    // 所以保存后要再读一次清单，官方行才会出现。
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)
    const bar = await screen.findByTestId('view-row')
    const toggle = within(bar).getByRole('switch', { name: '显示官方 Skill' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    await user.click(toggle)

    const saves = fetchMock.mock.calls.filter((call) => String(call[0]) === '/api/skill-scope/workspace/save')
    expect(saves.length).toBe(1)
    const body = JSON.parse(String((saves[0]?.[1] as RequestInit | undefined)?.body ?? '{}')) as Record<string, unknown>
    expect(body['showOfficialSkills']).toBe(true)
    // 名单本身没变：只翻转展示开关。
    expect(body['workspace']).toEqual({ skills: { 'md-word-count': false }, mcps: {} })
  })

  it('shows the workspace title with the project name', async () => {
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    expect(await screen.findByText('当前工作区设置 · 只影响 demo')).toBeTruthy()
  })

  it('saves through the workspace route and merges only revision and workspace', async () => {
    /*
     * 承重不变量：保存响应只合并 `revision` 与 `workspace`，不整体替换视图。host 侧
     * `src/routes/handlers.ts` 回吐的 `exists`/`cwd` 是写文件**之前**采集的旧值，铺回 state
     * 会被悄悄换掉。断言按 URL 过滤而非调用序号：读与存都会打 `fetch`，序号会把无关的
     * 发送顺序钉进测试。
     */
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/skill-scope/workspace') {
        return jsonOk({ ok: true, value: { ...workspaceValue, exists: false } })
      }
      expect(String(url)).toBe('/api/skill-scope/workspace/save')
      // 三态请求体发的是**逐项表**，不是黑名单数组，也不再带 `mode`。
      expect(String(init?.body ?? '')).toContain('"workspace"')
      // 回吐一份「什么都变了」的视图：revision 与 cwd 都与读取时不同。
      return jsonOk({ ok: true, value: { ...workspaceValue, exists: true, revision: 'r2', cwd: '/elsewhere' } })
    })

    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    await user.click(await screen.findByRole('switch', { name: 'md-word-count' }))

    const saves = fetchMock.mock.calls.filter((call) => String(call[0]) === '/api/skill-scope/workspace/save')
    expect(saves.length).toBe(1)
    // 保存请求体里的 revision 是读取那一刻的 'r1'，不是响应回吐的 'r2'。
    const saveBody = JSON.parse(String((saves[0]?.[1] as RequestInit | undefined)?.body ?? '{}')) as Record<string, unknown>
    expect(saveBody['revision']).toBe('r1')
    expect(saveBody['expectedCwd']).toBe(workspaceValue.cwd)
    // 工程名仍来自读取时的 cwd（demo），不是响应回吐的 elsewhere。
    expect(await screen.findByText('当前工作区设置 · 只影响 demo')).toBeTruthy()
  })

  it('reads the workspace inventory with an explicit scope: agent', async () => {
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)
    await screen.findByText('当前工作区设置 · 只影响 demo')

    const calls = fetchMock.mock.calls.filter((call) => String(call[0]) === '/api/skill-scope/workspace')
    expect(calls.length).toBeGreaterThan(0)
    const body = JSON.parse(String((calls[0]?.[1] as RequestInit | undefined)?.body ?? '{}')) as Record<string, unknown>
    // 不变量 5：工作区读取必须由服务端带 scope: agent 解析（客户端只传 sessionId）。
    expect(body['sessionId']).toBe('s1')
  })
})

/**
 * 批量按钮（全部启用 / 全部禁用）已移除，本组是**反向守卫**：按钮不再出现，配套的
 * `setAll` / `confirmDisableAll` 也没被留成死代码。只删 JSX 而留下接线，下次就会复活。
 */
describe('WorkspaceModal · 批量按钮已移除', () => {
  it('renders no batch buttons on the skill segment', async () => {
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const skills = await screen.findByRole('region', { name: 'Skill' })
    expect(within(skills).queryByRole('button', { name: '全部启用' })).toBeNull()
    expect(within(skills).queryByRole('button', { name: '全部禁用' })).toBeNull()
  })

  it('renders no batch buttons on the MCP segment', async () => {
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const mcps = await screen.findByRole('region', { name: 'MCP' })
    expect(within(mcps).queryByRole('button', { name: '全部启用' })).toBeNull()
    expect(within(mcps).queryByRole('button', { name: '全部禁用' })).toBeNull()
  })

  it('never asks for confirmation, because no destructive batch action remains', async () => {
    const confirmMock = vi.fn().mockReturnValue(true)
    vi.stubGlobal('confirm', confirmMock)

    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)
    await screen.findByRole('region', { name: 'Skill' })

    // 任何交互都不该触发 `confirm`（原先只有「全部禁用」会）。
    expect(confirmMock).not.toHaveBeenCalled()
  })

  it('still toggles a single capability and saves', async () => {
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    // 删批量按钮时最容易连带删坏逐项开关的接线：确认单个开关仍能走通保存路径。
    const skills = await screen.findByRole('region', { name: 'Skill' })
    fetchMock.mockClear()
    await user.click(within(skills).getByRole('switch', { name: 'md-word-count' }))

    const saveCall = fetchMock.mock.calls.find((call) => String(call[0]) === '/api/skill-scope/workspace/save')
    expect(saveCall).toBeDefined()
  })
})

describe('WorkspaceModal · 卡片版式（目标效果对齐）', () => {
  it('renders every capability as a card with a switch, a state tag and a detail toggle', async () => {
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: workspaceValue }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const card = await screen.findByTestId('ws-skill-academic-verify')
    // 可切换能力必须有开关（只能切换已存在的名字）。
    expect(within(card).getByRole('switch', { name: 'academic-verify' })).toBeTruthy()
    // 状态 tag 用 success 语气表示「已启用」。
    expect(within(card).getByTestId('tag').getAttribute('data-tone')).toBe('success')
    expect(within(card).getByText('已启用')).toBeTruthy()
    // 每卡都有展开箭头，默认收起。
    const toggle = within(card).getByRole('button', { name: /展开/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
  })

  it('reveals the description and detail rows when a card is expanded', async () => {
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: workspaceValue }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const card = await screen.findByTestId('ws-skill-academic-verify')
    expect(within(card).queryByText('验证学术断言')).toBeNull()

    await userEvent.click(within(card).getByRole('button', { name: /展开/ }))
    expect(within(card).getByText('验证学术断言')).toBeTruthy()
    // 展开详情里有「状态」与「来源」两行明细。
    expect(within(card).getByText('状态')).toBeTruthy()
    expect(within(card).getByText('来源')).toBeTruthy()
    // 「来源」的值是**真实出处**（磁盘注册根绝对路径），不是服务端的 `custom`。
    expect(within(card).getByText('/home/user/node_modules/gbrain/skills')).toBeTruthy()
  })

  it('writes the plugin name as the source for a plugin-provided skill', async () => {
    // 「来源」要写插件名本身（不是路径、也不是 `custom`）：`sourceLabel` 为插件名时原样渲染。
    fetchMock.mockResolvedValueOnce(
      jsonOk({
        ok: true,
        value: {
          ...workspaceValue,
          inventory: {
            ...workspaceValue.inventory,
            skills: [
              {
                name: 'brainstorming',
                description: '头脑风暴',
                source: 'custom',
                provider: 'superpowers-dsh',
                modelInvocable: true,
                group: '/home/user/.dsh/profiles/debug/node_modules/superpowers-dsh/skills',
                groupLabel: 'superpowers-dsh',
                sourceLabel: 'superpowers-dsh',
              },
            ],
          },
        },
      }),
    )
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const card = await screen.findByTestId('ws-skill-brainstorming')
    await userEvent.click(within(card).getByRole('button', { name: /展开/ }))
    expect(within(card).getByText('superpowers-dsh')).toBeTruthy()
  })

  it('localizes the source value for a runtime-injected skill', async () => {
    // runtime 注入的 skill 没有磁盘出处（`sourceLabel: null`），「来源」必须出文案：
    // 留空会让用户以为详情没加载出来。
    fetchMock.mockResolvedValueOnce(
      jsonOk({
        ok: true,
        value: {
          ...workspaceValue,
          inventory: {
            ...workspaceValue.inventory,
            skills: [
              {
                name: 'browser-skill',
                description: '浏览器操作',
                source: 'runtime',
                provider: 'runtime',
                modelInvocable: true,
                group: '\u0000ungrouped',
                groupLabel: '',
                sourceLabel: null,
              },
            ],
          },
        },
      }),
    )
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const card = await screen.findByTestId('ws-skill-browser-skill')
    await userEvent.click(within(card).getByRole('button', { name: /展开/ }))
    expect(within(card).getByText('运行时注入（无磁盘文件）')).toBeTruthy()
  })

  it('omits the source row entirely on an MCP card, which has no origin concept', async () => {
    // MCP 行没有「出处」概念：「来源」整行不渲染，而不是渲染成「来源：（空）」——那是无信息的
    // 噪音行。用本层启用的 `mcp-local-db`，避免与「开关关着」混为一谈。
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: workspaceValue }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const card = await screen.findByTestId('mcp-local-db')
    await userEvent.click(within(card).getByRole('button', { name: /展开/ }))
    // 「状态」行照常渲染（MCP 行确实有全局/本作用域之分）……
    expect(within(card).getByText('状态')).toBeTruthy()
    // ……但「来源」这一行不存在。
    expect(within(card).queryByText('来源')).toBeNull()
  })

  it('lists the full tool names on an MCP card when it is expanded', async () => {
    // 展开后要看见**有哪些**工具，而不是只有 `4 tools` 一个数字；断言用完整
    // `mcp__<server>__<tool>` 形态（不剥前缀），用户要拿它对照日志与源码。
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: workspaceValue }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const card = await screen.findByTestId('mcp-local-db')
    // 收起时只有摘要数字，看不到任何工具名。
    expect(within(card).queryByText('mcp__local-db__query')).toBeNull()

    await userEvent.click(within(card).getByRole('button', { name: /展开/ }))
    expect(within(card).getByText('工具')).toBeTruthy()
    for (const toolName of [
      'mcp__local-db__query',
      'mcp__local-db__tables',
      'mcp__local-db__insert',
      'mcp__local-db__drop',
    ]) {
      expect(within(card).getByText(toolName)).toBeTruthy()
    }
  })

  it('omits the tool list entirely on a loader server that produced no tools', async () => {
    // `ghost` 的 `toolNames` 为空：展开后不得出现空的「工具」标题（同「MCP 行不渲染来源行」）。
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: workspaceValue }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const card = await screen.findByTestId('mcp-ghost')
    await userEvent.click(within(card).getByRole('button', { name: /展开/ }))
    // 「状态」行照常渲染……
    expect(within(card).getByText('状态')).toBeTruthy()
    // ……但「工具」这一行不存在（该行一个工具都没有）。
    expect(within(card).queryByText('工具')).toBeNull()
  })

  it('filters skills and MCP through the single top-level search box', async () => {
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: workspaceValue }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    await screen.findByTestId('ws-skill-academic-verify')
    // 两个分区都还在。
    expect(screen.getByTestId('mcp-local-db')).toBeTruthy()

    // 一个搜索框同时管两个分区：两个词各自命中一个分区，才排除半套实现。
    const box = screen.getByRole('searchbox')
    await userEvent.type(box, 'academic')
    expect(screen.getByTestId('ws-skill-academic-verify')).toBeTruthy()
    expect(screen.queryByTestId('ws-skill-md-word-count')).toBeNull()

    await userEvent.clear(box)
    await userEvent.type(box, 'local-db')
    expect(screen.getByTestId('mcp-local-db')).toBeTruthy()
    expect(screen.queryByTestId('mcp-gbrain')).toBeNull()
  })

  it('narrows both numbers of the section and group counts when searching', async () => {
    // 分子分母都取**过滤后**的行：分母用过滤前总数时，搜 `academic` 会显示 `1/2` 而屏幕上
    // 只有 1 张卡片。夹具里 MCP 段清单 3 项，全局关掉的 `gbrain` 不进分母，所以是 `2/3`。
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: workspaceValue }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    await screen.findByTestId('ws-skill-academic-verify')
    expect(screen.getByTestId('ws-skill-count').textContent).toBe('1/2 项')
    expect(screen.getByTestId('mcp-count').textContent).toBe('2/3 项')

    await userEvent.type(screen.getByRole('searchbox'), 'academic')
    // skill 段只剩 1 项且它启用 → `1/1`，分母跟着变小。
    expect(screen.getByTestId('ws-skill-count').textContent).toBe('1/1 项')
    // MCP 段一项都不命中 → `0/0`，不会留着旧的 `2/2` 骗人。
    expect(screen.getByTestId('mcp-count').textContent).toBe('0/0 项')
  })

  it('does not let a search metacharacter crash the panel', async () => {
    // 搜索词直接进 `RegExp`：未转义时输入 `(` 会抛 SyntaxError 并白屏。
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: workspaceValue }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    await screen.findByTestId('ws-skill-academic-verify')
    await userEvent.type(screen.getByRole('searchbox'), '(')
    // 面板仍在，且过滤为「无匹配」而不是崩掉。
    expect(screen.getByTestId('workspace-modal')).toBeTruthy()
  })

  it('collapses a section from its header and hides its cards', async () => {
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: workspaceValue }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    await screen.findByTestId('ws-skill-academic-verify')
    const header = screen.getByRole('button', { name: /Skill/ })
    expect(header.getAttribute('aria-expanded')).toBe('true')

    await userEvent.click(header)
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByTestId('ws-skill-academic-verify')).toBeNull()
    // 收起技能分区不影响 MCP 分区。
    expect(screen.getByTestId('mcp-local-db')).toBeTruthy()
  })

  it('renders a read-only row with no switch and no reason copy', async () => {
    // 只读行没有开关，也没有任何原因文案（用户要求完全不再展示原因）；
    // 「只读」语义只由「没有开关」承载。
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: workspaceValue }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const card = await screen.findByTestId('mcp-ghost')
    expect(within(card).queryByRole('switch')).toBeNull()
    expect(within(card).queryByText('未加载')).toBeNull()
    expect(within(card).queryByText('只读')).toBeNull()
  })

  it('locks an upstream-disabled skill: no switch, labelled, no override mark, counted as off', async () => {
    // 上游 SKILL.md 写了 `disable-model-invocation: true`：本插件开关只做减法，点了也打不开它，
    // 所以不渲染开关，改用 `row-locked` 标出原因（完整理由进 `title` 与展开区），
    // 否则用户只看到一张莫名点不动的灰卡。它计进分母不计进分子，且不挂「与全局不同」。
    const value = {
      ...workspaceValue,
      inventory: {
        ...workspaceValue.inventory,
        // md-word-count 上游已禁用（当前值也必然是 false）；academic-verify 正常。
        skills: [
          { ...workspaceValue.inventory.skills[0]!, modelInvocable: false, upstreamModelInvocable: false },
          workspaceValue.inventory.skills[1]!,
        ],
      },
    }
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const row = await screen.findByTestId('ws-skill-md-word-count')
    expect(within(row).queryByRole('switch')).toBeNull()
    expect(within(row).getByTestId('row-locked').textContent).toBe('skill 内已禁用')
    expect(within(row).getByTestId('row-locked').getAttribute('title')).toContain('disable-model-invocation')
    // 锁形图标是「我改不了」与「我关的」两类灰卡唯一的非阅读区分。
    expect(within(row).getByTestId('row-locked').querySelector('svg')).not.toBeNull()
    // 不再叠「已禁用」tag：它与用户亲手关掉的行长得一样，会稀释「谁关的」；
    // 状态由灰态、锁形标注与展开区明细表达。计 1/2（两行里只有 academic-verify 算启用）。
    expect(within(row).queryByText('已禁用')).toBeNull()
    expect(screen.getByTestId('ws-skill-count').textContent).toBe('1/2 项')
    // 上游禁用不是本工程的差异，不标红（`workspace` 里的残留 false 也不算本工程的关）。
    expect(within(row).queryByTestId('ws-overridden')).toBeNull()
    // 邻行不受影响。
    const normal = screen.getByTestId('ws-skill-academic-verify')
    expect(within(normal).getByRole('switch', { name: 'academic-verify' })).toBeTruthy()
    expect(within(normal).queryByTestId('row-locked')).toBeNull()
    // 完整理由必须能在展开区读到：只挂 `title` 要悬停，触屏设备上这行就变成「点不动也没解释」。
    // 展开后「已禁用」会出现在「状态」明细里，所以上一条收起态断言必须先跑。
    await userEvent.click(within(row).getByRole('button', { name: /展开/ }))
    expect(within(row).getByText('disable-model-invocation: true', { exact: false })).toBeTruthy()
  })

  it('renders the switch as a two-layer track and thumb', async () => {
    // 开关是「外层透明 button + 内层 track/thumb」两层：画在 button 上的边框会把 28x16 内容区
    // 吃成 26x14，深色主题下滑块几乎看不出位移。内层 span 必须 `aria-hidden`，
    // 可达名只由 aria-label 提供。
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: workspaceValue }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const card = await screen.findByTestId('ws-skill-academic-verify')
    const toggle = within(card).getByRole('switch', { name: 'academic-verify' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    // 可达名即技能名：装饰性子元素不得把名字污染成「academic-verify academic-verify」。
    expect(toggle.getAttribute('aria-label')).toBe('academic-verify')
    expect(toggle.querySelectorAll('[aria-hidden="true"]').length).toBe(1)
  })
})

describe('WorkspaceModal skill grouping', () => {
  /**
   * 三行分属两组，验证分组渲染与每组独立折叠。`workspace` 必须自己重述：下面换了
   * `inventory.skills` 的名字，沿用基础夹具的逐项表会让被关项不在清单里，组头计数
   * 退化成 `2/2`，「只显示总数」的写法也能通过。
   */
  const groupedValue = {
    ...workspaceValue,
    workspace: { skills: { 'gbrain-status': false }, mcps: {} },
    inventory: {
      ...workspaceValue.inventory,
      skills: [
        { name: 'gbrain-status', description: '', source: 'custom', modelInvocable: true, group: '/r/gbrain/skills', groupLabel: 'gbrain' },
        { name: 'gbrain-recall', description: '', source: 'custom', modelInvocable: true, group: '/r/gbrain/skills', groupLabel: 'gbrain' },
        { name: 'brainstorming', description: '', source: 'custom', modelInvocable: true, group: '/r/node_modules/superpowers-dsh/skills', groupLabel: 'superpowers-dsh' },
      ],
    },
  }

  it('renders one collapsible section per source group, with its enabled/total count', async () => {
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: groupedValue }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    // 组名取服务端算好的 `groupLabel`（插件名 / 文件夹名），不是绝对路径。
    const gbrain = await screen.findByTestId('group:/r/gbrain/skills')
    expect(within(gbrain).getByText('gbrain')).toBeTruthy()
    // 计数是 `启用/总量`：`gbrain-status` 被关 ⇒ `1/2`，只显示总数看不出有项被关。
    expect(within(gbrain).getByText('1/2')).toBeTruthy()
    expect(within(gbrain).getByTestId('ws-skill-gbrain-status')).toBeTruthy()

    const superpowers = screen.getByTestId('group:/r/node_modules/superpowers-dsh/skills')
    expect(within(superpowers).getByText('superpowers-dsh')).toBeTruthy()
    expect(within(superpowers).getByText('1/1')).toBeTruthy()
    expect(within(superpowers).getByTestId('ws-skill-brainstorming')).toBeTruthy()
  })

  it('collapses one group without collapsing the others', async () => {
    // 每组各持一份折叠状态：用一个布尔表示整段折叠，折掉 `gbrain` 会连另一组一起折掉。
    fetchMock.mockResolvedValueOnce(jsonOk({ ok: true, value: groupedValue }))
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    const gbrain = await screen.findByTestId('group:/r/gbrain/skills')
    const superpowers = screen.getByTestId('group:/r/node_modules/superpowers-dsh/skills')
    // 用组头按钮的精确可达名（组名 + 计数）：`/gbrain/` 会把卡片里「展开: …」的按钮也匹配进来。
    const toggle = within(gbrain).getByRole('button', { name: 'gbrain1/2' })

    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    await user.click(toggle)

    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    // 本组内容收起……
    expect(within(gbrain).queryByTestId('ws-skill-gbrain-status')).toBeNull()
    // ……另一组不受影响。
    const otherToggle = within(superpowers).getByRole('button', { name: 'superpowers-dsh1/1' })
    expect(otherToggle.getAttribute('aria-expanded')).toBe('true')
    expect(within(superpowers).getByTestId('ws-skill-brainstorming')).toBeTruthy()
  })

  it('shows a localized label for the group that has no path', async () => {
    // runtime 注入的 skill 没有路径，`groupLabel` 是空串：前端必须换文案，不能渲染空串
    // （光秃秃的箭头）或哨兵值（控制字符）。
    fetchMock.mockResolvedValueOnce(
      jsonOk({
        ok: true,
        value: {
          ...workspaceValue,
          inventory: {
            ...workspaceValue.inventory,
            skills: [
              { name: 'browser-skill', description: '', source: 'bundled', modelInvocable: true, group: '\u0000ungrouped', groupLabel: '' },
            ],
          },
        },
      }),
    )
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    expect(await screen.findByText('运行时注入')).toBeTruthy()
  })

  it('stays flat when the server sends no group fields', async () => {
    // 服务端不给 `group` 时必须保持扁平：补一个空组会把「没给」伪装成「给了空组」，还会让
    // MCP 段跟着分组。必须显式构造无 `group` 的载荷——`workspaceValue` 已带分组字段。
    fetchMock.mockResolvedValueOnce(
      jsonOk({
        ok: true,
        value: {
          ...workspaceValue,
          inventory: {
            ...workspaceValue.inventory,
            skills: [
              { name: 'academic-verify', description: '验证学术断言', source: 'custom', provider: 'filesystem', modelInvocable: true },
            ],
          },
        },
      }),
    )
    render(<WorkspaceModal sessionId="s1" onClose={() => {}} />)

    expect(await screen.findByTestId('ws-skill-academic-verify')).toBeTruthy()
    expect(document.querySelector('[data-testid^="group:"]')).toBeNull()
  })
})
