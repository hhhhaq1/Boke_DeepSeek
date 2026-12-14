/* 写作台前端逻辑：表单 → md → git，全部走本地 API。 */

const $ = (id) => document.getElementById(id);

const state = {
  type: 'note',
  filename: '',
  images: [],
  categories: [],
  items: { note: [], post: [] },
  defaultAuthor: '',
  author: '',
  avatar: '',
  settingsAvatar: '',
  busy: false,
  dirty: false,
  libFilter: 'all',
};

const MOODS = ['☀️', '🌧️', '🌙', '😄', '😮‍💨', '🍺', '📚', '🍜'];
const SETTINGS_KEY = 'studio-settings';

/* ---------------- 基础工具 ---------------- */

const pad = (n) => String(n).padStart(2, '0');

const dateKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function nowLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toStamp(v) {
  if (!v) return '';
  const s = v.replace('T', ' ');
  return s.length === 16 ? `${s}:00` : s;
}

function fromStamp(v) {
  if (!v) return '';
  const s = String(v).trim().replace(' ', 'T');
  return s.length >= 16 ? s.slice(0, 16) : `${s.slice(0, 10)}T00:00`;
}

function splitTags(v) {
  return [...new Set(String(v).split(/[,，、]/).map((s) => s.trim()).filter(Boolean))];
}

function kb(n) {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.round(n / 1024)}KB`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* 轻量 Markdown 渲染：离线可用，不依赖任何外部库。
   先转义 HTML 再套用行内/块级规则，避免 XSS。覆盖标题、粗体、斜体、
   行内代码、代码块、链接、图片、引用、分割线、有序/无序列表、段落。 */
function inlineMd(src) {
  let s = src;
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, url) => `<img src="${url}" alt="${alt}">`);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, url) => `<a href="${url}" target="_blank" rel="noopener">${t}</a>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^_])_([^_]+)_/g, '$1<em>$2</em>');
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
  return s;
}

function parseMarkdown(md) {
  const lines = String(md).replace(/\r\n/g, '\n').split('\n');
  let html = '';
  let i = 0;
  let listType = null;

  const flushList = () => {
    if (listType) {
      html += `</${listType}>`;
      listType = null;
    }
  };

  const isSpecial = (ln) =>
    /^(#{1,6})\s/.test(ln) ||
    /^>\s?/.test(ln) ||
    /^\s*[-*]\s+/.test(ln) ||
    /^\s*\d+\.\s+/.test(ln) ||
    /^```/.test(ln) ||
    /^---+$/.test(ln.trim());

  while (i < lines.length) {
    const line = lines[i];

    const fence = /^```(.*)$/.exec(line);
    if (fence) {
      const buf = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      i += 1;
      flushList();
      html += `<pre><code>${escapeHtml(buf.join('\n'))}</code></pre>`;
      continue;
    }

    if (/^\s*$/.test(line)) {
      flushList();
      i += 1;
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      flushList();
      html += '<hr>';
      i += 1;
      continue;
    }

    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flushList();
      const lvl = h[1].length;
      html += `<h${lvl}>${inlineMd(escapeHtml(h[2].trim()))}</h${lvl}>`;
      i += 1;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      flushList();
      html += `<blockquote>${parseMarkdown(buf.join('\n'))}</blockquote>`;
      continue;
    }

    const ul = /^\s*[-*]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+\.\s+(.*)$/.exec(line);
    if (ul || ol) {
      const type = ul ? 'ul' : 'ol';
      if (listType !== type) {
        flushList();
        html += `<${type}>`;
        listType = type;
      }
      const content = ul ? ul[1] : ol[1];
      html += `<li>${inlineMd(escapeHtml(content))}</li>`;
      i += 1;
      continue;
    }

    const buf = [];
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !isSpecial(lines[i])) {
      buf.push(lines[i]);
      i += 1;
    }
    flushList();
    html += `<p>${inlineMd(escapeHtml(buf.join('\n'))).replace(/\n/g, '<br>')}</p>`;
  }

  flushList();
  return html;
}

let statusTimer = null;
function status(msg, kind = '') {
  const el = $('status');
  el.textContent = msg;
  el.className = `status${kind ? ` is-${kind}` : ''}`;
  clearTimeout(statusTimer);
  if (kind !== 'busy') {
    statusTimer = setTimeout(() => {
      el.className = 'status';
    }, 6000);
  }
}

async function api(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (data.error) throw new Error(data.error);
  return data;
}

const postJSON = (url, payload) =>
  api(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });

/* ---------------- 设置（作者 / 头像） ---------------- */

function loadSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    state.author = typeof raw.author === 'string' ? raw.author : '';
    state.settingsAvatar = typeof raw.avatar === 'string' ? raw.avatar : '';
    state.avatar = state.settingsAvatar;
  } catch {
    state.author = '';
    state.settingsAvatar = '';
    state.avatar = '';
  }
}

function saveSettings() {
  try {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ author: state.author, avatar: state.settingsAvatar })
    );
  } catch {
    /* 忽略 */
  }
}

/* ---------------- 表单读写 ---------------- */

function collect() {
  const tags = splitTags($('fTags').value);

  if (state.type === 'note') {
    return {
      pubDate: toStamp($('fDate').value),
      category: $('fCategory').value,
      location: $('fLocation').value.trim(),
      mood: $('fMood').value.trim(),
      author: $('fAuthor').value.trim(),
      avatar: state.avatar,
      tags,
      images: state.images,
      pinned: $('fPinned').checked,
      draft: $('fDraft').checked,
    };
  }

  return {
    title: $('fTitle').value.trim(),
    description: $('fDesc').value.trim(),
    slug: $('fSlug').value.trim(),
    pubDate: $('fDate').value,
    tags,
    cover: $('fCover').value.trim(),
    author: $('fAuthor').value.trim(),
    comments: $('fComments').checked,
    draft: $('fDraft').checked,
  };
}

function applyItem(data) {
  $('fDate').value =
    state.type === 'note' ? fromStamp(data.pubDate) : String(data.pubDate || '').slice(0, 10);
  $('fAuthor').value = data.author || state.author || state.defaultAuthor || '';

  if (state.type === 'note') {
    const cat = data.category || '杂项';
    if (![...$('fCategory').options].some((o) => o.value === cat)) {
      $('fCategory').add(new Option(cat, cat));
    }
    $('fCategory').value = cat;
    $('fLocation').value = data.location || '';
    $('fMood').value = data.mood || '';
    $('fPinned').checked = data.pinned === true;
    state.images = Array.isArray(data.images) ? data.images.filter(Boolean) : [];
    state.avatar = data.avatar || state.settingsAvatar || '';
  } else {
    $('fTitle').value = data.title || '';
    $('fDesc').value = data.description || '';
    $('fCover').value = data.cover || '';
    $('fComments').checked = data.comments !== false;
  }

  $('fTags').value = Array.isArray(data.tags) ? data.tags.join(', ') : '';
  $('fDraft').checked = data.draft === true;
}

function resetForm(keepDate = false) {
  state.filename = '';
  state.images = [];
  setDirty(false);
  state.avatar = state.settingsAvatar;
  $('body').value = '';
  ['fTitle', 'fDesc', 'fSlug', 'fLocation', 'fMood', 'fCover', 'fTags'].forEach((id) => {
    $(id).value = '';
  });
  $('fAuthor').value = state.author || state.defaultAuthor || '';
  $('fCategory').value = state.categories.includes('杂项') ? '杂项' : state.categories[0] || '杂项';
  $('fPinned').checked = false;
  $('fDraft').checked = false;
  $('fComments').checked = true;
  if (!keepDate) $('fDate').value = state.type === 'note' ? nowLocal() : nowLocal().slice(0, 10);
  renderAvatar();
  renderThumbs();
  renderPreview();
}

/* ---------------- 头像 ---------------- */

function renderAvatar() {
  const initial = ($('fAuthor').value.trim() || state.defaultAuthor || '站').slice(0, 1);

  const preview = $('avatarPreview');
  preview.innerHTML = state.avatar ? `<img src="${state.avatar}" alt="" />` : escapeHtml(initial);

  const pv = $('pvAvatar');
  pv.innerHTML = state.avatar ? `<img src="${state.avatar}" alt="" />` : escapeHtml(initial);

  $('avatarPath').textContent = state.avatar ? state.avatar : '未设置，用作者名首字';
}

async function uploadAvatar(file) {
  try {
    status('处理头像…', 'busy');
    const { blob, ext, from, to } = await compress(file, 320, 0.9);
    const data = await api(`/api/avatar?ext=${ext}`, { method: 'POST', body: blob });
    state.avatar = data.url;
    state.settingsAvatar = data.url;
    saveSettings();
    renderAvatar();
    markDirty();
    status(`头像已更新：${kb(from)} → ${kb(to)}`, 'ok');
  } catch (err) {
    status(err.message, 'err');
  }
}

/* ---------------- 预览 ---------------- */

function renderPreview() {
  const md = $('body').value;
  const empty = !md.trim();
  const html = empty ? '<p class="empty-hint">正文还是空的</p>' : parseMarkdown(md);

  if (state.type === 'note') {
    $('notePreview').hidden = false;
    $('postPreview').hidden = true;

    const cat = $('fCategory').value || '杂项';
    $('pvCat').textContent = cat;
    $('pvAuthor').textContent = $('fAuthor').value.trim() || state.defaultAuthor || '站长';
    $('pvMood').textContent = $('fMood').value.trim();
    $('pvTime').textContent = $('fDate').value.replace('T', ' ') || '—';
    $('pvLoc').textContent = $('fLocation').value.trim();
    $('pvBody').innerHTML = html;

    const grid = $('pvGrid');
    grid.dataset.count = String(state.images.length);
    grid.innerHTML = state.images.map((src) => `<img src="${src}" alt="" loading="lazy" />`).join('');

    $('metaLine').textContent = `${cat} · ${state.images.length} 张图`;
    renderAvatar();
  } else {
    $('notePreview').hidden = true;
    $('postPreview').hidden = false;
    $('pvTitle').textContent = $('fTitle').value.trim() || '无标题';
    $('pvDesc').textContent = $('fDesc').value.trim();
    $('pvPostBody').innerHTML = html;
    $('metaLine').textContent = `/blog/${$('fSlug').value.trim() || '…'}/`;
  }
  renderLiveStats();
}

function renderThumbs() {
  const box = $('thumbs');
  if (state.type === 'post') {
    box.innerHTML = '<p class="thumbs__empty">文章图片直接插进正文，不需要在这里管理</p>';
    return;
  }
  if (!state.images.length) {
    box.innerHTML = '<p class="thumbs__empty">还没有配图，拖到编辑区即可</p>';
    return;
  }
  box.innerHTML = state.images
    .map(
      (src, i) => `
      <div class="thumb" data-i="${i}">
        <img src="${src}" alt="" loading="lazy" />
        <span class="thumb__idx">${i + 1}</span>
        <button class="thumb__del" type="button" data-del="${i}" title="移除">×</button>
      </div>`
    )
    .join('');
}

/* ---------------- Markdown 工具栏 ---------------- */

function afterEdit(start, end) {
  const ta = $('body');
  ta.focus();
  ta.setSelectionRange(start, end);
  markDirty();
  renderPreview();
}

function surround(before, after, placeholder) {
  const ta = $('body');
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const sel = ta.value.slice(start, end) || placeholder;
  ta.value = ta.value.slice(0, start) + before + sel + after + ta.value.slice(end);
  afterEdit(start + before.length, start + before.length + sel.length);
}

function prefixLines(prefix) {
  const ta = $('body');
  const v = ta.value;
  const start = ta.selectionStart;
  const end = ta.selectionEnd;

  const lineStart = v.lastIndexOf('\n', start - 1) + 1;
  let lineEnd = v.indexOf('\n', end);
  if (lineEnd === -1) lineEnd = v.length;

  const block = v.slice(lineStart, lineEnd);
  const lines = block.split('\n');
  const allPrefixed = lines.every((l) => l.startsWith(prefix));
  const next = lines
    .map((l) => (allPrefixed ? l.slice(prefix.length) : `${prefix}${l}`))
    .join('\n');

  ta.value = v.slice(0, lineStart) + next + v.slice(lineEnd);
  afterEdit(lineStart, lineStart + next.length);
}

function insertBlock(text, cursorOffset) {
  const ta = $('body');
  const pos = ta.selectionStart;
  const before = ta.value.slice(0, pos);
  const after = ta.value.slice(ta.selectionEnd);

  let lead = '';
  if (before && !before.endsWith('\n\n')) lead = before.endsWith('\n') ? '\n' : '\n\n';

  ta.value = before + lead + text + after;
  const caret = pos + lead.length + (cursorOffset ?? text.length);
  afterEdit(caret, caret);
}

function runToolbar(action) {
  switch (action) {
    case 'h2':
      return prefixLines('## ');
    case 'h3':
      return prefixLines('### ');
    case 'bold':
      return surround('**', '**', '粗体文字');
    case 'italic':
      return surround('*', '*', '斜体文字');
    case 'quote':
      return prefixLines('> ');
    case 'code':
      return surround('`', '`', 'code');
    case 'codeblock':
      return insertBlock('```\n\n```', 4);
    case 'link':
      return surround('[', '](https://)', '链接文字');
    case 'ul':
      return prefixLines('- ');
    case 'ol':
      return prefixLines('1. ');
    case 'hr':
      return insertBlock('---');
    case 'image':
      return $('filePicker').click();
    default:
      return undefined;
  }
}

/* ---------------- 图片：压缩 + 上传 ---------------- */

async function compress(file, maxEdge = 1600, quality = 0.82) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`无法读取 ${file.name}（HEIC 等格式请先转成 jpg/png）`);
  }

  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();

  let blob = await new Promise((r) => canvas.toBlob(r, 'image/webp', quality));
  let ext = 'webp';
  if (!blob || blob.type !== 'image/webp') {
    blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality));
    ext = 'jpg';
  }
  if (!blob) throw new Error(`${file.name} 压缩失败`);

  return { blob, ext, from: file.size, to: blob.size, w, h };
}

function uploadSlug() {
  if (state.type === 'post') {
    return ($('fSlug').value.trim() || 'post').replace(/[^a-zA-Z0-9_-]/g, '-') || 'post';
  }
  return 'note';
}

function insertIntoBody(text) {
  const ta = $('body');
  const start = ta.selectionStart ?? ta.value.length;
  const before = ta.value.slice(0, start);
  const after = ta.value.slice(ta.selectionEnd ?? start);
  const needNl = before && !before.endsWith('\n') ? '\n\n' : '';
  ta.value = `${before}${needNl}${text}\n${after}`;
  const pos = before.length + needNl.length + text.length + 1;
  ta.setSelectionRange(pos, pos);
}

async function uploadFiles(fileList) {
  const files = [...fileList].filter((f) => f.type.startsWith('image/'));
  if (!files.length) {
    status('没有识别到图片文件', 'err');
    return;
  }

  for (const file of files) {
    try {
      status(`压缩 ${file.name}…`, 'busy');
      const { blob, ext, from, to } = await compress(file);
      const qs = new URLSearchParams({ type: state.type, slug: uploadSlug(), ext });
      const data = await api(`/api/upload?${qs}`, { method: 'POST', body: blob });

      if (state.type === 'note') state.images.push(data.url);
      else insertIntoBody(`![](${data.url})`);

      status(`${file.name}：${kb(from)} → ${kb(to)}`, 'ok');
    } catch (err) {
      status(err.message, 'err');
    }
  }

  renderThumbs();
  renderPreview();
  markDirty();
}

/* ---------------- 保存 / 发布 ---------------- */

function validate() {
  if (!/^\d{4}-\d{2}-\d{2}/.test($('fDate').value || '')) return '请先选时间';

  if (state.type === 'post') {
    if (!$('fTitle').value.trim()) return '标题不能为空';
    if (!$('fDesc').value.trim()) return '描述不能为空（列表和 SEO 会用到）';
    if ($('fTitle').value.trim().length > 120) return '标题超过 120 字';
    if ($('fDesc').value.trim().length > 300) return '描述超过 300 字';
  } else {
    const cat = $('fCategory').value;
    if (!cat) return '请选择分类';
    if (cat.length > 12) return '分类名超过 12 字';
    if ($('fLocation').value.trim().length > 60) return '地点超过 60 字';
    if ($('fMood').value.trim().length > 8) return '心情只放一个 emoji';
    if (!$('fDraft').checked && !$('body').value.trim() && !state.images.length) {
      return '正文和配图都空着，加点什么再发';
    }
  }
  return '';
}

function commitMessage() {
  if (state.type === 'note') {
    const cat = $('fCategory').value || '说说';
    return `note: ${cat} · ${$('fDate').value.replace('T', ' ')}`;
  }
  return `post: ${$('fTitle').value.trim() || '无标题'}`;
}

async function save(publish) {
  if (state.busy) return;

  const problem = validate();
  if (problem) {
    status(problem, 'err');
    return;
  }

  state.busy = true;
  setButtons(true);

  try {
    state.author = $('fAuthor').value.trim();
    saveSettings();

    const payload = { type: state.type, filename: state.filename, data: collect(), body: $('body').value };
    status('保存中…', 'busy');
    const res = await postJSON('/api/save', payload);
    state.filename = res.filename;
    setDirty(false);
    clearDraft();
    status(`已保存 ${res.path}`, 'ok');
    await refreshList();

    if (publish) {
      status('提交并推送到 GitHub…', 'busy');
      const out = await postJSON('/api/publish', { message: commitMessage() });
      if (!out.ok) {
        status(`发布失败（${out.step}）：${out.output.split('\n').filter(Boolean).slice(-2).join(' ')}`, 'err');
        console.warn(out.output);
      } else if (out.step === 'noop') {
        status('已保存，但没有需要提交的改动', 'ok');
      } else {
        status('已推送，EdgeOne 会自动重新构建', 'ok');
      }
      await refreshGit();
    }
  } catch (err) {
    status(err.message, 'err');
  } finally {
    state.busy = false;
    setButtons(false);
  }
}

function setButtons(disabled) {
  ['btnSave', 'btnSaveDraft', 'btnPublish'].forEach((id) => {
    $(id).disabled = disabled;
  });
}

/* ---------------- 列表 / git ---------------- */

async function refreshList() {
  const data = await api('/api/list');
  state.items = { note: data.notes, post: data.posts };
  state.categories = data.categories.length ? data.categories : ['杂项'];
  state.defaultAuthor = data.defaultAuthor || '站长';

  const catSelect = $('fCategory');
  if (!catSelect.options.length) {
    state.categories.forEach((c) => catSelect.add(new Option(c, c)));
    catSelect.value = state.categories.includes('杂项') ? '杂项' : state.categories[0];
  }

  if (!$('fAuthor').value.trim()) $('fAuthor').value = state.author || state.defaultAuthor;

  updateGitPill(data.git);
  if ($('overlay').classList.contains('is-open')) renderLibrary();
  if (state.view === 'overview') renderOverview();
}

function updateGitPill(git) {
  const parts = [git.branch];
  if (git.dirty) parts.push(`${git.dirty} 处改动`);
  if (git.ahead) parts.push(`待推送 ${git.ahead}`);
  const pill = $('gitPill');
  pill.textContent = parts.join(' · ');
  pill.classList.toggle('is-dirty', Boolean(git.dirty || git.ahead));
  pill.title = git.files.length ? git.files.join('\n') : '工作区干净';
}

async function refreshGit() {
  try {
    updateGitPill(await api('/api/git'));
  } catch {
    /* 忽略 */
  }
}

/* ---------------- 内容库 ---------------- */

function openLibrary() {
  $('overlay').classList.add('is-open');
  $('libSearch').value = '';
  renderLibrary();
  setTimeout(() => $('libSearch').focus(), 30);
}

function closeLibrary() {
  $('overlay').classList.remove('is-open');
}

function renderLibrary() {
  const q = $('libSearch').value.trim().toLowerCase();
  const filter = state.libFilter;

  const rows = [];
  for (const type of ['note', 'post']) {
    if (filter === 'note' || filter === 'post') {
      if (filter !== type) continue;
    }
    for (const it of state.items[type] || []) {
      if (filter === 'draft' && !it.draft) continue;
      const hay = `${it.title} ${it.summary} ${it.pubDate} ${it.filename} ${it.category || ''}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      rows.push(it);
    }
  }

  rows.sort((a, b) => String(b.pubDate).localeCompare(String(a.pubDate)));

  const list = $('libList');
  if (!rows.length) {
    list.innerHTML = `<p class="library__empty">${q ? '没有匹配的内容' : '还没有内容'}</p>`;
    $('libCount').textContent = '0 条';
    return;
  }

  list.innerHTML = rows
    .map((it) => {
      const label = it.type === 'note' ? '说说' : '文章';
      const title = it.type === 'post' ? it.title : `${it.category || '说说'}${it.summary ? ` · ${it.summary}` : ''}`;
      const bits = [it.pubDate || '—'];
      if (it.type === 'note' && it.imageCount) bits.push(`${it.imageCount} 张图`);
      return `
        <div class="lib-row" data-type="${it.type}" data-file="${escapeHtml(it.filename)}">
          <span class="lib-badge${it.type === 'post' ? ' lib-badge--post' : ''}">${label}</span>
          <div class="lib-row__meta">
            <div class="lib-row__title">${escapeHtml(title)}${it.draft ? '<span class="lib-row__draft">草稿</span>' : ''}</div>
            <div class="lib-row__sub">${escapeHtml(bits.join(' · '))}　${escapeHtml(it.filename)}</div>
          </div>
          <button class="lib-row__del" type="button" data-del="${escapeHtml(it.filename)}" data-type="${it.type}">删除</button>
        </div>`;
    })
    .join('');

  $('libCount').textContent = `共 ${rows.length} 条`;
}

async function openItem(type, filename) {
  if (state.dirty && !confirm('打开其他内容会丢掉当前未保存的修改，继续？')) return;
  try {
    setType(type, { force: true });
    const data = await api(`/api/item?type=${type}&filename=${encodeURIComponent(filename)}`);
    state.filename = data.filename;
    applyItem(data.data);
    $('body').value = data.body.trim();
    if (type === 'post') $('fSlug').value = data.filename.replace(/\.mdx?$/, '');
    setDirty(false);
    clearDraft();
    renderAvatar();
    renderThumbs();
    renderPreview();
    closeLibrary();
    status(`已打开 ${filename}`, 'ok');
  } catch (err) {
    status(err.message, 'err');
  }
}

async function deleteItem(type, filename) {
  if (!confirm(`删除「${filename}」？\n\n文件会移到 .trash/ 目录，需要时可以手动恢复。`)) return;
  try {
    const res = await postJSON('/api/delete', { type, filename });
    if (state.filename === filename) {
      state.filename = '';
      state.dirty = false;
    }
    await refreshList();
    renderLibrary();
    status(`已删除，移到 ${res.trashed}`, 'ok');
  } catch (err) {
    status(err.message, 'err');
  }
}

/* ---------------- 主题 ---------------- */

function applyTheme(next) {
  const root = document.documentElement;
  root.classList.add('is-switching');
  setTimeout(() => root.classList.remove('is-switching'), 220);
  root.setAttribute('data-theme', next);
  try {
    localStorage.setItem('studio-theme', next);
  } catch {
    /* 忽略 */
  }
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme');
  applyTheme(current === 'dark' ? 'light' : 'dark');
}

/* ---------------- 类型切换 ---------------- */

function isDirty() {
  return state.dirty;
}

function setDirty(v) {
  state.dirty = Boolean(v);
  const flag = $('dirtyFlag');
  if (flag) flag.classList.toggle('is-on', state.dirty);
  const dot = document.querySelector('.brand__dot');
  if (dot) dot.classList.toggle('is-dirty', state.dirty);
  if (state.dirty) scheduleDraft();
}

function markDirty() {
  setDirty(true);
}

/* ---------------- 自动保存草稿（localStorage，30s 防抖） ---------------- */

const DRAFT_KEY = 'studio-draft';
let draftTimer = null;

function scheduleDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(persistDraft, 30000);
}

function persistDraft() {
  try {
    localStorage.setItem(
      DRAFT_KEY,
      JSON.stringify({
        type: state.type,
        filename: state.filename,
        body: $('body').value,
        fields: {
          fTitle: $('fTitle').value,
          fDesc: $('fDesc').value,
          fSlug: $('fSlug').value,
          fCategory: $('fCategory').value,
          fLocation: $('fLocation').value,
          fMood: $('fMood').value,
          fDate: $('fDate').value,
          fTags: $('fTags').value,
          fAuthor: $('fAuthor').value,
          fCover: $('fCover').value,
          fPinned: $('fPinned').checked,
          fDraft: $('fDraft').checked,
          fComments: $('fComments').checked,
          images: state.images,
          avatar: state.avatar,
        },
      })
    );
  } catch {
    /* 忽略 */
  }
}

function clearDraft() {
  try {
    localStorage.removeItem(DRAFT_KEY);
  } catch {
    /* 忽略 */
  }
}

function renderLiveStats() {
  const t = $('body').value;
  const chars = t.replace(/\s/g, '').length;
  const paras = t.trim() ? t.trim().split(/\n\s*\n/).filter(Boolean).length : 0;
  const mins = Math.max(1, Math.round(chars / 400));
  const el = $('liveStats');
  if (el) el.textContent = `${chars} 字 · ${paras} 段 · 约 ${mins} 分钟`;
}

function restoreDraft() {
  let raw;
  try {
    raw = localStorage.getItem(DRAFT_KEY);
  } catch {
    return false;
  }
  if (!raw) return false;
  let d;
  try {
    d = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!d || !d.body || !d.body.trim()) return false;
  if (
    !confirm('检测到上次未保存的草稿，是否恢复？\n（选「取消」会保留当前空白，草稿将在下次编辑时被覆盖）')
  ) {
    clearDraft();
    return false;
  }
  setType(d.type === 'post' ? 'post' : 'note', { force: true });
  const f = d.fields || {};
  $('fTitle').value = f.fTitle || '';
  $('fDesc').value = f.fDesc || '';
  $('fSlug').value = f.fSlug || '';
  $('fCategory').value = f.fCategory || '杂项';
  $('fLocation').value = f.fLocation || '';
  $('fMood').value = f.fMood || '';
  $('fDate').value = f.fDate || '';
  $('fTags').value = f.fTags || '';
  $('fAuthor').value = f.fAuthor || '';
  $('fCover').value = f.fCover || '';
  $('fPinned').checked = Boolean(f.fPinned);
  $('fDraft').checked = Boolean(f.fDraft);
  $('fComments').checked = Boolean(f.fComments);
  state.images = Array.isArray(f.images) ? f.images.filter(Boolean) : [];
  state.avatar = f.avatar || state.settingsAvatar || '';
  $('body').value = d.body;
  state.filename = d.filename || '';
  setDirty(true);
  renderAvatar();
  renderThumbs();
  renderPreview();
  return true;
}

function setType(type, { force = false } = {}) {
  if (type === state.type && !force) return;
  if (isDirty() && !force && !confirm('切换类型会清空当前内容，继续？')) return;

  state.type = type;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('is-active', t.dataset.type === type));

  document.querySelectorAll('[data-for]').forEach((el) => {
    el.style.display = el.dataset.for === type ? '' : 'none';
  });

  $('dateLabel').textContent = type === 'note' ? '时间' : '发布日期';
  $('fDate').type = type === 'note' ? 'datetime-local' : 'date';
  $('dropHint').textContent = type === 'note' ? '说说：进九宫格' : '文章：插入正文';
  $('imgHint').textContent = type === 'note' ? '自动转 webp · 长边压到 1600' : '插入正文的图片同样会压缩';

  resetForm();
  $('body').placeholder = type === 'note' ? '随便写点什么…' : '正文从这里开始，支持 Markdown';
  status(type === 'note' ? '新建说说' : '新建文章');
}

/* ---------------- 站点配置（说说分类 / 在玩 / 在听） ---------------- */

const siteState = { categories: [], games: [] };

const hexSafe = (c) => (/^#[0-9a-fA-F]{6}$/.test(String(c || '')) ? String(c) : '#94a3b8');

const siteEmpty = (text) => `<p class="site-empty">${text}</p>`;

function renderSiteCats() {
  $('siteCats').innerHTML =
    siteState.categories
      .map(
        (c, i) => `<div class="site-row" data-cat="${i}">
        <input class="site-color" type="color" value="${hexSafe(c.color)}" title="分类颜色" aria-label="分类颜色" />
        <input class="site-input" type="text" maxlength="12" value="${escapeHtml(c.name || '')}" placeholder="分类名，如 读书" aria-label="分类名" />
        <button class="linkbtn" type="button" data-del-cat="${i}">删除</button>
      </div>`
      )
      .join('') || siteEmpty('还没有分类，点下面加一个。');
}

function renderSiteGames() {
  $('siteGames').innerHTML =
    siteState.games
      .map(
        (g, i) => `<div class="site-row" data-game="${i}">
        <input class="site-input site-input--sm" type="text" maxlength="60" value="${escapeHtml(g.name || '')}" placeholder="游戏名" aria-label="游戏名" />
        <input class="site-input site-input--grow" type="text" maxlength="60" value="${escapeHtml(g.note || '')}" placeholder="一句备注（可空）" aria-label="备注" />
        <button class="linkbtn" type="button" data-del-game="${i}">删除</button>
      </div>`
      )
      .join('') || siteEmpty('没有在玩的，首页这张卡会自动隐藏。');
}

function renderSite() {
  renderSiteCats();
  renderSiteGames();
}

/** 把表单里的行读回模型（新增/删除行前先同步，避免丢掉没提交的编辑） */
function syncSite() {
  siteState.categories = [...$('siteCats').querySelectorAll('[data-cat]')].map((row) => ({
    name: row.querySelector('.site-input').value.trim(),
    color: row.querySelector('.site-color').value,
  }));
  siteState.games = [...$('siteGames').querySelectorAll('[data-game]')].map((row) => ({
    name: row.querySelector('.site-input--sm').value.trim(),
    note: row.querySelector('.site-input--grow').value.trim(),
  }));
}

async function openSite() {
  $('siteOverlay').classList.add('is-open');
  $('siteHint').textContent = '读取中…';
  try {
    const data = await api('/api/site');
    siteState.categories = (data.categories || []).map((c) => ({ name: c.name || '', color: hexSafe(c.color) }));
    siteState.games = data.afterwork?.playing?.games || [];
    $('siteListenDesc').value = data.afterwork?.listening?.desc || '';
    $('siteListenArtists').value = (data.afterwork?.listening?.artists || []).join(', ');
    const savedTracks = data.afterwork?.listening?.tracks || [];
    ntState.tracks = savedTracks.length ? savedTracks : [];
    ntState.picked = new Set(ntState.tracks.map((t) => t.id));
    renderNtTracks();
    if (ntState.tracks.length) {
      $('neteaseHint').textContent = `当前「在听」里存了 ${ntState.tracks.length} 首歌`;
    }
    readStoredCookie();
    renderSite();
    $('siteHint').textContent = '改完点保存，再点发布才会提交到仓库';
  } catch (err) {
    $('siteHint').textContent = `读取失败：${err.message}`;
  }
}

function closeSite() {
  $('siteOverlay').classList.remove('is-open');
}

function setSiteButtons(disabled) {
  ['btnSiteSave', 'btnSitePublish'].forEach((id) => {
    $(id).disabled = disabled;
  });
}

async function saveSite(publish) {
  if (state.busy) return;
  syncSite();

  const categories = siteState.categories.filter((c) => c.name);
  if (!categories.length) {
    $('siteHint').textContent = '分类标签至少要留一个';
    return;
  }

  const payload = {
    categories,
    afterwork: {
      playing: { games: siteState.games.filter((g) => g.name) },
      listening: {
        desc: $('siteListenDesc').value.trim(),
        artists: splitTags($('siteListenArtists').value),
        tracks: ntState.tracks.filter((t) => ntState.picked.has(t.id)).slice(0, 20),
      },
    },
  };

  state.busy = true;
  setSiteButtons(true);
  $('siteHint').textContent = '保存中…';

  try {
    const res = await postJSON('/api/site', payload);

    // 分类下拉跟着更新，新建说说时立刻能选到新分类
    state.categories = res.categories.map((c) => c.name);
    const sel = $('fCategory');
    const prev = sel.value;
    sel.innerHTML = '';
    state.categories.forEach((c) => sel.add(new Option(c, c)));
    sel.value = state.categories.includes(prev)
      ? prev
      : state.categories.includes('杂项')
        ? '杂项'
        : state.categories[0];

    $('siteHint').textContent = `已保存 ${res.files.join(' + ')}`;

    if (publish) {
      $('siteHint').textContent = '提交并推送…';
      const out = await postJSON('/api/publish', { message: 'site: 更新站点配置（分类 / 下班后清单）' });
      if (!out.ok) {
        $('siteHint').textContent = `发布失败（${out.step}）：${out.output.split('\n').filter(Boolean).slice(-2).join(' ')}`;
      } else if (out.step === 'noop') {
        $('siteHint').textContent = '已保存，没有需要提交的改动';
      } else {
        $('siteHint').textContent = '已推送，EdgeOne 会自动重新构建';
      }
      await refreshGit();
    }
  } catch (err) {
    $('siteHint').textContent = `保存失败：${err.message}`;
  } finally {
    state.busy = false;
    setSiteButtons(false);
  }
}

/* ---------------- 书架面板（加书 / 豆瓣查询 / 封面 / 排序 / 读完） ---------------- */

const bookState = { books: [], sel: -1, busy: false };

const bkHint = (text) => {
  $('bookHint').textContent = text;
};

const bkFields = () => $('bookFields');
const bkDraft = () => (bookState.sel >= 0 ? bookState.books[bookState.sel] : null);

/** 服务端也会清洗一遍，这里只负责把缺字段补齐，免得表单出现 undefined */
function normalizeBook(raw) {
  return {
    slug: String(raw?.slug || ''),
    title: String(raw?.title || ''),
    author: String(raw?.author || ''),
    nationality: String(raw?.nationality || ''),
    translator: String(raw?.translator || ''),
    publisher: String(raw?.publisher || ''),
    year: String(raw?.year || ''),
    pages: Number(raw?.pages) || 0,
    cover: String(raw?.cover || ''),
    douban: String(raw?.douban || ''),
    status: raw?.status === 'finished' ? 'finished' : 'reading',
    progress: Math.max(0, Math.min(100, Number(raw?.progress) || 0)),
    note: String(raw?.note || ''),
    intro: String(raw?.intro || ''),
    review: String(raw?.review || ''),
    quotes: Array.isArray(raw?.quotes) ? raw.quotes.map((q) => String(q)) : [],
    rating: Number(raw?.rating) || 0,
    finishedAt: String(raw?.finishedAt || ''),
    _remoteCover: '',
  };
}

/** 书名 → 英文链接；中文书名会被过滤成空，那就交给服务端退回豆瓣 id */
const autoSlug = (title) =>
  String(title || '')
    .toLowerCase()
    .replace(/['"《》]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

function renderBookList() {
  const rows = bookState.books.map((b, i) => {
    const badge =
      b.status === 'finished' ? '读完' : `${Math.max(0, Math.min(100, Number(b.progress) || 0))}%`;
    return `<div class="bk-row${i === bookState.sel ? ' is-active' : ''}" data-book-row="${i}">
      <span class="bk-row__thumb">${b.cover ? `<img src="${escapeHtml(b.cover)}" alt="" />` : '<i></i>'}</span>
      <span class="bk-row__text">
        <b>${escapeHtml(b.title || '未命名')}</b>
        <em>${escapeHtml([b.author, badge].filter(Boolean).join(' · '))}</em>
      </span>
      <span class="bk-row__ops">
        <button class="bk-mini" type="button" data-move="-1" data-idx="${i}" title="上移一位">↑</button>
        <button class="bk-mini" type="button" data-move="1" data-idx="${i}" title="下移一位">↓</button>
        <button class="bk-mini" type="button" data-toggle-finish="${i}" title="${b.status === 'finished' ? '改回在读' : '标记读完'}">${b.status === 'finished' ? '↺' : '✓'}</button>
      </span>
    </div>`;
  });

  $('bookList').innerHTML = rows.join('') || '<p class="site-empty">书架还是空的，点下面「＋ 新书」。</p>';
  $('bookCount').textContent = `${bookState.books.length} 本`;
}

function renderBookCover() {
  const b = bkDraft();
  const box = $('bkCoverBox');
  box.innerHTML = b?.cover
    ? `<img src="${escapeHtml(b.cover)}" alt="" />`
    : '<span class="book-cover__none">无</span>';
}

function renderBookForm() {
  const b = bkDraft();
  $('bookPlaceholder').hidden = !!b;
  bkFields().hidden = !b;
  if (!b) return;

  $('bkTitle').value = b.title;
  $('bkAuthor').value = b.author;
  $('bkNation').value = b.nationality;
  $('bkTranslator').value = b.translator;
  $('bkPublisher').value = b.publisher;
  $('bkYear').value = b.year;
  $('bkPages').value = b.pages || '';
  $('bkStatus').value = b.status;
  $('bkProgress').value = b.progress;
  $('bkFinishedAt').value = b.finishedAt;
  $('bkNote').value = b.note;
  $('bkRating').value = String(b.rating);
  $('bkSlug').value = b.slug;
  $('bkIntro').value = b.intro;
  $('bkReview').value = b.review;
  $('bkQuotes').value = b.quotes.join('\n');
  $('bkDoubanLink').innerHTML = b.douban
    ? `<a href="${escapeHtml(b.douban)}" target="_blank" rel="noopener">豆瓣条目 ↗</a>`
    : '';
  // 豆瓣查询框跟着这本书走：有链接就显示链接，没有就显示书名
  $('bkQuery').value = b.douban || b.title || '';
  $('bkResults').innerHTML = '';
  renderBookCover();
  syncBookStatusUI();
}

/** 状态切换时只管该管的字段，避免填了进度又被改成读完 */
function syncBookStatusUI() {
  const finished = $('bkStatus').value === 'finished';
  $('bkProgressLabel').hidden = finished;
  $('bkProgress').parentElement.hidden = finished;
  $('bkFinishedLabel').hidden = !finished;
  $('bkFinishedAt').hidden = !finished;
  document.querySelectorAll('[data-bk-date]').forEach((b) => {
    b.hidden = !finished;
  });
}

/** 把表单读回选中的那本书 */
function readBookForm() {
  const b = bkDraft();
  if (!b) return;
  b.title = $('bkTitle').value.trim();
  b.author = $('bkAuthor').value.trim();
  b.nationality = $('bkNation').value.trim();
  b.translator = $('bkTranslator').value.trim();
  b.publisher = $('bkPublisher').value.trim();
  b.year = $('bkYear').value.trim();
  b.pages = Math.max(0, Number($('bkPages').value) || 0);
  b.status = $('bkStatus').value === 'finished' ? 'finished' : 'reading';
  b.progress = Math.max(0, Math.min(100, Number($('bkProgress').value) || 0));
  b.finishedAt = $('bkFinishedAt').value || '';
  b.note = $('bkNote').value.trim();
  b.rating = Number($('bkRating').value) || 0;
  b.slug = $('bkSlug').value.trim();
  b.intro = $('bkIntro').value;
  b.review = $('bkReview').value;
  b.quotes = $('bkQuotes')
    .value.split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  if (b.status === 'finished' && !b.finishedAt) b.finishedAt = new Date().toISOString().slice(0, 10);
}

function selectBook(index) {
  readBookForm();
  bookState.sel = index;
  renderBookList();
  renderBookForm();
}

function addBook() {
  readBookForm();
  bookState.books.push(normalizeBook({ status: 'reading', progress: 0 }));
  bookState.sel = bookState.books.length - 1;
  renderBookList();
  renderBookForm();
  $('bkTitle').focus();
  bkHint('填书名就行，其他可以点「查询」让豆瓣自动补');
}

async function openBooks({ fresh = false } = {}) {
  if ($('bookOverlay').classList.contains('is-open') && !fresh) return;
  readBookForm();
  $('bookOverlay').classList.add('is-open');
  bkHint('读取中…');
  try {
    const data = await api('/api/books');
    bookState.books = (data.books || []).map(normalizeBook);
    bookState.sel = bookState.books.length ? 0 : -1;
    renderBookList();
    renderBookForm();
    bkHint('改完点保存，再点发布才会提交到仓库');
    if (fresh) addBook();
  } catch (err) {
    bkHint(`读取失败：${err.message}`);
  }
}

function closeBooks() {
  readBookForm();
  $('bookOverlay').classList.remove('is-open');
}

function setBookButtons(disabled) {
  ['btnBookSave', 'btnBookPublish'].forEach((id) => {
    $(id).disabled = disabled;
  });
}

/* ---- 豆瓣 ---- */

function applyDouban(detail) {
  const b = bkDraft();
  if (!b) return;
  b.title = detail.title || b.title;
  b.author = detail.author || b.author;
  b.nationality = detail.nationality || b.nationality;
  b.translator = detail.translator || b.translator;
  b.publisher = detail.publisher || b.publisher;
  b.year = detail.year || b.year;
  b.pages = Number(detail.pages) || b.pages;
  b.intro = detail.intro || b.intro;
  b.douban = detail.url || b.douban;
  b._remoteCover = detail.cover || '';
  if (!b.slug) b.slug = autoSlug(b.title) || (detail.id ? `book-${detail.id}` : '');
  renderBookForm();
  if (b._remoteCover) downloadDoubanCover();
}

function renderDoubanResults(items) {
  $('bkResults').innerHTML = items
    .map(
      (it) => `<button class="bk-cand" type="button" data-douban-id="${escapeHtml(it.id)}">
      ${it.cover ? `<img src="${escapeHtml(it.cover)}" alt="" loading="lazy" />` : '<i></i>'}
      <span><b>${escapeHtml(it.title)}</b><em>${escapeHtml([it.author, it.year].filter(Boolean).join(' · '))}</em></span>
    </button>`
    )
    .join('');
}

async function runDoubanSearch() {
  const q = $('bkQuery').value.trim();
  if (!q) {
    bkHint('先写个书名，或者把豆瓣链接粘进来');
    return;
  }
  $('bkResults').innerHTML = '';
  bkHint('正在查豆瓣…');
  try {
    const data = await api(`/api/douban?q=${encodeURIComponent(q)}`);
    if (data.book) {
      applyDouban(data.book);
      bkHint('已经从豆瓣填好，检查一下再保存');
      return;
    }
    if (!data.items?.length) {
      bkHint('没查到。试试加上作者名，比如「窄门 纪德」');
      return;
    }
    renderDoubanResults(data.items);
    bkHint(`找到 ${data.items.length} 个版本，点一个填入`);
  } catch (err) {
    bkHint(`豆瓣查询失败：${err.message}`);
  }
}

/** 下载豆瓣封面存到 public/images/books/（不热链人家的图床） */
async function downloadDoubanCover() {
  const b = bkDraft();
  if (!b) return;
  const remote = b._remoteCover || '';
  if (!remote) {
    bkHint('这本书还没有豆瓣封面地址，先「查询」一次');
    return;
  }
  bkHint('下载封面…');
  try {
    const qs = new URLSearchParams({ slug: b.slug || autoSlug(b.title) || 'book', url: remote });
    const data = await api(`/api/bookcover?${qs}`);
    b.cover = data.url;
    b._remoteCover = '';
    renderBookCover();
    bkHint(`封面已存 ${data.url}`);
  } catch (err) {
    bkHint(`封面下载失败：${err.message}（可以先手动上传）`);
  }
}

async function uploadBookCover(file) {
  const b = bkDraft();
  if (!b) return;
  try {
    bkHint(`压缩 ${file.name}…`);
    const { blob, ext, from, to } = await compress(file, 900, 0.85);
    const qs = new URLSearchParams({ slug: b.slug || autoSlug(b.title) || 'book', ext });
    const data = await api(`/api/bookcover?${qs}`, { method: 'POST', body: blob });
    b.cover = data.url;
    renderBookCover();
    bkHint(`封面已存 ${data.url}（${kb(from)} → ${kb(to)}）`);
  } catch (err) {
    bkHint(`上传失败：${err.message}`);
  }
}

/* ---- 保存 ---- */

async function saveBooks(publish) {
  if (bookState.busy) return;
  readBookForm();

  if (!bookState.books.some((b) => b.title.trim())) {
    bkHint('至少要有一本书，书名不能为空');
    return;
  }

  const payload = {
    books: bookState.books.map((b) => {
      const { _remoteCover, ...rest } = b;
      return rest;
    }),
  };

  bookState.busy = true;
  setBookButtons(true);
  bkHint('保存中…');

  try {
    const res = await postJSON('/api/books', payload);
    // 服务端会改 slug（去重 / 兜底），保存后按返回值重建，免得前后端不一致
    bookState.books = (res.books || []).map(normalizeBook);
    bookState.sel = Math.min(bookState.sel, bookState.books.length - 1);
    renderBookList();
    renderBookForm();
    bkHint(`已保存 ${res.file}`);

    if (publish) {
      bkHint('提交并推送…');
      const out = await postJSON('/api/publish', { message: 'books: 更新书架' });
      if (!out.ok) {
        bkHint(`发布失败（${out.step}）：${out.output.split('\n').filter(Boolean).slice(-2).join(' ')}`);
      } else if (out.step === 'noop') {
        bkHint('已保存，没有需要提交的改动');
      } else {
        bkHint('已推送，EdgeOne 会自动重新构建');
      }
      await refreshGit();
    }
  } catch (err) {
    bkHint(`保存失败：${err.message}`);
  } finally {
    bookState.busy = false;
    setBookButtons(false);
  }
}



/* ---------------- 事件绑定 ---------------- */

function bind() {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => setType(tab.dataset.type));
  });

  $('btnTheme').addEventListener('click', toggleTheme);

  $('btnPreviewToggle').addEventListener('click', () => {
    const app = document.querySelector('.app');
    const on = app.classList.toggle('show-preview');
    $('btnPreviewToggle').textContent = on ? '隐藏预览' : '预览';
  });

  $('btnNew').addEventListener('click', () => {
    if (isDirty() && !confirm('新建会清空当前内容，继续？')) return;
    resetForm();
    clearDraft();
    status('已清空，开始写新的');
  });

  $('btnLibrary').addEventListener('click', openLibrary);
  $('overlay').addEventListener('click', (e) => {
    if (e.target === $('overlay')) closeLibrary();
  });

  $('btnSiteClose').addEventListener('click', closeSite);
  $('siteOverlay').addEventListener('click', (e) => {
    if (e.target === $('siteOverlay')) closeSite();
  });
  $('btnSiteSave').addEventListener('click', () => saveSite(false));
  $('btnSitePublish').addEventListener('click', () => saveSite(true));

  $('btnAddCat').addEventListener('click', () => {
    syncSite();
    siteState.categories.push({ name: '', color: '#94a3b8' });
    renderSiteCats();
  });
  $('btnAddGame').addEventListener('click', () => {
    syncSite();
    siteState.games.push({ name: '', note: '' });
    renderSiteGames();
  });
  $('siteBody').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-del-cat],[data-del-game]');
    if (!btn) return;
    syncSite();
    if (btn.dataset.delCat !== undefined) {
      siteState.categories.splice(Number(btn.dataset.delCat), 1);
      renderSiteCats();
    } else {
      siteState.games.splice(Number(btn.dataset.delGame), 1);
      renderSiteGames();
    }
  });

  /* 书架面板 */
  $('btnBookClose').addEventListener('click', closeBooks);
  $('bookOverlay').addEventListener('click', (e) => {
    if (e.target === $('bookOverlay')) closeBooks();
  });
  $('btnBookSave').addEventListener('click', () => saveBooks(false));
  $('btnBookPublish').addEventListener('click', () => saveBooks(true));
  $('btnBookAdd').addEventListener('click', addBook);
  $('btnBkSearch').addEventListener('click', runDoubanSearch);
  $('bkQuery').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runDoubanSearch();
    }
  });
  $('bkStatus').addEventListener('change', syncBookStatusUI);

  $('bkResults').addEventListener('click', async (e) => {
    const cand = e.target.closest('[data-douban-id]');
    if (!cand) return;
    bkHint('取详情…');
    try {
      const data = await api(`/api/douban?id=${encodeURIComponent(cand.dataset.doubanId)}`);
      applyDouban(data.book);
      bkHint('已填入，检查一下再保存');
    } catch (err) {
      bkHint(`取详情失败：${err.message}`);
    }
  });

  $('bookList').addEventListener('click', (e) => {
    const moveBtn = e.target.closest('[data-move]');
    if (moveBtn) {
      const from = Number(moveBtn.dataset.idx);
      const to = from + Number(moveBtn.dataset.move);
      if (to < 0 || to >= bookState.books.length) return;
      readBookForm();
      const [item] = bookState.books.splice(from, 1);
      bookState.books.splice(to, 0, item);
      bookState.sel = to;
      renderBookList();
      renderBookForm();
      return;
    }

    const finishBtn = e.target.closest('[data-toggle-finish]');
    if (finishBtn) {
      const idx = Number(finishBtn.dataset.toggleFinish);
      const b = bookState.books[idx];
      if (!b) return;
      readBookForm();
      if (b.status === 'finished') {
        b.status = 'reading';
        if (b.progress >= 100) b.progress = 99;
        b.finishedAt = '';
      } else {
        b.status = 'finished';
        b.progress = 100;
        b.finishedAt = b.finishedAt || new Date().toISOString().slice(0, 10);
      }
      bookState.sel = idx;
      renderBookList();
      renderBookForm();
      bkHint(b.status === 'finished' ? '已挪到「读完了」，别忘了保存' : '已改回「在读」，别忘了保存');
      return;
    }

    const row = e.target.closest('[data-book-row]');
    if (row) selectBook(Number(row.dataset.bookRow));
  });

  $('btnBkUpload').addEventListener('click', () => $('bkFile').click());
  $('bkFile').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) uploadBookCover(file);
  });
  $('btnBkFromDouban').addEventListener('click', async () => {
    const b = bkDraft();
    if (!b) return;
    if (!b._remoteCover && b.douban) {
      const id = (b.douban.match(/subject\/(\d+)/) || [])[1];
      if (id) {
        try {
          const data = await api(`/api/douban?id=${id}`);
          b._remoteCover = data.book?.cover || '';
        } catch (err) {
          bkHint(`取豆瓣封面失败：${err.message}`);
          return;
        }
      }
    }
    downloadDoubanCover();
  });
  $('btnBkCoverClear').addEventListener('click', () => {
    const b = bkDraft();
    if (!b) return;
    b.cover = '';
    b._remoteCover = '';
    renderBookCover();
  });
  $('btnBkDelete').addEventListener('click', () => {
    const b = bkDraft();
    if (!b) return;
    if (!confirm(`删除《${b.title || '未命名'}》？只从 books.json 里移除，封面文件留在 public/images/books/。`)) return;
    bookState.books.splice(bookState.sel, 1);
    bookState.sel = bookState.books.length ? Math.min(bookState.sel, bookState.books.length - 1) : -1;
    renderBookList();
    renderBookForm();
    bkHint('已从书架移除，记得保存');
  });


  $('libSearch').addEventListener('input', renderLibrary);

  $('libFilters').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-filter]');
    if (!chip) return;
    state.libFilter = chip.dataset.filter;
    $('libFilters').querySelectorAll('.chip').forEach((c) => c.classList.toggle('is-active', c === chip));
    renderLibrary();
  });

  $('libList').addEventListener('click', (e) => {
    const del = e.target.closest('[data-del]');
    if (del) {
      e.stopPropagation();
      deleteItem(del.dataset.type, del.dataset.del);
      return;
    }
    const row = e.target.closest('.lib-row');
    if (row) openItem(row.dataset.type, row.dataset.file);
  });

  ['fCategory', 'fMood', 'fLocation', 'fDate', 'fTitle', 'fDesc', 'fSlug', 'fAuthor'].forEach((id) => {
    $(id).addEventListener('input', () => {
      markDirty();
      renderPreview();
    });
    $(id).addEventListener('change', renderPreview);
  });

  $('fTitle').addEventListener('input', () => {
    if (state.type !== 'post' || $('fSlug').value.trim()) return;
    const s = $('fTitle').value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    $('slugPreview').textContent = s || 'slug';
  });

  $('fSlug').addEventListener('input', () => {
    $('slugPreview').textContent = $('fSlug').value.trim() || 'slug';
  });

  $('body').addEventListener('input', () => {
    markDirty();
    renderPreview();
  });

  $('fTags').addEventListener('input', markDirty);
  $('fPinned').addEventListener('change', markDirty);
  $('fDraft').addEventListener('change', markDirty);
  $('fComments').addEventListener('change', markDirty);
  $('fCover').addEventListener('input', markDirty);

  $('toolbar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-md]');
    if (btn) runToolbar(btn.dataset.md);
  });

  $('thumbs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-del]');
    if (!btn) return;
    state.images.splice(Number(btn.dataset.del), 1);
    markDirty();
    renderThumbs();
    renderPreview();
  });

  $('btnPick').addEventListener('click', () => $('filePicker').click());
  $('filePicker').addEventListener('change', (e) => {
    uploadFiles(e.target.files);
    e.target.value = '';
  });

  $('btnAvatar').addEventListener('click', () => $('avatarPicker').click());
  $('avatarPicker').addEventListener('change', (e) => {
    if (e.target.files[0]) uploadAvatar(e.target.files[0]);
    e.target.value = '';
  });
  $('btnAvatarClear').addEventListener('click', () => {
    state.avatar = '';
    state.settingsAvatar = '';
    saveSettings();
    renderAvatar();
    markDirty();
  });

  const dz = $('dropzone');
  ['dragenter', 'dragover'].forEach((ev) =>
    dz.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.add('is-over');
    })
  );
  ['dragleave', 'drop'].forEach((ev) =>
    dz.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.remove('is-over');
    })
  );
  dz.addEventListener('drop', (e) => uploadFiles(e.dataTransfer.files));

  $('body').addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    uploadFiles(files);
  });

  $('btnSave').addEventListener('click', () => save(false));
  $('btnSaveDraft').addEventListener('click', () => {
    $('fDraft').checked = true;
    save(false);
  });
  $('btnPublish').addEventListener('click', () => save(true));

  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;

    if (e.key === 'Escape') {
      closeLibrary();
      closeSite();
      closeBooks();
      return;
    }

    if (mod && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openLibrary();
      return;
    }

    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      save(false);
      return;
    }

    if (mod && document.activeElement === $('body')) {
      const k = e.key.toLowerCase();
      if (k === 'b') {
        e.preventDefault();
        runToolbar('bold');
      } else if (k === 'i') {
        e.preventDefault();
        runToolbar('italic');
      }
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (isDirty()) e.preventDefault();
  });
}

/* ================================================================== */
/* 后台外壳：视图切换 / 概览 / 页面文案 / 图片 / 评论                    */
/* ================================================================== */

const VIEW_TITLE = {
  overview: '概览',
  compose: '写内容',
  list: '管理',
  content: '内容块',
  comments: '评论管理',
  books: '书架',
  settings: '设置',
  library: '内容库',
};

const TEXT_SECTIONS = [
  {
    key: 'site',
    label: '基本信息',
    hint: '首页与全站',
    fields: [
      { k: 'title', label: '站点名', hint: '页头左上角、RSS 标题', max: 60 },
      { k: 'heading', label: '首页大标题', hint: '打字机效果打的就是这句', max: 40 },
      { k: 'description', label: '首页副标题', hint: '首页那句说明', max: 80 },
      { k: 'author', label: '作者署名', hint: '页脚版权', max: 20 },
      { k: 'since', label: '版权起始年份', hint: '4 位数字', max: 4, type: 'number' },
    ],
  },
  {
    key: 'about',
    label: '关于页',
    hint: '/about',
    fields: [
      { k: 'bio', label: '自我介绍', hint: '关于页开场那句，空行分段', max: 400, type: 'area' },
      { k: 'timelineTitle', label: '时间线标题', hint: '默认「这里发生过的事」', max: 30 },
      { k: 'contactTitle', label: '联系标题', hint: '默认「找到我」', max: 20 },
      { k: 'contactNote', label: '联系说明', hint: '邮箱那行上面的一句', max: 200, type: 'area' },
      { k: 'quote', label: '结尾引用', hint: '关于页最后那个引用块', max: 80 },
    ],
  },
  {
    key: 'posts',
    label: '文章页',
    hint: '/posts',
    fields: [
      { k: 'title', label: '页面标题', max: 20 },
      { k: 'sub', label: '页面说明', hint: '{n} 会替换成文章篇数', max: 80 },
    ],
  },
  {
    key: 'notes',
    label: '说说页',
    hint: '/notes',
    fields: [
      { k: 'title', label: '页面标题', max: 20 },
      { k: 'sub', label: '页面说明', max: 120 },
    ],
  },
  {
    key: 'notFound',
    label: '404 页',
    hint: '/404',
    fields: [{ k: 'desc', label: '说明文字', max: 120 }],
  },
];

function setView(name, { silent = false } = {}) {
  const virtual = name === 'books' || name === 'settings' || name === 'library';
  if (virtual) {
    // 书架 / 设置 / 内容库还是原来的弹层，只负责高亮导航，不切主视图
    state.view = state.view || 'overview';
    document.querySelectorAll('#nav .nav__item[data-view]').forEach((a) => {
      a.classList.toggle('is-on', a.dataset.view === name && !a.dataset.bookNew);
    });
    $('viewTitle').textContent = VIEW_TITLE[name] || $('viewTitle').textContent;
    if (!silent) history.replaceState(null, '', '#' + name);
    if (name === 'books') openBooks();
    if (name === 'settings') openSite();
    if (name === 'library') openLibrary();
    return;
  }

  const view = name;
  state.view = view;

  ['bookOverlay', 'siteOverlay', 'overlay'].forEach((id) => {
    const el = $(id);
    if (el) el.classList.remove('is-open');
  });

  document.querySelectorAll('.view').forEach((v) => {
    v.hidden = v.dataset.view !== view;
  });

  document.querySelectorAll('#nav .nav__item[data-view]').forEach((a) => {
    const on =
      a.dataset.view === view &&
      (view !== 'compose' || !a.dataset.type || a.dataset.type === state.type) &&
      (view !== 'list' || !a.dataset.list || a.dataset.list === listState.type) &&
      !a.dataset.bookNew;
    a.classList.toggle('is-on', on);
  });

  $('viewTitle').textContent = VIEW_TITLE[view] || '';
  document.querySelector('.tabs').hidden = view !== 'compose';
  $('btnPreviewToggle').hidden = view !== 'compose';
  $('btnNew').hidden = view !== 'compose';

  if (!silent) history.replaceState(null, '', '#' + view);

  if (view === 'overview') renderOverview();
  if (view === 'list') openListView();
  if (view === 'content') openContent();
  if (view === 'comments') openComments();
}

async function publishNow(message) {
  status('正在提交并推送…', 'busy');
  const res = await postJSON('/api/publish', { message });
  status(res.step === 'noop' ? '没有需要提交的改动' : '已发布到仓库', res.ok ? 'ok' : 'err');
  refreshGit();
  return res;
}

/* ---------------- 概览 ---------------- */

let overviewSeq = 0;

async function renderOverview() {
  const seq = ++overviewSeq;
  if (!state.items || (state.items.note.length === 0 && state.items.post.length === 0)) {
    try {
      await refreshList();
    } catch {
      /* 读取失败就按空站展示 */
    }
    if (seq !== overviewSeq) return;
  }

  const notes = state.items.note || [];
  const posts = state.items.post || [];
  const ym = new Date().toISOString().slice(0, 7);
  const monthNotes = notes.filter((n) => String(n.pubDate || '').startsWith(ym)).length;

  let books = [];
  let cmt = [];
  let git = {};
  try {
    books = (await api('/api/books')).books || [];
  } catch {
    books = [];
  }
  try {
    const info = await api('/api/token');
    if (info.hasToken) cmt = (await api('/api/comments')).list || [];
  } catch {
    cmt = [];
  }
  try {
    git = await api('/api/git');
  } catch {
    git = {};
  }

  const reading = books.filter((b) => b.status !== 'finished').length;
  const pending = cmt.filter((c) => !c.hidden && !c.approved);
  const last = (git.recent || [])[0];

  $('ovSub').textContent = [
    `${git.branch || 'main'} 分支`,
    `${git.dirty || 0} 处未提交改动`,
    last ? `上次提交 ${last.sha} · ${last.when}` : '还没有提交记录',
  ].join(' · ');

  $('ovStats').innerHTML = [
    { label: '文章', value: posts.length, sub: posts[0] ? `最近 ${posts[0].pubDate.slice(0, 10)}` : '还没有文章' },
    { label: '说说', value: notes.length, sub: `本月 ${monthNotes} 条` },
    { label: '书架', value: books.length, sub: `在读 ${reading} · 读完 ${books.length - reading}` },
    {
      label: '评论',
      value: cmt.length,
      sub: cmt.length ? `待处理 ${pending.length} 条` : '到评论页同步',
    },
  ]
    .map(
      (s) => `<div class="stat"><em>${s.label}</em><b>${s.value}</b><span>${escapeHtml(s.sub)}</span></div>`
    )
    .join('');

  $('ovCmtList').innerHTML = pending.length
    ? pending
        .slice(0, 4)
        .map((c) => commentRow(c, { compact: true }))
        .join('')
    : '<p class="cmt-empty">没有待处理的评论。</p>';

  $('ovBranch').textContent = git.branch || 'main';
  $('ovCommits').innerHTML = (git.recent || []).length
    ? git.recent
        .slice(0, 4)
        .map(
          (c) =>
            `<div class="list-row"><span>${escapeHtml(c.sha)}</span><b>${escapeHtml(c.subject)}</b><em>${escapeHtml(
              c.when
            )}</em></div>`
        )
        .join('')
    : '<p class="cmt-empty">还没有提交记录。</p>';

  const readingBooks = books.filter((b) => b.status !== 'finished');
  $('ovBooks').innerHTML = readingBooks.length
    ? readingBooks
        .slice(0, 3)
        .map(
          (b) => `<div class="list-row"><span>${escapeHtml(b.author || '—')}</span><b>${escapeHtml(
            b.title
          )}</b><em>${b.progress || 0}%</em></div>`
        )
        .join('')
    : '<p class="cmt-empty">没有在读的书。</p>';

  $('ovQuick').innerHTML = [
    ['写说说', 'compose', 'note'],
    ['写文章', 'compose', 'post'],
    ['加一本书', 'books', 'new'],
    ['内容块', 'content', ''],
    ['管理评论', 'comments', ''],
    ['管理列表', 'list', 'note'],
  ]
    .map(([label, view, extra]) => {
      const attrs = [`data-view="${view}"`];
      if (extra === 'note' || extra === 'post') attrs.push(`data-type="${extra}"`);
      if (extra === 'new') attrs.push('data-book-new="1"');
      if (view === 'list') attrs.push('data-list="note"');
      return `<a href="#${view}" ${attrs.join(' ')}>✦ <b>${label}</b></a>`;
    })
    .join('');

  $('ovNotes').innerHTML = notes.length
    ? notes
        .slice(0, 6)
        .map((n) => {
          const main = String(n.summary || n.title || '').slice(0, 40) || n.filename;
          const tag = n.draft ? '草稿' : n.category && n.category !== main ? n.category : '说说';
          return `<div class="list-row"><span>${escapeHtml((n.pubDate || '').slice(5, 10))}</span><b>${escapeHtml(
            main
          )}</b><em>${escapeHtml(tag)}</em></div>`;
        })
        .join('')
    : '<p class="cmt-empty">还没有说说。</p>';

  $('ovStatus').innerHTML = [
    ['分支', git.branch || '—'],
    ['未提交', `${git.dirty || 0} 个文件`],
    ['待推送', `${git.ahead || 0} 个提交`],
    ['评论存储', 'GitHub Issues'],
    ['书架', `${books.length} 本`],
  ]
    .map(([k, v]) => `<div><em>${k}</em><b>${escapeHtml(String(v))}</b></div>`)
    .join('');
}

/* ---------------- 管理 · 说说 / 文章 列表 ---------------- */

const listState = { type: 'note', q: '' };

function listItems(type) {
  const rows = (state.items?.[type] || []).slice();
  rows.sort((a, b) => String(b.pubDate).localeCompare(String(a.pubDate)));
  return rows;
}

async function openListView(type) {
  if (type === 'note' || type === 'post') listState.type = type;
  if (!state.items || (state.items.note.length === 0 && state.items.post.length === 0)) {
    try {
      await refreshList();
    } catch {
      /* 忽略 */
    }
  }
  document.querySelectorAll('[data-list-tab]').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.listTab === listState.type);
  });
  $('listTitle').textContent = listState.type === 'note' ? '说说管理' : '文章管理';
  $('btnListNew').textContent = listState.type === 'note' ? '＋ 写说说' : '＋ 写文章';
  renderListRows();
}

function renderListRows() {
  const type = listState.type;
  const q = listState.q.trim().toLowerCase();
  const all = listItems(type);
  const rows = all.filter((it) => {
    if (!q) return true;
    return `${it.title} ${it.summary} ${it.pubDate} ${it.filename} ${it.category || ''}`
      .toLowerCase()
      .includes(q);
  });

  $('listSub').textContent = `${all.length} 条${type === 'note' ? '说说' : '文章'}${q ? ` · 命中 ${rows.length}` : ''}`;

  if (!rows.length) {
    $('listRows').innerHTML = `<p class="cmt-empty">${q ? '没有匹配的内容' : '还没有内容，点右上角新建。'}</p>`;
    return;
  }

  $('listRows').innerHTML = rows
    .map((it) => {
      const title = it.type === 'post' ? it.title || it.filename : it.summary || it.title || it.filename;
      const bits = [it.pubDate || '—', it.filename];
      if (it.type === 'note' && it.imageCount) bits.push(`${it.imageCount} 张图`);
      return `<div class="libpage__row" data-type="${it.type}" data-file="${escapeHtml(it.filename)}">
        <div class="libpage__main">
          <div class="libpage__title">${escapeHtml(title)}${it.draft ? '<span class="lib-row__draft">草稿</span>' : ''}</div>
          <div class="libpage__sub">${escapeHtml(bits.join(' · '))}</div>
        </div>
        <div class="libpage__ops">
          <button class="btn btn--sm" type="button" data-open="${escapeHtml(it.filename)}" data-type="${it.type}">编辑</button>
          <button class="linkbtn linkbtn--danger" type="button" data-remove="${escapeHtml(it.filename)}" data-type="${
            it.type
          }">删除</button>
        </div>
      </div>`;
    })
    .join('');
}

/* ---------------- 内容块：页面文案 + 图片 ---------------- */

async function openContent() {
  const tab = state.contentTab === 'images' ? 'images' : 'text';
  document.querySelectorAll('[data-content-tab]').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.contentTab === tab);
  });
  document.querySelectorAll('#textForm, #imgForm').forEach((pane) => {
    pane.hidden = pane.dataset.pane !== tab;
  });
  $('btnTextReset').hidden = tab !== 'text';
  $('btnTextSave').hidden = tab !== 'text';
  $('btnTextPublish').hidden = tab !== 'text';
  $('btnImgRefresh').hidden = tab !== 'images';
  if (tab === 'images') await openImages();
  else await openText();
}

/* ---------------- 设置 · 网易云 ---------------- */

const ntState = { tracks: [], picked: new Set(), playlists: [], uid: '' };

function ntTrackRow(t) {
  const on = ntState.picked.has(t.id);
  return `<label class="nt-row${on ? ' is-on' : ''}" data-nt-id="${t.id}">
    <input type="checkbox" ${on ? 'checked' : ''} data-nt-pick="${t.id}" />
    ${t.cover ? `<img src="${escapeHtml(t.cover)}" alt="" loading="lazy" />` : '<i class="nt-cover-none">♪</i>'}
    <span class="nt-meta">
      <b>${escapeHtml(t.name)}</b>
      <em>${escapeHtml(t.artist)}${t.album ? ` · ${escapeHtml(t.album)}` : ''}${t.playCount ? ` · 播放 ${t.playCount} 次` : ''}</em>
    </span>
    ${t.url ? `<a class="nt-link" href="${escapeHtml(t.url)}" target="_blank" rel="noopener">↗</a>` : ''}
  </label>`;
}

function renderNtTracks() {
  $('neteaseTracks').innerHTML = ntState.tracks.length
    ? ntState.tracks.map(ntTrackRow).join('')
    : '';
  $('neteaseActs').hidden = ntState.tracks.length === 0;
}

function analyzeNtTracks(tracks) {
  const artists = new Map();
  tracks.forEach((t) => {
    String(t.artist || '')
      .split(' / ')
      .forEach((a) => {
        const name = a.trim();
        if (!name) return;
        artists.set(name, (artists.get(name) || 0) + 1);
      });
  });
  const top = [...artists.entries()].sort((a, b) => b[1] - a[1]);
  const hot = top.slice(0, 4).map(([n]) => n);
  return { artists: hot, unique: artists.size };
}

async function loadNeteasePlaylists() {
  const id = $('siteNeteaseUser').value.trim();
  if (!id) {
    $('neteaseHint').textContent = '先填网易云主页链接或用户 ID';
    return;
  }
  $('neteaseHint').textContent = '正在读歌单…';
  try {
    const data = await api(`/api/netease?mode=playlists&id=${encodeURIComponent(id)}`);
    ntState.uid = data.uid;
    ntState.playlists = data.playlists || [];
    if (!ntState.playlists.length) {
      $('neteaseHint').textContent = '这个用户没有公开歌单（或者歌单全是私密的）';
      return;
    }
    $('neteaseHint').textContent = `读到 ${ntState.playlists.length} 个歌单，点一个取前 20 首：`;
    $('neteaseTracks').innerHTML = ntState.playlists
      .slice(0, 12)
      .map(
        (p) => `<button class="nt-pl" type="button" data-nt-pl="${p.id}">
          ${p.cover ? `<img src="${escapeHtml(p.cover)}" alt="" loading="lazy" />` : '<i class="nt-cover-none">♪</i>'}
          <span><b>${escapeHtml(p.name)}</b><em>${p.count} 首</em></span>
        </button>`
      )
      .join('');
    $('neteaseActs').hidden = true;
  } catch (err) {
    $('neteaseHint').textContent = `读歌单失败：${err.message}`;
  }
}

async function loadNeteasePlaylistTracks(playlistId) {
  $('neteaseHint').textContent = '正在取歌单里的歌…';
  try {
    const data = await api(`/api/netease?mode=tracks&playlist=${encodeURIComponent(playlistId)}&limit=20`);
    ntState.tracks = data.tracks || [];
    ntState.picked = new Set(ntState.tracks.slice(0, 20).map((t) => t.id));
    renderNtTracks();
    $('neteaseHint').textContent = data.limited
      ? `「${data.playlist?.name || '歌单'}」只读到 ${ntState.tracks.length} 首（没登录态，网易云只放前几首）；填上 Cookie 就能读满 20 首`
      : `「${data.playlist?.name || '歌单'}」前 ${ntState.tracks.length} 首，勾选后写进「在听」`;
  } catch (err) {
    $('neteaseHint').textContent = `取歌失败：${err.message}`;
  }
}

async function loadNeteaseRecord() {
  const id = $('siteNeteaseUser').value.trim();
  if (!id) {
    $('neteaseHint').textContent = '先填网易云主页链接或用户 ID';
    return;
  }
  const cookie = $('siteNeteaseCookie').value.trim() || (await readStoredCookie());
  $('neteaseHint').textContent = '正在读最近播放…';
  try {
    const data = await api(`/api/netease?mode=record&id=${encodeURIComponent(id)}&cookie=${encodeURIComponent(cookie)}`);
    if (data.needCookie) {
      $('neteaseHint').textContent = '「最近播放」要登录态：填一个 MUSIC_U Cookie（只存本地），或者改读公开歌单。';
      return;
    }
    ntState.tracks = data.tracks || [];
    ntState.picked = new Set(ntState.tracks.map((t) => t.id));
    renderNtTracks();
    $('neteaseHint').textContent = ntState.tracks.length
      ? `最近播放 ${ntState.tracks.length} 首，勾选后写进「在听」`
      : '最近播放是空的，先去网易云听几首';
  } catch (err) {
    $('neteaseHint').textContent = `读最近播放失败：${err.message}`;
  }
}

async function readStoredCookie() {
  try {
    const data = await api('/api/music');
    if (data.hasCookie && !$('siteNeteaseCookie').value.trim()) {
      $('siteNeteaseCookie').placeholder = `已保存（尾号 ${data.cookieTail}），要换就粘贴新的`;
    }
    return '';
  } catch {
    return '';
  }
}

async function syncNeteaseCookie() {
  const cookie = $('siteNeteaseCookie').value.trim();
  if (!cookie) return;
  try {
    await postJSON('/api/music', { cookie });
    $('siteNeteaseCookie').value = '';
    $('siteNeteaseCookie').placeholder = '已保存，要换就粘贴新的';
  } catch {
    /* 忽略 */
  }
}

function applyNeteaseToListen() {
  const picked = ntState.tracks.filter((t) => ntState.picked.has(t.id));
  if (!picked.length) {
    $('neteaseHint').textContent = '先勾几首';
    return;
  }
  const { artists } = analyzeNtTracks(picked);
  $('siteListenArtists').value = artists.join(', ');
  const names = picked.slice(0, 2).map((t) => t.name);
  if (!$('siteListenDesc').value.trim()) {
    $('siteListenDesc').value = `网易云 · 最近在循环 ${namePart(names)}，主力是${artists[0] || '几个人'}。`;
  }
  $('neteaseHint').textContent = `已把 ${picked.length} 首的歌手填进「在听」，点下面「保存」才落盘`;
}

const namePart = (names) => (names.length ? `《${names.join('》《')}》等` : '一些歌');

/* ---------------- 页面文案 ---------------- */

async function openText() {
  if (!state.text) {
    try {
      state.text = (await api('/api/sitetext')).text || {};
    } catch (err) {
      status(`读取文案失败：${err.message}`, 'err');
      return;
    }
  }
  renderText();
}

function renderText() {
  const text = state.text || {};
  $('textForm').innerHTML = TEXT_SECTIONS.map((sec) => {
    const fields = sec.fields
      .map((f) => {
        const value = String((text[sec.key] || {})[f.k] ?? '');
        const input =
          f.type === 'area'
            ? `<textarea class="tf-input tf-input--area" data-sec="${sec.key}" data-key="${f.k}" rows="3">${escapeHtml(
                value
              )}</textarea>`
            : `<input class="tf-input${f.type === 'number' ? ' tf-input--small' : ''}" data-sec="${sec.key}" data-key="${
                f.k
              }" value="${escapeHtml(value)}" />`;
        return `<div class="field"><label>${f.label}${f.hint ? `<em>${f.hint}</em>` : ''}</label><div>${input}</div></div>`;
      })
      .join('');
    return `<div class="card"><div class="card__head"><h2>${sec.label}</h2><span>${sec.hint}</span></div>${fields}</div>`;
  }).join('');
}

function collectText() {
  const out = {};
  document.querySelectorAll('.tf-input').forEach((el) => {
    const sec = el.dataset.sec;
    const key = el.dataset.key;
    out[sec] = out[sec] || {};
    out[sec][key] = el.value;
  });
  return out;
}

async function saveText(publish) {
  try {
    const res = await postJSON('/api/sitetext', { text: collectText() });
    state.text = res.text;
    renderText();
    status(publish ? '文案已保存，正在发布…' : '文案已保存（还没发布到站点）', 'ok');
    if (publish) {
      await publishNow('后台：更新页面文案');
    }
  } catch (err) {
    status(`保存失败：${err.message}`, 'err');
  }
}

/* ---------------- 图片 ---------------- */

async function openImages() {
  try {
    state.images = await api('/api/images');
  } catch (err) {
    status(`读取图片失败：${err.message}`, 'err');
    return;
  }
  renderImages();
}

function imageCard(item, { label = '', targets = ['avatar', 'hero-day', 'hero-night'], deletable = true } = {}) {
  const ops = [];
  if (targets.includes('avatar')) ops.push(`<button class="linkbtn" type="button" data-img-set="avatar" data-url="${item.url}">设为头像</button>`);
  if (targets.includes('hero-day')) ops.push(`<button class="linkbtn" type="button" data-img-set="hero-day" data-url="${item.url}">日间背景</button>`);
  if (targets.includes('hero-night')) ops.push(`<button class="linkbtn" type="button" data-img-set="hero-night" data-url="${item.url}">夜间背景</button>`);
  if (deletable) ops.push(`<button class="linkbtn linkbtn--danger" type="button" data-img-del="${item.url}">删除</button>`);

  return `<div class="imgcard">
    <div class="imgcard__thumb"><img src="${item.url}" alt="${escapeHtml(item.name)}" loading="lazy" /></div>
    <div class="imgcard__meta">
      <b>${escapeHtml(label || item.name)}</b>
      <span>${kb(item.bytes)}</span>
    </div>
    <div class="imgcard__ops">${ops.join('')}</div>
  </div>`;
}

function renderImages() {
  const data = state.images || { groups: [], singles: [] };
  const head = `<div class="card">
      <div class="card__head"><h2>站点在用的图</h2><span>头像和首页底图各一张，点右边的按钮换掉</span></div>
      <div class="img-grid">${(data.singles || [])
        .map((s) => {
          const isAvatar = s.url === '/head.jpg';
          return imageCard(s, {
            label: isAvatar ? '站点头像 head.jpg' : '日间底图 bg.jpg',
            targets: isAvatar ? ['avatar'] : ['hero-day'],
            deletable: false,
          });
        })
        .join('')}</div>
    </div>`;

  const groups = (data.groups || [])
    .map((g) => {
      const targets = g.key === 'hero' ? ['hero-day', 'hero-night'] : ['avatar'];
      return `<div class="card">
        <div class="card__head">
          <h2>${g.label}</h2>
          <span>${g.items.length} 张 · <button class="linkbtn" type="button" data-img-up="${g.key}">上传一张</button></span>
        </div>
        <div class="img-grid">${
          g.items.length
            ? g.items.map((i) => imageCard(i, { targets })).join('')
            : '<p class="cmt-empty">这个目录还是空的。</p>'
        }</div>
      </div>`;
    })
    .join('');

  $('imgForm').innerHTML = head + groups;
}

async function uploadImage(file, group) {
  const ext = 'webp';
  let blob = file;
  try {
    blob = await compress(file, 2000, 0.86);
  } catch {
    /* 压缩失败就传原图 */
  }
  status('上传中…', 'busy');
  const res = await api(`/api/images/upload?group=${encodeURIComponent(group)}&ext=${ext}`, {
    method: 'POST',
    headers: { 'content-type': blob.type || 'application/octet-stream' },
    body: blob,
  });
  status('已上传', 'ok');
  await openImages();
  return res;
}

/* ---------------- 评论 ---------------- */

function commentRow(c, { compact = false } = {}) {
  const initial = String(c.author || '读').trim().slice(0, 1) || '读';
  const badges = [];
  if (c.hitWords && c.hitWords.length) badges.push(`<span class="badge badge--hot">命中「${escapeHtml(c.hitWords.join('、'))}」</span>`);
  if (c.links) badges.push(`<span class="badge">含 ${c.links} 个链接</span>`);
  if (c.long) badges.push(`<span class="badge">超长 ${c.content.length} 字</span>`);
  if (c.hidden) badges.push('<span class="badge badge--warn">已隐藏</span>');
  else if (c.approved) badges.push('<span class="badge badge--ok">已通过</span>');
  else badges.push('<span class="badge">待处理</span>');

  const ops = compact
    ? `<button class="btn btn--sm" type="button" data-cmt-one="approve" data-id="${c.id}" data-issue="${c.issue}">通过</button>
       <button class="btn btn--sm" type="button" data-cmt-one="hide" data-id="${c.id}" data-issue="${c.issue}">隐藏</button>
       <button class="btn btn--sm btn--danger" type="button" data-cmt-one="delete" data-id="${c.id}" data-issue="${c.issue}">删除</button>`
    : `<button class="btn btn--sm" type="button" data-cmt-one="${c.hidden ? 'restore' : 'approve'}" data-id="${c.id}" data-issue="${
        c.issue
      }">${c.hidden ? (c.canRestore ? '恢复显示' : '已隐藏') : c.approved ? '取消通过' : '通过'}</button>
       ${c.hidden ? '' : `<button class="btn btn--sm" type="button" data-cmt-one="hide" data-id="${c.id}" data-issue="${c.issue}">隐藏</button>`}
       <button class="btn btn--sm btn--danger" type="button" data-cmt-one="delete" data-id="${c.id}" data-issue="${
         c.issue
       }">删除</button>`;

  return `<div class="cmt${compact ? ' cmt--compact' : ''}" data-cmt-row="${c.id}">
    ${compact ? '' : `<label class="cmt__pick"><input type="checkbox" data-cmt-pick="${c.id}" /></label>`}
    <span class="cmt__ava${compact ? ' cmt__ava--sm' : ''}">${escapeHtml(initial)}</span>
    <div class="cmt__body">
      <div class="cmt__top">
        <b>${escapeHtml(c.author)}</b>
        ${badges.join('')}
        <a class="badge badge--tag" href="/blog/${escapeHtml(c.slug)}/" target="_blank" rel="noopener">${escapeHtml(
          c.slug
        )}</a>
        <em class="cmt__time">${escapeHtml((c.createdAt || '').slice(0, 16).replace('T', ' '))}</em>
      </div>
      <p class="cmt__text">${escapeHtml(c.preview)}</p>
    </div>
    <div class="cmt__ops">${ops}</div>
  </div>`;
}

function cmtFiltered() {
  const c = state.cmt || { list: [], filter: 'all', q: '' };
  return (c.list || []).filter((item) => {
    if (c.filter === 'pending' && (item.hidden || item.approved)) return false;
    if (c.filter === 'hidden' && !item.hidden) return false;
    if (c.filter === 'approved' && !item.approved) return false;
    if (c.filter === 'risk' && !(item.hitWords?.length || item.links)) return false;
    if (c.q) {
      const q = c.q.toLowerCase();
      const hay = `${item.author} ${item.content} ${item.slug}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function updateCmtCounters() {
  const list = (state.cmt && state.cmt.list) || [];
  const set = (id, n) => {
    const el = $(id);
    if (el) el.textContent = String(n);
  };
  set('cfAll', list.length);
  set('cfPending', list.filter((c) => !c.hidden && !c.approved).length);
  set('cfHidden', list.filter((c) => c.hidden).length);
  set('cfApproved', list.filter((c) => c.approved && !c.hidden).length);
  set('cfRisk', list.filter((c) => c.hitWords?.length || c.links).length);

  const pending = list.filter((c) => !c.hidden && !c.approved).length;
  const badge = $('navCmtBadge');
  if (badge) {
    badge.hidden = pending === 0;
    badge.textContent = String(pending);
  }
  const sub = $('cmtSub');
  if (sub) {
    sub.textContent = list.length
      ? `${list.length} 条评论 · ${pending} 条待处理 · 词库 ${(state.words?.words || []).length} 个词`
      : '还没有评论，或还没配 Token';
  }
}

function renderComments() {
  const rows = cmtFiltered();
  $('cmtList').innerHTML = rows.length
    ? rows.map((c) => commentRow(c)).join('')
    : '<p class="cmt-empty">这个筛选下没有评论。</p>';
  $('cmtSel').textContent = String((state.cmt && state.cmt.sel ? state.cmt.sel.size : 0));
}

async function refreshComments({ quiet = false } = {}) {
  if (!state.cmt) state.cmt = { list: [], filter: 'all', q: '', sel: new Set() };
  const info = await api('/api/token');
  const stateEl = $('cmtTokenState');
  stateEl.textContent = info.hasToken ? `已配置${info.login ? ` · ${info.login}` : ''}` : '未配置';
  $('cmtTokenCard').hidden = Boolean(info.hasToken);

  if (!info.hasToken) {
    state.cmt.list = [];
    renderComments();
    updateCmtCounters();
    return;
  }

  if (!quiet) status('正在读取仓库里的评论…', 'busy');
  try {
    const res = await api('/api/comments');
    state.cmt.list = res.list || [];
    if (!quiet) status(`读到 ${state.cmt.list.length} 条评论`, 'ok');
  } catch (err) {
    state.cmt.list = [];
    status(`读取评论失败：${err.message}`, 'err');
  }
  renderComments();
  updateCmtCounters();
}

async function openComments() {
  if (!state.cmt) state.cmt = { list: [], filter: 'all', q: '', sel: new Set() };
  await openWords();
  await refreshComments();
}

async function openWords() {
  if (state.words) {
    renderWords();
    return;
  }
  try {
    state.words = (await api('/api/commentfilter')).filter;
  } catch {
    state.words = { hideMarker: '【此评论已被站长隐藏】', words: [] };
  }
  renderWords();
  updateCmtCounters();
}

function renderWords() {
  const data = state.words || { words: [] };
  const words = data.words || [];
  $('wordsBox').innerHTML = `
    <div class="wordrow">${
      words.length
        ? words
            .map(
              (w) =>
                `<span class="word">${escapeHtml(w)}<i role="button" tabindex="0" data-word-del="${escapeHtml(w)}">✕</i></span>`
            )
            .join('')
        : '<span class="hintline">还没有屏蔽词</span>'
    }</div>
    <div class="wordadder">
      <input id="wordInput" type="text" placeholder="输入一个词，回车添加" />
      <button class="btn btn--sm" type="button" id="btnWordAdd">添加</button>
    </div>
    <p class="hintline">命中的评论前台直接不显示；「隐藏」会把评论正文换成「${escapeHtml(
      data.hideMarker || ''
    )}」，原文备份在本地，随时能恢复。改完记得发布，站点才会更新。</p>`;
}

async function saveWords(next, note = '') {
  try {
    const res = await postJSON('/api/commentfilter', { filter: next });
    state.words = res.filter;
    renderWords();
    updateCmtCounters();
    if (note) status(note, 'ok');
  } catch (err) {
    status(`保存词库失败：${err.message}`, 'err');
  }
}

async function runCommentAction(action, ids) {
  if (!ids.length) {
    status('先勾选评论', 'err');
    return;
  }
  const verb = { approve: '通过', unapprove: '取消通过', hide: '隐藏', restore: '恢复', delete: '删除' }[action] || action;
  if (action === 'delete' && !confirm(`删除 ${ids.length} 条评论？GitHub 上会一起消失，删了就找不回来。`)) return;
  if (action === 'hide' && !confirm(`隐藏 ${ids.length} 条评论？前台会看不到，原文会备份在本地。`)) return;

  status(`正在${verb}…`, 'busy');
  try {
    await postJSON('/api/comments/action', { action, ids });
    state.cmt.sel.clear();
    await refreshComments({ quiet: true });
    status(`已${verb} ${ids.length} 条`, 'ok');
  } catch (err) {
    status(`${verb}失败：${err.message}`, 'err');
  }
}

function bindAdmin() {
  document.querySelectorAll('[data-view]').forEach((el) => {
    if (el.tagName !== 'A') return;
    el.addEventListener('click', (e) => {
      e.preventDefault();
      const view = el.dataset.view;
      if (el.dataset.type) setType(el.dataset.type, { force: false });
      if (view === 'list' && (el.dataset.list === 'note' || el.dataset.list === 'post')) {
        listState.type = el.dataset.list;
      }
      setView(view);
      if (view === 'books' && el.dataset.bookNew) openBooks({ fresh: true });
      if (view === 'list') openListView(el.dataset.list);
    });
  });

  /* 管理 · 列表页 */
  $('listSearch')?.addEventListener('input', (e) => {
    listState.q = e.target.value;
    renderListRows();
  });
  document.querySelectorAll('[data-list-tab]').forEach((b) => {
    b.addEventListener('click', () => openListView(b.dataset.listTab));
  });
  $('btnListRefresh')?.addEventListener('click', async () => {
    try {
      await refreshList();
      renderListRows();
      status('已刷新', 'ok');
    } catch (err) {
      status(`刷新失败：${err.message}`, 'err');
    }
  });
  $('btnListNew')?.addEventListener('click', () => {
    setType(listState.type === 'post' ? 'post' : 'note', { force: false });
    setView('compose');
    $('btnNew')?.click();
  });
  $('listRows')?.addEventListener('click', (e) => {
    const open = e.target.closest('[data-open]');
    if (open) {
      openItem(open.dataset.type, open.dataset.open).then(() => setView('compose'));
      return;
    }
    const del = e.target.closest('[data-remove]');
    if (del) deleteItem(del.dataset.type, del.dataset.remove).then(() => renderListRows());
  });

  /* 内容块：文案 / 图片 */
  document.querySelectorAll('[data-content-tab]').forEach((b) => {
    b.addEventListener('click', () => {
      state.contentTab = b.dataset.contentTab === 'images' ? 'images' : 'text';
      openContent();
    });
  });

  /* 预设时间 */
  document.querySelectorAll('[data-date-quick]').forEach((b) => {
    b.addEventListener('click', () => {
      const kind = b.dataset.dateQuick;
      if (kind === 'now') $('fDate').value = nowLocal();
      if (kind === 'morning') $('fDate').value = `${dateKey()}T08:00`;
      if (kind === 'tonight') $('fDate').value = `${dateKey()}T23:00`;
      if (kind === 'yesterday') {
        const d = new Date();
        d.setDate(d.getDate() - 1);
        $('fDate').value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(
          d.getMinutes()
        )}`;
      }
      markDirty();
      renderPreview();
    });
  });
  document.querySelectorAll('[data-bk-date]').forEach((b) => {
    b.addEventListener('click', () => {
      const d = new Date();
      if (b.dataset.bkDate === 'last-year') d.setFullYear(d.getFullYear() - 1);
      $('bkFinishedAt').value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      bkHint('日期已填，记得保存');
    });
  });

  /* 设置 · 网易云 */
  $('btnNeteasePlaylists')?.addEventListener('click', () => loadNeteasePlaylists());
  $('btnNeteaseRecord')?.addEventListener('click', () => loadNeteaseRecord());
  $('siteNeteaseCookie')?.addEventListener('change', () => syncNeteaseCookie());
  $('btnNeteaseAll')?.addEventListener('click', () => {
    ntState.tracks.slice(0, 20).forEach((t) => ntState.picked.add(t.id));
    renderNtTracks();
  });
  $('btnNeteaseApply')?.addEventListener('click', () => applyNeteaseToListen());
  $('neteaseTracks')?.addEventListener('change', (e) => {
    const pick = e.target.closest('[data-nt-pick]');
    if (!pick) return;
    const id = pick.dataset.ntPick;
    if (pick.checked) ntState.picked.add(id);
    else ntState.picked.delete(id);
    pick.closest('.nt-row')?.classList.toggle('is-on', pick.checked);
  });
  $('neteaseTracks')?.addEventListener('click', (e) => {
    const pl = e.target.closest('[data-nt-pl]');
    if (pl) loadNeteasePlaylistTracks(pl.dataset.ntPl);
  });

  const publishBtn = $('ovPublish');
  if (publishBtn) {
    publishBtn.addEventListener('click', async () => {
      try {
        await publishNow('后台：发布改动');
      } catch (err) {
        status(`发布失败：${err.message}`, 'err');
      }
    });
  }

  $('btnTextSave')?.addEventListener('click', () => saveText(false));
  $('btnTextPublish')?.addEventListener('click', () => saveText(true));
  $('btnTextReset')?.addEventListener('click', () => {
    renderText();
    status('已还原到上次保存的版本', 'ok');
  });

  $('btnImgRefresh')?.addEventListener('click', () => openImages());

  $('imgForm')?.addEventListener('click', async (e) => {
    const up = e.target.closest('[data-img-up]');
    if (up) {
      state.imgGroup = up.dataset.imgUp;
      $('imgPicker').click();
      return;
    }
    const setBtn = e.target.closest('[data-img-set]');
    if (setBtn) {
      try {
        const res = await postJSON('/api/images/set', { url: setBtn.dataset.url, target: setBtn.dataset.imgSet });
        status(`已设为${res.label}`, 'ok');
        await openImages();
      } catch (err) {
        status(`设置失败：${err.message}`, 'err');
      }
      return;
    }
    const delBtn = e.target.closest('[data-img-del]');
    if (delBtn) {
      const url = delBtn.dataset.imgDel;
      if (!confirm(`删除这张图？${url}`)) return;
      try {
        await postJSON('/api/images/delete', { url });
        status('已删除', 'ok');
        await openImages();
      } catch (err) {
        status(`删除失败：${err.message}`, 'err');
      }
    }
  });

  $('imgPicker')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      await uploadImage(file, state.imgGroup || 'notes');
    } catch (err) {
      status(`上传失败：${err.message}`, 'err');
    }
  });

  /* 评论 */
  $('btnCmtRefresh')?.addEventListener('click', () => refreshComments());
  $('btnCmtToken')?.addEventListener('click', () => {
    $('cmtTokenCard').hidden = false;
    $('cmtTokenInput').focus();
  });
  $('btnCmtTokenSave')?.addEventListener('click', async () => {
    const token = $('cmtTokenInput').value.trim();
    if (!token) {
      status('先粘贴 token', 'err');
      return;
    }
    status('正在校验 token…', 'busy');
    try {
      const res = await postJSON('/api/token', { token });
      $('cmtTokenInput').value = '';
      status(`Token 已保存${res.login ? `（${res.login}）` : ''}`, 'ok');
      await refreshComments();
    } catch (err) {
      status(`Token 不可用：${err.message}`, 'err');
    }
  });

  $('cmtSearch')?.addEventListener('input', (e) => {
    state.cmt.q = e.target.value.trim();
    renderComments();
  });

  document.querySelectorAll('[data-cf]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.cmt.filter = btn.dataset.cf;
      document.querySelectorAll('[data-cf]').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderComments();
    });
  });

  $('cmtList')?.addEventListener('change', (e) => {
    const pick = e.target.closest('[data-cmt-pick]');
    if (!pick) return;
    const id = pick.dataset.cmtPick;
    if (pick.checked) state.cmt.sel.add(id);
    else state.cmt.sel.delete(id);
    $('cmtSel').textContent = String(state.cmt.sel.size);
  });

  $('cmtAll')?.addEventListener('change', (e) => {
    const rows = cmtFiltered();
    state.cmt.sel.clear();
    if (e.target.checked) rows.forEach((c) => state.cmt.sel.add(c.id));
    document.querySelectorAll('[data-cmt-pick]').forEach((box) => {
      box.checked = e.target.checked;
    });
    $('cmtSel').textContent = String(state.cmt.sel.size);
  });

  document.querySelectorAll('[data-cmt]').forEach((btn) => {
    btn.addEventListener('click', () => runCommentAction(btn.dataset.cmt, [...state.cmt.sel]));
  });

  document.querySelectorAll('.cmt-list').forEach((list) => {
    list.addEventListener('click', (e) => {
      const one = e.target.closest('[data-cmt-one]');
      if (!one) return;
      runCommentAction(one.dataset.cmtOne, [one.dataset.id]);
    });
  });

  $('wordsBox')?.addEventListener('click', async (e) => {
    const del = e.target.closest('[data-word-del]');
    if (del) {
      const next = { ...state.words, words: state.words.words.filter((w) => w !== del.dataset.wordDel) };
      await saveWords(next, '已删除这个词');
      return;
    }
    if (e.target.closest('#btnWordAdd')) {
      const input = $('wordInput');
      const word = input.value.trim();
      if (!word) return;
      await saveWords({ ...state.words, words: [...state.words.words, word] }, '已加入词库');
      $('wordInput').value = '';
    }
  });

  $('wordsBox')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'wordInput') {
      e.preventDefault();
      $('btnWordAdd')?.click();
    }
  });
}

/* ---------------- 启动 ---------------- */

async function boot() {
  loadSettings();

  $('moodQuick').innerHTML = MOODS.map((m) => `<button type="button" data-mood="${m}">${m}</button>`).join('');
  $('moodQuick').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mood]');
    if (!b) return;
    $('fMood').value = $('fMood').value === b.dataset.mood ? '' : b.dataset.mood;
    markDirty();
    renderPreview();
  });

  bind();
  bindAdmin();
  const initial = location.hash.replace('#', '');
  const known = ['overview', 'compose', 'list', 'content', 'comments', 'books', 'settings', 'library'];
  const initialView = known.includes(initial) ? initial : 'overview';
  setType(initial === 'post' ? 'post' : 'note', { force: true });
  setView(initialView === 'books' || initialView === 'settings' || initialView === 'library' ? 'overview' : initialView, {
    silent: true,
  });
  if (initialView === 'books' || initialView === 'settings' || initialView === 'library') {
    setView(initialView, { silent: true });
  }

  try {
    await refreshList();
    renderPreview();
    const restored = restoreDraft();
    status(restored ? '已恢复上次未保存的草稿' : '就绪 · Ctrl+K 内容库 · Ctrl+S 保存');
  } catch (err) {
    status(`读取失败：${err.message}`, 'err');
  }
}

boot();
