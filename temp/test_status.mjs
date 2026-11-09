// 临时验证脚本：直接复制 config.ts 中 getDynamicStatus 的实现逻辑
// （避免 node 直接加载 .ts 的复杂性；构建阶段会由 astro check/tsc 做类型校验）
// 实际构建验证走 npm run build。

// --- 以下为与 src/config.ts 等价的验证实现 ---
import { Lunar } from 'lunar-javascript';

function isNationalHoliday(date) {
  const m = date.getMonth() + 1;
  const d = date.getDate();
  return m === 10 && d >= 1 && d <= 7;
}

function isSpringFestival(date) {
  const lunar = Lunar.fromDate(date);
  const festivals = lunar.getFestivals();
  if (festivals.includes('除夕') || festivals.includes('春节')) return true;
  return lunar.getMonth() === 1 && lunar.getDay() >= 2 && lunar.getDay() <= 7;
}

function getDynamicStatus(date) {
  if (isNationalHoliday(date) || isSpringFestival(date)) return '回老家中';
  const hour = date.getHours();
  if (hour >= 23 || hour < 6) return '修仙中';
  const day = date.getDay();
  if (day === 0 || day === 6) return '躺平中';
  return '当牛马中';
}
// -----------------------------------------------------

const cases = [
  // [日期, 期望]
  ['2026-10-01T12:00:00', '回老家中'], // 国庆首日
  ['2026-10-07T12:00:00', '回老家中'], // 国庆末日
  ['2026-10-08T12:00:00', '当牛马中'], // 国庆后工作日(周四)
  ['2026-02-16T12:00:00', '回老家中'], // 2026 除夕
  ['2026-02-17T12:00:00', '回老家中'], // 2026 正月初一
  ['2026-02-23T12:00:00', '回老家中'], // 2026 正月初七(周一)
  ['2026-02-24T12:00:00', '当牛马中'], // 2026 正月初八(周二)
  ['2025-01-28T12:00:00', '回老家中'], // 2025 除夕
  ['2026-10-30T23:30:00', '修仙中'],   // 深夜 23:30（周五）
  ['2026-10-31T00:30:00', '修仙中'],   // 深夜 0:30（周六，深夜优先于周末）
  ['2026-10-31T10:00:00', '躺平中'],   // 周六白天
  ['2026-11-01T10:00:00', '躺平中'],   // 周日白天
  ['2026-11-02T12:00:00', '当牛马中'], // 周一
  ['2026-11-02T05:59:00', '修仙中'],   // 5:59 仍算深夜
  ['2026-11-02T06:00:00', '当牛马中'], // 6:00 不算深夜
  ['2026-10-04T02:00:00', '回老家中'], // 国庆凌晨（节假日优先于深夜）
];

let pass = 0;
for (const [s, expected] of cases) {
  const got = getDynamicStatus(new Date(s));
  const ok = got === expected;
  if (ok) pass++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${s}  =>  ${got}  (期望 ${expected})`);
}
console.log(`\n${pass}/${cases.length} 通过`);
process.exit(pass === cases.length ? 0 : 1);
