import assert from 'node:assert/strict';
import test from 'node:test';

import * as PlaceModule from '../packages/openai/dist/tools/place-search.js';

const { createPlaceSearchTool, detectPlaceQuery, formatPlaceContext, parseAmapPois } = PlaceModule;

/**
 * 地点结果的营业信息。
 *
 * 高德的地点接口一直请求着 `show_fields=business`，数据早就在响应里，只是解析时整块
 * 丢掉，于是「那家药店几点关门」答不了。这里盯四件事：
 *
 * 1. 有 `business` 时映射成 `openToday`/`openWeek`/`area`；
 * 2. 没有 `business`、或字段全空时，结果对象里根本不出现 `business`
 *    ——不写 `undefined`，否则下游每个字段都要判空；
 * 3. 有营业信息才在上下文里出现「营业时间」，没有就一个字都不提；
 * 4. 营业时间类问法走地点查询，天气类问法仍然不走。
 */

/** 实测响应：合肥某个药店的 business 段 */
const kBusinessPoi = {
  name: '国胜大药房',
  address: '望江路1号',
  location: '117.20,31.80',
  distance: '120',
  business: {
    opentime_today: '08:00-20:00',
    opentime_week: '周一至周日 08:00-20:00',
    business_area: '望江路',
  },
};

const kPlainPoi = {
  name: '百姓大药房',
  address: '黄山路2号',
  location: '117.21,31.81',
  distance: '640',
};

function poisPayload(pois) {
  return { status: '1', count: String(pois.length), pois };
}

// ── 2.2 解析映射 ───────────────────────────────────────────────────────────

test('有 business 时映射出今日营业时间、一周营业时间与商圈', () => {
  const [hit] = parseAmapPois(poisPayload([kBusinessPoi]));
  assert.deepEqual(hit.business, {
    openToday: '08:00-20:00',
    openWeek: '周一至周日 08:00-20:00',
    area: '望江路',
  });
});

test('没有 business 字段时不产出 business 属性', () => {
  const [hit] = parseAmapPois(poisPayload([kPlainPoi]));
  assert.equal('business' in hit, false, '缺失时不该塞 undefined，属性应完全不存在');
});

test('business 存在但字段全空时不产出 business 属性', () => {
  const [hit] = parseAmapPois(
    poisPayload([
      { ...kPlainPoi, business: { opentime_today: '', opentime_week: '   ', business_area: '' } },
    ]),
  );
  assert.equal('business' in hit, false, '空字符串当没有，否则播报会念出「营业时间：」');
});

test('只给部分字段时只产出给了的那些', () => {
  const [hit] = parseAmapPois(
    poisPayload([{ ...kPlainPoi, business: { opentime_today: '08:00-20:00' } }]),
  );
  assert.deepEqual(hit.business, { openToday: '08:00-20:00' });
  assert.equal('openWeek' in hit.business, false);
  assert.equal('area' in hit.business, false);
});

// ── 2.3 上下文拼装 ─────────────────────────────────────────────────────────

const kQuery = { keyword: '药店', landmark: '合肥南站', around: true };

test('有营业信息时上下文里出现营业时间原文', () => {
  const text = formatPlaceContext(
    [{ name: '国胜大药房', address: '望江路1号', location: '117.20,31.80', business: { openToday: '08:00-20:00', openWeek: '周一至周日 08:00-20:00' } }],
    kQuery,
  );
  assert.match(text, /营业时间 08:00-20:00/, `实际上下文：${text}`);
  assert.match(text, /查不到/, '有营业信息时应叮嘱没给时间的地点别猜开关门');
});

test('一周营业时间已包含今日时段时只念一遍', () => {
  const text = formatPlaceContext(
    [
      {
        name: '国胜大药房',
        address: '望江路1号',
        location: '117.20,31.80',
        business: { openToday: '08:00-20:00', openWeek: '周一至周日 08:00-20:00' },
      },
    ],
    kQuery,
  );
  assert.equal(text.match(/08:00-20:00/g)?.length, 1, '同一段时间不该在播报里出现两次');
});

test('没有营业信息时上下文完全不含营业字样', () => {
  const text = formatPlaceContext(
    [{ name: '百姓大药房', address: '黄山路2号', location: '117.21,31.81' }],
    kQuery,
  );
  assert.doesNotMatch(text, /营业/, `实际上下文：${text}`);
});

// ── 2.4 意图判定 ───────────────────────────────────────────────────────────

test('问某个地点几点关门走地点查询', () => {
  const query = detectPlaceQuery('合肥南站附近的药店几点关门');
  assert.ok(query, '营业时间类问法应命中地点查询');
  assert.equal(query.keyword, '药店');
  assert.equal(query.landmark, '合肥南站');
});

test('问营业时间、开门、是否有营业的各种说法都命中', () => {
  for (const text of [
    '附近药店营业时间',
    '那家超市几点开门',
    '旁边便利店开着吗',
  ]) {
    assert.ok(detectPlaceQuery(text), `「${text}」应命中地点查询`);
  }
});

test('天气类问法仍然不走地点查询', () => {
  assert.equal(detectPlaceQuery('附近天气怎么样'), undefined);
  assert.equal(detectPlaceQuery('附近气温多少度'), undefined);
});

test('路线类问法仍然不走地点查询', () => {
  assert.equal(detectPlaceQuery('合肥南站怎么走'), undefined);
  assert.equal(detectPlaceQuery('去附近的药店要多久'), undefined);
});

// ── 2.5 工具说明 ───────────────────────────────────────────────────────────

test('工具说明解除了「不用于营业时间」的排除', () => {
  const tool = createPlaceSearchTool('合肥');
  const description = tool.function.description;
  assert.doesNotMatch(description, /opening hours, routes/, '不该再把营业时间和路线一起排除');
  assert.match(description, /opening hours/i, '应说明结果可能带营业时间');
  assert.match(description, /weather/, '天气仍应排除');
});
