import { join } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

/** 工程目录下的策略文件名，沿用 `.dsh-scope.json`：老工程已有同名文件，改名会让新旧两份共存。 */
const WORKSPACE_POLICY_FILE = '.dsh-scope.json'

/** `$DSH_HOME/skill-scope/global.json`。 */
export function globalPolicyPath(): string {
  return dshHomePath('skill-scope', 'global.json')
}

/** 某个工程目录下的策略文件。 */
export function workspacePolicyPath(cwd: string): string {
  return join(cwd, WORKSPACE_POLICY_FILE)
}
