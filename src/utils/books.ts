/**
 * 书架数据：读 src/data/books.json，给页面提供排好序的类型化数据。
 *
 * 为什么放在 JSON 而不是 src/content/ 里：
 * 书架条目的字段是成组的元信息（作者 / 国籍 / 页数 / 进度 / 感悟），
 * 用 frontmatter 一本来一个目录太重；而且写作台要按数组顺序直接改，
 * 一个 JSON 文件比 N 个 .md 好维护得多。
 *
 * 页面用到的一切顺序都由数组顺序决定：
 *   「正在读」= status 为 reading 的条目，按数组顺序（写作台里 ↑↓ 调的就是这个）
 *   「读完了」= status 为 finished 的条目，按 finishedAt 倒序，再按数组顺序
 */
import booksData from '../data/books.json';

export type BookStatus = 'reading' | 'finished';

export interface Book {
  /** URL 片段：/books/<slug>/，同时是封面文件名 */
  slug: string;
  title: string;
  author: string;
  /** 作者国籍，如「日本」「法国」；留空则不显示 */
  nationality?: string;
  translator?: string;
  publisher?: string;
  /** 出版年份，字符串，允许「2001」「2022-01」 */
  year?: string;
  /** 页数，用于算「还剩多少页」和页头总页数；0 表示不填 */
  pages?: number;
  /** 封面路径，放在 public/images/books/ 下；留空则用书名首字生成占位卡 */
  cover?: string;
  /** 豆瓣条目链接，详情页会展示成「豆瓣」外链 */
  douban?: string;
  status: BookStatus;
  /** 阅读进度 0–100；status 为 finished 时页面不显示进度条 */
  progress?: number;
  /** 一句话短评：显示在列表页的在读卡上 */
  note?: string;
  /** 内容简介（多段用 \n\n 分隔），一般由写作台从豆瓣拉取 */
  intro?: string;
  /** 自己写的感悟（多段用 \n\n 分隔），详情页主体 */
  review?: string;
  /** 摘抄，详情页按引用块列出 */
  quotes?: string[];
  /** 个人评分 1–5，0 或不填表示没打分 */
  rating?: number;
  /** 读完的日期 YYYY-MM-DD，用于「读完了」按年份分组 */
  finishedAt?: string;
}

/** 原始数据统一在这里补默认值，页面里就不用到处写 ?? */
export const BOOKS: Book[] = (booksData.books as Book[]).map((b) => ({
  ...b,
  nationality: b.nationality ?? '',
  translator: b.translator ?? '',
  publisher: b.publisher ?? '',
  year: b.year ?? '',
  pages: Number(b.pages) || 0,
  cover: b.cover ?? '',
  douban: b.douban ?? '',
  progress: Math.max(0, Math.min(100, Number(b.progress) || 0)),
  note: (b.note ?? '').trim(),
  intro: (b.intro ?? '').trim(),
  review: (b.review ?? '').trim(),
  quotes: (b.quotes ?? []).filter((q) => !!q && !!q.trim()),
  rating: Math.max(0, Math.min(5, Number(b.rating) || 0)),
  finishedAt: (b.finishedAt ?? '').trim(),
}));

/** 正在读的书，按数组顺序 */
export function getReadingBooks(list: Book[] = BOOKS): Book[] {
  return list.filter((b) => b.status !== 'finished');
}

/** 读完的书，按读完时间倒序（没写日期的排在后面，再按数组顺序） */
export function getFinishedBooks(list: Book[] = BOOKS): Book[] {
  return list
    .filter((b) => b.status === 'finished')
    .sort((a, b) => (b.finishedAt || '').localeCompare(a.finishedAt || ''));
}

/** 按年份分组，供「读完了」封面墙用；没有日期的一律归到「未标记」 */
export function groupByYear(list: Book[]): { year: string; books: Book[] }[] {
  const map = new Map<string, Book[]>();
  for (const b of list) {
    const year = /^\d{4}/.test(b.finishedAt) ? b.finishedAt.slice(0, 4) : '未标记';
    const group = map.get(year);
    if (group) group.push(b);
    else map.set(year, [b]);
  }
  return [...map.entries()]
    .map(([year, books]) => ({ year, books }))
    // 年份倒序，但「未标记」永远压在最后
    .sort((a, b) => {
      if (a.year === '未标记') return 1;
      if (b.year === '未标记') return -1;
      return Number(b.year) - Number(a.year);
    });
}

/** 页头统计：在读 / 读完 / 页数合计（读完的书才算，因为读一半的页数没意义） */
export function shelfStats(list: Book[] = BOOKS) {
  const reading = getReadingBooks(list);
  const finished = getFinishedBooks(list);
  const pages = finished.reduce((sum, b) => sum + (b.pages || 0), 0);
  return { reading: reading.length, finished: finished.length, pages };
}

/** 页码格式化成 1.2k（四位数以上才缩写，免得 350 页变成 0.4k） */
export function humanPages(n: number): string {
  if (n < 1000) return String(n);
  return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
}

/** 按 slug 找一本，详情页 getStaticPaths 里用 */
export function findBook(slug: string): Book | undefined {
  return BOOKS.find((b) => b.slug === slug);
}

/** 「还剩 120 页」：没填页数或进度时返回空串，页面就不显示 */
export function remainingPages(b: Book): string {
  if (!b.pages || b.status === 'finished') return '';
  const left = Math.round(b.pages * (1 - (b.progress || 0) / 100));
  return left > 0 ? `还剩 ${left} 页` : '就快读完';
}

/** 星级：满星 + 空心星，供详情页展示 */
export function stars(rating: number): { full: number; empty: number } {
  return { full: Math.max(0, Math.min(5, rating)), empty: 5 - Math.max(0, Math.min(5, rating)) };
}

/** 「村上春树 · 日本 · 上海译文出版社 · 2001 · 林少华 译」，空的自动跳过 */
export function bookMeta(b: Book): string {
  return [b.author, b.nationality, b.publisher, b.year, b.translator ? `${b.translator} 译` : '']
    .filter(Boolean)
    .join(' · ');
}
