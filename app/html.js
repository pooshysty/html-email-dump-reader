import state from './state.js';
import dom from './dom.js';
import { log, qsa, norm, join, dirname, ensureSlash, fmtBytes } from './utils.js';

export function fileToDataUrl(file) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onerror = () => rej(fr.error);
    fr.onload = () => res(fr.result);
    fr.readAsDataURL(file);
  });
}

export function fitFrame(frame) {
  try {
    const doc = frame.contentDocument || frame.contentWindow?.document;
    if (!doc) return;
    const h1 = doc.body ? doc.body.scrollHeight : 0;
    const h2 = doc.documentElement ? doc.documentElement.scrollHeight : 0;
    const h = Math.max(h1, h2, 120);
    frame.style.height = h + 'px';
  } catch {}
}

export async function rewriteHtml(html, baseDir) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  qsa('script', doc).forEach(s => s.remove());

  // Inline stylesheets (link rel=stylesheet)
  for (const link of qsa('link[rel="stylesheet"][href]', doc)) {
    const href = link.getAttribute('href');
    if (!href) continue;
    if (/^https?:|^data:|^#|^mailto:/i.test(href)) continue;
    const abs = norm(join(baseDir, href));
    const f = state.fileMap.get(abs);
    if (f) {
      const css = await f.text();
      const style = doc.createElement('style');
      style.textContent = css;
      link.replaceWith(style);
    }
  }

  // Rewrite src on images/media; for anchors to local files, use object URLs and add download
  for (const el of qsa('[src]', doc)) {
    const url = el.getAttribute('src');
    if (!url || /^https?:|^data:|^#|^mailto:/i.test(url)) continue;
    const abs = norm(join(baseDir, url));
    const f = state.fileMap.get(abs);
    if (f) {
      const dataUrl = await fileToDataUrl(f);
      el.setAttribute('src', dataUrl);
    }
  }
  for (const el of qsa('a[href]', doc)) {
    const url = el.getAttribute('href');
    if (!url || /^https?:|^data:|^#|^mailto:/i.test(url)) continue;
    const abs = norm(join(baseDir, url));
    const f = state.fileMap.get(abs);
    if (f) {
      const blobUrl = URL.createObjectURL(f);
      state.objectUrls.push(blobUrl);
      el.setAttribute('href', blobUrl);
      el.setAttribute('download', f.name.split('/').pop());
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener');
    }
  }

  return '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
}

export function injectBase(html, baseHref) {
  const idx = html.indexOf('<head');
  if (idx >= 0) {
    const close = html.indexOf('>', idx);
    if (close > idx) {
      return html.slice(0, close + 1) + `\n<base href="${baseHref}">` + html.slice(close + 1);
    }
  }
  // minimal: prepend if head not found
  return `<!DOCTYPE html>\n<html><head><base href="${baseHref}"></head><body>${html}</body></html>`;
}

export function extractMessageBody(raw) {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(raw, 'text/html');
    const body = doc.querySelector('#msg_body') || doc.body;
    if (!body) return raw;
    // Include attachment table when present so links are clickable in conversation view
    const attach = doc.querySelector('#attach_table');
    if (!attach) return body.innerHTML;
    const wrapper = doc.createElement('div');
    const bodyDiv = doc.createElement('div'); bodyDiv.innerHTML = body.innerHTML;
    const sep = doc.createElement('hr');
    const attWrap = doc.createElement('div'); attWrap.className = 'inline-attachments'; attWrap.innerHTML = attach.outerHTML;
    wrapper.appendChild(bodyDiv); wrapper.appendChild(sep); wrapper.appendChild(attWrap);
    return wrapper.innerHTML;
  } catch { return raw; }
}

export async function rewriteBodyHTTP(rawFragment, baseHref) {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString('<div>' + rawFragment + '</div>', 'text/html');
    const root = doc.body || doc;
    // Remove potentially page-global or unsafe elements from inline fragments
    qsa('script, style, link[rel="stylesheet"], base, meta', root).forEach(el => el.remove());
    qsa('[src]', root).forEach(el => {
      const url = el.getAttribute('src') || '';
      if (!url || /^https?:|^data:|^mailto:|^#/.test(url)) return;
      el.setAttribute('src', norm(join(baseHref, url)));
    });
    qsa('a[href]', root).forEach(el => {
      const url = el.getAttribute('href') || '';
      if (!url || /^https?:|^data:|^mailto:|^#/.test(url)) return;
      const abs = norm(join(baseHref, url));
      el.setAttribute('href', abs);
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener');
    });
    return (root.firstElementChild || root).innerHTML;
  } catch { return rawFragment; }
}

export async function resolveFileFromRoot(relPath) {
  let h = state.currentRootHandle;
  const parts = relPath.replace(/^\/+/, '').split('/').filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const last = i === parts.length - 1;
    try {
      if (last) {
        const fh = await h.getFileHandle(p);
        return await fh.getFile();
      } else {
        h = await h.getDirectoryHandle(p);
      }
    } catch { return null; }
  }
  return null;
}

export async function rewriteHtmlFS(html, basePath) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  qsa('script', doc).forEach(s => s.remove());
  for (const link of qsa('link[rel="stylesheet"][href]', doc)) {
    const href = link.getAttribute('href');
    if (!href || /^https?:|^data:|^#|^mailto:/i.test(href)) continue;
    const abs = norm((basePath ? basePath + '/' : '') + href);
    const f = await resolveFileFromRoot(abs);
    if (f) {
      const css = await f.text();
      const style = doc.createElement('style');
      style.textContent = css;
      link.replaceWith(style);
    }
  }
  for (const el of qsa('[src]', doc)) {
    const url = el.getAttribute('src');
    if (!url || /^https?:|^data:|^#|^mailto:/i.test(url)) continue;
    const abs = norm((basePath ? basePath + '/' : '') + url);
    const f = await resolveFileFromRoot(abs);
    if (f) el.setAttribute('src', await fileToDataUrl(f));
  }
  for (const el of qsa('a[href]', doc)) {
    const url = el.getAttribute('href');
    if (!url || /^https?:|^data:|^#|^mailto:/i.test(url)) continue;
    const abs = norm((basePath ? basePath + '/' : '') + url);
    const f = await resolveFileFromRoot(abs);
    if (f) {
      const blob = URL.createObjectURL(f);
      state.objectUrls.push(blob);
      el.setAttribute('href', blob);
      el.setAttribute('download', f.name);
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener');
    }
  }
  return '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
}

export async function parseAttachmentsFromHtml(raw, baseDir, htmlPath) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(raw, 'text/html');
  const list = [];
  const seen = new Set();
  const anchors = qsa('#attach_table a[href], #attach_row a[href], a[href*="_files/"]', doc);
  try { log('[attach][fallback] scan anchors', { htmlPath, baseDir, anchors: anchors.length }); } catch {}
  for (const a of anchors) {
    const href = a.getAttribute('href') || '';
    if (!href || /^https?:|^data:|^mailto:|^#/.test(href)) continue;
    const abs = norm(join(baseDir, href));
    if (seen.has(abs)) continue; seen.add(abs);
    const f = state.fileMap.get(abs);
    if (!f) continue;
    const base = f.name || abs.split('/').pop() || '';
    if (/^img_.*\.(png|gif|jpg)$/i.test(base)) continue;
    const name = (a.textContent || '').trim() || base;
    const url = URL.createObjectURL(f); state.objectUrls.push(url);
    list.push({ name, url, size: f.size, path: abs });
  }
  try { log('[attach][fallback] anchors found', { htmlPath, count: list.length }); } catch {}
  if (!list.length) {
    const base = htmlPath.replace(/\.(eml\.meta|html|htm|eml)$/i, '');
    const candidates = [ norm(join(baseDir, base + '_files')), norm(join(baseDir, base)) ];
    for (const attDir of candidates) {
      try { log('[attach][fallback] dir sweep', { htmlPath, attDir }); } catch {}
      for (const [rel, f] of state.fileMap) {
        if (!rel.startsWith(attDir + '/')) continue;
        const bn = rel.split('/').pop() || '';
        if (/\.(htm|html|css)$/i.test(bn)) continue;
        if (/^img_.*\.(png|gif|jpg)$/i.test(bn)) continue;
        const url = URL.createObjectURL(f); state.objectUrls.push(url);
        list.push({ name: bn, url, size: f.size, path: rel });
      }
      if (list.length) break;
    }
    try { log('[attach][fallback] dir sweep result', { htmlPath, found: list.length }); } catch {}
  }
  return list;
}

export async function parseAttachmentsFromHtmlHTTP(html, baseHref, htmlPath, hasAttachmentHint, signal) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const list = [];
  const seen = new Set();
  const anchors = qsa('#attach_table a[href], #attach_row a[href], a[href*="_files/"]', doc);
  try { log('[attach][http] scan anchors', { htmlPath, baseHref, anchors: anchors.length }); } catch {}
  for (const a of anchors) {
    const href = a.getAttribute('href') || '';
    if (!href || /^https?:|^data:|^mailto:|^#/.test(href)) continue;
    const abs = norm(join(baseHref, href));
    if (seen.has(abs)) continue; seen.add(abs);
    const name = (a.textContent || '').trim() || abs.split('/').pop();
    list.push({ name, url: abs });
  }
  try { log('[attach][http] anchors found', { htmlPath, count: list.length }); } catch {}
  // Fallback: try directory listing for both *_files and same-named folder
  // Skip probing when the index explicitly says there are no attachments
  if (!list.length && (hasAttachmentHint === undefined || !!hasAttachmentHint)) {
    try {
      const fileBase = (htmlPath || '').split('/').pop().replace(/\.(eml\.meta|html|htm|eml)$/i, '');
      const probes = [ fileBase + '_files', fileBase ];
      for (const d of probes) {
        const dirUrl = ensureSlash(baseHref) + d + '/';
        try { log('[attach][http] probing dir', { baseHref, htmlPath, fileBase, dirUrl }); } catch {}
        let res;
        try { res = await fetch(dirUrl, { method: 'GET', signal }); } catch (e) { try { log('[attach][http] fetch error', { dirUrl, error: String(e) }); } catch {}; continue; }
        try { log('[attach][http] dir status', { dirUrl, ok: res.ok, status: res.status }); } catch {}
        if (!res.ok) continue;
        const text = await res.text();
        const ddoc = parser.parseFromString(text, 'text/html');
        const links = qsa('a[href]', ddoc);
        try { log('[attach][http] links in dir', { dirUrl, linkCount: links.length }); } catch {}
        const found = [];
        for (const a of links) {
          let href = a.getAttribute('href') || '';
          if (!href || href === '../' || /\/$/.test(href)) continue;
          try { href = decodeURIComponent(href); } catch {}
          const baseName = href.split('?')[0].split('#')[0];
          if (!baseName) continue;
          if (/\.(htm|html|css)$/i.test(baseName)) continue;
          if (/^img_.*\.(png|gif|jpg)$/i.test(baseName)) continue;
          const abs = dirUrl + baseName;
          if (seen.has(abs)) continue; seen.add(abs);
          found.push({ name: baseName, url: abs });
        }
        if (found.length) { list.push(...found); break; }
      }
    } catch {}
    try { log('[attach][http] dir listing result', { htmlPath, count: list.length }); } catch {}
  }
  return list;
}

export async function parseAttachmentsFromHtmlFS(html, basePath, htmlFileName) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const list = [];
  const seen = new Set();
  const anchors = qsa('#attach_table a[href], #attach_row a[href], a[href*="_files/"]', doc);
  try { log('[attach][fs] scan anchors', { basePath, htmlFileName, anchors: anchors.length }); } catch {}
  for (const a of anchors) {
    const href = a.getAttribute('href') || '';
    if (!href || /^https?:|^data:|^mailto:|^#/.test(href)) continue;
    const abs = norm((basePath ? basePath + '/' : '') + href);
    if (seen.has(abs)) continue; seen.add(abs);
    const f = await resolveFileFromRoot(abs);
    if (!f) continue;
    const base = f.name || abs.split('/').pop() || '';
    if (/^img_.*\.(png|gif|jpg)$/i.test(base)) continue;
    const name = (a.textContent || '').trim() || base;
    const url = URL.createObjectURL(f); state.objectUrls.push(url);
    list.push({ name, url, size: f.size, path: abs });
  }
  try { log('[attach][fs] anchors found', { htmlFileName, count: list.length }); } catch {}
  if (!list.length) {
    const base = htmlFileName.replace(/\.(eml\.meta|html|htm|eml)$/i, '');
    const candidates = [ (basePath ? basePath + '/' : '') + base + '_files', (basePath ? basePath + '/' : '') + base ];
    for (const attDir of candidates) {
      try { log('[attach][fs] dir sweep', { attDir, htmlFileName }); } catch {}
      let d = state.currentRootHandle;
      const parts = attDir.split('/').filter(Boolean);
      try {
        for (const p of parts) d = await d.getDirectoryHandle(p);
        for await (const [name, h] of d.entries()) {
          if (h.kind !== 'file') continue;
          if (/\.(htm|html|css)$/i.test(name)) continue;
          if (/^img_.*\.(png|gif|jpg)$/i.test(name)) continue;
          const fh = await d.getFileHandle(name);
          const f = await fh.getFile();
          const url = URL.createObjectURL(f); state.objectUrls.push(url);
          list.push({ name, url, size: f.size, path: attDir + '/' + name });
        }
      } catch {}
      if (list.length) break;
    }
    try { log('[attach][fs] dir sweep result', { htmlFileName, found: list.length }); } catch {}
  }
  return list;
}

export function renderAttachments(list) {
  dom.attachmentsEl.innerHTML = '';
  if (!list || !list.length) { dom.attachmentsEl.style.display = 'none'; return; }
  dom.attachmentsEl.style.display = 'flex';
  for (const att of list) {
    const aOpen = document.createElement('a'); aOpen.textContent = 'Open'; aOpen.href = att.url; aOpen.target = '_blank'; aOpen.rel = 'noopener';
    const aDl = document.createElement('a'); aDl.textContent = 'Download'; aDl.href = att.url; aDl.download = att.name;
    const chip = document.createElement('div'); chip.className = 'att';
    const name = document.createElement('span'); name.className = 'name'; name.textContent = att.name;
    const size = document.createElement('span'); size.className = 'size'; size.textContent = att.size ? '• ' + fmtBytes(att.size) : '';
    chip.appendChild(name); chip.appendChild(size); chip.appendChild(aOpen); chip.appendChild(document.createTextNode(' ')); chip.appendChild(aDl);
    dom.attachmentsEl.appendChild(chip);
  }
}

// Render a list of attachments into an arbitrary container (used in conversation view)
export function renderAttachmentsInto(container, list) {
  try {
    const wrap = document.createElement('div');
    wrap.className = 'attachments';
    if (!list || !list.length) { wrap.style.display = 'none'; container.appendChild(wrap); return wrap; }
    wrap.style.display = 'flex';
    for (const att of list) {
      const aOpen = document.createElement('a'); aOpen.textContent = 'Open'; aOpen.href = att.url; aOpen.target = '_blank'; aOpen.rel = 'noopener';
      const aDl = document.createElement('a'); aDl.textContent = 'Download'; aDl.href = att.url; aDl.download = att.name;
      const chip = document.createElement('div'); chip.className = 'att';
      const name = document.createElement('span'); name.className = 'name'; name.textContent = att.name;
      const size = document.createElement('span'); size.className = 'size'; size.textContent = att.size ? '• ' + fmtBytes(att.size) : '';
      chip.appendChild(name); chip.appendChild(size); chip.appendChild(aOpen); chip.appendChild(document.createTextNode(' ')); chip.appendChild(aDl);
      wrap.appendChild(chip);
    }
    container.appendChild(wrap);
    return wrap;
  } catch { return null; }
}


export async function rewriteBodyFS(rawFragment, baseDir) {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString('<div>' + rawFragment + '</div>', 'text/html');
    const root = doc.body || doc;
    // Remove potentially page-global or unsafe elements from inline fragments
    qsa('script, style, link[rel="stylesheet"], base, meta', root).forEach(el => el.remove());
    const els = qsa('[src]', root);
    for (const el of els) {
      const url = el.getAttribute('src') || '';
      if (!url || /^https?:|^data:|^mailto:|^#/.test(url)) continue;
      const abs = norm((baseDir ? baseDir + '/' : '') + url);
      const f = await resolveFileFromRoot(abs);
      if (f) el.setAttribute('src', await fileToDataUrl(f));
    }
    const anchors = qsa('a[href]', root);
    for (const a of anchors) {
      const url = a.getAttribute('href') || '';
      if (!url || /^https?:|^data:|^mailto:|^#/.test(url)) continue;
      const abs = norm((baseDir ? baseDir + '/' : '') + url);
      const f = await resolveFileFromRoot(abs);
      if (f) {
        const blobUrl = URL.createObjectURL(f); state.objectUrls.push(blobUrl);
        a.setAttribute('href', blobUrl); a.setAttribute('download', f.name); a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener');
      }
    }
    return (root.firstElementChild || root).innerHTML;
  } catch { return rawFragment; }
}

export async function rewriteBodyFallback(rawFragment, baseDir) {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString('<div>' + rawFragment + '</div>', 'text/html');
    const root = doc.body || doc;
    // Remove potentially page-global or unsafe elements from inline fragments
    qsa('script, style, link[rel="stylesheet"], base, meta', root).forEach(el => el.remove());
    const els = qsa('[src]', root);
    for (const el of els) {
      const url = el.getAttribute('src') || '';
      if (!url || /^https?:|^data:|^mailto:|^#/.test(url)) continue;
      const abs = norm(join(baseDir, url));
      const f = state.fileMap.get(abs);
      if (f) el.setAttribute('src', await fileToDataUrl(f));
    }
    const anchors = qsa('a[href]', root);
    for (const a of anchors) {
      const url = a.getAttribute('href') || '';
      if (!url || /^https?:|^data:|^mailto:|^#/.test(url)) continue;
      const abs = norm(join(baseDir, url));
      const f = state.fileMap.get(abs);
      if (f) {
        const blob = URL.createObjectURL(f); state.objectUrls.push(blob);
        a.setAttribute('href', blob); a.setAttribute('download', f.name.split('/').pop()); a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener');
      }
    }
    return (root.firstElementChild || root).innerHTML;
  } catch { return rawFragment; }
}

// --- Search highlighting helpers ---

// Compute search tokens following the server's parsing behavior.
// - Strip field filters like key:value (supports quoted values)
// - If two or more quoted phrases remain, use those as tokens
// - Else, use the remaining free text as a single token
export function computeSearchTokens(query) {
  try {
    if (!query) return [];
    const normQuotes = String(query)
      .replace(/[“”]/g, '"')
      .replace(/[’]/g, "'");
    // Remove field filters to extract the free-text portion
    const filterRe = /\b(from|to|before|after|has|subject|filename):("[^\"]+"|\S+)/gi;
    const free = (normQuotes.replace(filterRe, ' ').replace(/\s+/g, ' ').trim()) || '';
    if (!free) return [];
    const quoted = Array.from(free.matchAll(/"([^\"]+)"/g)).map(m => (m[1] || '').trim()).filter(Boolean);
    if (quoted.length >= 2) return quoted;
    if (quoted.length === 1 && free === `"${quoted[0]}"`) return quoted;
    return [free];
  } catch { return []; }
}

// Highlight tokens within a root element by wrapping matches in <mark class="search-hit">.
// Case sensitivity controlled by flag; skips inside script/style/head/title.
export function highlightInElement(root, tokens, caseSensitive = false) {
  try {
    if (!root || !Array.isArray(tokens) || !tokens.length) return;
    const toks = tokens.filter(t => t && String(t).trim()).map(String);
    if (!toks.length) return;

    const skipTags = new Set(['SCRIPT', 'STYLE', 'HEAD', 'TITLE']);
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        try {
          const p = node.parentNode;
          if (!p || skipTags.has(p.nodeName)) return NodeFilter.FILTER_REJECT;
          // Skip nodes already inside a highlight
          if (p.nodeType === 1 && p.closest && p.closest('mark.search-hit')) return NodeFilter.FILTER_REJECT;
          const s = node.nodeValue || '';
          if (!s || !s.trim()) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        } catch { return NodeFilter.FILTER_REJECT; }
      }
    });

    const lower = s => s.toLocaleLowerCase();

    const processNode = (textNode) => {
      try {
        const s = textNode.nodeValue || '';
        if (!s) return;
        const hay = caseSensitive ? s : lower(s);
        const ranges = [];
        for (const rawTok of toks) {
          const tok = caseSensitive ? rawTok : lower(rawTok);
          if (!tok) continue;
          let idx = 0;
          while (true) {
            const pos = hay.indexOf(tok, idx);
            if (pos === -1) break;
            ranges.push([pos, pos + tok.length]);
            idx = pos + Math.max(1, tok.length);
          }
        }
        if (!ranges.length) return;
        // Sort and collapse overlapping ranges to avoid nested highlights
        ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        const merged = [];
        for (const r of ranges) {
          if (!merged.length || r[0] > merged[merged.length - 1][1]) {
            merged.push(r.slice());
          } else {
            merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], r[1]);
          }
        }
        const frag = textNode.ownerDocument.createDocumentFragment();
        let cur = 0;
        for (const [a, b] of merged) {
          if (a > cur) frag.appendChild(textNode.ownerDocument.createTextNode(s.slice(cur, a)));
          const mark = textNode.ownerDocument.createElement('mark');
          mark.className = 'search-hit';
          mark.textContent = s.slice(a, b);
          frag.appendChild(mark);
          cur = b;
        }
        if (cur < s.length) frag.appendChild(textNode.ownerDocument.createTextNode(s.slice(cur)));
        if (textNode.parentNode) textNode.parentNode.replaceChild(frag, textNode);
      } catch {}
    };

    const nodes = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
    for (const n of nodes) processNode(n);
  } catch {}
}

// Inject minimal style for search highlights into a document (used for iframe content)
export function ensureHighlightStyle(doc) {
  try {
    if (!doc) return;
    const id = 'inbox-highlight-style';
    if (doc.getElementById(id)) return;
    const style = doc.createElement('style');
    style.id = id;
    style.textContent = 'mark.search-hit{background:yellow;color:inherit;padding:0 1px;border-radius:2px;}';
    (doc.head || doc.documentElement).appendChild(style);
  } catch {}
}
