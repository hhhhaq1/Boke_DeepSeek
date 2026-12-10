/**
 * 首页「状态徽章」的文案计算（按访问者本地时间）。
 *
 * 为什么单独拆一个文件：
 *   这段逻辑原来放在 src/config.ts 里，用 lunar-javascript 算农历来判断春节。
 *   但首页的客户端脚本要 import 它，于是整个农历库（约 300KB）被打进了浏览器端，
 *   首页首屏白下载一大坨用不到的东西。
 *
 * 现在改成「春节日期表 + 简单日期比较」：
 *   - 表里是 2020–2045 年正月初一的公历日期，由 lunar-javascript 生成后固化，
 *     结果与原来逐日计算完全一致（除夕取初一前一天，春节区间为除夕至正月初七）。
 *   - 客户端不再需要任何第三方依赖，构建产物里也不会再出现农历库。
 *
 * 维护：2045 年之后需要在 SPRING_FESTIVAL_DATES 里补新条目。
 */

/** 各年「正月初一」（春节）的公历日期，YYYY-MM-DD */
const SPRING_FESTIVAL_DATES: Readonly<Record<number, string>> = {
  2020: '2020-01-25',
  2021: '2021-02-12',
  2022: '2022-02-01',
  2023: '2023-01-22',
  2024: '2024-02-10',
  2025: '2025-01-29',
  2026: '2026-02-17',
  2027: '2027-02-06',
  2028: '2028-01-26',
  2029: '2029-02-13',
  2030: '2030-02-03',
  2031: '2031-01-23',
  2032: '2032-02-11',
  2033: '2033-01-31',
  2034: '2034-02-19',
  2035: '2035-02-08',
  2036: '2036-01-28',
  2037: '2037-02-15',
  2038: '2038-02-04',
  2039: '2039-01-24',
  2040: '2040-02-12',
  2041: '2041-02-01',
  2042: '2042-01-22',
  2043: '2043-02-10',
  2044: '2044-01-30',
  2045: '2045-02-17',
};

/** 取本地日历天的 0 点，避开时区偏移导致差一天 */
function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/** YYYY-MM-DD 解析成本地 0 点（不要用 new Date('YYYY-MM-DD')，那是按 UTC 解析） */
function parseLocalDay(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

/**
 * 是否处于国庆假期（10 月 1 日 - 10 月 7 日，按公历）。
 */
export function isNationalHoliday(date: Date): boolean {
  const m = date.getMonth() + 1;
  const d = date.getDate();
  return m === 10 && d >= 1 && d <= 7;
}

/**
 * 是否处于春节假期（农历除夕至正月初七）。
 * 除夕按「初一前一天」处理，兼容腊月只有 29 天的年份。
 */
export function isSpringFestival(date: Date): boolean {
  const day = startOfDay(date).getTime();
  const year = date.getFullYear();

  // 春节前后各跨一年，所以三张表都查一遍
  for (const y of [year - 1, year, year + 1]) {
    const iso = SPRING_FESTIVAL_DATES[y];
    if (!iso) continue;

    const first = parseLocalDay(iso);
    const eve = addDays(first, -1).getTime(); // 除夕
    const seventh = addDays(first, 6).getTime(); // 正月初七
    if (day >= eve && day <= seventh) return true;
  }

  return false;
}

/**
 * 按访问者本地时间计算首页状态徽章文案。
 *
 * 优先级：节假日（国庆 / 春节）> 深夜（23:00-05:59）> 周末 > 工作日。
 * - 国庆（10.1-10.7）与春节（农历除夕-正月初七）→「回老家中」
 * - 深夜 23:00-05:59 →「修仙中」
 * - 周六 / 周日 →「躺平中」
 * - 其余工作日 →「当牛马中」
 *
 * 纯函数，接受任意 Date（含访问者本地时间的 new Date()），便于测试。
 */
export function getDynamicStatus(date: Date): string {
  if (isNationalHoliday(date) || isSpringFestival(date)) return '回老家中';
  const hour = date.getHours();
  if (hour >= 23 || hour < 6) return '修仙中';
  const day = date.getDay();
  if (day === 0 || day === 6) return '躺平中';
  return '当牛马中';
}
