#!/usr/bin/env node
/**
 * 本地写作台（Studio）
 * ------------------------------------------------------------------
 * 解决三件事：手写 frontmatter、手动搬图片、手动 git 提交。
 *
 *   pnpm studio   →  http://127.0.0.1:4322
 *
 * 设计原则：
 *   · 零依赖：只用 Node 内置模块。图片压缩在浏览器端用 Canvas 做，
 *     所以不需要 sharp / imagemagick，也不需要 pnpm install 之外的东西。
 *   · 只写文件、不改代码：产出物就是 src/content/{notes,blog}/*.md
 *     和 public/images/**，和手写完全等价，随时可以不用它。
 *   · 只监听 127.0.0.1，不对外暴露。
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI_DIR = path.join(HERE, 'studio');
const PORT = Number(process.env.STUDIO_PORT || 4322);
const HOST = '127.0.0.1';
const MAX_UPLOAD = 30 * 1024 * 1024;

const DIRS = {
  note: {
    content: path.join(ROOT, 'src/content/notes'),
    images: path.join(ROOT, 'public/images/notes'),
    label: '说说',
  },
  post: {
    content: path.join(ROOT, 'src/content/blog'),
    images: path.join(ROOT, 'public/images/blog'),
    label: '文章',
  },
};

/* 站点级配置（下班后清单 + 说说分类标签 + 书架），写作台面板读写这几个文件 */
const SITE_FILES = {
  categories: path.join(ROOT, 'src/data/note-categories.json'),
  afterwork: path.join(ROOT, 'src/data/afterwork.json'),
  books: path.join(ROOT, 'src/data/books.json'),
};

/* 书封存放目录 */
const BOOK_COVER_DIR = path.join(ROOT, 'public/images/books');

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

const pad = (n) => String(n).padStart(2, '0');
const dateKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timeKey = (d = new Date()) => `${pad(d.getHours())}${pad(d.getMinutes())}`;
const stampKey = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function unquote(v) {
  const s = v.trim();
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") return s.slice(1, -1).replace(/''/g, "'");
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') return s.slice(1, -1).replace(/\\"/g, '"');
  return s;
}

/** YAML 单引号风格：内部单引号写成两个 */
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** 只在必要时加引号，保持 md 干净可读 */
function scalar(s) {
  const str = String(s);
  if (str === '') return "''";
  if (/[:#\[\]{}&*!|>'"%@`]/.test(str) || /^\s|\s$/.test(str) || /^[-?]/.test(str)) return q(str);
  return str;
}

const inlineArray = (arr) => `[${(arr || []).filter(Boolean).map(q).join(', ')}]`;

function splitInlineArray(raw) {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const out = [];
  let buf = '';
  let quote = null;
  for (const ch of inner) {
    if (quote) {
      if (ch === quote) quote = null;
      else buf += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ',') {
      out.push(unquote(buf));
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) out.push(unquote(buf));
  return out.map((s) => s.trim()).filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* frontmatter 读写                                                    */
/* ------------------------------------------------------------------ */

const ARRAY_KEYS = new Set(['tags', 'images']);

function parseFrontmatter(raw) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(raw);
  if (!m) return { data: {}, body: raw };

  const data = {};
  let key = null;

  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;

    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && key) {
      if (!Array.isArray(data[key])) data[key] = [];
      data[key].push(unquote(item[1]));
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;

    key = kv[1];
    const val = kv[2].trim();

    if (val === '') {
      data[key] = [];           // 后面可能跟块状列表
    } else if (val.startsWith('[') && val.endsWith(']')) {
      data[key] = splitInlineArray(val);
    } else if (val === 'true' || val === 'false') {
      data[key] = val === 'true';
    } else {
      data[key] = unquote(val);
    }
  }

  // 标量字段被解析成空数组时还原为空字符串
  for (const [k, v] of Object.entries(data)) {
    if (Array.isArray(v) && v.length === 0 && !ARRAY_KEYS.has(k)) data[k] = '';
  }

  return { data, body: raw.slice(m[0].length) };
}

function buildNoteMd(d, body) {
  const L = ['---'];
  L.push(`pubDate: ${q(d.pubDate)}`);
  if (d.category) L.push(`category: ${scalar(d.category)}`);
  if (d.author) L.push(`author: ${scalar(d.author)}`);
  if (d.avatar) L.push(`avatar: ${scalar(d.avatar)}`);
  if (d.location) L.push(`location: ${scalar(d.location)}`);
  if (d.mood) L.push(`mood: ${scalar(d.mood)}`);
  L.push(`tags: ${inlineArray(d.tags)}`);
  const images = (d.images || []).filter(Boolean);
  if (images.length) {
    L.push('images:');
    for (const img of images) L.push(`  - ${img}`);
  }
  if (d.pinned) L.push('pinned: true');
  L.push(`draft: ${d.draft ? 'true' : 'false'}`);
  L.push('---');
  return `${L.join('\n')}\n\n${String(body || '').trim()}\n`;
}

function buildPostMd(d, body) {
  const L = ['---'];
  L.push(`title: ${scalar(d.title || '无标题')}`);
  L.push(`description: ${scalar(d.description || '')}`);
  L.push(`pubDate: ${d.pubDate.slice(0, 10)}`);
  if (d.updatedDate) L.push(`updatedDate: ${String(d.updatedDate).slice(0, 10)}`);
  if (d.author) L.push(`author: ${scalar(d.author)}`);
  L.push(`tags: ${inlineArray(d.tags)}`);
  if (d.cover) L.push(`cover: ${d.cover}`);
  if (d.draft) L.push('draft: true');
  L.push(`comments: ${d.comments === false ? 'false' : 'true'}`);
  L.push('---');
  return `${L.join('\n')}\n\n${String(body || '').trim()}\n`;
}

/* ------------------------------------------------------------------ */
/* 内容读取                                                            */
/* ------------------------------------------------------------------ */

async function readCategories() {
  // 优先读 src/data/note-categories.json（写作台维护的那个文件）
  try {
    const arr = JSON.parse(await fs.readFile(SITE_FILES.categories, 'utf8'));
    if (Array.isArray(arr)) {
      const names = arr.map((c) => String(c?.name || '').trim()).filter(Boolean);
      if (names.length) return names;
    }
  } catch {
    /* 回退到老结构 */
  }
  try {
    const src = await fs.readFile(path.join(ROOT, 'src/config.ts'), 'utf8');
    const block = /NOTE_CATEGORIES[^=]*=\s*\[([\s\S]*?)\];/.exec(src);
    if (!block) return [];
    return [...block[1].matchAll(/name:\s*'([^']+)'/g)].map((m) => m[1]);
  } catch {
    return [];
  }
}

/** 从 src/config.ts 的 SITE 对象里读默认作者，让写作台的默认值跟站点一致 */
async function readDefaultAuthor() {
  try {
    const src = await fs.readFile(path.join(ROOT, 'src/config.ts'), 'utf8');
    const site = /export const SITE = \{([\s\S]*?)\n\};/.exec(src);
    const m = /^\s*author:\s*'([^']*)'/m.exec(site ? site[1] : src);
    return m ? m[1] : '站长';
  } catch {
    return '站长';
  }
}

/* ------------------------------------------------------------------ */
/* 站点配置：src/data/*.json                                           */
/* ------------------------------------------------------------------ */

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

const emptyAfterwork = () => ({ playing: { games: [] }, listening: { desc: '', artists: [] } });

async function readSite() {
  let categories = [];
  try {
    const arr = JSON.parse(await fs.readFile(SITE_FILES.categories, 'utf8'));
    if (Array.isArray(arr)) categories = arr;
  } catch {
    /* 文件没了就走空 */
  }

  let afterwork = emptyAfterwork();
  try {
    const obj = JSON.parse(await fs.readFile(SITE_FILES.afterwork, 'utf8'));
    if (obj && typeof obj === 'object') afterwork = { ...emptyAfterwork(), ...obj };
  } catch {
    /* 同上 */
  }

  return { categories, afterwork };
}

const clampProgress = (v) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
};

function cleanCategories(input) {
  const out = [];
  for (const item of Array.isArray(input) ? input : []) {
    const name = String(item?.name || '').trim().replace(/\s+/g, ' ').slice(0, 12);
    if (!name || out.some((c) => c.name === name)) continue;
    const color = String(item?.color || '').trim();
    out.push({ name, color: HEX_COLOR.test(color) ? color : '#94a3b8' });
  }
  return out;
}

function cleanAfterwork(input) {
  const d = input && typeof input === 'object' ? input : {};

  const games = [];
  for (const g of Array.isArray(d.playing?.games) ? d.playing.games : []) {
    const name = String(g?.name || '').trim().slice(0, 60);
    if (!name) continue;
    const game = { name };
    const note = String(g?.note || '').trim().slice(0, 60);
    if (note) game.note = note;
    games.push(game);
  }

  const artists = [];
  for (const a of Array.isArray(d.listening?.artists) ? d.listening.artists : []) {
    const name = String(a || '').trim().slice(0, 30);
    if (name && !artists.includes(name)) artists.push(name);
  }

  // 不再写 reading：在读的书已经并入 src/data/books.json
  return {
    playing: { games },
    listening: { desc: String(d.listening?.desc || '').trim().slice(0, 80), artists },
  };
}

async function handleSiteSave(payload) {
  const categories = cleanCategories(payload?.categories);
  if (!categories.length) throw new Error('分类标签至少要留一个');

  const afterwork = cleanAfterwork(payload?.afterwork);
  const write = (file, data) => fs.writeFile(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

  await fs.mkdir(path.dirname(SITE_FILES.categories), { recursive: true });
  await write(SITE_FILES.categories, categories);
  await write(SITE_FILES.afterwork, afterwork);

  return {
    ok: true,
    categories,
    afterwork,
    files: [
      path.relative(ROOT, SITE_FILES.categories).split(path.sep).join('/'),
      path.relative(ROOT, SITE_FILES.afterwork).split(path.sep).join('/'),
    ],
  };
}

/* ------------------------------------------------------------------ */
/* 书架：src/data/books.json + 豆瓣查询                                  */
/* ------------------------------------------------------------------ */

const BOOK_STATUS = new Set(['reading', 'finished']);

const oneLine = (v, max) =>
  String(v == null ? '' : v)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** 多段文本：保留空行换行，压掉多余空行 */
const multiLine = (v, max) =>
  String(v == null ? '' : v)
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);

async function readBooks() {
  try {
    const obj = JSON.parse(await fs.readFile(SITE_FILES.books, 'utf8'));
    if (obj && Array.isArray(obj.books)) return obj.books;
  } catch {
    /* 文件不存在就当空书架 */
  }
  return [];
}

/**
 * 校验 + 补默认值。
 * 字段顺序故意固定下来，写回的 JSON 才每次都长一样，diff 才干净。
 */
function cleanBooks(input) {
  const out = [];
  const used = new Set();

  for (const raw of Array.isArray(input) ? input : []) {
    const title = oneLine(raw?.title, 80);
    if (!title) continue;

    let slug = sanitizeSlug(raw?.slug) || asciiSlug(title);
    if (!slug) slug = raw?.douban ? `book-${(String(raw.douban).match(/subject\/(\d+)/) || [])[1] || Date.now()}` : `book-${out.length + 1}`;
    const base = slug;
    let n = 2;
    while (used.has(slug)) {
      slug = `${base}-${n}`;
      n += 1;
    }
    used.add(slug);

    const status = BOOK_STATUS.has(raw?.status) ? raw.status : 'reading';
    const progress = status === 'finished' ? 100 : clampProgress(raw?.progress);
    const pages = Math.min(20000, Math.max(0, Math.round(Number(raw?.pages) || 0)));
    const rating = Math.min(5, Math.max(0, Math.round(Number(raw?.rating) || 0)));

    const quotes = (Array.isArray(raw?.quotes) ? raw.quotes : [])
      .map((q) => multiLine(q, 300))
      .filter(Boolean)
      .slice(0, 30);

    const finishedAt = /^\d{4}-\d{2}-\d{2}$/.test(String(raw?.finishedAt || ''))
      ? String(raw.finishedAt)
      : '';

    const book = {
      slug,
      title,
      author: oneLine(raw?.author, 60),
      nationality: oneLine(raw?.nationality, 20),
      translator: oneLine(raw?.translator, 40),
      publisher: oneLine(raw?.publisher, 60),
      year: oneLine(raw?.year, 20),
      pages,
      cover: String(raw?.cover || '').trim().slice(0, 200),
      douban: String(raw?.douban || '').trim().slice(0, 200),
      status,
      progress,
      note: oneLine(raw?.note, 200),
      intro: multiLine(raw?.intro, 4000),
      review: multiLine(raw?.review, 8000),
      quotes,
      rating,
      finishedAt: status === 'finished' ? finishedAt : '',
    };
    out.push(book);
  }

  return out;
}

async function handleBooksSave(payload) {
  const books = cleanBooks(payload?.books);
  const write = (file, data) => fs.writeFile(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await fs.mkdir(path.dirname(SITE_FILES.books), { recursive: true });
  await write(SITE_FILES.books, { books });
  return { ok: true, books, file: 'src/data/books.json' };
}

/* ---------- 豆瓣：搜索词 → 候选；subject id → 详情 ---------- */

const DOUBAN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/** 豆瓣没有开放接口，只能抓网页；限速 + 缓存，别把人家站点打疼 */
let doubanLastAt = 0;
const doubanDetailCache = new Map();

async function doubanGet(url) {
  const gap = 700 - (Date.now() - doubanLastAt);
  if (gap > 0) await new Promise((r) => setTimeout(r, gap));
  doubanLastAt = Date.now();

  const res = await fetch(url, {
    headers: {
      'User-Agent': DOUBAN_UA,
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: 'https://book.douban.com/',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`豆瓣返回 ${res.status}`);
  return res.text();
}

/** 国家简写 → 全称（豆瓣的作者前缀就是「[日] 村上春树」这种） */
const NATION_SHORT = {
  日: '日本',
  法: '法国',
  美: '美国',
  英: '英国',
  德: '德国',
  俄: '俄罗斯',
  苏: '俄罗斯',
  哥: '哥伦比亚',
  意: '意大利',
  奥: '奥地利',
  加: '加拿大',
  爱: '爱尔兰',
  澳: '澳大利亚',
  西: '西班牙',
  葡: '葡萄牙',
  荷: '荷兰',
  韩: '韩国',
  印: '印度',
  捷: '捷克',
  波: '波兰',
  瑞: '瑞典',
  挪: '挪威',
  丹: '丹麦',
  芬: '芬兰',
  希: '希腊',
  土: '土耳其',
  以色列: '以色列',
  伊朗: '伊朗',
  阿根廷: '阿根廷',
  巴西: '巴西',
  秘鲁: '秘鲁',
  智利: '智利',
  墨: '墨西哥',
  古: '古巴',
  南非: '南非',
  尼日利亚: '尼日利亚',
  肯尼亚: '肯尼亚',
  埃及: '埃及',
  越南: '越南',
  泰国: '泰国',
};

/** 常见中文作者兜底：豆瓣不给中国作者的国籍，用一张小字典补 */
const CHINESE_AUTHORS = [
  '马伯庸', '余华', '刘慈欣', '莫言', '王小波', '史铁生', '汪曾祺', '阿来', '迟子建', '贾平凹',
  '苏童', '格非', '毕飞宇', '双雪涛', '班宇', '郑执', '刘震云', '阎连科', '麦家', '金庸',
  '三毛', '张爱玲', '沈从文', '钱钟书', '杨绛', '路遥', '陈忠实', '白先勇', '鲁迅', '老舍',
  '韩寒', '冯唐', '李娟', '罗翔', '曹雪芹', '吴承恩', '施耐庵', '兰陵笑笑生', '当年明月', '樊锦诗',
];

function stripTags(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

/** 「[日] 村上春树」→ 日本；中文作者查小字典 */
function nationalityOf(authorText) {
  const raw = String(authorText || '');
  const m = raw.match(/[[【［]\s*([^\]】］\s]{1,6})\s*[\]】］]/);
  if (m) {
    const tag = m[1].trim();
    if (NATION_SHORT[tag]) return NATION_SHORT[tag];
    if (/^[\u4e00-\u9fa5]{2,}$/.test(tag)) return tag.replace(/籍$/, '');
    return '';
  }
  const name = raw.replace(/^[[【［][^\]】］]*[\]】］]\s*/, '').trim();
  if (CHINESE_AUTHORS.some((a) => name.includes(a))) return '中国';
  return '';
}

const dropNationPrefix = (s) => String(s || '').replace(/^[[【［][^\]】］]*[\]】］]\s*/, '').trim();

/** 搜索：book.douban.com 自动补全接口，返回书名 / 作者 / 年份 / 小封面 */
async function doubanSuggestOnce(q) {
  const url = `https://book.douban.com/j/subject_suggest?q=${encodeURIComponent(q)}`;
  const text = await doubanGet(url);
  let arr;
  try {
    arr = JSON.parse(text);
  } catch {
    throw new Error('豆瓣搜索返回的不是 JSON（可能被限流）');
  }
  if (!Array.isArray(arr)) throw new Error('豆瓣搜索没有返回列表');

  return arr
    .filter((it) => it && it.type === 'b' && it.id && it.title)
    .slice(0, 8)
    .map((it) => ({
      id: String(it.id),
      title: String(it.title).trim(),
      author: dropNationPrefix(it.author_name),
      nationality: nationalityOf(it.author_name),
      year: String(it.year || '').trim(),
      cover: String(it.pic || '').replace(/\/s\/public\//, '/l/public/'),
      url: `https://book.douban.com/subject/${it.id}/`,
    }));
}

/**
 * 豆瓣的补全接口对「书名 + 作者」这种写法很挑，查不到就退一步只留书名。
 * 「活着 余华」→ 先用整串，没结果再用「活着」。
 */
async function doubanSearch(q) {
  const tries = [q];
  const parts = q.split(/[\s　·|]+/).filter(Boolean);
  if (parts.length > 1) tries.push(parts[0]);

  for (const t of tries) {
    const items = await doubanSuggestOnce(t);
    if (items.length) return items;
  }
  return [];
}

/** 详情：解析 subject 页的信息表 / 封面 / 内容简介 */
async function doubanDetail(id) {
  if (!/^\d+$/.test(String(id))) throw new Error('豆瓣条目 id 不合法');
  if (doubanDetailCache.has(id)) return doubanDetailCache.get(id);

  const html = await doubanGet(`https://book.douban.com/subject/${id}/`);
  if (html.includes('异常请求') || html.length < 5000) throw new Error('豆瓣页面异常，可能被限流了');

  /** 「<span class="pl">标签</span>: 值<br>」，冒号可能在 span 里也可能在外面 */
  const field = (label) => {
    const re = new RegExp(
      `<span class="pl">\\s*${label}\\s*[:：]?\\s*<\\/span>[:：]?[\\s\\S]{0,500}?<br\\s*\\/?>`
    );
    const hit = html.match(re);
    if (!hit) return '';
    const val = hit[0].replace(/<span class="pl">[\s\S]*?<\/span>[:：]?/, '');
    const links = [...val.matchAll(/<a [^>]*>([\s\S]*?)<\/a>/g)].map((x) => stripTags(x[1]));
    return (links.length ? links.join(' / ') : stripTags(val)).replace(/^[:：]\s*/, '').trim();
  };

  const rawTitle =
    (html.match(/property="v:itemreviewed">([\s\S]*?)<\/span>/) || [])[1] ||
    (html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] ||
    '';
  const title = stripTags(rawTitle).replace(/\s*[（(]豆瓣[）)]$/, '').trim();

  const authorText = field('作者');
  const cover =
    ((html.match(/id="mainpic"[\s\S]{0,400}?href="(https:\/\/[^"]+\.jpg)"/) || [])[1] ||
      (html.match(/id="mainpic"[\s\S]{0,600}?<img src="(https:\/\/[^"]+\.jpg)"/) || [])[1] ||
      '').replace(/\/s\/public\//, '/l/public/');

  /** 内容简介：优先「展开全部」后的完整版，别串到作者简介 */
  let intro = '';
  const start = html.search(/id="link-report"/);
  if (start > -1) {
    const region = html.slice(start, start + 8000);
    const allIdx = region.indexOf('class="all hidden"');
    let chunk = allIdx > -1 ? region.slice(allIdx) : region;
    const stop = chunk.search(/<h2|作者简介/);
    if (stop > -1) chunk = chunk.slice(0, stop);
    intro = [...chunk.replace(/<style[\s\S]*?<\/style>/gi, '').matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)]
      .map((m) => stripTags(m[1]))
      .filter((t) => t && !/展开全部/.test(t) && !/^页面:.*(出版|平装)/.test(t))
      .join('\n\n')
      .replace(/(…|\.\.\.)$/, '')
      .trim();
  }

  const detail = {
    id: String(id),
    title,
    author: dropNationPrefix(authorText),
    nationality: nationalityOf(authorText),
    translator: field('译者'),
    publisher: field('出版社'),
    year: (field('出版时间') || field('出版年')).match(/\d{4}/)?.[0] || '',
    pages: (field('页数').match(/\d+/) || [''])[0],
    isbn: field('ISBN'),
    price: field('定价'),
    intro,
    cover,
    url: `https://book.douban.com/subject/${id}/`,
  };

  doubanDetailCache.set(id, detail);
  return detail;
}

/** 封面只允许从豆瓣图床下载，避免被当成任意 URL 的代理 */
function assertDoubanImage(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('封面地址不合法');
  }
  if (u.protocol !== 'https:' || !/(^|\.)doubanio\.com$/.test(u.hostname)) {
    throw new Error('只支持从豆瓣图床下载封面');
  }
  return u.href;
}

async function handleBookCover(req, url) {
  const slug = sanitizeSlug(url.searchParams.get('slug') || '') || `book-${stampKey()}`;
  let buf;
  let ext = (url.searchParams.get('ext') || 'webp').toLowerCase().replace(/[^a-z0-9]/g, '') || 'webp';

  const remote = url.searchParams.get('url');
  if (remote) {
    const target = assertDoubanImage(remote);
    const res = await fetch(target, {
      headers: { 'User-Agent': DOUBAN_UA, Referer: 'https://book.douban.com/' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`封面下载失败 ${res.status}`);
    const type = res.headers.get('content-type') || '';
    buf = Buffer.from(await res.arrayBuffer());
    if (/png/.test(type)) ext = 'png';
    else if (/webp/.test(type)) ext = 'webp';
    else ext = 'jpg';
  } else {
    buf = await readBody(req, MAX_UPLOAD);
  }

  if (!buf || !buf.length) throw new Error('封面是空的');
  if (buf.length > MAX_UPLOAD) throw new Error('封面太大');

  await fs.mkdir(BOOK_COVER_DIR, { recursive: true });
  for (const old of ['webp', 'jpg', 'png']) {
    if (old === ext) continue;
    await fs.rm(path.join(BOOK_COVER_DIR, `${slug}.${old}`), { force: true });
  }
  const file = path.join(BOOK_COVER_DIR, `${slug}.${ext}`);
  await fs.writeFile(file, buf);

  return { url: `/images/books/${slug}.${ext}`, bytes: buf.length };
}

async function listType(type) {
  const dir = DIRS[type].content;
  let files = [];
  try {
    files = await fs.readdir(dir);
  } catch {
    return [];
  }

  const items = [];
  for (const f of files) {
    if (!/\.mdx?$/.test(f)) continue;
    let data = {};
    try {
      ({ data } = parseFrontmatter(await fs.readFile(path.join(dir, f), 'utf8')));
    } catch {
      /* 读不了的跳过 */
    }
    const pub = String(data.pubDate || '');
    items.push({
      type,
      filename: f,
      id: f.replace(/\.mdx?$/, ''),
      title: type === 'post' ? data.title || f : data.category || '说说',
      summary: type === 'post' ? data.description || '' : '',
      category: data.category || '',
      imageCount: Array.isArray(data.images) ? data.images.length : 0,
      pubDate: pub.slice(0, 16),
      draft: data.draft === true,
    });
  }

  return items.sort((a, b) => (b.pubDate || '').localeCompare(a.pubDate || ''));
}

/* ------------------------------------------------------------------ */
/* git                                                                 */
/* ------------------------------------------------------------------ */

function run(cmd, args, timeout = 180000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd: ROOT, timeout, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err?.code ?? 0, stdout: stdout || '', stderr: stderr || '', error: err?.message || '' });
    });
  });
}

async function gitSummary() {
  const branch = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], 10000);
  const status = await run('git', ['status', '--porcelain'], 10000);
  const ahead = await run('git', ['rev-list', '--count', '@{u}..HEAD'], 10000);
  const lines = status.stdout.split(/\r?\n/).filter(Boolean);
  return {
    branch: branch.ok ? branch.stdout.trim() : '—',
    dirty: lines.length,
    ahead: ahead.ok ? Number(ahead.stdout.trim()) || 0 : 0,
    files: lines.slice(0, 8),
  };
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

function json(res, code, payload) {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
  });
  res.end(buf);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error(`内容超过 ${Math.round(limit / 1024 / 1024)}MB 上限`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

const PUBLIC_DIR = path.join(ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const candidates = [path.join(UI_DIR, rel), path.join(PUBLIC_DIR, rel)];
  for (const file of candidates) {
    const norm = path.normalize(file);
    const allowed = norm.startsWith(UI_DIR) || norm.startsWith(PUBLIC_DIR);
    if (!allowed) continue;
    try {
      const buf = await fs.readFile(file);
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] || 'application/octet-stream',
        'content-length': buf.length,
        'cache-control': 'no-store',
      });
      res.end(buf);
      return;
    } catch {
      /* 试下一个 */
    }
  }
  res.writeHead(404).end('not found');
}

function sanitizeSlug(input) {
  return String(input || '')
    .trim()
    .toLowerCase()
    .replace(/['"]/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function asciiSlug(input) {
  const s = String(input || '')
    .trim()
    .toLowerCase()
    .replace(/['"]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s;
}

async function handleUpload(req, url) {
  const type = url.searchParams.get('type') === 'post' ? 'post' : 'note';
  const slug = sanitizeSlug(url.searchParams.get('slug') || 'img') || 'img';
  const ext = (url.searchParams.get('ext') || 'webp').toLowerCase().replace(/[^a-z0-9]/g, '') || 'webp';
  const buf = await readBody(req, MAX_UPLOAD);
  if (!buf.length) throw new Error('空文件');

  const dir = type === 'post' ? path.join(DIRS.post.images, slug) : DIRS.note.images;
  await fs.mkdir(dir, { recursive: true });

  const stamp = stampKey();
  let n = 1;
  let name;
  do {
    name = `${stamp}-${slug}-${pad(n)}.${ext}`;
    n += 1;
  } while (await exists(path.join(dir, name)));

  await fs.writeFile(path.join(dir, name), buf);

  const rel = '/' + path.relative(path.join(ROOT, 'public'), path.join(dir, name)).split(path.sep).join('/');
  return { url: rel, bytes: buf.length };
}

async function handleAvatar(req, url) {
  const ext = (url.searchParams.get('ext') || 'webp').toLowerCase().replace(/[^a-z0-9]/g, '') || 'webp';
  const buf = await readBody(req, MAX_UPLOAD);
  if (!buf.length) throw new Error('空文件');

  const dir = path.join(ROOT, 'public/images/avatar');
  await fs.mkdir(dir, { recursive: true });

  const name = `avatar-${Date.now()}.${ext}`;
  await fs.writeFile(path.join(dir, name), buf);

  return { url: `/images/avatar/${name}`, bytes: buf.length };
}

/** 这张图是否还被别的 md 引用（删除说说时避免误删共用图） */
async function isReferencedElsewhere(imgPath, exceptFile) {
  for (const type of ['note', 'post']) {
    const dir = DIRS[type].content;
    let files = [];
    try {
      files = await fs.readdir(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!/\.mdx?$/.test(f) || f === exceptFile) continue;
      try {
        if ((await fs.readFile(path.join(dir, f), 'utf8')).includes(imgPath)) return true;
      } catch {
        /* 跳过 */
      }
    }
  }
  return false;
}

async function handleDelete(payload) {
  const type = payload.type === 'post' ? 'post' : 'note';
  const filename = path.basename(String(payload.filename || ''));
  const dir = DIRS[type].content;
  const file = path.join(dir, filename);

  if (!filename || !/\.mdx?$/.test(filename) || !file.startsWith(dir)) throw new Error('文件名不合法');
  if (!(await exists(file))) throw new Error('文件不存在');

  const { data } = parseFrontmatter(await fs.readFile(file, 'utf8'));

  const now = new Date();
  const stamp = `${stampKey(now)}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const trashDir = path.join(ROOT, '.trash', stamp);
  await fs.mkdir(trashDir, { recursive: true });
  await fs.rename(file, path.join(trashDir, filename));

  // 配图一起移入回收站，但仍被其他内容引用的图保留
  const moved = [];
  for (const img of Array.isArray(data.images) ? data.images : []) {
    if (typeof img !== 'string' || !img.startsWith('/images/')) continue;
    if (await isReferencedElsewhere(img, filename)) continue;
    const src = path.join(ROOT, 'public', img.slice(1));
    if (!(await exists(src))) continue;
    const dest = path.join(trashDir, 'images', path.basename(src));
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.rename(src, dest);
    moved.push(img);
  }

  return {
    ok: true,
    trashed: path.relative(ROOT, trashDir).split(path.sep).join('/'),
    images: moved,
  };
}

async function handleSave(payload) {
  const type = payload.type === 'post' ? 'post' : 'note';
  const d = payload.data || {};
  const body = payload.body || '';
  const dir = DIRS[type].content;
  await fs.mkdir(dir, { recursive: true });

  const editing = Boolean(payload.filename);
  let filename = payload.filename;

  if (!filename) {
    if (type === 'note') {
      const stamp = (d.pubDate || '').slice(0, 10) || dateKey();
      const clock = (d.pubDate || '').slice(11, 16).replace(':', '') || timeKey();
      const tail = sanitizeSlug(d.slug) || clock;
      filename = `${stamp}-${tail}.md`;
    } else {
      filename = `${asciiSlug(d.slug) || `post-${stampKey()}`}.md`;
    }

    // 不覆盖已有文件
    const base = filename.replace(/\.md$/, '');
    let i = 2;
    while (await exists(path.join(dir, filename))) {
      filename = `${base}-${i}.md`;
      i += 1;
    }
  }

  if (!/\.mdx?$/.test(filename)) filename += '.md';

  const md = type === 'note' ? buildNoteMd(d, body) : buildPostMd(d, body);
  await fs.writeFile(path.join(dir, filename), md, 'utf8');

  return {
    filename,
    id: filename.replace(/\.mdx?$/, ''),
    path: path.relative(ROOT, path.join(dir, filename)).split(path.sep).join('/'),
    created: !editing,
  };
}

async function handlePublish(payload) {
  const message = (payload.message || '').trim() || `content: 更新内容 ${new Date().toLocaleString('zh-CN')}`;
  const log = [];

  const add = await run('git', ['add', '-A']);
  log.push(add.stdout + add.stderr);
  if (!add.ok) return { ok: false, step: 'git add', output: log.join('\n') };

  const staged = await run('git', ['diff', '--cached', '--quiet']);
  if (staged.ok) {
    return { ok: true, step: 'noop', output: '没有需要提交的改动。' };
  }

  const commit = await run('git', ['commit', '-m', message]);
  log.push(commit.stdout + commit.stderr);
  if (!commit.ok) return { ok: false, step: 'git commit', output: log.join('\n') };

  const push = await run('git', ['push'], 240000);
  log.push(push.stdout + push.stderr);
  if (!push.ok) return { ok: false, step: 'git push', output: log.join('\n') };

  return { ok: true, step: 'done', output: log.join('\n').trim() };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;

  try {
    if (req.method === 'GET' && p === '/api/list') {
      const [notes, posts, categories, defaultAuthor, git] = await Promise.all([
        listType('note'),
        listType('post'),
        readCategories(),
        readDefaultAuthor(),
        gitSummary(),
      ]);
      return json(res, 200, { notes, posts, categories, defaultAuthor, git });
    }

    if (req.method === 'GET' && p === '/api/item') {
      const type = url.searchParams.get('type') === 'post' ? 'post' : 'note';
      const filename = path.basename(url.searchParams.get('filename') || '');
      const file = path.join(DIRS[type].content, filename);
      if (!filename || !file.startsWith(DIRS[type].content)) return json(res, 400, { error: '文件名不合法' });
      const raw = await fs.readFile(file, 'utf8');
      const { data, body } = parseFrontmatter(raw);
      return json(res, 200, { filename, data, body });
    }

    if (req.method === 'POST' && p === '/api/upload') {
      return json(res, 200, await handleUpload(req, url));
    }

    if (req.method === 'POST' && p === '/api/avatar') {
      return json(res, 200, await handleAvatar(req, url));
    }

    if (req.method === 'POST' && p === '/api/delete') {
      return json(res, 200, await handleDelete(await readJson(req)));
    }

    if (req.method === 'POST' && p === '/api/save') {
      return json(res, 200, await handleSave(await readJson(req)));
    }

    if (req.method === 'POST' && p === '/api/publish') {
      return json(res, 200, await handlePublish(await readJson(req)));
    }

    if (req.method === 'GET' && p === '/api/site') {
      return json(res, 200, await readSite());
    }

    if (req.method === 'POST' && p === '/api/site') {
      return json(res, 200, await handleSiteSave(await readJson(req)));
    }

    if (req.method === 'GET' && p === '/api/books') {
      return json(res, 200, { books: await readBooks() });
    }

    if (req.method === 'POST' && p === '/api/books') {
      return json(res, 200, await handleBooksSave(await readJson(req)));
    }

    /* 豆瓣查询：?q= 书名 → 候选；?id= 条目 → 详情 */
    if (req.method === 'GET' && p === '/api/douban') {
      const id = (url.searchParams.get('id') || '').trim();
      if (id) return json(res, 200, { book: await doubanDetail(id) });

      const q = (url.searchParams.get('q') || '').trim();
      if (!q) return json(res, 400, { error: '请填写书名或豆瓣链接' });

      // 直接贴豆瓣链接也能用
      const fromUrl = q.match(/subject\/(\d+)/);
      if (fromUrl) return json(res, 200, { book: await doubanDetail(fromUrl[1]) });

      return json(res, 200, { items: await doubanSearch(q) });
    }

    /* 封面：GET 从豆瓣图床拉（?url=），POST 传浏览器压好的文件 */
    if ((req.method === 'POST' || req.method === 'GET') && p === '/api/bookcover') {
      return json(res, 200, await handleBookCover(req, url));
    }

    if (req.method === 'GET' && p === '/api/git') {
      return json(res, 200, await gitSummary());
    }

    if (req.method === 'GET') return serveStatic(res, p);

    return json(res, 405, { error: '不支持的方法' });
  } catch (err) {
    return json(res, 500, { error: err?.message || String(err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n  写作台已启动  →  http://${HOST}:${PORT}\n`);
  console.log(`  仓库目录      ${ROOT}`);
  console.log(`  说说          src/content/notes/`);
  console.log(`  文章          src/content/blog/`);
  console.log(`  图片          public/images/notes/  ·  public/images/blog/\n`);
  console.log('  写完点「保存并发布」，会自动 git commit + push。Ctrl+C 退出。\n');
});
