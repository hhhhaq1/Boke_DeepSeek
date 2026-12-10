// @ts-check
import { defineConfig } from 'astro/config';
import edgeone from '@edgeone/astro';
import { devApiMock } from './scripts/dev-api.mjs';

/**
 * 站点全局配置
 * ------------------------------------------------------------------
 * `site` 决定 canonical、sitemap、RSS 里使用的绝对地址。
 *
 * 取值优先级：
 *   1. 环境变量 SITE_URL（在 EdgeOne 控制台或 .env 里配置，无需改代码）
 *   2. 下面的 SITE 常量
 *
 * 当前线上域名：https://www.topduh.top（EdgeOne 免费证书已覆盖 www 子域）。
 * 换域名时改这里的常量，或在 EdgeOne 控制台加 SITE_URL 环境变量后重新部署。
 */
const SITE = process.env.SITE_URL || 'https://www.topduh.top';

export default defineConfig({
  site: SITE,

  // 'static' = 纯静态输出（推荐，最省心、最快）。
  // 如需自建评论 API（EdgeOne 边缘函数），本文件中的 output 不需要改成 'server'，
  // 边缘函数会以独立方式随项目一起部署，详见 README 的「评论系统」章节。
  output: 'static',

  adapter: edgeone(),

  // 注意：这里没有使用 @astrojs/sitemap。
  // 该集成在构建较晚阶段才写入 dist/，而 @edgeone/astro 早已把静态资源
  // 复制到 .edgeone/assets，导致 sitemap 不会进入部署产物。
  // 因此改由 src/pages/sitemap-index.xml.ts 自行生成，确保随预渲染一起输出。

  markdown: {
    shikiConfig: {
      themes: { light: 'github-light', dark: 'github-dark' },
      wrap: true,
    },
  },

  build: {
    // 生成 /about/index.html 这类整洁 URL
    format: 'directory',
  },

  devToolbar: {
    enabled: false,
  },

  // 本地开发时用内存版 /api 模拟点赞和评论（只在 dev 生效）。
  // 线上由 functions/api/*.js 边缘函数提供，与本插件无关。
  vite: {
    plugins: [devApiMock()],
  },
});
