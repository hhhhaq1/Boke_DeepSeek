/**
 * 对「GitHub Issues 存储版」的评论 / 点赞边缘函数做逻辑自测。
 *
 * 做法：用内存对象冒充 GitHub REST API（拦截 globalThis.fetch），
 * 然后直接调用 functions/api/comments.js 与 likes.js 的 onRequest，
 * 验证校验逻辑、防刷、写入格式、点赞幂等等行为。
 *
 * 运行：node scripts/test-github-backend.mjs（或 npm run test:fn）
 */
import { onRequest as commentsApi } from '../functions/api/comments.js';
import { onRequest as likesApi } from '../functions/api/likes.js';

/* ------------------------------------------------------------------ *
 * 内存版 GitHub
 * ------------------------------------------------------------------ */

const gh = {
  issues: [], // { number, title, body, created_at, user }
  comments: [], // { id, issue, body, created_at, user }
  issueSeq: 1,
  commentSeq: 1,
  /** 设成 401 可模拟令牌失效 */
  failWith: null,
};

function ghResponse(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function jsonBody(init) {
  try {
    return JSON.parse(init.body ?? '{}');
  } catch {
    return {};
  }
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const method = String(init.method ?? 'GET').toUpperCase();
  const auth = String((init.headers && (init.headers.authorization || init.headers.Authorization)) ?? '');
  const path = url.pathname;
  const q = url.searchParams;

  if (url.origin !== 'https://api.github.com') return ghResponse(404, { message: 'Not Found' });
  if (gh.failWith) return ghResponse(gh.failWith, { message: 'Bad credentials' });
  if (auth === 'Bearer bad-token') return ghResponse(401, { message: 'Bad credentials' });

  // 列出 Issue（含 PR，函数侧应自行过滤）
  if (method === 'GET' && /^\/repos\/[^/]+\/[^/]+\/issues$/.test(path)) {
    const page = Number(q.get('page') ?? 1);
    const per = Number(q.get('per_page') ?? 100);
    return ghResponse(200, gh.issues.slice((page - 1) * per, page * per));
  }

  // 创建 Issue
  if (method === 'POST' && /^\/repos\/[^/]+\/[^/]+\/issues$/.test(path)) {
    const body = jsonBody(init);
    const issue = {
      number: gh.issueSeq++,
      title: body.title,
      body: body.body,
      created_at: new Date().toISOString(),
      user: { login: 'blog-bot' },
    };
    gh.issues.unshift(issue);
    return ghResponse(201, issue);
  }

  // 单条 Issue 的评论 或 修改 Issue
  const one = path.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/);
  if (one && method === 'PATCH') {
    const issue = gh.issues.find((i) => i.number === Number(one[1]));
    if (!issue) return ghResponse(404, { message: 'Not Found' });
    const body = jsonBody(init);
    if (typeof body.body === 'string') issue.body = body.body;
    return ghResponse(200, issue);
  }

  const cm = path.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/);
  if (cm) {
    const issueNumber = Number(cm[1]);
    const issue = gh.issues.find((i) => i.number === issueNumber);
    if (!issue) return ghResponse(404, { message: 'Not Found' });

    if (method === 'GET') {
      const page = Number(q.get('page') ?? 1);
      const per = Number(q.get('per_page') ?? 100);
      const list = gh.comments.filter((c) => c.issue === issueNumber);
      return ghResponse(200, list.slice((page - 1) * per, page * per));
    }

    if (method === 'POST') {
      const body = jsonBody(init);
      const comment = {
        id: gh.commentSeq++,
        issue: issueNumber,
        body: body.body,
        created_at: new Date().toISOString(),
        user: { login: 'blog-bot' },
      };
      gh.comments.push(comment);
      return ghResponse(201, comment);
    }
  }

  return ghResponse(404, { message: 'Not Found' });
};

/* ------------------------------------------------------------------ *
 * 断言辅助
 * ------------------------------------------------------------------ */

const checks = [];
const check = (name, ok, extra = '') => checks.push({ name, ok, extra });

function call(api, method, path, { body, headers = {} } = {}) {
  const request = new Request(`https://blog.example.com${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return api({ request });
}

/* ------------------------------------------------------------------ *
 * 1. 未配置令牌
 * ------------------------------------------------------------------ */

delete globalThis.GITHUB_TOKEN;
delete globalThis.GH_TOKEN;
{
  const r = await call(commentsApi, 'GET', '/api/comments?slug=hello');
  check('未配置令牌时评论接口返回 503', r.status === 503, `实际 ${r.status}`);
}
{
  const r = await call(likesApi, 'GET', '/api/likes?slug=hello');
  check('未配置令牌时点赞接口返回 503', r.status === 503, `实际 ${r.status}`);
}

globalThis.GITHUB_TOKEN = 'test-token';
globalThis.GITHUB_REPO = 'owner/repo';
globalThis.GITHUB_API_BASE = 'https://api.github.com';

/* ------------------------------------------------------------------ *
 * 2. 读取与参数校验
 * ------------------------------------------------------------------ */

{
  const r = await call(commentsApi, 'GET', '/api/comments?slug=hello-world');
  const j = await r.json();
  check('空评论区返回 200 与空数组', r.status === 200 && Array.isArray(j.comments) && j.comments.length === 0);
  check('读取不应创建 Issue', gh.issues.length === 0, `实际 ${gh.issues.length} 个`);
}
{
  const r = await call(commentsApi, 'GET', '/api/comments');
  check('缺少 slug 返回 400', r.status === 400, `实际 ${r.status}`);
}
{
  const r = await call(commentsApi, 'GET', '/api/comments?slug=bad%20slug');
  check('非法 slug 返回 400', r.status === 400, `实际 ${r.status}`);
}

/* ------------------------------------------------------------------ *
 * 3. 发表评论
 * ------------------------------------------------------------------ */

let firstComment = null;
{
  const r = await call(commentsApi, 'POST', '/api/comments', {
    body: { slug: 'hello-world', author: '张三', content: '写得不错！' },
  });
  const j = await r.json();
  firstComment = j.comment;
  check('发表评论返回 201', r.status === 201, `实际 ${r.status}`);
  check('返回体含评论对象', Boolean(j.comment && j.comment.id && j.comment.author === '张三'));
  check('响应不含邮箱字段', j.comment && !('email' in j.comment));
  check('自动创建了 Issue', gh.issues.length === 1, `实际 ${gh.issues.length} 个`);
  check('Issue 标题为 comment:slug', gh.issues[0]?.title === 'comment:hello-world', String(gh.issues[0]?.title));
  check(
    'Issue 正文带点赞注释块',
    /<!--\s*blog-likes\s/.test(gh.issues[0]?.body ?? ''),
    '缺少 blog-likes 块'
  );
  check(
    '评论写入格式可读',
    /^作者：张三\n时间：\S+\n\n写得不错！/.test(gh.comments[0]?.body ?? ''),
    String(gh.comments[0]?.body)
  );
}
{
  const r = await call(commentsApi, 'GET', '/api/comments?slug=hello-world');
  const j = await r.json();
  check('读回 1 条评论', j.comments.length === 1, `实际 ${j.comments.length}`);
  check('评论内容正确', j.comments[0]?.content === '写得不错！', String(j.comments[0]?.content));
  check('评论 id 稳定', j.comments[0]?.id === firstComment?.id);
}

/* ------------------------------------------------------------------ *
 * 4. 防刷与内容校验
 * ------------------------------------------------------------------ */

const post = (body, headers) => call(commentsApi, 'POST', '/api/comments', { body, headers });

{
  const r = await post({ slug: 'hello-world', author: '张三', content: '第二条', website: 'http://spam' });
  check('蜜罐字段被填时拒绝', r.status === 400, `实际 ${r.status}`);
}
{
  const r = await post({ slug: 'hello-world', author: 'admin', content: '我是管理员' });
  check('伪装管理员昵称被拒绝', r.status === 400, `实际 ${r.status}`);
}
{
  const r = await post({ slug: 'hello-world', author: '李四', content: '加微信 12345 了解' });
  check('命中敏感词被拒绝', r.status === 400, `实际 ${r.status}`);
}
{
  const r = await post({ slug: 'hello-world', author: '李四', content: '看这里 http://a.com http://b.com http://c.com' });
  check('链接过多被判广告', r.status === 400, `实际 ${r.status}`);
}
{
  const r = await post({ slug: 'hello-world', author: '李四', content: '哈'.repeat(30) });
  check('重复字符刷屏被拒绝', r.status === 400, `实际 ${r.status}`);
}
{
  const r = await post({ slug: 'hello-world', author: '王五', content: '正常内容', email: 'not-an-email' });
  check('邮箱格式错误被拒绝', r.status === 400, `实际 ${r.status}`);
}
{
  const r = await post({ slug: 'hello-world', author: '张三', content: '写得不错！' });
  check('同昵称相同内容被判定重复', r.status === 400, `实际 ${r.status}`);
}
{
  const r = await post({ slug: 'hello-world', author: '张三', content: '换一句不同的话' });
  check('同昵称 15 秒内再次评论被限流', r.status === 429, `实际 ${r.status}`);
}
{
  const r = await post(
    { slug: 'hello-world', author: '赵六', content: '跨站提交' },
    { origin: 'https://evil.example.com' }
  );
  check('跨站来源被拒绝', r.status === 403, `实际 ${r.status}`);
}
{
  const r = await post(
    { slug: 'hello-world', author: '赵六', content: '同源提交没问题' },
    { origin: 'https://blog.example.com' }
  );
  check('同源来源允许发表', r.status === 201, `实际 ${r.status}`);
}

/* ------------------------------------------------------------------ *
 * 5. 点赞
 * ------------------------------------------------------------------ */

const visitor = 'visitor-abcdef-1234';
{
  const r = await call(likesApi, 'GET', `/api/likes?slug=hello-world&slug=never-liked&visitor=${visitor}`);
  const j = await r.json();
  check('点赞批量读取返回两个键', Boolean(j.likes?.['hello-world'] && j.likes?.['never-liked']));
  check('未点赞时 count 为 0', j.likes?.['hello-world']?.count === 0, String(j.likes?.['hello-world']?.count));
  check('未点赞时 liked 为 false', j.likes?.['hello-world']?.liked === false);
}
{
  const r = await call(likesApi, 'GET', '/api/likes?slug=brand-new-note&visitor=' + visitor);
  const j = await r.json();
  check('没有 Issue 的内容也能查询（count 0）', r.status === 200 && j.likes?.['brand-new-note']?.count === 0);
  check('查询不创建 Issue', gh.issues.length === 1, `实际 ${gh.issues.length} 个`);
}
{
  const r = await call(likesApi, 'POST', '/api/likes', {
    body: { slug: 'hello-world', visitor, action: 'like' },
  });
  const j = await r.json();
  check('点赞返回 count 1', r.status === 200 && j.count === 1 && j.liked === true, JSON.stringify(j));
}
{
  const r = await call(likesApi, 'POST', '/api/likes', {
    body: { slug: 'hello-world', visitor, action: 'like' },
  });
  const j = await r.json();
  check('重复点赞保持幂等（仍为 1）', j.count === 1 && j.liked === true, JSON.stringify(j));
}
{
  const r = await call(likesApi, 'GET', `/api/likes?slug=hello-world&visitor=${visitor}`);
  const j = await r.json();
  check('同一访客读回 liked=true', j.likes?.['hello-world']?.liked === true);
}
{
  const r = await call(likesApi, 'POST', '/api/likes', {
    body: { slug: 'hello-world', visitor, action: 'unlike' },
  });
  const j = await r.json();
  check('取消点赞后 count 归零', j.count === 0 && j.liked === false, JSON.stringify(j));
}
{
  const issue = gh.issues.find((i) => i.title === 'comment:hello-world');
  check('点赞更新后 Issue 说明仍在', (issue?.body ?? '').includes('博客评论区自动创建'));
  check('点赞更新后评论数不变', gh.comments.filter((c) => c.issue === issue.number).length === 2, '评论被误删或误增');
}
{
  const r = await call(likesApi, 'POST', '/api/likes', {
    body: { slug: 'fresh-note', visitor, action: 'like' },
  });
  check('首次点赞会按需创建 Issue', r.status === 200 && gh.issues.some((i) => i.title === 'comment:fresh-note'));
}

/* ------------------------------------------------------------------ *
 * 6. GitHub 故障的提示
 * ------------------------------------------------------------------ */

{
  globalThis.GITHUB_TOKEN = 'bad-token';
  const r = await call(commentsApi, 'GET', '/api/comments?slug=hello-world');
  check('令牌失效时返回 503 与中文提示', r.status === 503, `实际 ${r.status}`);
  globalThis.GITHUB_TOKEN = 'test-token';
}

/* ------------------------------------------------------------------ *
 * 7. 手动在 GitHub 上回复的评论也能显示
 * ------------------------------------------------------------------ */

{
  const issue = gh.issues.find((i) => i.title === 'comment:hello-world');
  gh.comments.push({
    id: 9999,
    issue: issue.number,
    body: '站长手动回复一句',
    created_at: new Date().toISOString(),
    user: { login: 'hhhhaq1' },
  });
  const r = await call(commentsApi, 'GET', '/api/comments?slug=hello-world');
  const j = await r.json();
  const manual = j.comments.find((c) => c.content === '站长手动回复一句');
  check('GitHub 网页手动回复可显示', Boolean(manual), '未返回手动回复');
  check('手动回复作者取 GitHub 用户名', manual?.author === 'hhhhaq1', String(manual?.author));
}

/* ------------------------------------------------------------------ *
 * 汇总
 * ------------------------------------------------------------------ */

const failed = checks.filter((c) => !c.ok);
for (const c of checks) {
  if (!c.ok) console.log(`✗ ${c.name}${c.extra ? `（${c.extra}）` : ''}`);
}
console.log(`\n共 ${checks.length} 项检查，通过 ${checks.length - failed.length} 项，失败 ${failed.length} 项。`);
if (failed.length > 0) process.exitCode = 1;
