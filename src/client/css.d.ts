/**
 * CSS Module 的类型声明。类名映射由 lightningcss 在构建期生成
 * （`pattern: '[hash]_[local]'`，见 `tsdown.config.ts`），运行期就是
 * `{ localName: 'hashedLocalName' }`，所以这里的类型是运行期的真实形状。
 *
 * 代价是类名写错不会在编译期报错：类名集合要到构建期才确定，硬编码进 `d.ts` 会与 CSS 脱钩。
 */
declare module '*.module.css' {
  const classes: Readonly<Record<string, string>>
  export default classes
}
