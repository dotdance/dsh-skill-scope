/**
 * 工作区层策略：逐项绝对状态（`名字 → 布尔`），因此能打开全局关着的项，全局退化为默认值。
 * 文件名沿用 `.dsh-scope.json`，新格式写在顶层 `workspace` 键下，旧格式只读不写。
 */
import { MAX_NAMES, type LayerPolicy } from './schema.ts'

/** 工作区层的两个域，与全局层同名，便于求值层按域统一处理。 */
export type Domain = 'skills' | 'mcps'

/** 一个域的状态表：键不存在 = 跟随全局，`true` / `false` = 明令开 / 关。 */
export type StateMap = Record<string, boolean>

export interface WorkspacePolicy {
  skills: StateMap
  mcps: StateMap
}

/** 空策略：什么都不覆盖，等价于「完全跟随全局」。 */
export const EMPTY_WORKSPACE_POLICY: WorkspacePolicy = { skills: {}, mcps: {} }

/** 本插件的顶层键：顶层其他工具的未知键序列化时原样保留，所以它只是命名空间。 */
const WORKSPACE_KEY = 'workspace'
/** 旧格式的行键。读到它即视为「未迁移的黑名单」。 */
const LEGACY_KEY = 'default'

const sortKeys = (map: StateMap): StateMap => {
  return Object.fromEntries(Object.keys(map).sort().map((name) => [name, map[name] as boolean]))
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 解析一个域的状态表。**不校验名字形状**：记的是「用户的决定」而非清单投影，未装或已卸载
 * 的名字也要保留，按正则过滤会让整次保存被后续严格校验拒绝。`MAX_NAMES` 只防无界清单。
 */
function parseDomain(raw: unknown, label: string): { map: StateMap; warnings: string[] } {
  // 名字来自 JSON/旧名单，__proto__ 也必须作为普通自有键保存。
  const map: StateMap = Object.create(null) as StateMap
  const warnings: string[] = []
  if (raw === undefined) return { map, warnings }
  if (!isPlainObject(raw)) {
    warnings.push(`${label} 不是对象，已忽略`)
    return { map, warnings }
  }
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== 'boolean') {
      // 字段级回退：只有这一项退回「跟随全局」，其余项照常生效。
      warnings.push(`${label}.${name} 的值不是布尔，已忽略`)
      continue
    }
    map[name] = value
  }
  const names = Object.keys(map)
  if (names.length > MAX_NAMES) {
    const kept = names.sort().slice(0, MAX_NAMES)
    const keptSet = new Set(kept)
    for (const name of names) if (!keptSet.has(name)) delete map[name]
    warnings.push(`${label} 超过 ${MAX_NAMES} 项，已只保留前 ${MAX_NAMES} 项`)
  }
  return { map, warnings }
}

/** 旧格式：`default.skills` 是黑名单数组，每一项的含义都是「关」。 */
function parseLegacyDomain(raw: unknown, label: string): { map: StateMap; warnings: string[] } {
  const map: StateMap = Object.create(null) as StateMap
  const warnings: string[] = []
  if (raw === undefined) return { map, warnings }
  if (!Array.isArray(raw)) {
    warnings.push(`${label} 不是数组，已忽略`)
    return { map, warnings }
  }
  for (const name of raw) {
    if (typeof name !== 'string') {
      warnings.push(`${label} 里有非字符串元素，已忽略`)
      continue
    }
    map[name] = false
  }
  return { map, warnings }
}

/**
 * 解析工作区策略文件。永不抛错：整体坏掉时返回空策略。
 * `workspace` 行存在时一律以它为准（并存会记一条 warning），`default` 行只作旧格式兜底。
 */
export function parseWorkspacePolicy(text: string | undefined): {
  policy: WorkspacePolicy
  warning?: string
} {
  if (text === undefined || text.trim() === '') return { policy: EMPTY_WORKSPACE_POLICY }

  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return { policy: EMPTY_WORKSPACE_POLICY, warning: `工作区策略文件不是合法 JSON，已按空策略处理：${String(error)}` }
  }
  if (!isPlainObject(raw)) {
    return { policy: EMPTY_WORKSPACE_POLICY, warning: '工作区策略文件的顶层不是对象，已按空策略处理' }
  }

  const next = raw[WORKSPACE_KEY]
  const legacy = raw[LEGACY_KEY]
  const warnings: string[] = []

  if (next !== undefined) {
    if (legacy !== undefined) {
      warnings.push(`文件同时存在「${WORKSPACE_KEY}」与「${LEGACY_KEY}」，已以「${WORKSPACE_KEY}」为准`)
    }
    if (!isPlainObject(next)) {
      return { policy: EMPTY_WORKSPACE_POLICY, warning: `「${WORKSPACE_KEY}」不是对象，已按空策略处理` }
    }
    const skills = parseDomain(next['skills'], `${WORKSPACE_KEY}.skills`)
    const mcps = parseDomain(next['mcps'], `${WORKSPACE_KEY}.mcps`)
    warnings.push(...skills.warnings, ...mcps.warnings)
    const policy: WorkspacePolicy = { skills: sortKeys(skills.map), mcps: sortKeys(mcps.map) }
    return warnings.length === 0 ? { policy } : { policy, warning: warnings.join('；') }
  }

  if (legacy !== undefined) {
    if (!isPlainObject(legacy)) {
      return { policy: EMPTY_WORKSPACE_POLICY, warning: `「${LEGACY_KEY}」不是对象，已按空策略处理` }
    }
    // 按黑名单语义整体转换；不按全局过滤——读取是纯函数，同向条目留到写盘时剔除。
    const skills = parseLegacyDomain(legacy['skills'], `${LEGACY_KEY}.skills`)
    const mcps = parseLegacyDomain(legacy['mcps'], `${LEGACY_KEY}.mcps`)
    warnings.push(...skills.warnings, ...mcps.warnings)
    // `legacy.mode` 刻意不读：两种历史取值下数组都表示「关」，不携带信息。
    const policy: WorkspacePolicy = { skills: sortKeys(skills.map), mcps: sortKeys(mcps.map) }
    return warnings.length === 0 ? { policy } : { policy, warning: warnings.join('；') }
  }

  return { policy: EMPTY_WORKSPACE_POLICY }
}

/** 剔除与全局同向的条目：它们会随全局变化突然变成「用户没做过的决定」（面板出现红标）。 */
export function filterAgainstGlobal(policy: WorkspacePolicy, global: LayerPolicy): WorkspacePolicy {
  const denied = {
    skills: new Set(global.skills),
    mcps: new Set(global.mcps),
  } satisfies Record<Domain, Set<string>>
  const pick = (map: StateMap, domain: Domain): StateMap => {
    const out: StateMap = Object.create(null) as StateMap
    for (const [name, value] of Object.entries(map)) {
      const globalOpen = !denied[domain].has(name)
      if (value !== globalOpen) out[name] = value
    }
    return out
  }
  return {
    skills: sortKeys(pick(policy.skills, 'skills')),
    mcps: sortKeys(pick(policy.mcps, 'mcps')),
  }
}

/**
 * 序列化工作区策略：以 `previousText` 为底保住其他工具的未知顶层键；删掉旧格式 `default`
 * 行，否则每次读取都报「两者并存」；键排序 + 固定缩进 + 结尾换行保证 `sha256` 恒定
 * （`store.ts` 的 revision 靠它）。
 */
export function serializeWorkspacePolicy(
  policy: WorkspacePolicy,
  previousText: string | undefined,
  global: LayerPolicy,
): string {
  let base: Record<string, unknown> = {}
  if (previousText !== undefined && previousText.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(previousText)
      if (isPlainObject(parsed)) base = { ...parsed }
    } catch {
      // 旧文坏了：当作全新文件。不能因为无法解析就不让用户保存。
    }
  }
  delete base[LEGACY_KEY]

  const filtered = filterAgainstGlobal(policy, global)
  const row: Record<string, StateMap> = {}
  // 空域直接省略，避免每个工程都写两行空对象。
  if (Object.keys(filtered.skills).length > 0) row['skills'] = filtered.skills
  if (Object.keys(filtered.mcps).length > 0) row['mcps'] = filtered.mcps

  const out = { ...base, [WORKSPACE_KEY]: row }
  return `${JSON.stringify(out, null, 2)}\n`
}

/**
 * 严格校验**入站**工作区策略：只保证「值是布尔」与「项数有界」。不收旧的
 * `{mode, skills[]}` 形状（数组表达不了「明令开」，旧格式只由读侧兼容），
 * 名字形状不校验（理由同 `parseDomain`）。
 */
export function validateWorkspaceInput(
  raw: unknown,
): { ok: true; policy: WorkspacePolicy } | { ok: false; message: string } {
  if (!isPlainObject(raw)) return { ok: false, message: '缺少 workspace 字段，或它不是对象' }
  const extra = Object.keys(raw).filter((key) => key !== 'skills' && key !== 'mcps')
  if (extra.length > 0) return { ok: false, message: `workspace 里有未知字段：${extra.join(', ')}` }

  const readDomain = (key: Domain): { ok: true; map: StateMap } | { ok: false; message: string } => {
    const value = raw[key]
    if (value === undefined) return { ok: true, map: {} }
    if (!isPlainObject(value)) return { ok: false, message: `workspace.${key} 必须是对象` }
    const names = Object.keys(value)
    if (names.length > MAX_NAMES) {
      return { ok: false, message: `workspace.${key} 超过 ${MAX_NAMES} 项（当前 ${names.length} 项）` }
    }
    for (const name of names) {
      if (typeof value[name] !== 'boolean') {
        return { ok: false, message: `workspace.${key}.${name} 必须是 true 或 false` }
      }
    }
    return { ok: true, map: sortKeys(value as StateMap) }
  }

  const skills = readDomain('skills')
  if (!skills.ok) return skills
  const mcps = readDomain('mcps')
  if (!mcps.ok) return mcps
  return { ok: true, policy: { skills: skills.map, mcps: mcps.map } }
}
