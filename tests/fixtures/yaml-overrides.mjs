import { createRequire } from 'node:module';

/**
 * `yaml` 不是根包的依赖（生产代码在 `packages/server` 里用它），但测试仍要能解析
 * 夹具里的 YAML。按 server 包的 package.json 去解析，拿到的是同一份 2.x。
 */
const requireFromServer = createRequire(
  new URL('../../packages/server/package.json', import.meta.url),
);
const { parse: parseYaml } = requireFromServer('yaml');

/**
 * 测试用的「配置覆盖层」构造器。
 *
 * 运行期配置不再来自 YAML 文件，而是设置库里的 `config` 表（点分路径 → 值）。
 * 但用例里用 YAML 写一段配置仍然最顺手（可读、能写注释示例），所以这里把两者接上：
 * 解析 YAML。拍平成点分路径。于是每个用例的数据形状与真实库一致。
 *
 * 只平铺**普通对象**：数组保持原值（词表就是数组），标量原样。
 */
export function overridesFromYaml(yaml) {
  if (!yaml || !yaml.trim()) return new Map();
  const parsed = parseYaml(yaml);
  if (parsed === null || parsed === undefined) return new Map();
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('测试夹具的 YAML 根节点必须是映射');
  }

  const out = new Map();
  const walk = (prefix, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [key, child] of Object.entries(value)) {
        walk(prefix ? `${prefix}.${key}` : key, child);
      }
      return;
    }
    out.set(prefix, value);
  };
  walk('', parsed);
  return out;
}
