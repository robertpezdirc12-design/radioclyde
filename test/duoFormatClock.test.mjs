// Duo Show Format Clock (Hot Clock) engine tests — pure logic, no side effects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHourClock, buildDayPlan, summarizeDayPlan } from '../src/auto/formatClock.js';

const showSchema = {
  duoFormat: {
    anchor: 'marko',
    cohost: 'anja',
    banterWindows: [
      { atMinutes: [15, 45], durationSec: [90, 180], prompt: 'banter' },
      { atMinutes: [5, 35], durationSec: [60, 120], prompt: 'music-link' }
    ],
    benchmarks: {
      topOfHour: { role: 'anchor', include: ['news', 'id', 'music'] },
      bottomOfHour: { role: 'anchor', include: ['news-brief', 'id'] },
      trafficWeather: { role: 'cohost', everyMinutes: 10, offset: 8 }
    }
  }
};

test('buildHourClock returns slots sorted by atSec', () => {
  const slots = buildHourClock(7, showSchema);
  assert.ok(slots.length > 0, 'should have slots');
  for (let i = 1; i < slots.length; i += 1) {
    assert.ok(slots[i].atSec >= slots[i - 1].atSec, `slot ${i} not sorted`);
  }
});

test('buildHourClock includes all benchmark types', () => {
  const slots = buildHourClock(7, showSchema);
  const types = slots.map(s => s.type);
  assert.ok(types.includes('id-news'), 'has id-news');
  assert.ok(types.includes('traffic'), 'has traffic');
  assert.ok(types.includes('weather'), 'has weather');
  assert.ok(types.includes('banter'), 'has banter');
  assert.ok(types.includes('tease'), 'has tease');
  assert.ok(types.includes('music'), 'has music');
  const hasMusicLink = types.includes('music-link');
  assert.ok(hasMusicLink, 'has music-link at :35');
});

test('top of hour at :00 with anchor role', () => {
  const slots = buildHourClock(7, showSchema);
  const top = slots.find(s => s.atSec === 0);
  assert.ok(top, 'slot at 0 exists');
  assert.equal(top.type, 'id-news');
  assert.equal(top.role, 'anchor');
  assert.equal(top.prompt, 'topOfHour');
  assert.equal(top.durSec, 240);
});

test('bottom of hour at :30 with anchor role', () => {
  const slots = buildHourClock(7, showSchema);
  const bot = slots.find(s => s.atSec === 1800);
  assert.ok(bot, 'slot at 1800 exists');
  assert.equal(bot.type, 'id-news');
  assert.equal(bot.role, 'anchor');
  assert.equal(bot.prompt, 'bottomOfHour');
  assert.equal(bot.durSec, 150);
});

test('traffic/weather at offset 8 (:08 and :38)', () => {
  const slots = buildHourClock(7, showSchema);
  const t1 = slots.find(s => s.atSec === 480 && s.type === 'traffic');
  const w1 = slots.find(s => s.atSec === 570 && s.type === 'weather');
  const t2 = slots.find(s => s.atSec === 2280 && s.type === 'traffic');
  const w2 = slots.find(s => s.atSec === 2370 && s.type === 'weather');
  const t3 = slots.find(s => s.atSec === 3000 && s.type === 'traffic');
  const w3 = slots.find(s => s.atSec === 3090 && s.type === 'weather');
  assert.ok(t1 && w1, 'traffic/weather at :08/:09:30');
  assert.ok(t2 && w2, 'traffic/weather at :38/:39:30');
  assert.ok(t3 && w3, 'traffic/weather at :50/:51:30');
  assert.equal(t1.role, 'cohost');
  assert.equal(w1.role, 'cohost');
});

test('banter windows at :15 and :45 with both role', () => {
  const slots = buildHourClock(7, showSchema);
  const b1 = slots.find(s => s.atSec === 900 && s.type === 'banter');
  const b2 = slots.find(s => s.atSec === 2700 && s.type === 'banter');
  assert.ok(b1, 'banter at :15');
  assert.ok(b2, 'banter at :45');
  assert.equal(b1.role, 'both');
  assert.equal(b2.role, 'both');
});

test('tease at :50:30 with anchor role and nextHour meta', () => {
  const slots = buildHourClock(7, showSchema);
  const tease = slots.find(s => s.atSec === 3150 && s.type === 'tease');
  assert.ok(tease, 'tease at :50:30');
  assert.equal(tease.role, 'anchor');
  assert.equal(tease.prompt, 'tease');
  assert.equal(tease.meta.nextHour, 8);
});

test('buildDayPlan produces absolute timestamps', () => {
  const plan = buildDayPlan(showSchema, 6, 8);
  assert.ok(plan.length > 0);
  assert.equal(plan[0].absSec, 21600);
  const last = plan[plan.length - 1];
  assert.ok(last.absSec < 28800, 'last slot before 8:00');
  for (const s of plan) {
    assert.ok(s.hourLabel, `slot ${s.type} missing hourLabel`);
    assert.ok(s.absSec >= 21600 && s.absSec < 28800, `slot ${s.type} absSec out of range`);
  }
});

test('summarizeDayPlan produces readable output', () => {
  const plan = buildDayPlan(showSchema, 6, 7);
  const summary = summarizeDayPlan(plan);
  assert.ok(summary.includes('=== 06:00 ==='));
  assert.ok(summary.includes('id-news'));
  assert.ok(summary.includes('traffic'));
  assert.ok(summary.includes('banter'));
});