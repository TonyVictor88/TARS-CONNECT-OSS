// SPDX-License-Identifier: MIT
// Pure time-meaning module for wake prompts:
// date, weekday, day phase, solar & Chinese lunar holidays (via built-in Intl,
// zero hardcoded year tables), floating holidays, upcoming holiday cue,
// and optional user-defined custom dates. Zero I/O, zero dependencies.

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const SOLAR_HOLIDAYS = Object.freeze({
  '01-01': '元旦',
  '02-14': '情人节',
  '03-08': '妇女节',
  '04-01': '愚人节',
  '05-01': '劳动节',
  '05-04': '青年节',
  '06-01': '儿童节',
  '10-01': '国庆节',
  '10-31': '万圣夜',
  '12-24': '平安夜',
  '12-25': '圣诞节',
  '12-31': '跨年夜',
});

const LUNAR_HOLIDAYS = Object.freeze({
  '正月-1': '春节',
  '正月-15': '元宵节',
  '五月-5': '端午节',
  '七月-7': '七夕',
  '七月-15': '中元节',
  '八月-15': '中秋节',
  '九月-9': '重阳节',
  '腊月-8': '腊八节',
  '腊月-23': '北方小年',
  '腊月-24': '南方小年',
});

const pad2 = (n) => (n < 10 ? `0${n}` : String(n));

function localParts(nowMs, timeZone) {
  const d = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  const opts = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
    ...(timeZone ? { timeZone } : {}),
  };
  const map = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', opts).formatToParts(d).map((p) => [p.type, p.value]),
  );
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const hour = Number(map.hour) % 24;
  const minute = Number(map.minute);
  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dow = weekdayMap[map.weekday] ?? d.getDay();
  return {
    year,
    month,
    day,
    hour,
    minute,
    dow,
    mmdd: `${pad2(month)}-${pad2(day)}`,
    dateIso: `${year}-${pad2(month)}-${pad2(day)}`,
    clock: `${pad2(hour)}:${pad2(minute)}`,
    weekday: WEEKDAYS[dow],
    isWeekend: dow === 0 || dow === 6,
  };
}

function lunarPartsForLocalNoon(year, month, day, timeZone) {
  // Probe midday UTC adjusted safely (local date midday) so timezone shifts never flip the day.
  const noonUtc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  try {
    const fmt = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', {
      month: 'long',
      day: 'numeric',
      ...(timeZone ? { timeZone } : {}),
    });
    const map = Object.fromEntries(fmt.formatToParts(noonUtc).map((p) => [p.type, p.value]));
    const lMonth = String(map.month || '').trim();
    const lDay = Number(map.day);
    if (!lMonth || !Number.isFinite(lDay)) return null;
    return { month: lMonth, day: lDay, label: `${lMonth}${lDay}` };
  } catch {
    return null;
  }
}

function dayPhaseOfHour(hour) {
  if (hour < 5) return '凌晨';
  if (hour < 8) return '清晨';
  if (hour < 11) return '上午';
  if (hour < 13) return '中午';
  if (hour < 17) return '下午';
  if (hour < 19) return '傍晚';
  if (hour < 23) return '晚上';
  return '深夜';
}

function qingmingDay(year) {
  if (year < 2000 || year > 2099) return null;
  return Math.floor((year - 2000) * 0.2422 + 4.81) - Math.floor((year - 2000) / 4);
}

function nthWeekdayOfMonth(year, month, targetDow, n) {
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const offset = (targetDow - firstDow + 7) % 7;
  return 1 + offset + (n - 1) * 7;
}

function floatingHoliday(year, month, day) {
  if (month === 4 && day === qingmingDay(year)) return '清明节';
  if (month === 5 && day === nthWeekdayOfMonth(year, 5, 0, 2)) return '母亲节';
  if (month === 6 && day === nthWeekdayOfMonth(year, 6, 0, 3)) return '父亲节';
  if (month === 11 && day === nthWeekdayOfMonth(year, 11, 4, 4)) return '感恩节';
  return null;
}

function nextSolarDate(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day + 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function holidayLabelsForDate(year, month, day, timeZone, customDates) {
  const mmdd = `${pad2(month)}-${pad2(day)}`;
  const labels = [];

  const lunar = lunarPartsForLocalNoon(year, month, day, timeZone);
  const next = nextSolarDate(year, month, day);
  const nextLunar = lunarPartsForLocalNoon(next.year, next.month, next.day, timeZone);

  // Detect 除夕 accurately for both 29-day and 30-day 腊月 months.
  if (nextLunar && nextLunar.month === '正月' && nextLunar.day === 1) {
    labels.push('除夕');
  }
  // Ignore leap lunar months (e.g. 闰八月) so traditional festivals aren't double-counted.
  if (lunar && !lunar.month.startsWith('闰')) {
    const lName = LUNAR_HOLIDAYS[`${lunar.month}-${lunar.day}`];
    if (lName) labels.push(lName);
    else if (lunar.month === '正月' && lunar.day >= 2 && lunar.day <= 7) {
      labels.push(`春节第${lunar.day}天`);
    }
  }

  const sName = SOLAR_HOLIDAYS[mmdd];
  if (sName) labels.push(sName);
  else if (month === 5 && day >= 2 && day <= 5) labels.push('五一假期');
  else if (month === 10 && day >= 2 && day <= 7) labels.push('国庆假期');

  const fName = floatingHoliday(year, month, day);
  if (fName) labels.push(fName);

  if (Array.isArray(customDates)) {
    for (const item of customDates) {
      if (!item || typeof item !== 'object') continue;
      if (String(item.mmdd || '').trim() === mmdd) {
        const lbl = String(item.label || '').trim().slice(0, 24);
        if (!lbl) continue;
        const baseYear = Number(item.year);
        if (Number.isInteger(baseYear) && baseYear >= 1900 && baseYear <= 2100 && year > baseYear) {
          labels.push(`${lbl}（${year - baseYear} 周年）`);
        } else {
          labels.push(lbl);
        }
      }
    }
  }

  return { labels: [...new Set(labels)], lunar };
}

function rhythmHint(p, hasHolidayToday, tomorrowHolidays) {
  if (tomorrowHolidays.length > 0 && !hasHolidayToday) {
    return `明天是${tomorrowHolidays[0]}`;
  }
  if (p.hour >= 0 && p.hour < 5) return '凌晨时段';
  if (p.dow === 5 && p.hour >= 17) return '周五晚·周末前夕';
  if (p.dow === 1 && p.hour >= 6 && p.hour < 11) return '周一上午·新一周开端';
  if (p.isWeekend && !hasHolidayToday) return '周末';
  return '';
}

/**
 * Pure structured description of what "now" means socially/culturally.
 */
export function describeTimeMeaning(nowMs = Date.now(), opts = {}) {
  const timeZone = opts.timeZone || undefined;
  const customDates = opts.customDates || [];
  const p = localParts(nowMs, timeZone);
  const dayPhase = dayPhaseOfHour(p.hour);
  const todayInfo = holidayLabelsForDate(p.year, p.month, p.day, timeZone, customDates);
  const next = nextSolarDate(p.year, p.month, p.day);
  const tomorrowInfo = holidayLabelsForDate(next.year, next.month, next.day, timeZone, customDates);
  const cue = rhythmHint(p, todayInfo.labels.length > 0, tomorrowInfo.labels);
  const lunarLabel = todayInfo.lunar ? `${todayInfo.lunar.month}${todayInfo.lunar.day}` : '';

  const tagParts = [dayPhase];
  if (todayInfo.labels.length > 0) tagParts.push(todayInfo.labels[0]);
  else if (cue && cue !== '凌晨时段') tagParts.push(cue);

  return {
    ...p,
    dayPhase,
    lunarLabel,
    holidays: todayInfo.labels,
    tomorrowHolidays: tomorrowInfo.labels,
    rhythmCue: cue,
    tag: `${p.mmdd} ${p.weekday} ${p.clock}（${tagParts.join('·')}）`,
  };
}

/**
 * Compact header tag for buildLiteWakePromptV2, e.g.:
 *   "12-25 周五 20:47（晚上·圣诞节）"
 */
export function formatWakeClockTag(nowMs = Date.now(), opts = {}) {
  return describeTimeMeaning(nowMs, opts).tag;
}

/**
 * Single concise cultural/calendar context line (zero preachy instructions).
 */
export function buildTimeMeaningNote(nowMs = Date.now(), opts = {}) {
  const m = describeTimeMeaning(nowMs, opts);
  const bits = [`现在 ${m.dateIso} ${m.weekday} ${m.clock}（${m.dayPhase}）`];
  if (m.holidays.length > 0) bits.push(`节日：${m.holidays.join('、')}`);
  if (m.lunarLabel) bits.push(`农历${m.lunarLabel}`);
  if (m.rhythmCue && !(m.holidays.length > 0 && m.rhythmCue === '周末')) {
    bits.push(m.rhythmCue);
  }
  return bits.join('｜');
}

/**
 * Compact stale-message reminder for continuation turns when gap >= chatMin.
 * Returns '' for fresh messages so normal back-and-forth stays lean.
 */
export function buildStaleReminderLine({ ageMin = 0, ageText = '', chatMin = 60, silentMin = 180 } = {}) {
  const min = Math.max(0, Number(ageMin) || 0);
  if (!ageText || min < chatMin) return '';
  if (min >= silentMin) {
    return `【旧账提醒】最新消息已过去 ${ageText}（超过 ${silentMin} 分钟），默认不回；若明确找你且现在仍有用再回，开头带一句时间感。`;
  }
  return `【旧账提醒】最新消息已过去 ${ageText}（超过 ${chatMin} 分钟），别用"刚看到"的实时语气，先确认话题是否还在。`;
}
