/**
 * 站点地图：/sitemap-index.xml
 *
 * 为什么不用 @astrojs/sitemap？
 * 该集成在构建的较晚阶段才把文件写进 dist/，而 @edgeone/astro 适配器
 * 在此之前已把静态资源复制到 .edgeone/assets，结果 sitemap 只留在 dist 里，
 * 部署产物（.edgeone）中缺失，线上会 404。
 * 这里改用 Astro 自身的端点，让 sitemap 参与正常的预渲染流程，确保一定被部署。
 */
import type { APIContext } from 'astro';
import { getSortedPosts } from '../utils/posts';
import { getSortedNotes } from '../utils/notes';
import { BOOKS } from '../utils/books';

/** 把 URL 片段安全地编码（保留斜杠） */
function encodePath(p: string): string {
  return p
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export async function GET(context: APIContext) {
  const site = (context.site ?? new URL('https://example.com')).href.replace(/\/$/, '');
  const [posts, notes] = await Promise.all([getSortedPosts(), getSortedNotes()]);

  /** 静态页面（不再有 /archive/ 和 /tags/，文章列表统一在 /posts/） */
  const staticPaths = ['/', '/posts/', '/notes/', '/books/', '/about/'];

  const urls: { loc: string; lastmod?: string; priority: string }[] = [
    ...staticPaths.map((p) => ({ loc: `${site}${p}`, priority: p === '/' ? '1.0' : '0.6' })),
    ...posts.map((post) => ({
      loc: `${site}/blog/${encodePath(post.id)}/`,
      lastmod: (post.data.updatedDate ?? post.data.pubDate).toISOString(),
      priority: '0.8',
    })),
    // 每条说说都有独立网址了，也要进站点地图
    ...notes.map((note) => ({
      loc: `${site}/notes/${encodePath(note.id)}/`,
      lastmod: note.data.pubDate.toISOString(),
      priority: '0.5',
    })),
    // 每本书一个详情页
    ...BOOKS.map((book) => ({
      loc: `${site}/books/${encodePath(book.slug)}/`,
      priority: '0.5',
    })),
  ];

  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls
  .map(
    (u) =>
      `  <url><loc>${u.loc}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ''}<priority>${u.priority}</priority></url>`
  )
  .join('\n')}
</urlset>
`;

  return new Response(body, {
    headers: {
      'content-type': 'application/xml; charset=utf-8',
    },
  });
}
