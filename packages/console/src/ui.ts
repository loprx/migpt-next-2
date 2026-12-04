/**
 * 复用的展示组件。
 *
 * 集中在一处而不是每页各写一遍：状态点的配色、空态的结构、提示条的语义色
 * 一旦分叉，同一个「未就绪」在两个页面就会长成两种样子——而这份控制台的价值
 * 恰恰是让人一眼认出问题在哪。
 */

import { type Child, h } from './dom.js';

/** 状态点。语义不靠颜色单独表达：始终带文字（spec 要求）。 */
export function stateDot(tone: 'ok' | 'warn' | 'bad' | 'idle', text: string): HTMLElement {
  return h('span', { class: `dot dot--${tone}` }, text);
}

/** 标记片 */
export function badge(tone: 'ok' | 'warn' | 'bad' | 'neutral', text: string): HTMLElement {
  const cls = tone === 'neutral' ? 'badge' : `badge badge--${tone}`;
  return h('span', { class: cls }, text);
}

export interface CardOptions {
  title?: string;
  desc?: string;
  /** 标题行右侧的动作区 */
  actions?: Child;
  /** 去掉内边距，让表格或记录列表贴边 */
  flush?: boolean;
}

export function card(options: CardOptions, ...body: Child[]): HTMLElement {
  const head =
    options.title || options.actions
      ? h(
          'div',
          { class: 'card__head' },
          h(
            'div',
            null,
            options.title ? h('h2', { class: 'card__title' }, options.title) : null,
            options.desc ? h('p', { class: 'card__desc' }, options.desc) : null,
          ),
          options.actions ? h('div', { class: 'row' }, options.actions) : null,
        )
      : null;

  return h(
    'section',
    { class: 'card' },
    head,
    h('div', { class: options.flush ? 'card__body card__body--flush' : 'card__body' }, ...body),
  );
}

/** 键值对列表：概览页的主要信息形态 */
export function kv(rows: Array<[string, Child]>): HTMLElement {
  const children: Child[] = [];
  for (const [key, value] of rows) {
    children.push(h('div', { class: 'kv__k' }, key));
    children.push(h('div', { class: 'kv__v' }, value));
  }
  return h('div', { class: 'kv' }, ...children);
}

/**
 * 空态。
 *
 * 规则文档要求空态写清「现在什么情况 + 下一步做什么」，所以 title 与 hint
 * 都是必填：只写「暂无数据」的信息量为零，用户仍然不知道该干什么。
 */
export function empty(title: string, hint: Child): HTMLElement {
  return h(
    'div',
    { class: 'empty' },
    h('div', { class: 'empty__title' }, title),
    h('div', { class: 'empty__hint' }, hint),
  );
}

export type NoticeTone = 'info' | 'ok' | 'warn' | 'bad';

export function notice(tone: NoticeTone, ...content: Child[]): HTMLElement {
  const cls = tone === 'info' ? 'notice' : `notice notice--${tone}`;
  return h('div', { class: cls }, ...content);
}

/** 加载中占位：与空态区分开，避免把「还没回来」误读成「没有数据」 */
export function loading(text = '正在读取…'): HTMLElement {
  return h('div', { class: 'empty' }, h('div', { class: 'empty__hint' }, text));
}

/** 行内代码 */
export function code(text: string): HTMLElement {
  return h('code', { class: 'code' }, text);
}

/** 分区标题（页面内的次级标题，不是卡片） */
export function sectionTitle(text: string): HTMLElement {
  return h('h2', { class: 'card__title', style: 'margin:4px 0 0' }, text);
}
