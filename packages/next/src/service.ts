import {
  type MIoT,
  type MiNA,
  type MiServiceConfig as _MiServiceConfig,
  getMIoT,
  getMiNA,
} from '@mi-gpt/miot';
import { createLogger } from '@mi-gpt/utils/log';
import { jsonEncode } from '@mi-gpt/utils/parse';
import { assert } from './utils.js';

const log = createLogger('next');

export type MiServiceConfig = _MiServiceConfig;

class _MiService {
  MiNA?: MiNA;
  MiOT?: MIoT;

  async init(config: { debug: boolean; speaker: MiServiceConfig }) {
    const { debug = false, speaker } = config;

    assert(!!speaker.did, '❌ Speaker 缺少 did 参数');
    assert(
      !!speaker.passToken || (!!speaker.userId && !!speaker.password),
      '❌ Speaker 缺少 passToken 或 userId 和 password',
    );

    speaker.debug = debug;
    speaker.timeout = Math.max(1000, speaker.timeout ?? 5000);

    this.MiNA = await getMiNA(speaker);
    this.MiOT = await getMIoT(speaker);

    assert(!!this.MiNA && !!this.MiOT, '❌ 初始化 Mi Services 失败');

    if (debug) {
      const device: any = this.MiOT!.account?.device;
      log.debug('设备信息', {
        device: jsonEncode({
          name: device?.name,
          desc: device?.desc,
          model: device?.model,
          rom: device?.extra?.fw_version,
        }),
      });
    }
  }
  /**
   * 丢掉已登录的通道。
   *
   * 重启通道时必须先清：`MiNA` / `MiOT` 里带着上一份账号的 serviceToken 与设备信息，
   * 不清的话新账号可能沿用旧会话（尤其换 `did` 时，设备对象仍是上一台音箱）。
   * 清空后设备页会短暂报「通道未就绪」，属于重启的预期中间态。
   */
  reset() {
    this.MiNA = undefined;
    this.MiOT = undefined;
  }
}

export const MiService = new _MiService();
