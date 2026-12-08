import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatBot } from '../packages/chat/dist/index.js';
import { MiGPT, MiService } from '../packages/next/dist/index.js';

/**
 * 登录失败必须是「一次可捕获的失败」，不能带走整个进程。
 *
 * 这一条是联调时发现的真实故障：账号填错一次，`MiService.init` 里既有代码
 * `process.exit(-1)`，于是**服务连同控制台一起退出**——用户连改回凭据的入口都没有。
 * 通道生命周期（`packages/server/src/channel.ts`）承诺的「启动失败后服务继续在线、
 * 原因保留到下一次尝试」因此形同虚设。
 *
 * 这里直接打真的 `MiGPT.start`，只把「登录」这一步换掉：`MiService.init` 是登录
 * 的唯一入口，其余分支（状态置位、异常传播、不进入轮询）都是线上那份代码。
 */

test('登录失败：start 抛错而不是退出进程，状态退回 stopped', async () => {
  const originalInit = MiService.init;
  const originalExit = process.exit;
  const exits = [];
  // 一旦有人调用 process.exit，测试进程也会跟着走，所以先拦住并记录
  process.exit = ((code) => {
    exits.push(code);
  });

  try {
    MiService.init = async () => {
      throw new Error('❌ 初始化 Mi Services 失败');
    };

    await assert.rejects(
      () => MiGPT.start({ speaker: { did: '客厅音箱', userId: 'u', password: 'p' } }),
      /初始化 Mi Services 失败/,
    );

    assert.deepEqual(exits, [], '登录失败不得退出进程');
    assert.equal(MiGPT.status, 'stopped', '失败时不能留着 running 这个假信号');
  } finally {
    MiService.init = originalInit;
    process.exit = originalExit;
    MiGPT.status = 'stopped';
    ChatBot.dispose();
  }
});

test('登录成功：onReady 在进入轮询之前调用一次', async () => {
  const originalInit = MiService.init;
  let ready = 0;
  try {
    MiService.init = async () => {};
    // 轮询循环靠 stop() 退出：调用 onReady 后立刻停掉
    const started = MiGPT.start(
      { speaker: { did: '客厅音箱', userId: 'u', password: 'p' } },
      {
        onReady: () => {
          ready += 1;
          void MiGPT.stop();
        },
      },
    );
    await started;
    assert.equal(ready, 1);
  } finally {
    MiService.init = originalInit;
    ChatBot.dispose();
  }
});
