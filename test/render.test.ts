import assert from 'node:assert/strict';
import test from 'node:test';
import {estimateRender} from '../webview/responseRenderer';

const assess = (text: string, contentType = 'application/json', truncated = false) => estimateRender({text, contentType, truncated});

test('render gate checks media, truncation and UTF-8 budget before parsing', () => {
  assert.equal(assess('x', 'text/plain').allowed, false);
  assert.equal(assess('{}', 'text/html', true).allowed, false);
  assert.equal(assess('界'.repeat(90000), 'text/html').allowed, false);
  assert.equal(assess(' ').allowed, false);
  assert.equal(assess('no').allowed, false);
  for (const bytes of [131072,131073,262144,262145]) {
    const plan = assess('"' + 'x'.repeat(bytes-2) + '"');
    assert.equal(plan.allowed, bytes <= 262144);
    if (plan.allowed) assert.match(plan.reason, bytes <= 131072 ? /低负担/ : /中等负担/);
  }
});
test('rendered JSON preserves source values, escapes markup and bounds structure', () => {
  const plan = assess('{"a":9007199254740993,"a":"<em>"}', 'application/problem+json; charset=utf-8');
  assert.ok(plan.allowed); assert.match(plan.body, /9007199254740993/);
  assert.equal(plan.body.match(/"a"/g)?.length, 2); assert.match(plan.body, /&lt;em&gt;/);
  for (const depth of [64,65]) assert.equal(assess('['.repeat(depth) + ']'.repeat(depth)).allowed, depth === 64);
  for (const items of [9999,10000]) assert.equal(assess('[' + Array<string>(items).fill('1').join(',') + ']').allowed, items === 9999);
});
