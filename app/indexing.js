import state from './state.js';
import dom from './dom.js';
import { getExt, dirname, baseOfPath, norm, join, decodeHtmlEntities, stripTags, parseDateHeader, escapeHtmlSafe, decodeHtmlWithSniff } from './utils.js';

export function buildFolderTree() {
  const dirs = new Map(); // dir -> count of messages
  for (const [rel] of state.fileMap) {
    const ext = getExt(rel);
    if (ext !== 'html' && ext !== 'htm') continue;
    const dir = dirname(rel);
    const info = dirs.get(dir) || { count: 0 };
    info.count++;
    dirs.set(dir, info);
  }
  const root = { name: state.rootLabel || '/', path: '', count: 0, children: [] };
  for (const [dir, info] of dirs) {
    const parts = dir ? dir.split('/') : [];
    let node = root; let acc = '';
    for (const part of parts) {
      acc = acc ? acc + '/' + part : part;
      let child = node.children.find(c => c.name === part);
      if (!child) { child = { name: part, path: acc, count: 0, children: [] }; node.children.push(child); }
      node = child;
    }
    node.count = info.count;
  }
  state.dirTree = root;
}

export function renderTree(onSelectFolder) {
  dom.treeEl.innerHTML = '';
  if (!state.dirTree) return;
  const renderNode = (node, level = 0) => {
    if (node.path) {
      const li = document.createElement('li');
      li.className = 'node' + (node.path === state.currentFolder ? ' active' : '');
      li.style.setProperty('--level', level);
      li.innerHTML = `<span class="label indent">${escapeHtmlSafe(node.name)}</span><span class="badge">${node.count || ''}</span>`;
      li.addEventListener('click', (ev) => { ev.stopPropagation(); onSelectFolder(node.path); });
      dom.treeEl.appendChild(li);
    }
    for (const child of node.children.sort((a, b) => a.name.localeCompare(b.name))) {
      renderNode(child, (node.path ? level + 1 : level));
    }
  };
  renderNode(state.dirTree, 0);
}

export function findFirstNodeByName(node, name) {
  if (!node) return null;
  if ((node.name || '').toLowerCase() === (name || '').toLowerCase()) return node;
  for (const c of node.children || []) { const f = findFirstNodeByName(c, name); if (f) return f; }
  return null;
}

export async function indexFolder(path) {
  dom.statusEl.classList.remove('hidden');
  dom.itemsEl.innerHTML = '';
  state.emails = [];
  const htmls = [];
  for (const [rel, file] of state.fileMap) {
    const name = rel.split('/').pop(); if (!name) continue;
    const ext = getExt(name);
    if (ext !== 'html' && ext !== 'htm') continue;
    const dir = dirname(rel);
    const inFolder = path ? rel.startsWith(path + '/') : (dir === '');
    if (!inFolder) continue;
    htmls.push(rel);
  }
  let done = 0;
  const results = [];
  for (const rel of htmls) {
    try {
      const f = state.fileMap.get(rel);
      const base = baseOfPath(rel);
      let subject = null, from = '', to = '', date = 0, threadId = null, unread = 0;
      // Try local meta first
      const metaRel = base + '.eml.meta';
      const metaFile = state.fileMap.get(metaRel);
      if (metaFile) {
        try {
          const meta = JSON.parse(await metaFile.text());
          subject = meta.subject || subject;
          from = (meta.sender || '').toString();
          to = (meta.to || '').toString();
          date = meta.date || meta.change_date || date;
          threadId = meta.parent_id || null;
          unread = Number(meta.unread || 0);
        } catch {}
      }
      if (!subject) {
        // Fallback: parse from the header table only (avoid body/forwarded content)
        try {
          const buf = await f.arrayBuffer();
          const { text } = decodeHtmlWithSniff(buf);
          const mTab = text.match(/<table[^>]*id=["']?header_table["']?[^>]*>([\s\S]*?)<\/table>/i);
          const header = mTab ? mTab[1] : text;
          const subMatch = header.match(/id=subject_text[^>]*>\s*([^<]+)/i) || header.match(/Subject:\s*<\/td>\s*<td[^>]*>\s*([^<]+)/i);
          if (subMatch && subMatch[1]) subject = decodeHtmlEntities(subMatch[1].trim());
          const fromCell = (header.match(/id=from_text[^>]*>\s*([\s\S]*?)<\/td>/i) || header.match(/From:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
          if (fromCell && fromCell[1]) from = decodeHtmlEntities(stripTags(fromCell[1]).trim());
          const toCell = (header.match(/id=to_text[^>]*>\s*([\s\S]*?)<\/td>/i) || header.match(/To:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
          if (toCell && toCell[1]) to = decodeHtmlEntities(stripTags(toCell[1]).trim());
          const dateCell = (header.match(/id=date_text[^>]*>\s*([\s\S]*?)<\/td>/i) || header.match(/Date:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
          if (dateCell && dateCell[1]) {
            const ds = decodeHtmlEntities(stripTags(dateCell[1]).trim());
            const ts = parseDateHeader(ds);
            if (ts) date = ts;
          }
        } catch {}
        if (!subject) {
          const dash = base.indexOf('-');
          if (dash > 0) subject = base.slice(dash + 1);
          else subject = (/^\d+\s*\(\d+\)$/.test(base) ? '' : base);
        }
      }
      if (!date) date = Math.floor((state.fileMap.get(rel).lastModified || Date.now()) / 1000);
      results.push({ id: base, subject, from, to, date, folder: '/' + (path || ''), htmlPath: rel, htmlFile: state.fileMap.get(rel), size: state.fileMap.get(rel).size, threadId, unread });
    } finally {
      done++;
    }
  }
  results.sort((a, b) => (b.date || 0) - (a.date || 0));
  state.emails = results;
  state.baseEmails = results.slice();
  dom.statusEl.classList.add('hidden');
}
