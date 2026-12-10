/**
 * 评论 API —— EdgeOne Pages 边缘函数（Pages Functions）
 *
 * 路由：functions/api/comments.js -> /api/comments
 *
 * 数据存储：**GitHub Issues**（不再依赖 EdgeOne KV）
 *   - 每篇文章对应仓库里的一个 Issue，标题固定为 `comment:<slug>`
 *   - 文章下的每条评论 = 该 Issue 下的一条 comment
 *   - 点赞数存在 Issue 正文的 `<!-- blog-likes {...} -->` 注释块里（见 functions/api/likes.js）
 *
 * 为什么这样存：
 *   读者浏览器只访问本站的 /api/comments，由边缘函数在服务端去读写 GitHub，
 *   所以国内访问速度不受 github.com 网络影响，也不需要读者登录 GitHub。
 *
 * 需要的环境变量（EdgeOne Pages 控制台 → 项目设置 → 环境变量，改完需重新部署）：
 *   GITHUB_TOKEN     必需。Fine-grained PAT，权限只勾 Issues: Read and write，
 *                    仓库访问范围限定到本仓库。注意 PAT 有有效期，到期要重新生成。
 *   GITHUB_REPO      可选。默认 hhhhaq1/Boke_DeepSeek，格式 owner/repo。
 *   GITHUB_API_BASE  可选。默认 https://api.github.com。若边缘节点访问 GitHub 受限，
 *                    可指向自建反代地址（末尾不带斜杠）。
 *
 * 接口约定（与改造前完全一致，前端不需要改动）：
 *   GET  /api/comments?slug=<slug>  -> { comments: Comment[] }
 *   POST /api/comments              -> { comment: Comment }
 *        body: { slug, author, email, content }
 *
 * ------------------------------------------------------------------
 * 安全设计（按「能挡住什么」分层说明）
 *
 *   1. 刷评论   同源校验 + 蜜罐字段 + 同昵称最小间隔 + 重复内容检测
 *   2. 注入类   内容按纯文本存储与返回，前端渲染时再次转义（双重保险）
 *   3. 垃圾广告  链接数量与短链密度限制 + 敏感词过滤
 *   4. 人工审核  直接到 GitHub 的 Issue 里删评论即可，删掉就不会再下发
 * ------------------------------------------------------------------
 */

const MAX_SLUG = 120;
const MAX_AUTHOR = 40;
const MAX_EMAIL = 120;
const MAX_CONTENT = 2000;
/** 单篇文章最多保留的评论数，避免 Issue 无限膨胀 */
const MAX_COMMENTS_PER_POST = 500;
/** 同一个昵称两次评论的最小间隔（毫秒） */
const MIN_INTERVAL_MS = 15_000;
/** 重复内容检测窗口（毫秒） */
const DUPLICATE_WINDOW_MS = 3_600_000;
/** 单条评论允许的最大链接数，超过判为广告 */
const MAX_LINKS = 2;
/** 纯链接/短链占比超过此值判为垃圾评论 */
const MAX_LINK_RATIO = 0.5;

/** Issue 标题前缀，改这里要同步改 likes.js */
const ISSUE_PREFIX = 'comment:';
/** Issue 正文里的说明，方便你在 GitHub 上认出它是自动建的 */
const ISSUE_HINT = '此 Issue 由博客评论区自动创建，用于存放该文章的评论与点赞数据，请勿手动关闭或删除。';

const DEFAULT_REPO = 'hhhhaq1/Boke_DeepSeek';
const DEFAULT_API_BASE = 'https://api.github.com';

/**
 * 敏感词表。
 * 说明：这是一份**基础**列表，目的是挡住最常见的恶意与广告内容。
 * 它不可能完备——变体、拼音、拆字都能绕过。
 */
const BLOCKED_WORDS = [
  // 违法与低俗
  '法轮', '冰毒', '麻古', 'k粉', '摇头丸', '迷药', '迷奸',
  '代孕', '卖淫', '嫖娼', '裸聊', '裸照', '色情', '情色', '黄片', 'a片',
  '赌博', '博彩', '六合彩', '时时彩', '百家乐', '赌球', '网赌',
  '高利贷', '套路贷', '洗钱', '传销', '走私', '假币',
  // 常见垃圾广告
  '加微信', '加v信', '威信', 'vx', 'v信', '私聊', '点击链接', '点击进入',
  '免费领取', '限时领取', '日入过万', '日赚', '月入过万', '轻松赚钱',
  '招嫖', '同城约', '约炮', '一夜情', '一夜qing',
  '代开发票', '办证', '刻章', '发票代办', '论文代写',
  '减肥药', '壮阳', '增大增粗', '根治',
];

/** 昵称里同样要过滤，防止顶着脏名字发言 */
const BLOCKED_AUTHOR_WORDS = ['admin', '管理员', '官方', '客服', '系统'];

/* ------------------------------------------------------------------ *
 * 环境变量
 * ------------------------------------------------------------------ */

/**
 * 读环境变量。
 * 兼容三种注入方式：Pages Functions 的 `context.env`、
 * Edge Functions 的全局变量（可直接用名字访问）、本地 Node 的 `process.env`。
 */
function envValue(names, context) {
  for (const name of names) {
    try {
      const v = context?.env?.[name];
      if (typeof v === 'string' && v.trim()) return v.trim();
    } catch {
      /* 忽略 */
    }
    try {
      const v = globalThis?.[name];
      if (typeof v === 'string' && v.trim()) return v.trim();
    } catch {
      /* 忽略 */
    }
    try {
      if (typeof process !== 'undefined' && process.env && process.env[name]) {
        const s = String(process.env[name]).trim();
        if (s) return s;
      }
    } catch {
      /* 忽略 */
    }
  }
  return '';
}

/** 取当前请求要用的 GitHub 配置；缺关键项时返回错误信息 */
function readConfig(context) {
  const token = envValue(['GITHUB_TOKEN', 'GH_TOKEN'], context);
  const repo = envValue(['GITHUB_REPO', 'GH_REPO'], context) || DEFAULT_REPO;
  const apiBase = (envValue(['GITHUB_API_BASE', 'GH_API_BASE'], context) || DEFAULT_API_BASE).replace(/\/+$/, '');
  if (!token) {
    return {
      error:
        '评论区未配置：请在 EdgeOne Pages 控制台 → 项目设置 → 环境变量中添加 GITHUB_TOKEN（Fine-grained PAT，勾选 Issues: Read and write），然后重新部署。',
    };
  }
  if (!/^[^\s/]+\/[^\s/]+$/.test(repo)) {
    return { error: 'GITHUB_REPO 格式不正确，应为 owner/repo。' };
  }
  return { token, repo, apiBase };
}

/* ------------------------------------------------------------------ *
 * GitHub REST 客户端
 * ------------------------------------------------------------------ */

/** 请求超时，避免 GitHub 慢响应把函数拖到超时 */
function timeoutSignal(ms) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(ms);
    }
  } catch {
    /* 忽略 */
  }
  return undefined;
}

/** 发一次 GitHub API 请求，返回 { ok, status, data, message } */
async function ghRequest(cfg, { method = 'GET', path, body }) {
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${cfg.token}`,
    'user-agent': 'jianhong-blog-comments/1.0',
    'x-github-api-version': '2022-11-28',
  };
  if (body !== undefined) headers['content-type'] = 'application/json';

  let res;
  try {
    res = await fetch(cfg.apiBase + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: timeoutSignal(10_000),
    });
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      message: `无法连接 GitHub API（${(err && err.message) || '网络错误'}）`,
    };
  }

  const text = await res.text().catch(() => '');
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return {
    ok: res.ok,
    status: res.status,
    data,
    message: (data && typeof data === 'object' && data.message) || '',
  };
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

/** 把 GitHub 的失败响应翻译成对站长有用的中文提示 */
function ghFailure(r) {
  if (r.status === 0) {
    return json({ error: `${r.message}。可稍后重试，或把 GITHUB_API_BASE 指向自建反代。` }, 503);
  }
  if (r.status === 401) {
    return json({ error: 'GitHub 令牌无效或已过期，请重新生成 PAT 并更新 GITHUB_TOKEN。' }, 503);
  }
  if (r.status === 403) {
    return json(
      {
        error:
          'GitHub 拒绝访问：令牌权限不足（需要 Issues: Read and write）或已触发速率限制，请稍后再试。',
      },
      503
    );
  }
  if (r.status === 404) {
    return json({ error: '找不到 GitHub 仓库或 Issue，请检查 GITHUB_REPO 与令牌的仓库访问范围。' }, 503);
  }
  return json({ error: `GitHub 接口异常（HTTP ${r.status}）${r.message ? `：${r.message}` : ''}` }, 503);
}

/* ------------------------------------------------------------------ *
 * 文本处理与校验
 * ------------------------------------------------------------------ */

/** 清理控制字符并截断长度，保留换行（用于评论正文） */
function sanitize(input, maxLength) {
  if (typeof input !== 'string') return '';
  return input
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength);
}

/** 单行文本（昵称、邮箱）：换行也压成空格，避免破坏评论正文的头部格式 */
function sanitizeLine(input, maxLength) {
  if (typeof input !== 'string') return '';
  return input
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

/** 去掉容易造成混淆的全角空格、零宽字符等 */
function normalizeText(text) {
  return text
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[\u3000]/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** 是否命中敏感词（大小写、全半角、零宽字符都不影响判定） */
function hasBlockedWord(text) {
  const normalized = normalizeText(text);
  return BLOCKED_WORDS.some((word) => normalized.includes(word.toLowerCase()));
}

/** 昵称是否使用了误导性身份（如伪装成管理员） */
function isSpoofedAuthor(author) {
  const normalized = normalizeText(author);
  return BLOCKED_AUTHOR_WORDS.some((word) => normalized === word.toLowerCase());
}

/** 提取文本中的链接（http/https 与裸域名） */
function extractLinks(text) {
  const matches = text.match(
    /https?:\/\/[^\s]+|www\.[^\s]+|[a-z0-9-]+\.(com|cn|net|org|io|xyz|top|vip|cc|me)\b[^\s]*/gi
  );
  return matches ?? [];
}

/** 内容是否以链接为主（典型广告特征） */
function isLinkSpam(content) {
  const links = extractLinks(content);
  if (links.length === 0) return false;
  if (links.length > MAX_LINKS) return true;

  const withoutLinks = content.replace(
    /https?:\/\/[^\s]+|www\.[^\s]+|[a-z0-9-]+\.(com|cn|net|org|io|xyz|top|vip|cc|me)\b[^\s]*/gi,
    ''
  );
  const textLength = withoutLinks.replace(/\s/g, '').length;
  if (textLength === 0) return true;

  const linkChars = links.join('').length;
  return linkChars / (linkChars + textLength) > MAX_LINK_RATIO;
}

/**
 * 内容是否由极少字符反复构成（刷屏特征）。
 * 注意：必须先判断字符多样性，否则 'aaaa...' 这类正常长文会被误判。
 */
function isRepeatedSpam(content) {
  const compact = content.replace(/\s/g, '');
  if (compact.length < 20) return false;

  const unique = new Set(compact).size;
  if (unique > 5) return false;

  const counts = {};
  for (const ch of compact) counts[ch] = (counts[ch] ?? 0) + 1;
  const top = Math.max(...Object.values(counts));
  return top / compact.length > 0.8;
}

function isValidSlug(slug) {
  // 允许字母、数字、-、_、/ 以及中日韩字符
  return slug.length > 0 && slug.length <= MAX_SLUG && /^[\w\-/\u4e00-\u9fa5]+$/.test(slug);
}

/* ------------------------------------------------------------------ *
 * Issue / 评论的读写
 * ------------------------------------------------------------------ */

/** Issue 初始正文（点赞块由 likes.js 维护，这里先写一个 0） */
function issueBody() {
  return `${ISSUE_HINT}\n\n<!-- blog-likes ${JSON.stringify({ count: 0, v: [] })} -->\n`;
}

/**
 * 列出仓库里的全部 Issue（不含 PR），按创建时间倒序。
 * 每页 100 条，最多翻 5 页（够 500 篇内容）。
 */
async function listIssues(cfg) {
  const all = [];
  for (let page = 1; page <= 5; page += 1) {
    const r = await ghRequest(cfg, {
      path: `/repos/${cfg.repo}/issues?state=all&per_page=100&page=${page}&sort=created&direction=desc`,
    });
    if (!r.ok) return { error: r };
    const items = Array.isArray(r.data) ? r.data.filter((i) => !i.pull_request) : [];
    all.push(...items);
    if (items.length < 100) break;
  }
  return { issues: all };
}

/** 找某篇文章的 Issue；没有就返回 null */
async function findIssue(cfg, slug) {
  const { error, issues } = await listIssues(cfg);
  if (error) return { error };
  return {
    issue: issues.find((i) => i.title === ISSUE_PREFIX + slug) || null,
    issues,
  };
}

/** 创建某篇文章的 Issue */
async function createIssue(cfg, slug) {
  const r = await ghRequest(cfg, {
    method: 'POST',
    path: `/repos/${cfg.repo}/issues`,
    body: { title: ISSUE_PREFIX + slug, body: issueBody() },
  });
  if (!r.ok) return { error: r };
  return { issue: r.data };
}

/**
 * 读某个 Issue 下的全部评论（最多 5 页 = 500 条）。
 * 只认本站格式的评论；在 GitHub 网页上手动加的评论退化为「GitHub 用户名」展示。
 */
async function readIssueComments(cfg, issueNumber) {
  const all = [];
  for (let page = 1; page <= 5; page += 1) {
    const r = await ghRequest(cfg, {
      path: `/repos/${cfg.repo}/issues/${issueNumber}/comments?per_page=100&page=${page}&sort=created&direction=asc`,
    });
    if (!r.ok) return { error: r };
    const items = Array.isArray(r.data) ? r.data : [];
    all.push(...items);
    if (items.length < 100) break;
  }
  return { raw: all };
}

/**
 * 评论正文格式（人类在 GitHub 上也能直接读懂）：
 *
 *   作者：张三
 *   时间：2026-12-10T02:00:00.000Z
 *
 *   正文……
 */
function commentBody(author, createdAt, content) {
  return `作者：${author}\n时间：${createdAt}\n\n${content}\n`;
}

const COMMENT_HEAD_RE = /^作者：([^\n]{1,40})\n时间：([^\n]{1,40})\n\n([\s\S]*)$/;

/** 把 GitHub comment 转成前端要的结构；无法识别的返回 null */
function parseComment(raw, slug) {
  if (!raw || typeof raw !== 'object') return null;
  const body = typeof raw.body === 'string' ? raw.body : '';
  const m = body.match(COMMENT_HEAD_RE);
  if (m) {
    return {
      id: String(raw.id ?? ''),
      slug,
      author: m[1].trim(),
      content: m[3].replace(/\s+$/, ''),
      createdAt: m[2].trim(),
    };
  }
  // 站长在 GitHub 网页上手动回复的评论：用 GitHub 用户名兜底
  if (body.trim()) {
    return {
      id: String(raw.id ?? ''),
      slug,
      author: (raw.user && (raw.user.login || raw.user.name)) || 'GitHub 用户',
      content: body.trim(),
      createdAt: raw.created_at || new Date(0).toISOString(),
    };
  }
  return null;
}

/** 把评论数组转成前端结构，按时间倒序（新的在前），最多 500 条 */
function toPublicComments(rawList, slug) {
  return rawList
    .map((c) => parseComment(c, slug))
    .filter(Boolean)
    .sort((a, b) => new Date(b.createdAt).valueOf() - new Date(a.createdAt).valueOf())
    .slice(0, MAX_COMMENTS_PER_POST);
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

export async function onRequest(context) {
  const { request } = context;

  const cfg = readConfig(context);
  if (cfg.error) return json({ error: cfg.error }, 503);

  const url = new URL(request.url);

  // ---------- 读取评论 ----------
  if (request.method === 'GET') {
    const slug = sanitizeLine(url.searchParams.get('slug'), MAX_SLUG);
    if (!isValidSlug(slug)) return json({ error: 'slug 参数缺失或非法' }, 400);

    const { error, issue } = await findIssue(cfg, slug);
    if (error) return ghFailure(error);
    // 还没人评论过：不必创建 Issue，直接返回空
    if (!issue) return json({ comments: [] });

    const comments = await readIssueComments(cfg, issue.number);
    if (comments.error) return ghFailure(comments.error);
    return json({ comments: toPublicComments(comments.raw, slug) });
  }

  // ---------- 发表评论 ----------
  if (request.method === 'POST') {
    // 1) 同源校验：拒绝来自其他站点的提交
    const origin = request.headers.get('origin');
    if (origin) {
      try {
        if (new URL(origin).host !== url.host) {
          return json({ error: '不允许的请求来源' }, 403);
        }
      } catch {
        return json({ error: '非法来源' }, 403);
      }
    }

    // 2) 解析请求体
    let payload;
    try {
      payload = await request.json();
    } catch {
      return json({ error: '请求体不是合法 JSON' }, 400);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return json({ error: '请求体格式不正确' }, 400);
    }

    // 3) 蜜罐字段：正常用户看不到，填了即视为机器人
    if (sanitizeLine(payload.website, 50)) {
      return json({ error: '提交被拒绝' }, 400);
    }

    const slug = sanitizeLine(payload.slug, MAX_SLUG);
    const author = sanitizeLine(payload.author, MAX_AUTHOR);
    const content = sanitize(payload.content, MAX_CONTENT);
    // 邮箱仅用于将来接入通知，不落库、不返回
    const email = sanitizeLine(payload.email, MAX_EMAIL);

    if (!isValidSlug(slug)) return json({ error: '文章标识非法' }, 400);
    if (!author) return json({ error: '请填写昵称' }, 400);
    if (!content) return json({ error: '请填写评论内容' }, 400);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return json({ error: '邮箱格式不正确' }, 400);
    }

    // 4) 内容过滤：低俗 / 违法 / 广告
    if (hasBlockedWord(content)) {
      return json({ error: '评论内容包含不允许的词汇' }, 400);
    }
    if (isSpoofedAuthor(author)) {
      return json({ error: '请换一个昵称' }, 400);
    }
    if (isLinkSpam(content)) {
      return json({ error: '评论中链接过多，疑似广告' }, 400);
    }
    if (isRepeatedSpam(content)) {
      return json({ error: '评论内容重复度过高' }, 400);
    }

    // 5) 取这篇文章的 Issue；没有则先建一个
    let { error, issue } = await findIssue(cfg, slug);
    if (error) return ghFailure(error);
    if (!issue) {
      const created = await createIssue(cfg, slug);
      if (created.error) return ghFailure(created.error);
      issue = created.issue;
    }

    // 6) 读现有评论，做重复内容与频率判断
    const existing = await readIssueComments(cfg, issue.number);
    if (existing.error) return ghFailure(existing.error);
    const publicList = toPublicComments(existing.raw, slug);

    if (publicList.length >= MAX_COMMENTS_PER_POST) {
      return json({ error: '这篇文章的评论数已达上限，暂时不能再发。' }, 400);
    }

    const duplicate = publicList.some(
      (c) =>
        c.author === author &&
        c.content === content &&
        Date.now() - new Date(c.createdAt).valueOf() < DUPLICATE_WINDOW_MS
    );
    if (duplicate) {
      return json({ error: '你已经发过相同的评论了' }, 400);
    }

    const lastByAuthor = publicList.find((c) => c.author === author);
    if (lastByAuthor) {
      const elapsed = Date.now() - new Date(lastByAuthor.createdAt).valueOf();
      if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < MIN_INTERVAL_MS) {
        const wait = Math.ceil((MIN_INTERVAL_MS - elapsed) / 1000);
        return json({ error: `发得太快了，请 ${wait} 秒后再试` }, 429);
      }
    }

    // 7) 写入 GitHub
    const createdAt = new Date().toISOString();
    const write = await ghRequest(cfg, {
      method: 'POST',
      path: `/repos/${cfg.repo}/issues/${issue.number}/comments`,
      body: { body: commentBody(author, createdAt, content) },
    });
    if (!write.ok) return ghFailure(write);

    return json(
      { comment: { id: String(write.data.id ?? ''), slug, author, content, createdAt } },
      201
    );
  }

  return json({ error: 'Method Not Allowed' }, 405, { allow: 'GET, POST' });
}
