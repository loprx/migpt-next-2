/**
 * `import source from './x.yaml'` 拿到的是文件原文（字符串）。
 *
 * 由 tsup 的 `loader: { '.yaml': 'text' }` 在构建时内联，运行时不再读磁盘。
 * 这个声明只服务于类型检查。
 */
declare module '*.yaml' {
  const content: string;
  export default content;
}
