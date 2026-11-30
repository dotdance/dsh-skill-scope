import { describe, expect, it } from 'vitest'
import { isOfficialResourceBase, isOfficialSkill, isOfficialSkillPath } from '../../src/inventory/official.ts'

/** 官方包在磁盘上的真实路径（含 pnpm 版本目录与哈希），取自实测输出而非手捏字面量。 */
const REAL_PNPM_PATH =
  '/home/user/Library/pnpm/global/v11/5bd1-18dcdf5fdc96fa80-0/node_modules/.pnpm/' +
  '@deepseek-ai+dsh-agent-preset@0.2.1-alpha.2_@deepseek-ai+cordis-plugin-loader@1.0.6-alp_6be3b213f89423fda16ba09f3790f3ac/' +
  'node_modules/@deepseek-ai/dsh-agent-preset/skills/agent-experience/SKILL.md'

describe('isOfficialSkillPath', () => {
  it('recognizes the real pnpm-store path of an official preset skill', () => {
    expect(isOfficialSkillPath(REAL_PNPM_PATH)).toBe(true)
  })

  it('recognizes the profile symlink copy (same rule, no pnpm segment)', () => {
    // 软链副本：`realpath` 会解析回 pnpm store，但规则本身也不该依赖那一段。
    expect(
      isOfficialSkillPath('/home/user/.dsh/profiles/probe1/node_modules/@deepseek-ai/dsh-agent-preset/skills/agent-experience/SKILL.md'),
    ).toBe(true)
  })

  it('recognizes the skill directory form, which carries no SKILL.md suffix', () => {
    expect(
      isOfficialSkillPath('/home/user/node_modules/@deepseek-ai/dsh-agent-preset/skills/editing-cordis-compositions'),
    ).toBe(true)
  })

  it('recognizes any package under the scope, not only the agent-preset one', () => {
    /* 口径：整个 `@deepseek-ai` 作用域都算官方，官方新增包无需改规则——这三条钉住这一点。 */
    for (const path of [
      '/g/node_modules/@deepseek-ai/dsh-web-app/skills/y/SKILL.md',
      '/g/node_modules/@deepseek-ai/dsh-skill-scope/skills/foo/SKILL.md',
      '/g/node_modules/@deepseek-ai/some-future-pkg/skills/z/SKILL.md',
    ]) {
      expect(isOfficialSkillPath(path)).toBe(true)
    }
  })

  it('recognizes the pnpm store form, where the scope uses `+` instead of `/`', () => {
    // `.pnpm/@deepseek-ai+dsh-agent-preset@<版本>_<hash>/` —— 子串匹配天然覆盖。
    expect(isOfficialSkillPath('/g/node_modules/.pnpm/@deepseek-ai+dsh-web-app@1.0_abc/node_modules/x/SKILL.md')).toBe(
      true,
    )
  })

  it('rejects the user’s own skill roots, which share the same provider and source', () => {
    /* 本规则存在的理由：这些 skill 的 (provider, source) 与自建 skill 完全相同（filesystem/custom），只有 path 能区分。 */
    for (const path of [
      '/home/user/proj/sand/skills/academic-verify/SKILL.md',
      '/home/user/node_modules/gbrain/skills/academic-verify/SKILL.md',
      '/home/user/.agents/skills/agent-reach/SKILL.md',
    ]) {
      expect(isOfficialSkillPath(path)).toBe(false)
    }
  })

  it('returns false when path is absent, since absence is not evidence of being official', () => {
    // runtime 注入的 skill 没有 path；不能因为「判不出」就把它藏起来。
    expect(isOfficialSkillPath(undefined)).toBe(false)
  })

  describe('已知代价：子串匹配不区分目录层级', () => {
    /*
     * 这组不是断言「正确行为」，而是把已接受的取舍固化成文档：放宽口径会误伤路径含 `@deepseek-ai` 的自建 skill。
     * 日后收窄（如限定 `node_modules` 内）时这组会失败剥出——这正是它存在的目的。
     */
    it('hides a user’s own skill placed under a @deepseek-ai directory', () => {
      expect(isOfficialSkillPath('/home/user/proj/sand/@deepseek-ai/my-own/SKILL.md')).toBe(true)
    })

    it('hides a user’s own skill whose project name merely contains the scope string', () => {
      expect(isOfficialSkillPath('/home/user/proj/@deepseek-ai-tools/skills/x/SKILL.md')).toBe(true)
    })
  })
})

describe('isOfficialSkill', () => {
  it('recognizes the real path-less `dsh-office` row', () => {
    /* 真实行只有 provider 与 `bundled` source、无 path：路径规则判不了，provider 白名单是唯一信号；判定不看 source。 */
    expect(isOfficialSkill({ provider: 'dsh-office' })).toBe(true)
  })

  it('keeps host runtime skills visible, because the user must be able to switch them off', () => {
    // `browser-skill` / `memory-recall` 是宿主自注册的 runtime skill，**不是**本次要隐藏的对象。
    expect(isOfficialSkill({ provider: 'runtime' })).toBe(false)
    expect(isOfficialSkill({ provider: 'runtime', path: '/g/whatever/SKILL.md' })).toBe(false)
  })

  it('keeps a third-party plugin provider visible, even without a path', () => {
    // `superpowers-dsh` 也注册自己的 provider；它的来源标签正是「插件名」，必须仍可开关。
    expect(isOfficialSkill({ provider: 'superpowers-dsh' })).toBe(false)
  })

  it('treats an undetermined provider as non-official', () => {
    // `toRow` 把缺失 provider 收敛成 `'unknown'`；判不出时不能藏。
    expect(isOfficialSkill({})).toBe(false)
    expect(isOfficialSkill({ provider: 'unknown' })).toBe(false)
  })

  it('still hides a filesystem skill whose path lies in the official scope', () => {
    // 两条信号是或关系：provider 不是白名单成员，但路径规则命中 ⇒ 官方。
    expect(
      isOfficialSkill({ provider: 'filesystem', path: '/g/node_modules/@deepseek-ai/dsh-agent-preset/skills/x/SKILL.md' }),
    ).toBe(true)
  })

  it('leaves a user’s filesystem skill visible', () => {
    expect(isOfficialSkill({ provider: 'filesystem', path: '/home/user/proj/sand/skills/mine/SKILL.md' })).toBe(false)
  })

  it('recognizes the official providers that ship no disk evidence at all', () => {
    // `official-plugins` / `personalized-pages` 的 candidate 是 `locator: null`，只能按名字认。
    expect(isOfficialSkill({ provider: 'dsh-official-plugins' })).toBe(true)
    expect(isOfficialSkill({ provider: 'dsh-personalized-pages' })).toBe(true)
  })

  it('recognizes `dsh-badge` through its resource root, without a whitelist entry', () => {
    expect(
      isOfficialSkill({
        provider: 'dsh-badge',
        resourceBase: { path: '/g/node_modules/@deepseek-ai/dsh-skill-badge/assets' },
      }),
    ).toBe(true)
  })
})

describe('isOfficialResourceBase', () => {
  it('matches a resource root inside an official package', () => {
    const base = '/g/node_modules/.pnpm/@deepseek-ai+dsh-skill-badge@0.2.2/node_modules/@deepseek-ai/dsh-skill-badge'
    expect(isOfficialResourceBase({ path: `${base}/assets` })).toBe(true)
    expect(isOfficialResourceBase(undefined)).toBe(false)
  })

  it('does not match a resource root outside the scope', () => {
    // 桌面版 office 就是这样 ⇒ 它只能靠 provider 白名单认，不能删。
    expect(
      isOfficialResourceBase({
        path: '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/office-skills/office-docx',
      }),
    ).toBe(false)
  })
})
