/**
 * wish2pcb / tests/smoke.mjs
 * ---------------------------------------------------------------------------
 * 不依赖 EDA 的冒烟测试。
 *
 * 验的是整条链路里最该被信任的那一环：自然语言 → spec.json。
 * 只要 spec 能稳定解析出预期字段，后面 EDA 侧的动作就有确定的输入，
 * 换个账号、换台机器、重跑十次，结果都一样。
 *
 * 跑法：
 *   node tests/smoke.mjs
 *   npm test
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSpec, summarize, DEFAULTS } from '../src/spec.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CASES_DIR = path.join(ROOT, 'cases');

/**
 * 按 "power.charging.ic" 这种点路径取值。
 * @param {object} obj
 * @param {string} dotted
 * @returns {any}
 */
function pick(obj, dotted) {
  return dotted.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

/**
 * 读出 cases/ 下所有案例目录（含 request.txt + expected.json）。
 * @returns {Promise<Array<{ dir: string, expected: any, request: string }>>}
 */
async function loadCases() {
  const entries = await readdir(CASES_DIR, { withFileTypes: true });
  const cases = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(CASES_DIR, entry.name);
    const [expectedRaw, requestRaw] = await Promise.all([
      readFile(path.join(dir, 'expected.json'), 'utf8'),
      readFile(path.join(dir, 'request.txt'), 'utf8'),
    ]);
    cases.push({
      dir,
      name: entry.name,
      expected: JSON.parse(expectedRaw),
      request: requestRaw.trim(),
    });
  }
  // 目录顺序在不同文件系统上不稳定，排一下保证输出可复现
  return cases.sort((a, b) => a.name.localeCompare(b.name));
}

/* ========================================================================== *
 *  1. schema 契约
 * ========================================================================== */

test('spec schema 顶层字段齐全且类型正确', () => {
  const spec = parseSpec('做一块锂电池供电的555呼吸灯板，要能Type-C充电');

  for (const key of ['project', 'power', 'modules', 'constraints', 'components', 'nets', 'assumptions']) {
    assert.ok(key in spec, `缺少顶层字段 ${key}`);
  }
  assert.equal(typeof spec.project.name, 'string');
  assert.equal(typeof spec.project.slug, 'string');
  assert.ok(Array.isArray(spec.modules) && spec.modules.length > 0, 'modules 不能为空');
  assert.ok(Array.isArray(spec.components) && spec.components.length > 0, 'components 不能为空');
  assert.ok(Array.isArray(spec.nets) && spec.nets.length > 0, 'nets 不能为空');
  assert.ok(Array.isArray(spec.assumptions) && spec.assumptions.length > 0, 'assumptions 必须交代默认值');

  // 每个器件都要够填 EDA 侧 create() 的必填入参
  for (const c of spec.components) {
    for (const field of ['ref', 'name', 'mpn', 'package', 'lcsc', 'libraryUuid', 'deviceUuid']) {
      assert.ok(c[field], `器件 ${c.ref} 缺字段 ${field}`);
    }
  }
  // 每条网络都要有名字和两端
  for (const n of spec.nets) {
    assert.ok(n.name && n.from && n.to, `网络不完整：${JSON.stringify(n)}`);
  }
});

test('解析结果对同一输入完全稳定（可复现）', () => {
  const text = '做一块 Type-C 供电的 5V LED 灯带驱动板，双路高亮 LED 阵列，板子 60x30mm，成本不超过 25 元';
  const a = JSON.stringify(parseSpec(text));
  const b = JSON.stringify(parseSpec(text));
  assert.equal(a, b, '同一输入两次解析必须逐字节一致');
});

test('空输入被明确拒绝', () => {
  assert.throws(() => parseSpec(''), /非空/);
  assert.throws(() => parseSpec('   '), /非空/);
});

/* ========================================================================== *
 *  2. 逐案例断言
 * ========================================================================== */

test('三个案例的 request.txt 都解析出预期的关键字段', async () => {
  const cases = await loadCases();
  assert.equal(cases.length, 3, `cases/ 下应有 3 个案例，实际 ${cases.length}`);

  for (const item of cases) {
    const spec = parseSpec(item.request);
    const { expect } = item.expected;

    // 2.1 点路径标量断言
    for (const [dotted, want] of Object.entries(expect)) {
      if (['moduleIds', 'moduleChips', 'componentRefs', 'netNames', 'minAssumptions'].includes(dotted)) continue;
      const got = pick(spec, dotted);
      assert.deepEqual(got, want, `${item.name} 的 ${dotted}：期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}`);
    }

    // 2.2 模块顺序断言（顺序本身就是设计决定，必须固定）
    if (expect.moduleIds) {
      assert.deepEqual(
        spec.modules.map((m) => m.id),
        expect.moduleIds,
        `${item.name} 的模块列表与顺序不符`,
      );
    }

    // 2.3 指定的芯片必须出现在某个模块里
    for (const chip of expect.moduleChips ?? []) {
      assert.ok(
        spec.modules.some((m) => m.chip === chip),
        `${item.name} 期望模块里出现芯片 ${chip}`,
      );
    }

    // 2.4 必需的器件位号
    const refs = spec.components.map((c) => c.ref);
    for (const ref of expect.componentRefs ?? []) {
      assert.ok(refs.includes(ref), `${item.name} 的 BOM 缺少器件 ${ref}（实际：${refs.join(',')}）`);
    }

    // 2.5 必需的网络名
    const netNames = spec.nets.map((n) => n.name);
    for (const net of expect.netNames ?? []) {
      assert.ok(netNames.includes(net), `${item.name} 缺少网络 ${net}（实际：${netNames.join(',')}）`);
    }

    // 2.6 默认值必须写进 assumptions，不能偷偷替用户决定
    assert.ok(
      spec.assumptions.length >= (expect.minAssumptions ?? 1),
      `${item.name} 的 assumptions 只有 ${spec.assumptions.length} 条，少于预期`,
    );

    // 2.7 预期产物清单要能对上 EDA 侧动作
    assert.ok(Array.isArray(item.expected.artifacts) && item.expected.artifacts.length >= 9);
  }
});

/* ========================================================================== *
 *  3. 关键词覆盖
 * ========================================================================== */

test('关键词表按预期命中：锂电池 / Type-C / 555 / LED 阵列', () => {
  const spec = parseSpec('锂电池供电，Type-C 充电，555 呼吸灯，再加一个 LED 阵列');
  const ids = spec.modules.map((m) => m.id);

  assert.ok(ids.includes('timer'), '应命中 555 定时器');
  assert.ok(ids.includes('breath'), '应命中呼吸灯');
  assert.ok(ids.includes('led-array'), '应命中 LED 阵列');
  assert.ok(ids.includes('charge'), '应命中充电管理');
  assert.ok(ids.includes('usb-c'), '应命中 Type-C 接口');
  assert.equal(spec.power.source, 'li-ion-battery', '锂电池优先级高于 Type-C');
  assert.equal(spec.power.charging.present, true);
});

test('未提及的项落到默认值并记录在 assumptions', () => {
  const spec = parseSpec('做一个 LED 指示灯板');

  assert.equal(spec.constraints.boardSize_mm.w, DEFAULTS.boardSize.w);
  assert.equal(spec.constraints.boardSize_mm.h, DEFAULTS.boardSize.h);
  assert.equal(spec.constraints.maxCost_cny, DEFAULTS.maxCost);
  assert.equal(spec.constraints.layers, DEFAULTS.layers);
  assert.ok(
    spec.assumptions.some((a) => a.includes('板框')),
    '默认板框尺寸必须写进 assumptions',
  );
  assert.ok(
    spec.assumptions.some((a) => a.includes('成本')),
    '默认成本上限必须写进 assumptions',
  );
});

test('尺寸与成本的多种写法都能解析', () => {
  const variants = [
    ['板子 60x30mm，成本不超过 25 元', 60, 30, 25],
    ['外形 40×20 mm，预算 18 块', 40, 20, 18],
    ['尺寸 100*50mm，成本控制在 12 元以内', 100, 50, 12],
    ['20x80mm 的小板，价格低于 9 块', 80, 20, 9],
  ];
  for (const [text, w, h, cost] of variants) {
    const spec = parseSpec(`做一个 LED 板，${text}`);
    assert.equal(spec.constraints.boardSize_mm.w, w, `${text} 的长边`);
    assert.equal(spec.constraints.boardSize_mm.h, h, `${text} 的短边`);
    assert.equal(spec.constraints.maxCost_cny, cost, `${text} 的成本`);
  }
});

test('summarize 输出可读摘要且包含关键信息', () => {
  const spec = parseSpec('5V 转 3.3V 的 LDO 稳压电源板，输入用 Type-C 供电，成本控制在 15 元以内');
  const text = summarize(spec);
  assert.match(text, /项目：/);
  assert.match(text, /供电：/);
  assert.match(text, /板框：50×50mm/);
  assert.match(text, /成本上限：15 元/);
});
