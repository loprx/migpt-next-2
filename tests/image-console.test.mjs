import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * 发布镜像必须带上控制台。
 *
 * 这条链路漏一次就会静默地发一个「控制台尚未构建」的版本，而且 pr-check 不看镜像，
 * 要等 release 建完 tag、才开始构建时才炸——tag 又不能复用（§11），代价是烧掉一个版本号。
 * 所以把 Dockerfile 的两处要求钉成断言，改坏就红。
 *
 * 两处缺一不可：
 * 1. install 阶段要拷 `packages/console/package.json`。没有它控制台不在 pnpm workspace 里，
 *    `COPY . .` 之后 turbo 照样构建它，但没有 node_modules，`tsup` 找不到 → 构建失败。
 * 2. runtime 阶段要把构建产物拷到 `/app/console-dist`。`pnpm deploy` 只带 server 的
 *    生产依赖，静态文件不在其中；这个路径要与 `console.ts` 的 `kContainerDist` 一致。
 *
 * 只读文本、不跑 docker：CI 里没有构建镜像的 job，这个用例是唯一会在 PR 阶段拦住它的东西。
 */

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dockerfile = readFileSync(join(root, 'docker/Dockerfile'), 'utf8');
const lines = dockerfile.split('\n').map((line) => line.trim());

/** 没有注释的指令行：注释里提到 console 不算数。 */
const instructions = lines.filter((line) => line !== '' && !line.startsWith('#'));

const runtimeStage = (() => {
  const at = instructions.findIndex((line) => /^FROM\s/.test(line) && line.includes('AS runtime'));
  assert.notEqual(at, -1, 'docker/Dockerfile 里找不到 `FROM ... AS runtime` 阶段');
  return instructions.slice(at);
})();

test('install 阶段拷贝了控制台的 package.json', () => {
  const copies = instructions.filter(
    (line) => line.startsWith('COPY ') && line.endsWith('packages/console/package.json packages/console/'),
  );
  assert.equal(
    copies.length,
    1,
    'install 阶段必须有一行 `COPY packages/console/package.json packages/console/`；' +
      '缺了它 pnpm workspace 里没有控制台，构建会在 tsup: command not found 处失败',
  );

  const installAt = instructions.findIndex((line) => line.includes('pnpm install'));
  assert.notEqual(installAt, -1, '找不到 pnpm install');
  assert.ok(
    instructions.indexOf(copies[0]) < installAt,
    'packages/console/package.json 必须在 pnpm install 之前拷贝，否则 install 看到的是不完整的 workspace',
  );
});

test('runtime 阶段把控制台产物拷到 /app/console-dist', () => {
  const copy = runtimeStage.filter(
    (line) => line.startsWith('COPY ') && line.includes('/app/packages/console/dist /app/console-dist'),
  );
  assert.equal(
    copy.length,
    1,
    'runtime 阶段必须有一行 `COPY --from=build /app/packages/console/dist /app/console-dist`；' +
      '缺了它镜像能构建成功，但 /console 只会返回「控制台尚未构建」说明页',
  );
});

test('/app/console-dist 与服务端定位路径一致', () => {
  const consoleTs = readFileSync(join(root, 'packages/server/src/console.ts'), 'utf8');
  const match = consoleTs.match(/kContainerDist\s*=\s*'([^']+)'/);
  assert.ok(match, 'console.ts 里找不到 kContainerDist');
  assert.equal(
    match[1],
    '/app/console-dist',
    'kContainerDist 改了就要同步改 docker/Dockerfile 的 COPY 目标，否则页面找不到产物',
  );
});

test('控制台产物不在 pnpm deploy 的输出里，必须单独拷贝', () => {
  // 这是「为什么需要第二处修复」的理由，钉成断言免得以后有人把它删了。
  const deploy = instructions.find((line) => line.includes('deploy --prod'));
  assert.ok(deploy, '找不到 `pnpm --filter @mi-gpt/server deploy` 这一步');
  assert.ok(
    runtimeStage.some((line) => line.includes('COPY --from=build /out /app')),
    'runtime 阶段应当仍然拷贝 /out；控制台产物在这份目录之外',
  );
});
