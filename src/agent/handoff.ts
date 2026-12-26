import { scopeOf } from './lookup.ts'
import type { AgentRecord } from './state.ts'

const HANDOFF_KEY = Symbol.for('dsh-skill-scope.handoff.records')
type Pending = Map<unknown, AgentRecord>

interface AgentHandoffs {
  leave(records: readonly AgentRecord[]): void
  take(scope: unknown): AgentRecord | undefined
  takeUnclaimed(unreadable?: ReadonlySet<unknown>): AgentRecord[]
}

/** 同一 Cordis 根上下文的插件实例共享交接表。不同宿主独立清理，互不释放。 */
export function handoffsFor(root: object): AgentHandoffs {
  const shared = globalThis as typeof globalThis & { [HANDOFF_KEY]?: WeakMap<object, Pending> }
  const hosts = shared[HANDOFF_KEY] ??= new WeakMap<object, Pending>()
  const pending = hosts.get(root) ?? new Map<unknown, AgentRecord>()
  hosts.set(root, pending)
  return {
    leave(records: readonly AgentRecord[]): void {
      for (const record of records) pending.set(scopeOf(record.state.agent), record)
    },
    /** 宿主按对象身份存层，同 id 的新 Agent 没有旧层。 */
    take(scope: unknown): AgentRecord | undefined {
      const record = pending.get(scope)
      pending.delete(scope)
      return record
    },
    /** 成功枚举并接管存量 Agent 后，回收交接期间结束的会话。 */
    takeUnclaimed(unreadable?: ReadonlySet<unknown>): AgentRecord[] {
      const records: AgentRecord[] = []
      for (const [scope, record] of pending) {
        if (unreadable?.has(scope)) continue
        records.push(record)
        pending.delete(scope)
      }
      return records
    },
  }
}
