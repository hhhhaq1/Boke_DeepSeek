/**
 * 点赞 API —— EdgeOne Pages 边缘函数（Pages Functions）
 *
 * 路由：functions/api/likes.js -> /api/likes
 *
 * 数据存储：**GitHub Issues**（与评论共用同一批 Issue，不再依赖 EdgeOne KV）
 *   - 每篇文章对应一个 Issue，标题固定为 `comment:<slug>`
 *   - 赞数与「赞过的访客」存在 Issue 正文的注释块里：
 *       <!-- blog-likes {"count":12,"v":["访客uuid", ...]} -->
 *   - Issue 正文其余内容保持不动，只替换这个注释块
 *
 * 环境变量与 comments.js 相同：GITHUB_TOKEN / GITHUB_REPO / GITHUB_API_BASE。
 *
 * 接口约定（与改造前完全一致，前端不需要改动）：
 *   GET  /api/likes?slug=a&slug=b&visitor=<id>
 *        -> { likes: { a: { count, liked }, b: { count, liked } } }
 *        可一次问多个（最多 50 个），说说列表页一次拉全部，避免 N 个请求。
 *
 *   POST /api/likes
 *        body: { slug, visitor, action: 'like' | 'unlike' }
 *        -> { slug, count, liked }
 *
 * 关于计数精度：GitHub Issue 正文更新是「读 → 改 → 写」，
 * 同一瞬间多人点同一条仍可能少记 1～2 个赞。个人博客的量级完全够用。
 */

const MAX_SLUG = 120;
/** 一次最多查多少个 slug（说说列表页 12 条，留足余量） */
const MAX_SLUGS_PER_QUERY = 50;
/** 访客标识长度上限 */
const MAX_VISITOR = 64;
/** 正文里最多记多少个访客（Issue 正文上限 65536 字符） */
const MAX_VISITORS = 500;

const ISSUE_PREFIX = 'comment:';
const ISSUE_HINT = '此 Issue 由博客评论区自动创建，用于存放该文章的评论与点赞数据，请勿手动关闭或删除。';

const DEFAULT_REPO = 'hhhhaq1/Boke_DeepSeek';
const DEFAULT_API_BASE = 'https://api.github.com';

/* ------------------------------------------------------------------ *
 * 环境变量
 * ------------------------------------------------------------------ */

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

function readConfig(context) {
  const token = envValue(['GITHUB_TOKEN', 'GH_TOKEN'], context);
  const repo = envValue(['GITHUB_REPO', 'GH_REPO'], context) || DEFAULT_REPO;
  const apiBase = (envValue(['GITHUB_API_BASE', 'GH_API_BASE'], context) || DEFAULT_API_BASE).replace(/\/+$/, '');
  if (!token) {
    return {
      error:
        '点赞未配置：请在 EdgeOne Pages 控制台 → 项目设置 → 环境变量中添加 GITHUB_TOKEN（Fine-grained PAT，勾选 Issues: Read and write），然后重新部署。',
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

async function ghRequest(cfg, { method = 'GET', path, body }) {
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${cfg.token}`,
    'user-agent': 'jianhong-blog-likes/1.0',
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
 * 校验与 Issue 读写
 * ------------------------------------------------------------------ */

function sanitizeLine(input, maxLength) {
  if (typeof input !== 'string') return '';
  return input
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

/** 允许字母、数字、-、_、/ 以及中日韩字符 */
function isValidSlug(slug) {
  return (
    slug.length > 0 &&
    slug.length <= MAX_SLUG &&
    /^[\w\-/\u4e00-\u9fa5]+$/.test(slug)
  );
}

/** 访客标识：前端生成的随机串，只允许 URL 安全字符 */
function isValidVisitor(visitor) {
  return visitor.length >= 8 && /^[A-Za-z0-9_-]+$/.test(visitor);
}

const LIKES_RE = /<!--\s*blog-likes\s*(\{[\s\S]*?\})\s*-->/;

/** 从 Issue 正文解析赞数与访客列表 */
function readLikes(body) {
  const text = typeof body === 'string' ? body : '';
  const m = text.match(LIKES_RE);
  if (!m) return { count: 0, v: [] };
  try {
    const d = JSON.parse(m[1]);
    const v = Array.isArray(d.v) ? d.v.filter((x) => typeof x === 'string') : [];
    const n = Number(d.count);
    return { count: Number.isFinite(n) && n >= 0 ? n : v.length, v };
  } catch {
    return { count: 0, v: [] };
  }
}

/** 用新的赞数替换 Issue 正文里的注释块，其余内容原样保留 */
function writeLikes(body, likes) {
  const text = typeof body === 'string' ? body : '';
  const cleaned = text.replace(LIKES_RE, '').trim();
  const hint = cleaned || ISSUE_HINT;
  const block = `<!-- blog-likes ${JSON.stringify({ count: likes.count, v: likes.v })} -->`;
  return `${hint}\n\n${block}\n`;
}

function issueBody() {
  return `${ISSUE_HINT}\n\n<!-- blog-likes ${JSON.stringify({ count: 0, v: [] })} -->\n`;
}

/** 列出仓库里的全部 Issue（不含 PR） */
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

async function findIssue(cfg, slug, preloaded) {
  const list = preloaded ?? (await listIssues(cfg));
  if (list.error) return { error: list.error };
  return { issue: list.issues.find((i) => i.title === ISSUE_PREFIX + slug) || null };
}

async function createIssue(cfg, slug) {
  const r = await ghRequest(cfg, {
    method: 'POST',
    path: `/repos/${cfg.repo}/issues`,
    body: { title: ISSUE_PREFIX + slug, body: issueBody() },
  });
  if (!r.ok) return { error: r };
  return { issue: r.data };
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

export async function onRequest(context) {
  const { request } = context;

  const cfg = readConfig(context);
  if (cfg.error) return json({ error: cfg.error }, 503);

  const url = new URL(request.url);

  // ---------- 读取赞数（支持批量，只用一次 Issue 列表请求） ----------
  if (request.method === 'GET') {
    const slugs = url.searchParams
      .getAll('slug')
      .map((s) => sanitizeLine(s, MAX_SLUG))
      .filter((s) => s.length > 0);

    if (slugs.length === 0) return json({ error: 'slug 参数缺失' }, 400);
    if (slugs.length > MAX_SLUGS_PER_QUERY) {
      return json({ error: `一次最多查询 ${MAX_SLUGS_PER_QUERY} 个 slug` }, 400);
    }
    const bad = slugs.find((s) => !isValidSlug(s));
    if (bad) return json({ error: `slug 非法：${bad}` }, 400);

    const visitor = sanitizeLine(url.searchParams.get('visitor'), MAX_VISITOR);

    const list = await listIssues(cfg);
    if (list.error) return ghFailure(list.error);

    const result = {};
    for (const slug of slugs) {
      const issue = list.issues.find((i) => i.title === ISSUE_PREFIX + slug);
      // 没有 Issue 说明还没人赞过，不必创建
      const likes = issue ? readLikes(issue.body) : { count: 0, v: [] };
      result[slug] = {
        count: likes.count,
        liked: visitor ? likes.v.includes(visitor) : false,
      };
    }

    return json({ likes: result });
  }

  // ---------- 点赞 / 取消 ----------
  if (request.method === 'POST') {
    // 同源校验：降低被外部站点滥用的风险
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

    let payload;
    try {
      payload = await request.json();
    } catch {
      return json({ error: '请求体不是合法 JSON' }, 400);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return json({ error: '请求体格式不正确' }, 400);
    }

    const slug = sanitizeLine(payload.slug, MAX_SLUG);
    const visitor = sanitizeLine(payload.visitor, MAX_VISITOR);
    const action = payload.action === 'unlike' ? 'unlike' : 'like';

    if (!isValidSlug(slug)) return json({ error: '内容标识非法' }, 400);
    if (!isValidVisitor(visitor)) return json({ error: '访客标识非法' }, 400);

    let { error, issue } = await findIssue(cfg, slug);
    if (error) return ghFailure(error);

    // 第一次点赞时还没有 Issue，顺手建一个（正文里带着 0）
    if (!issue) {
      const created = await createIssue(cfg, slug);
      if (created.error) return ghFailure(created.error);
      issue = created.issue;
    }

    const likes = readLikes(issue.body);
    const liked = likes.v.includes(visitor);

    // 幂等：状态本来就是这个值，直接返回，不写 GitHub
    const willChange = action === 'like' ? !liked : liked;
    if (!willChange) {
      return json({ slug, count: likes.count, liked });
    }

    if (action === 'like') {
      likes.v.push(visitor);
      likes.count += 1;
      // 只留最近的 500 个访客，防止正文无限变长（count 不跟着减）
      if (likes.v.length > MAX_VISITORS) likes.v = likes.v.slice(-MAX_VISITORS);
    } else {
      likes.v = likes.v.filter((v) => v !== visitor);
      likes.count = Math.max(0, likes.count - 1);
    }

    const patch = await ghRequest(cfg, {
      method: 'PATCH',
      path: `/repos/${cfg.repo}/issues/${issue.number}`,
      body: { body: writeLikes(issue.body, likes) },
    });
    if (!patch.ok) return ghFailure(patch);

    return json({ slug, count: likes.count, liked: action === 'like' });
  }

  return json({ error: 'Method Not Allowed' }, 405, { allow: 'GET, POST' });
}
