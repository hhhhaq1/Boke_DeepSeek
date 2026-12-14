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
  text: path.join(ROOT, 'src/data/site-text.json'),
  filter: path.join(ROOT, 'src/data/comment-filter.json'),
};

/** GitHub token / 评论审核记录（本地文件，不进仓库） */
const TOKEN_FILE = path.join(ROOT, '.studio-token.json');
const REVIEW_FILE = path.join(ROOT, '.local/studio-comments.json');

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

  // 网易云抓来的歌（首页暂时只读 artists / desc，这里留着备用）
  const tracks = [];
  for (const t of Array.isArray(d.listening?.tracks) ? d.listening.tracks : []) {
    const name = String(t?.name || '').trim().slice(0, 80);
    if (!name) continue;
    tracks.push({
      id: String(t?.id || '').slice(0, 30),
      name,
      artist: String(t?.artist || '').slice(0, 60),
      album: String(t?.album || '').slice(0, 60),
      cover: String(t?.cover || '').slice(0, 220),
      url: String(t?.url || '').slice(0, 220),
    });
    if (tracks.length >= 20) break;
  }

  // 不再写 reading：在读的书已经并入 src/data/books.json
  return {
    playing: { games },
    listening: {
      desc: String(d.listening?.desc || '').trim().slice(0, 80),
      artists,
      ...(tracks.length ? { tracks } : {}),
    },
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
  const log = await run('git', ['log', '-n', '5', '--pretty=%h\u001f%s\u001f%ar'], 10000);
  const lines = status.stdout.split(/\r?\n/).filter(Boolean);
  const recent = log.ok
    ? log.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => {
          const [sha, subject, when] = l.split('\u001f');
          return { sha: sha || '', subject: subject || '', when: when || '' };
        })
    : [];
  return {
    branch: branch.ok ? branch.stdout.trim() : '—',
    dirty: lines.length,
    ahead: ahead.ok ? Number(ahead.stdout.trim()) || 0 : 0,
    files: lines.slice(0, 8),
    recent,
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

/* ------------------------------------------------------------------ */
/* 页面文案：src/data/site-text.json                                    */
/* ------------------------------------------------------------------ */

/** 每段的字段与长度上限；since 是数字，bio / contactNote 允许多行 */
const TEXT_SHAPE = {
  site: { title: 60, heading: 40, description: 80, author: 20, since: 4 },
  about: { bio: 400, timelineTitle: 30, contactTitle: 20, contactNote: 200, quote: 80 },
  posts: { title: 20, sub: 80 },
  notes: { title: 20, sub: 120 },
  notFound: { desc: 120 },
};

async function readSiteText() {
  try {
    const raw = JSON.parse(await fs.readFile(SITE_FILES.text, 'utf8'));
    if (raw && typeof raw === 'object') return raw;
  } catch {
    /* 文件还不存在时给一份空壳，面板照样能填 */
  }
  return { site: {}, about: {}, posts: {}, notes: {}, notFound: {} };
}

function cleanSiteText(input) {
  const d = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const [section, fields] of Object.entries(TEXT_SHAPE)) {
    const src = d[section] && typeof d[section] === 'object' ? d[section] : {};
    out[section] = {};
    for (const [key, max] of Object.entries(fields)) {
      if (key === 'since') {
        const n = Math.round(Number(src[key]));
        out[section][key] = Number.isFinite(n) && n > 1900 && n < 3000 ? n : new Date().getFullYear();
      } else if (key === 'bio' || key === 'contactNote') {
        out[section][key] = multiLine(src[key], max);
      } else {
        out[section][key] = oneLine(src[key], max);
      }
    }
  }
  return out;
}

async function handleTextSave(payload) {
  const text = cleanSiteText(payload?.text ?? payload);
  await fs.mkdir(path.dirname(SITE_FILES.text), { recursive: true });
  await fs.writeFile(SITE_FILES.text, `${JSON.stringify(text, null, 2)}\n`, 'utf8');
  return { ok: true, text };
}

/* ------------------------------------------------------------------ */
/* 评论词库：src/data/comment-filter.json                               */
/* ------------------------------------------------------------------ */

const DEFAULT_MARKER = '【此评论已被站长隐藏】';

async function readCommentFilter() {
  try {
    const obj = JSON.parse(await fs.readFile(SITE_FILES.filter, 'utf8'));
    return {
      hideMarker: oneLine(obj?.hideMarker, 40) || DEFAULT_MARKER,
      words: Array.isArray(obj?.words) ? obj.words.map((w) => oneLine(w, 20)).filter(Boolean) : [],
    };
  } catch {
    return { hideMarker: DEFAULT_MARKER, words: [] };
  }
}

function cleanCommentFilter(input) {
  const words = [];
  for (const raw of Array.isArray(input?.words) ? input.words : []) {
    const w = oneLine(raw, 20);
    if (!w || w === DEFAULT_MARKER) continue;
    if (words.some((x) => x.toLowerCase() === w.toLowerCase())) continue;
    words.push(w);
  }
  return {
    hideMarker: oneLine(input?.hideMarker, 40) || DEFAULT_MARKER,
    words: words.slice(0, 120),
  };
}

async function handleFilterSave(payload) {
  const filter = cleanCommentFilter(payload?.filter ?? payload);
  await fs.mkdir(path.dirname(SITE_FILES.filter), { recursive: true });
  await fs.writeFile(SITE_FILES.filter, `${JSON.stringify(filter, null, 2)}\n`, 'utf8');
  return { ok: true, filter };
}

/* ------------------------------------------------------------------ */
/* 图片库：public/images + 站点级单图                                    */
/* ------------------------------------------------------------------ */

const IMAGE_GROUPS = [
  { key: 'hero', label: '首页背景', dir: 'public/images/hero' },
  { key: 'notes', label: '说说的配图', dir: 'public/images/notes' },
  { key: 'blog', label: '文章的配图', dir: 'public/images/blog' },
  { key: 'books', label: '书籍封面', dir: 'public/images/books' },
  { key: 'avatar', label: '头像', dir: 'public/images/avatar' },
];

const IMAGE_TARGETS = {
  'hero-day': { file: 'public/images/hero/hero-day.webp', label: '日间首页背景' },
  'hero-night': { file: 'public/images/hero/hero-night.webp', label: '夜间首页背景' },
  avatar: { file: 'public/head.jpg', label: '站点头像（/head.jpg）' },
};

let sharpCache;

async function getSharp() {
  if (sharpCache === undefined) {
    try {
      sharpCache = (await import('sharp')).default;
    } catch {
      sharpCache = null;
    }
  }
  return sharpCache;
}

/** 把任意图片转成目标格式的 Buffer；缺 sharp 时返回 null */
async function convertImage(buf, format, maxEdge = 2000) {
  const sharp = await getSharp();
  if (!sharp) return null;
  const base = sharp(buf).rotate().resize({
    width: maxEdge,
    height: maxEdge,
    fit: 'inside',
    withoutEnlargement: true,
  });
  return format === 'jpeg' ? base.jpeg({ quality: 88 }).toBuffer() : base.webp({ quality: 86 }).toBuffer();
}

function publicUrlToPath(url) {
  const clean = String(url || '').split('?')[0];
  if (!clean.startsWith('/')) throw new Error('图片地址不合法');
  const abs = path.join(ROOT, 'public', clean.replace(/^\/+/, ''));
  if (!abs.startsWith(path.join(ROOT, 'public'))) throw new Error('图片地址不合法');
  return abs;
}

async function walkImages(dir, depth = 0) {
  const out = [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < 1) out.push(...(await walkImages(abs, depth + 1)));
      continue;
    }
    if (!/\.(webp|jpg|jpeg|png|gif|avif)$/i.test(e.name)) continue;
    try {
      const st = await fs.stat(abs);
      out.push({
        url: '/' + path.relative(path.join(ROOT, 'public'), abs).split(path.sep).join('/'),
        name: e.name,
        bytes: st.size,
        mtime: st.mtimeMs,
      });
    } catch {
      /* 读不到就跳过 */
    }
  }
  return out;
}

async function listImages() {
  const groups = [];
  for (const g of IMAGE_GROUPS) {
    const items = await walkImages(path.join(ROOT, g.dir));
    items.sort((a, b) => b.mtime - a.mtime);
    groups.push({ key: g.key, label: g.label, items });
  }

  const singles = [];
  for (const [name, label] of [
    ['bg.jpg', '日间底图 public/bg.jpg'],
    ['head.jpg', '站点头像 public/head.jpg'],
  ]) {
    try {
      const st = await fs.stat(path.join(ROOT, 'public', name));
      singles.push({ url: `/${name}`, name, label, bytes: st.size, mtime: st.mtimeMs });
    } catch {
      /* 没有就算了 */
    }
  }
  return { groups, singles };
}

async function handleImageUpload(req, url) {
  const group = IMAGE_GROUPS.find((g) => g.key === url.searchParams.get('group')) ?? IMAGE_GROUPS[0];
  const ext = (url.searchParams.get('ext') || 'webp').toLowerCase().replace(/[^a-z0-9]/g, '') || 'webp';
  const buf = await readBody(req, MAX_UPLOAD);
  if (!buf.length) throw new Error('空文件');

  const dir = path.join(ROOT, group.dir);
  await fs.mkdir(dir, { recursive: true });

  const name = `${stampKey()}-${group.key}.${ext}`;
  await fs.writeFile(path.join(dir, name), buf);
  const relPath = path.relative(path.join(ROOT, 'public'), path.join(dir, name)).split(path.sep).join('/');
  return { ok: true, url: `/${relPath}`, bytes: buf.length };
}

async function handleImageSet(payload) {
  const target = IMAGE_TARGETS[payload?.target];
  if (!target) throw new Error('未知的图片位置');

  const srcAbs = publicUrlToPath(payload?.url);
  const buf = await fs.readFile(srcAbs);
  const destAbs = path.join(ROOT, target.file);
  const destIsWebp = destAbs.endsWith('.webp');
  const srcIsWebp = srcAbs.endsWith('.webp');

  let out = buf;
  if (destIsWebp && !srcIsWebp) out = await convertImage(buf, 'webp', 2400);
  if (!destIsWebp && srcIsWebp) out = await convertImage(buf, 'jpeg', 1600);
  if (!out) throw new Error('这张图的格式需要转换，但当前没装 sharp，请换成 webp 图再试');

  await fs.mkdir(path.dirname(destAbs), { recursive: true });
  await fs.writeFile(destAbs, out);
  return { ok: true, target: payload.target, label: target.label, bytes: out.length };
}

async function handleImageDelete(payload) {
  const abs = publicUrlToPath(payload?.url);
  const rel = path.relative(path.join(ROOT, 'public'), abs).split(path.sep).join('/');
  if (['bg.jpg', 'head.jpg', 'favicon.svg'].includes(rel)) {
    throw new Error('这张是站点在用的图，不能直接删，先换掉再删');
  }
  if (!(await exists(abs))) throw new Error('文件不存在');
  await fs.unlink(abs);
  return { ok: true, url: payload.url };
}

/* ------------------------------------------------------------------ */
/* 评论管理：直连仓库 Issues（需要本地 token）                            */
/* ------------------------------------------------------------------ */

const DEFAULT_REPO = 'hhhhaq1/Boke_DeepSeek';
let repoCache;

async function repoSlug() {
  if (repoCache) return repoCache;
  repoCache = DEFAULT_REPO;
  try {
    const r = await run('git', ['remote', 'get-url', 'origin']);
    const m = String(r.stdout || '').match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\s*$/m);
    if (m) repoCache = `${m[1]}/${m[2]}`;
  } catch {
    /* 用默认仓库 */
  }
  return repoCache;
}

async function readToken() {
  try {
    const obj = JSON.parse(await fs.readFile(TOKEN_FILE, 'utf8'));
    return String(obj?.token || '').trim();
  } catch {
    return '';
  }
}

async function ghRaw(pathname, token, init = {}) {
  const res = await fetch(`https://api.github.com${pathname}`, {
    method: init.method || 'GET',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'user-agent': 'boke-studio',
      'x-github-api-version': '2022-11-28',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
    body: init.body,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GitHub ${res.status}：${text.replace(/\s+/g, ' ').slice(0, 160)}`);
  return text ? JSON.parse(text) : {};
}

async function gh(pathname, init) {
  const token = await readToken();
  if (!token) {
    const err = new Error('还没配置 GitHub Token');
    err.needToken = true;
    throw err;
  }
  return ghRaw(pathname, token, init);
}

async function handleTokenSave(payload) {
  const token = String(payload?.token || '').trim();
  if (!/^[A-Za-z0-9_-]{20,}$/.test(token)) throw new Error('Token 格式不对（应为 github_pat_… 或 ghp_…）');
  const me = await ghRaw('/user', token);
  await fs.writeFile(
    TOKEN_FILE,
    `${JSON.stringify({ token, login: me.login, savedAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8'
  );
  return { ok: true, login: me.login };
}

async function readTokenInfo() {
  try {
    const obj = JSON.parse(await fs.readFile(TOKEN_FILE, 'utf8'));
    return { hasToken: Boolean(obj?.token), login: obj?.login || '' };
  } catch {
    return { hasToken: false, login: '' };
  }
}

async function readReview() {
  try {
    const obj = JSON.parse(await fs.readFile(REVIEW_FILE, 'utf8'));
    return {
      approved: obj?.approved && typeof obj.approved === 'object' ? obj.approved : {},
      backup: obj?.backup && typeof obj.backup === 'object' ? obj.backup : {},
    };
  } catch {
    return { approved: {}, backup: {} };
  }
}

async function writeReview(review) {
  await fs.mkdir(path.dirname(REVIEW_FILE), { recursive: true });
  await fs.writeFile(REVIEW_FILE, `${JSON.stringify(review, null, 2)}\n`, 'utf8');
}

const COMMENT_HEAD_RE = /^作者：([^\n]{1,40})\n时间：([^\n]{1,40})\n\n([\s\S]*)$/;

function parseCommentBody(body) {
  const raw = String(body || '');
  const m = raw.match(COMMENT_HEAD_RE);
  if (m) return { author: m[1].trim(), createdAt: m[2].trim(), content: m[3].trim() };
  return { author: '', createdAt: '', content: raw.trim() };
}

async function listComments() {
  const repo = await repoSlug();
  const filter = await readCommentFilter();
  const review = await readReview();
  const marker = filter.hideMarker;
  const words = filter.words.map((w) => w.toLowerCase());

  const issues = await gh(`/repos/${repo}/issues?state=all&per_page=100&sort=created&direction=desc`);
  const ours = (Array.isArray(issues) ? issues : []).filter(
    (it) => !it.pull_request && String(it.title || '').startsWith('comment:')
  );

  const list = [];
  for (const it of ours) {
    const slug = String(it.title).slice('comment:'.length);
    let comments = [];
    try {
      comments = await gh(`/repos/${repo}/issues/${it.number}/comments?per_page=100`);
    } catch {
      continue;
    }
    for (const c of comments) {
      const parsed = parseCommentBody(c.body);
      const content = parsed.content;
      const id = String(c.id);
      list.push({
        id,
        issue: it.number,
        slug,
        author: parsed.author || c.user?.login || 'GitHub 用户',
        createdAt: parsed.createdAt || c.created_at || '',
        content,
        preview: content.slice(0, 120),
        links: (content.match(/https?:\/\//g) || []).length,
        hitWords: words.filter((w) => content.toLowerCase().includes(w)),
        long: content.length > 300,
        hidden: content.includes(marker),
        approved: Boolean(review.approved[id]),
        canRestore: Boolean(review.backup[id]),
        url: c.html_url || '',
      });
    }
  }

  list.sort((a, b) => new Date(b.createdAt).valueOf() - new Date(a.createdAt).valueOf());
  return list;
}

async function handleCommentAction(payload) {
  const action = String(payload?.action || '');
  const ids = (Array.isArray(payload?.ids) ? payload.ids : []).map((v) => String(v)).filter(Boolean);
  if (!ids.length) throw new Error('没有选中评论');

  const repo = await repoSlug();
  const filter = await readCommentFilter();
  const review = await readReview();
  const done = [];

  for (const id of ids) {
    if (action === 'approve') {
      review.approved[id] = new Date().toISOString();
      done.push(id);
      continue;
    }
    if (action === 'unapprove') {
      delete review.approved[id];
      done.push(id);
      continue;
    }
    if (action === 'hide') {
      const cur = await gh(`/repos/${repo}/issues/comments/${id}`);
      if (!review.backup[id]) review.backup[id] = String(cur.body || '');
      const parsed = parseCommentBody(cur.body);
      const body = `作者：${parsed.author || '读者'}\n时间：${parsed.createdAt || new Date().toISOString()}\n\n${filter.hideMarker}\n`;
      await gh(`/repos/${repo}/issues/comments/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ body }),
      });
      done.push(id);
      continue;
    }
    if (action === 'restore') {
      const original = review.backup[id];
      if (!original) throw new Error('这条没有本地备份，无法恢复');
      await gh(`/repos/${repo}/issues/comments/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ body: original }),
      });
      delete review.backup[id];
      done.push(id);
      continue;
    }
    if (action === 'delete') {
      await gh(`/repos/${repo}/comments/${id}`, { method: 'DELETE' });
      delete review.approved[id];
      delete review.backup[id];
      done.push(id);
      continue;
    }
    throw new Error(`不支持的操作：${action}`);
  }

  await writeReview(review);
  return { ok: true, done, count: done.length };
}

/* ------------------------------------------------------------------ */
/* 网易云：公开歌单（免登录）+ 最近播放（需要本地 Cookie）              */
/* ------------------------------------------------------------------ */

const MUSIC_FILE = path.join(ROOT, '.studio-music.json');
const NETEASE_HEADERS = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  referer: 'https://music.163.com/',
};

async function readMusicCookie() {
  try {
    const obj = JSON.parse(await fs.readFile(MUSIC_FILE, 'utf8'));
    return String(obj?.cookie || '').trim();
  } catch {
    return '';
  }
}

async function handleMusicSave(payload) {
  const cookie = String(payload?.cookie || '')
    .replace(/\s+/g, '')
    .slice(0, 800);
  if (!cookie) {
    await fs.rm(MUSIC_FILE, { force: true });
    return { ok: true, hasCookie: false };
  }
  await fs.writeFile(MUSIC_FILE, JSON.stringify({ cookie }, null, 2), 'utf8');
  return { ok: true, hasCookie: true };
}

function neteaseUserId(input) {
  const s = String(input || '').trim();
  if (!s) throw new Error('先填网易云主页链接或用户 ID');
  const m = s.match(/[?&]id=(\d+)/) || s.match(/user\/(\d+)/) || s.match(/(\d{5,})/);
  if (!m) throw new Error('链接里没找到用户 ID，直接填个人主页地址或数字 ID 都行');
  return m[1];
}

async function neteaseApi(pathname, { cookie = '' } = {}) {
  const res = await fetch(`https://music.163.com${pathname}`, {
    headers: { ...NETEASE_HEADERS, ...(cookie ? { cookie } : {}) },
    signal: AbortSignal.timeout(14000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`网易云 HTTP ${res.status}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('网易云返回的不是 JSON，可能被拦了，稍后再试');
  }
}

const ntArtist = (s) => (s.ar || s.artists || []).map((a) => a.name).join(' / ');

function mapNeteaseTrack(raw) {
  const s = raw.song || raw;
  return {
    id: String(s.id || ''),
    name: String(s.name || '').trim(),
    artist: ntArtist(s),
    album: String((s.al || s.album || {}).name || ''),
    cover: String((s.al || s.album || {}).picUrl || '').replace(/\?.*$/, ''),
    url: s.id ? `https://music.163.com/song?id=${s.id}` : '',
    playCount: Number(raw.playCount || 0) || 0,
  };
}

async function neteasePlaylists(input) {
  const uid = neteaseUserId(input);
  const data = await neteaseApi(`/api/user/playlist?uid=${uid}&limit=60&offset=0`);
  if (data.code !== 200) throw new Error(`网易云返回 ${data.code}：${data.msg || '读不到这个用户'}`);
  const playlists = (data.playlist || []).map((p) => ({
    id: String(p.id),
    name: String(p.name || ''),
    count: Number(p.trackCount || 0),
    cover: String(p.coverImgUrl || '').replace(/\?.*$/, ''),
    creator: String((p.creator || {}).nickname || ''),
  }));
  return { uid, playlists };
}

async function neteasePlaylistTracks(playlistId, limit = 20, cookie = '') {
  const id = String(playlistId || '').replace(/\D/g, '');
  if (!id) throw new Error('缺少歌单 ID');
  const cap = Math.max(1, Math.min(50, limit));

  // 有登录态就整单取，没有登录态只能读到详情里露出的前几首
  if (cookie) {
    try {
      const all = await neteaseApi(`/api/playlist/track/all?id=${id}&limit=${cap}&offset=0`, { cookie });
      if (all.code === 200 && Array.isArray(all.songs) && all.songs.length) {
        return { playlist: { id, name: all.name || '', count: all.songs.length }, tracks: all.songs.map(mapNeteaseTrack) };
      }
    } catch {
      /* 退回详情接口 */
    }
  }

  const data = await neteaseApi(`/api/v6/playlist/detail?id=${id}&n=1000&s=8`);
  if (data.code !== 200) throw new Error(`网易云返回 ${data.code}`);
  const pl = data.playlist || {};
  const tracks = (pl.tracks || []).slice(0, cap).map(mapNeteaseTrack);
  return {
    playlist: { id, name: pl.name || '', count: pl.trackCount || tracks.length },
    tracks,
    limited: tracks.length < cap,
  };
}

async function neteaseRecentTracks(input, cookie, limit = 20) {
  const uid = neteaseUserId(input);
  if (!cookie) return { ok: false, needCookie: true, uid };
  const data = await neteaseApi(`/api/v1/play/record?uid=${uid}&type=1`, { cookie });
  if (data.code !== 200) {
    const msg = data.code === -2 ? 'Cookie 过期或没权限，重新从浏览器里复制一份 MUSIC_U' : `网易云返回 ${data.code}`;
    throw new Error(msg);
  }
  const week = data.allData || data.weekData || [];
  const tracks = week.slice(0, Math.max(1, Math.min(50, limit))).map(mapNeteaseTrack);
  return { ok: true, uid, tracks };
}

/* ------------------------------------------------------------------ */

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

    /* 页面文案 */
    if (req.method === 'GET' && p === '/api/sitetext') {
      return json(res, 200, { text: await readSiteText() });
    }
    if (req.method === 'POST' && p === '/api/sitetext') {
      return json(res, 200, await handleTextSave(await readJson(req)));
    }

    /* 评论词库 */
    if (req.method === 'GET' && p === '/api/commentfilter') {
      return json(res, 200, { filter: await readCommentFilter() });
    }
    if (req.method === 'POST' && p === '/api/commentfilter') {
      return json(res, 200, await handleFilterSave(await readJson(req)));
    }

    /* 图片库 */
    if (req.method === 'GET' && p === '/api/images') {
      return json(res, 200, await listImages());
    }
    if (req.method === 'POST' && p === '/api/images/upload') {
      return json(res, 200, await handleImageUpload(req, url));
    }
    if (req.method === 'POST' && p === '/api/images/set') {
      return json(res, 200, await handleImageSet(await readJson(req)));
    }
    if (req.method === 'POST' && p === '/api/images/delete') {
      return json(res, 200, await handleImageDelete(await readJson(req)));
    }

    /* GitHub token */
    if (req.method === 'GET' && p === '/api/token') {
      return json(res, 200, await readTokenInfo());
    }
    if (req.method === 'POST' && p === '/api/token') {
      return json(res, 200, await handleTokenSave(await readJson(req)));
    }

    /* 评论管理 */
    if (req.method === 'GET' && p === '/api/comments') {
      const info = await readTokenInfo();
      if (!info.hasToken) return json(res, 200, { ok: false, needToken: true });
      const list = await listComments();
      return json(res, 200, { ok: true, list, login: info.login });
    }
    if (req.method === 'POST' && p === '/api/comments/action') {
      return json(res, 200, await handleCommentAction(await readJson(req)));
    }

    /* 网易云 · 在听 */
    if (req.method === 'GET' && p === '/api/music') {
      const cookie = await readMusicCookie();
      return json(res, 200, { hasCookie: Boolean(cookie), cookieTail: cookie ? cookie.slice(-6) : '' });
    }
    if (req.method === 'POST' && p === '/api/music') {
      return json(res, 200, await handleMusicSave(await readJson(req)));
    }
    if (req.method === 'GET' && p === '/api/netease') {
      const mode = url.searchParams.get('mode') || 'playlists';
      if (mode === 'playlists') {
        return json(res, 200, await neteasePlaylists(url.searchParams.get('id')));
      }
      if (mode === 'tracks') {
        const cookie = (await readMusicCookie()) || '';
        return json(
          res,
          200,
          await neteasePlaylistTracks(url.searchParams.get('playlist'), Number(url.searchParams.get('limit')) || 20, cookie)
        );
      }
      if (mode === 'record') {
        const cookie = url.searchParams.get('cookie') || (await readMusicCookie());
        const out = await neteaseRecentTracks(url.searchParams.get('id'), cookie, 20);
        return json(res, 200, out);
      }
      return json(res, 400, { error: `不认识的 mode：${mode}` });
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
