/**
 * 插件自有四条路由的路径段（不含前导斜杠）。宿主注册与客户端请求共用这张表，
 * 必须逐字符一致，否则静默落 404。
 *
 * 宿主 `register` 的键是完整 pathname（`fetchRoutes.get(url.pathname)`），客户端 `post()`
 * 内部同样补 `/`；因此这里存不带斜杠的形式。
 */
export const API_PATH = {
  global: 'api/skill-scope/global',
  globalSave: 'api/skill-scope/global/save',
  workspace: 'api/skill-scope/workspace',
  workspaceSave: 'api/skill-scope/workspace/save',
} as const
