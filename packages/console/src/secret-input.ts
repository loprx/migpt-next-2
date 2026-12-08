/**
 * 密钥输入框：遮住取值，右侧一枚「显示 / 隐藏」按钮。
 *
 * # 为什么需要它
 *
 * 密钥类输入框原本就是 `type="password"`，但填进去之后看不出有没有打错一位——
 * 而这一页最怕的恰恰是「Key 存进去了，但存的是错的」，症状要到下一次请求 401 才
 * 露出来。给一枚眼睛按钮，用户能在保存前自己核对一遍。
 *
 * # 为什么不做成「点击后永远明文」
 *
 * 明暗状态只作用于**当前这次编辑**，不落任何存储：切走页面、重新渲染都回到遮盖态。
 * 密钥不该因为「上一次点过眼睛」而在别人的屏幕上亮着。
 *
 * # 与设置页草稿的关系
 *
 * 组件只负责「长什么样」与「遮不遮」；取值读取仍由调用方从 `input.value` 拿。
 * 于是保存失败后重建控件时，调用方把草稿值传进来即可，不需要组件知道草稿机制。
 */

import { h } from './dom.js';
import { secretToggleIcon } from './icons.js';

export interface SecretInputOptions {
  placeholder: string;
  disabled?: boolean;
  /** 预填值（只有回显项会有；普通密钥永远留空） */
  value?: string;
  /** 输入框的 class；默认 `input`（设置页与工具页共用同一套样式） */
  inputClass?: string;
}

export interface SecretInputParts {
  input: HTMLInputElement;
  /** 「显示 / 隐藏」按钮；由调用方放在输入框右侧 */
  toggle: HTMLButtonElement;
  /** 输入框 + 按钮的容器（相对定位，按钮叠在输入框右端） */
  el: HTMLElement;
}

/** 造一个可切换明文的密钥输入；明暗态是组件内部的，不对外暴露 */
export function secretInput(options: SecretInputOptions): SecretInputParts {
  const input = h('input', {
    class: options.inputClass ?? 'input',
    type: 'password',
    autocomplete: 'new-password',
    placeholder: options.placeholder,
    disabled: options.disabled === true,
  }) as HTMLInputElement;
  if (options.value !== undefined) input.value = options.value;

  let revealed = false;
  const toggle = h(
    'button',
    {
      class: 'secret-toggle',
      type: 'button',
      title: '显示取值',
      'aria-label': '显示取值',
      'aria-pressed': 'false',
      disabled: options.disabled === true,
      onclick: () => {
        revealed = !revealed;
        // 用 `setAttribute` 而不是 `input.type =`：后者在测试桩里只是普通属性，
        // 看不出「按钮到底改没改类型」，断言会变成空转
        input.setAttribute('type', revealed ? 'text' : 'password');
        const label = revealed ? '隐藏取值' : '显示取值';
        toggle.setAttribute('aria-label', label);
        toggle.setAttribute('title', label);
        toggle.setAttribute('aria-pressed', revealed ? 'true' : 'false');
        toggle.replaceChildren(secretToggleIcon(revealed));
      },
    },
    secretToggleIcon(false),
  ) as HTMLButtonElement;

  return { input, toggle, el: h('div', { class: 'input-with-action' }, input, toggle) };
}
