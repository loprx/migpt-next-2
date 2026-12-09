import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * 镜像 tag 规则：三种触发方式各出哪些标签。
 *
 * 背景（v0.2.0 的真实事故）：`docker-publish.yml` 原先用
 * `github.event_name == 'workflow_call'` 判断「是不是被 release.yml 调用」。
 * 但 **reusable workflow 里的 `github.event_name` 继承的是调用方的事件名**
 * ——release.yml 由 `workflow_dispatch` 触发，调用进来时 event_name 仍然是
 * `workflow_dispatch`，该条件恒为 false。
 *
 * 结果：`v0.2.0` 的 tag 与 Release 都建了，镜像却只出了 `edge` + `sha-xxxx`，
 * `0.2.0` / `0.2` / `latest` 一个都没生成，而且 job 显示成功。
 *
 * 现在改用 `inputs.version` 判断（它才是 workflow_call 一定会带上、其它两种
 * 触发方式一定为空的东西）。这个用例把三种触发下的预期标签钉死。
 */

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const src = readFileSync(join(root, '.github/workflows/docker-publish.yml'), 'utf8');

/** 取出 `tags: |` 到下一个同级键之间的块，去掉注释行。 */
function tagsBlock() {
  const lines = src.split('\n');
  const start = lines.findIndex((line) => /^\s+tags:\s*\|/.test(line));
  assert.notEqual(start, -1, 'docker-publish.yml 里找不到 `tags: |` 块');
  const indent = lines[start].match(/^\s*/)[0].length;
  const out = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && line.match(/^\s*/)[0].length <= indent) break;
    out.push(line);
  }
  return out
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
    .trim();
}

/** 按逗号切分，但不切开 `${{ ... }}` 内部（表达式里常含逗号）。 */
function splitFields(rest) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < rest.length; i += 1) {
    if (rest.startsWith('${{', i)) {
      depth += 1;
      cur += '${{';
      i += 2;
      continue;
    }
    if (rest.startsWith('}}', i) && depth > 0) {
      depth -= 1;
      cur += '}}';
      i += 1;
      continue;
    }
    if (rest[i] === ',' && depth === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += rest[i];
  }
  out.push(cur);
  return out;
}

/** GitHub 表达式 → JS。只覆盖这个 workflow 用到的几种写法。 */
function toJs(expr) {
  return expr
    .replace(/startsWith\(\s*github\.ref\s*,\s*'([^']*)'\s*\)/g, (_, p) => `ref.startsWith(${JSON.stringify(p)})`)
    .replace(/github\.event\.inputs\.tag/g, 'inputs.tag')
    .replace(/github\.event_name/g, 'event_name')
    .replace(/github\.ref/g, 'ref')
    .replace(/\$\{\{(.+?)\}\}/g, (_, inner) => `(${toJs(inner)})`);
}

function run(expr, ctx) {
  const inputs = new Proxy(ctx.inputs, { get: (t, k) => (k in t ? t[k] : '') });
  return new Function('event_name', 'ref', 'inputs', `return ${toJs(expr)};`)(ctx.event_name, ctx.ref, inputs);
}

/** metadata-action 的语义：算出这次会产出哪些 tag。 */
function tagsFor(ctx) {
  const semver = /^refs\/tags\/v(\d+)\.(\d+)\.(\d+)$/.exec(ctx.ref);
  const out = new Set();

  for (const line of tagsBlock().split('\n')) {
    const m = /^type=([a-z]+),(.*)$/.exec(line.trim());
    if (!m) continue;
    const [, kind, rest] = m;

    const fields = new Map();
    for (const part of splitFields(rest)) {
      const eq = part.indexOf('=');
      if (eq !== -1) fields.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
    const field = (name) => fields.get(name) ?? '';
    const enabled = () => {
      const raw = field('enable');
      return raw === '' ? true : Boolean(run(raw, ctx));
    };

    if (kind === 'sha') {
      if (enabled()) out.add('sha-<short>');
      continue;
    }
    if (kind === 'semver') {
      // 只有 ref 是 vX.Y.Z tag 时 metadata-action 才会启用 semver 标签
      if (!semver) continue;
      if (!enabled()) continue;
      out.add(
        field('pattern')
          .replace(/\{\{version\}\}/, `${semver[1]}.${semver[2]}.${semver[3]}`)
          .replace(/\{\{major\}\}/, semver[1])
          .replace(/\{\{minor\}\}/, semver[2]),
      );
      continue;
    }
    if (kind === 'raw') {
      if (!enabled()) continue;
      const raw = field('value');
      const value = raw.includes('${{') ? String(run(raw, ctx) ?? '') : raw;
      if (value) out.add(value);
    }
  }
  return [...out].sort();
}

const noInputs = { tag: '', version: '', version_major_minor: '' };

test('快测：workflow_dispatch 只出 edge（或自定义标签）+ sha', () => {
  assert.deepEqual(tagsFor({ event_name: 'workflow_dispatch', ref: 'refs/heads/main', inputs: noInputs }), [
    'edge',
    'sha-<short>',
  ]);
  assert.deepEqual(
    tagsFor({
      event_name: 'workflow_dispatch',
      ref: 'refs/heads/main',
      inputs: { ...noInputs, tag: 'dev-1' },
    }),
    ['dev-1', 'sha-<short>'],
  );
});

test('正式发布：被 release.yml 调用时出 版本号 / 主次版本 / latest / sha', () => {
  // 关键：调用方的 event_name 是 workflow_dispatch，不是 workflow_call
  assert.deepEqual(
    tagsFor({
      event_name: 'workflow_dispatch',
      ref: 'refs/heads/main',
      inputs: { tag: '', version: '0.2.0', version_major_minor: '0.2' },
    }),
    ['0.2', '0.2.0', 'latest', 'sha-<short>'],
  );
});

test('直接推 v-tag：semver 两个标签 + latest + sha，不出 edge', () => {
  assert.deepEqual(tagsFor({ event_name: 'push', ref: 'refs/tags/v0.2.0', inputs: noInputs }), [
    '0.2',
    '0.2.0',
    'latest',
    'sha-<short>',
  ]);
});

test("tag 启用条件不用 github.event_name == 'workflow_call' 判断调用方", () => {
  // 事故的直接原因：reusable workflow 中该条件继承调用方事件名，永远不成立。
  // （`== 'workflow_dispatch'` 是安全的：它确实只在快测时成立，且下面还叠了
  //   `inputs.version == ''` 的卫语句。）
  assert.ok(
    !/github\.event_name\s*==\s*'workflow_call'/.test(tagsBlock()),
    "tags 块不能用 `github.event_name == 'workflow_call'` 判断是否被 release.yml 调用",
  );
});
