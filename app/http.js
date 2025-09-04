import state from './state.js';
import dom from './dom.js';
import { ensureSlash, escapeHtmlSafe, parseDateHeader, decodeHtmlEntities, stripTags, decodeHtmlWithSniff } from './utils.js';
export const INDEX_BASE = 'index';

export async function httpList(dirPath) {
  try {
    const url = ensureSlash(dirPath);
    const res = await fetch(url, { method: 'GET' });
    if (!res.ok) return null;
    const html = await res.text();
    const a = document.implementation.createHTMLDocument('x');
    a.documentElement.innerHTML = html;
    const links = Array.from(a.querySelectorAll('a[href]')).map(el => el.getAttribute('href'));
    const files = []; const dirs = [];
    for (let href of links) {
      if (!href || href === '../') continue;
      try { href = decodeURIComponent(href); } catch {}
      if (href.endsWith('/')) dirs.push(href.replace(/\/$/, '')); else files.push(href);
    }
    return { files, dirs };
  } catch { return null; }
}

export async function loadHttpIndexRoot(root) {
  try {
    const url = `${INDEX_BASE}/${root}/folders.json`;
    const r = await fetch(url);
    if (!r.ok) return null;
    const data = await r.json();
    if (!data || !Array.isArray(data.folders)) return null;
    return data;
  } catch { return null; }
}

export function groupFolderNames(names) {
  const inbox = []; const sent = []; const archive = []; const trash = []; const calendar = []; const other = [];
  for (const n of names) {
    if (!n || /[_]files$/i.test(n)) continue;
    if (/^Inbox(!?\d+)?$/i.test(n)) { inbox.push(n); continue; }
    if (/^(Sent|Sent Messages|Sent Mail)(!?\d+)?$/i.test(n) || n === '[Gmail]Sent Mail') { sent.push(n); continue; }
    if (/^Archive$/i.test(n)) { archive.push(n); continue; }
    if (/^(Deleted Messages|Trash)$/i.test(n)) { trash.push(n); continue; }
    if (/^Calendar$/i.test(n)) { calendar.push(n); continue; }
    other.push(n);
  }
  const groups = [];
  if (inbox.length) groups.push({ label: 'Inbox', paths: inbox });
  if (sent.length) groups.push({ label: 'Sent', paths: sent });
  if (archive.length) groups.push({ label: 'Archive', paths: archive });
  if (trash.length) groups.push({ label: 'Trash', paths: trash });
  if (calendar.length) groups.push({ label: 'Calendar', paths: calendar });
  if (other.length) groups.push({ label: 'Other', paths: other });
  return groups;
}

export async function indexFolderHttp(path) {
  const base = ensureSlash(state.httpRoot + (path ? '/' + path : ''));
  const listing = await httpList(base);
  if (!listing) return [];
  const htmls = listing.files.filter(n => /\.(html?|HTML?)$/.test(n)).filter(n => !/_files\//.test(n));
  const results = [];
  for (const name of htmls) {
    const baseName = name.replace(/\.(eml\.meta|html?|HTML?)$/, '');
    const metaUrl = base + baseName + '.eml.meta';
    let subject, from, to, date, threadId = null, unread = 0;
    try {
      const r = await fetch(metaUrl);
      if (r.ok) {
        const meta = await r.json();
        subject = meta.subject || subject; from = (meta.sender || '').toString(); to = (meta.to || '').toString(); date = meta.date || meta.change_date || date;
        threadId = meta.parent_id || threadId; unread = Number(meta.unread || 0);
      }
    } catch {}
    if (!subject || !from || !to || !date) {
      try {
        const htmlRes = await fetch(base + name);
        if (htmlRes.ok) {
          const buf = await htmlRes.arrayBuffer();
          const { text } = decodeHtmlWithSniff(buf);
          if (!subject) {
            const subMatch = text.match(/id=subject_text[^>]*>\s*([^<]+)/i) || text.match(/Subject:\s*<\/td>\s*<td[^>]*>\s*([^<]+)/i);
            if (subMatch && subMatch[1]) subject = decodeHtmlEntities(subMatch[1].trim());
          }
          if (!from) {
            const fromCell = (text.match(/id=from_text[^>]*>\s*([\s\S]*?)<\/td>/i) || text.match(/From:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
            if (fromCell && fromCell[1]) from = decodeHtmlEntities(stripTags(fromCell[1]).trim());
          }
          if (!to) {
            const toCell = (text.match(/id=to_text[^>]*>\s*([\s\S]*?)<\/td>/i) || text.match(/To:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
            if (toCell && toCell[1]) to = decodeHtmlEntities(stripTags(toCell[1]).trim());
          }
          if (!date) {
            const dateCell = (text.match(/id=date_text[^>]*>\s*([\s\S]*?)<\/td>/i) || text.match(/Date:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
            if (dateCell && dateCell[1]) {
              const ds = decodeHtmlEntities(stripTags(dateCell[1]).trim());
              const ts = parseDateHeader(ds);
              if (ts) date = ts;
            }
          }
        }
      } catch {}
    }
    if (!subject) {
      const dash = baseName.indexOf('-');
      if (dash > 0) subject = baseName.slice(dash + 1);
      else subject = (/^\d+\s*\(\d+\)$/.test(baseName) ? '' : baseName);
    }
    results.push({ id: baseName, subject, from, to, date: date || 0, folder: '/' + path, htmlPath: (path ? path + '/' : '') + name, htmlFile: null, size: 0, threadId, unread });
  }
  results.sort((a, b) => (b.date || 0) - (a.date || 0));
  return results;
}

export async function indexMultiFolderHttp(paths) {
  const results = [];
  for (const p of paths) {
    const base = ensureSlash(state.httpRoot + (p ? '/' + p : ''));
    const listing = await httpList(base);
    if (!listing) continue;
    const htmls = listing.files.filter(n => /\.(html?|HTML?)$/.test(n)).filter(n => !/_files\//.test(n));
    for (const name of htmls) {
      const baseName = name.replace(/\.(eml\.meta|html?|HTML?)$/, '');
      const metaUrl = base + baseName + '.eml.meta';
      let subject, from, to, date, threadId = null, unread = 0;
      try {
        const r = await fetch(metaUrl);
        if (r.ok) { const meta = await r.json(); subject = meta.subject || subject; from = (meta.sender || '').toString(); to = (meta.to || '').toString(); date = meta.date || meta.change_date || date; threadId = meta.parent_id || threadId; unread = Number(meta.unread || 0); }
      } catch {}
      if (!subject || !from || !to || !date) {
        try {
          const htmlRes = await fetch(base + name);
          if (htmlRes.ok) {
            const buf = await htmlRes.arrayBuffer();
            const { text } = decodeHtmlWithSniff(buf);
            if (!subject) {
              const subMatch = text.match(/id=subject_text[^>]*>\s*([^<]+)/i) || text.match(/Subject:\s*<\/td>\s*<td[^>]*>\s*([^<]+)/i);
              if (subMatch && subMatch[1]) subject = decodeHtmlEntities(subMatch[1].trim());
            }
            if (!from) {
              const fromCell = (text.match(/id=from_text[^>]*>\s*([\s\S]*?)<\/td>/i) || text.match(/From:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
              if (fromCell && fromCell[1]) from = decodeHtmlEntities(stripTags(fromCell[1]).trim());
            }
            if (!to) {
              const toCell = (text.match(/id=to_text[^>]*>\s*([\s\S]*?)<\/td>/i) || text.match(/To:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
              if (toCell && toCell[1]) to = decodeHtmlEntities(stripTags(toCell[1]).trim());
            }
            if (!date) {
              const dateCell = (text.match(/id=date_text[^>]*>\s*([\s\S]*?)<\/td>/i) || text.match(/Date:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
              if (dateCell && dateCell[1]) {
                const ds = decodeHtmlEntities(stripTags(dateCell[1]).trim());
                const ts = parseDateHeader(ds);
                if (ts) date = ts;
              }
            }
          }
        } catch {}
      }
      if (!subject) {
        const dash = baseName.indexOf('-');
        if (dash > 0) subject = baseName.slice(dash + 1);
        else subject = (/^\d+\s*\(\d+\)$/.test(baseName) ? '' : baseName);
      }
      results.push({ id: baseName, subject, from, to, date: date || 0, folder: '/' + p, htmlPath: (p ? p + '/' : '') + name, htmlFile: null, size: 0, threadId, unread });
    }
  }
  results.sort((a, b) => (b.date || 0) - (a.date || 0));
  return results;
}

export async function loadHttpIndexFolders(root) {
  const data = await loadHttpIndexRoot(root);
  return data; // { folders: [{ name, safe, count }] }
}

export function renderSmartTreeHttpIndex(onSelectGroup) {
  dom.treeEl.innerHTML = '';
  if (!state.httpIndex) return;
  const groups = groupFolderNames(state.httpIndex.folders.map(f => f.name));
  for (const g of groups) {
    const li = document.createElement('li'); li.className = 'node';
    li.innerHTML = `<span class="label indent">${escapeHtmlSafe(g.label)}</span>`;
    li.addEventListener('click', async (ev) => { ev.stopPropagation(); await onSelectGroup(g); });
    dom.treeEl.appendChild(li);
  }
}

export async function indexMultiFolderHttpIndex(paths) {
  const results = [];
  for (const p of paths) {
    const safe = p.replace(/[^A-Za-z0-9_.!\-\[\]@]+/g, '_');
    const url = `${INDEX_BASE}/${state.httpRoot}/folders/${safe}.json`;
    try {
      const r = await fetch(url); if (!r.ok) continue; const arr = await r.json();
      for (const it of arr) {
        results.push({
          id: it.id,
          subject: it.subject,
          from: it.from,
          to: it.to,
          date: it.date || 0,
          folder: '/' + p,
          htmlPath: it.htmlPath,
          htmlFile: null,
          size: it.size || 0,
          threadId: it.threadId || null,
          unread: it.unread || 0,
          hasAttachment: it.hasAttachment ? 1 : 0,
          attachmentNames: Array.isArray(it.attachmentNames) ? it.attachmentNames : [],
          attachmentRoot: it.attachmentRoot || null,
          attachmentPaths: Array.isArray(it.attachmentPaths) ? it.attachmentPaths : [],
        });
      }
    } catch {}
  }
  results.sort((a, b) => (b.date || 0) - (a.date || 0));
  return results;
}
