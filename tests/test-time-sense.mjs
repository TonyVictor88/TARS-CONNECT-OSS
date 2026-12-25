// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  describeTimeMeaning,
  formatWakeClockTag,
  buildTimeMeaningNote,
  buildStaleReminderLine,
} from '../qq-bridge/src/time-sense.mjs';

const TZ = 'Asia/Shanghai';
const at = (iso) => Date.parse(iso);

test('detects solar holiday (Christmas 2026-12-25) and compact header tag', () => {
  const m = describeTimeMeaning(at('2026-12-25T20:47:00+08:00'), { timeZone: TZ });
  assert.equal(m.dateIso, '2026-12-25');
  assert.equal(m.weekday, '周五');
  assert.equal(m.dayPhase, '晚上');
  assert.ok(m.holidays.includes('圣诞节'));
  assert.equal(m.lunarLabel, '十一月17');
  assert.equal(formatWakeClockTag(at('2026-12-25T20:47:00+08:00'), { timeZone: TZ }), '12-25 周五 20:47（晚上·圣诞节）');
  const note = buildTimeMeaningNote(at('2026-12-25T20:47:00+08:00'), { timeZone: TZ });
  assert.match(note, /圣诞节/);
  assert.match(note, /农历十一月17/);
});

test('detects Chinese lunar eve (除夕) for both 29-day and 30-day 腊月 months', () => {
  const eve2026 = describeTimeMeaning(at('2026-02-16T19:30:00+08:00'), { timeZone: TZ });
  assert.ok(eve2026.holidays.includes('除夕'), `expected 除夕, got ${eve2026.holidays}`);
  const cny2026 = describeTimeMeaning(at('2026-02-17T09:00:00+08:00'), { timeZone: TZ });
  assert.ok(cny2026.holidays.includes('春节'));

  const eve2027 = describeTimeMeaning(at('2027-02-06T20:00:00+08:00'), { timeZone: TZ });
  assert.ok(eve2027.holidays.includes('除夕'), `expected 除夕 on 2027-02-06, got ${eve2027.holidays}`);
  const cny2027 = describeTimeMeaning(at('2027-02-07T08:00:00+08:00'), { timeZone: TZ });
  assert.ok(cny2027.holidays.includes('春节'));
});

test('detects Mid-Autumn, Dragon Boat, Lantern Festival, and Qingming accurately', () => {
  assert.ok(describeTimeMeaning(at('2026-03-03T18:00:00+08:00'), { timeZone: TZ }).holidays.includes('元宵节'));
  assert.ok(describeTimeMeaning(at('2026-04-05T10:00:00+08:00'), { timeZone: TZ }).holidays.includes('清明节'));
  assert.ok(describeTimeMeaning(at('2026-06-19T12:00:00+08:00'), { timeZone: TZ }).holidays.includes('端午节'));
  assert.ok(describeTimeMeaning(at('2026-09-25T20:00:00+08:00'), { timeZone: TZ }).holidays.includes('中秋节'));
});

test('detects floating holidays, upcoming holiday cue, and custom user dates', () => {
  assert.ok(describeTimeMeaning(at('2026-05-10T10:00:00+08:00'), { timeZone: TZ }).holidays.includes('母亲节'));
  assert.ok(describeTimeMeaning(at('2026-06-21T10:00:00+08:00'), { timeZone: TZ }).holidays.includes('父亲节'));
  assert.ok(describeTimeMeaning(at('2026-11-26T18:00:00+08:00'), { timeZone: TZ }).holidays.includes('感恩节'));

  const beforeXmasEve = describeTimeMeaning(at('2026-12-23T15:00:00+08:00'), { timeZone: TZ });
  assert.deepEqual(beforeXmasEve.holidays, []);
  assert.equal(beforeXmasEve.rhythmCue, '明天是平安夜');

  const custom = describeTimeMeaning(at('2026-07-12T10:00:00+08:00'), {
    timeZone: TZ,
    customDates: [{ mmdd: '07-12', label: '自定义纪念日' }],
  });
  assert.ok(custom.holidays.includes('自定义纪念日'));
});

test('detects workweek rhythm cues and stale reminders cleanly', () => {
  const friNight = describeTimeMeaning(at('2026-11-20T21:00:00+08:00'), { timeZone: TZ });
  assert.equal(friNight.rhythmCue, '周五晚·周末前夕');
  const monMorning = describeTimeMeaning(at('2026-11-23T08:30:00+08:00'), { timeZone: TZ });
  assert.equal(monMorning.rhythmCue, '周一上午·新一周开端');

  assert.equal(buildStaleReminderLine({ ageMin: 10, ageText: '10m', chatMin: 60, silentMin: 180 }), '');
  assert.match(buildStaleReminderLine({ ageMin: 75, ageText: '1h', chatMin: 60, silentMin: 180 }), /超过 60 分钟/);
  assert.match(buildStaleReminderLine({ ageMin: 240, ageText: '4h', chatMin: 60, silentMin: 180 }), /超过 180 分钟/);
});
