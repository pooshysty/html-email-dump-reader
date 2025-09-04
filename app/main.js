// Entry point: wire UI, orchestrate modules
import state from './state.js';
import dom from './dom.js';
import { log, qsa, fmtBytes, fmtDate, dirname, ensureSlash, escapeHtmlSafe, decodeHtmlEntities, stripTags, decodeHtmlWithSniff } from './utils.js';
import * as utils from './utils.js';

try { log('main.js loaded'); } catch {}
import { buildFolderTree, renderTree, findFirstNodeByName, indexFolder } from './indexing.js';
import { buildConversations, getThreadItemsFor } from './conversations.js';
import { rewriteHtml, rewriteHtmlFS, parseAttachmentsFromHtml, parseAttachmentsFromHtmlHTTP, parseAttachmentsFromHtmlFS, renderAttachments, renderAttachmentsInto, injectBase, rewriteBodyHTTP, rewriteBodyFS, rewriteBodyFallback, extractMessageBody, computeSearchTokens, highlightInElement, ensureHighlightStyle } from './html.js';
import { loadHttpIndexRoot, renderSmartTreeHttpIndex, indexMultiFolderHttpIndex, indexFolderHttp, indexMultiFolderHttp } from './http.js';

// Global error hooks
window.onerror = function(message, source, lineno, colno, error) { try { console.error('[inbox] onerror', { message, source, lineno, colno, error }); } catch {} };
window.addEventListener('unhandledrejection', (e) => { try { console.error('[inbox] unhandledrejection', e.reason || e); } catch {} });

function resetState() {
  for (const u of state.objectUrls) { try { URL.revokeObjectURL(u); } catch {} }
  state.objectUrls = [];
  state.fileMap.clear(); state.emails = []; state.filtered = []; state.current = null; state.dirTree = null; state.currentFolder = '';
  dom.itemsEl.innerHTML = '';
  dom.reader.classList.add('hidden');
  dom.emptyEl.classList.remove('hidden');
  dom.controlsEl.classList.add('hidden');
  dom.attachmentsEl.style.display = 'none';
  dom.attachmentsEl.innerHTML = '';
  try { dom.conversationEl.style.display = 'none'; dom.conversationEl.innerHTML = ''; } catch {}
  // status indicator is generic now; no progress bar/count
  dom.treeEl.innerHTML = '';
}

function renderList() {
  const q = (dom.queryEl.value || '').toLowerCase();
  state.filtered = state.emails; // simple for now
  dom.itemsEl.innerHTML = '';
  if (state.conversationMode) {
    for (const c of state.conversations) {
      const li = document.createElement('li');
      const unreadCls = c.unread ? ' unread' : '';
      li.className = 'item conv' + unreadCls;
      li.dataset.threadId = c.id;
      li.innerHTML = `
        <div>
          <div class="from">${escapeHtmlSafe(c.participants || '')}</div>
          <div class="subject">${escapeHtmlSafe(c.subject || '')} <span class="count">${c.count}</span></div>
          <div class="folder">${escapeHtmlSafe(c.folder || '')}</div>
        </div>
        <div class="date">${fmtDate(c.latestDate)}</div>
      `;
      li.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const msg = (c.items && c.items[0]) || null;
        if (msg) openEmail(msg);
      });
      dom.itemsEl.appendChild(li);
    }
  } else {
    for (const e of state.filtered) {
      const li = document.createElement('li');
      li.className = 'item'; li.dataset.id = e.id;
      li.innerHTML = `
        <div>
          <div class="from">${escapeHtmlSafe(e.from || '')}</div>
          <div class="subject">${escapeHtmlSafe(e.subject || '')}</div>
          <div class="folder">${escapeHtmlSafe(e.folder || '')}</div>
        </div>
        <div class="date">${fmtDate(e.date)}</div>
      `;
      li.addEventListener('click', () => openEmail(e));
      dom.itemsEl.appendChild(li);
    }
  }
}

async function selectFolder(path) {
  state.currentFolder = path;
  renderTree(selectFolder);
  dom.where.textContent = `${state.rootLabel} — ${path || '/'}`;
  await indexFolder(path);
  buildConversations();
  renderList();
  dom.emptyEl.textContent = state.emails.length ? 'Select a message in the list.' : 'No messages found in this folder.';
}

async function openEmail(e) {
  if (state.conversationMode) { await openConversation(e); return; }
  // Update selection in list
  qsa('.item, .subitem', dom.itemsEl).forEach(el => {
    const isMsg = (el.dataset && el.dataset.id) === e.id;
    const tid = (el.dataset && (el.dataset.threadId || el.dataset.threadid)) || '';
    let isConv = false;
    if (tid) {
      if (String(e.threadId || '') && tid === String(e.threadId)) isConv = true;
      else if (tid.startsWith('s:') && !e.threadId) {
        // normalize in place
        const s = (e.subject || '').trim().replace(/^(re|fw|fwd)\s*[:\-]\s*/ig, '');
        if (tid.slice(2) === s.toLowerCase()) isConv = true;
      }
    }
    el.classList.toggle('active', isMsg || isConv);
  });

  // Update meta panel
  dom.metaSubject.textContent = e.subject || '(no subject)';
  dom.metaFrom.textContent = 'From: ' + (e.from || '—');
  dom.metaTo.textContent = 'To: ' + (e.to || '—');
  dom.metaDate.textContent = 'Date: ' + fmtDate(e.date);
  dom.metaFolder.textContent = 'Folder: ' + (e.folder || '—');
  dom.metaSize.textContent = e.size ? `HTML ${fmtBytes(e.size)}` : '';

  const baseDir = dirname(e.htmlPath || '');
  if (state.httpRoot) {
    const baseHref = ensureSlash(state.httpRoot + (baseDir ? '/' + baseDir : ''));
    const url = encodeURI(state.httpRoot + '/' + e.htmlPath);
    const res = await fetch(url);
    const buf = await res.arrayBuffer();
    const { text: raw } = decodeHtmlWithSniff(buf);
    // Prefer index-provided attachment paths when available; avoids any HTTP probing
    let attachments = [];
    if (Array.isArray(e.attachmentPaths) && e.attachmentPaths.length) {
      attachments = e.attachmentPaths.map(rel => ({
        name: (rel.split('/').pop() || ''),
        url: ensureSlash(state.httpRoot) + '/' + rel,
        rel: ensureSlash(state.httpRoot) + '/' + rel,
      }));
    } else {
      attachments = await parseAttachmentsFromHtmlHTTP(raw, baseHref, e.htmlPath, !!e.hasAttachment);
    }
    renderAttachments(attachments);
    const withBase = injectBase(raw, baseHref);
    dom.emptyEl.classList.add('hidden'); dom.controlsEl.classList.remove('hidden'); dom.reader.classList.remove('hidden');
    dom.conversationEl.style.display = 'none'; dom.conversationEl.innerHTML = '';
    // Highlight search hits when viewing a search result
    if (state.searchMode && state.searchQuery) {
      const tokens = computeSearchTokens(state.searchQuery);
      dom.reader.onload = () => {
        try {
          const doc = dom.reader.contentDocument || dom.reader.contentWindow?.document;
          if (!doc) return;
          const root = doc.querySelector('#msg_body') || doc.body || doc.documentElement;
          ensureHighlightStyle(doc);
          highlightInElement(root, tokens, !!state.caseSensitiveSearch);
        } catch {}
      };
    } else { dom.reader.onload = null; }
    dom.reader.srcdoc = withBase;
  } else if (state.currentRootHandle) {
    const htmlFile = e.htmlFile; const buf = await htmlFile.arrayBuffer(); const { text: raw } = decodeHtmlWithSniff(buf);
    const attachments = await parseAttachmentsFromHtmlFS(raw, baseDir, e.htmlPath.split('/').pop());
    renderAttachments(attachments);
    const rewritten = await rewriteHtmlFS(raw, baseDir);
    dom.emptyEl.classList.add('hidden'); dom.controlsEl.classList.remove('hidden'); dom.reader.classList.remove('hidden');
    dom.conversationEl.style.display = 'none'; dom.conversationEl.innerHTML = '';
    if (state.searchMode && state.searchQuery) {
      const tokens = computeSearchTokens(state.searchQuery);
      dom.reader.onload = () => {
        try {
          const doc = dom.reader.contentDocument || dom.reader.contentWindow?.document;
          if (!doc) return;
          const root = doc.querySelector('#msg_body') || doc.body || doc.documentElement;
          ensureHighlightStyle(doc);
          highlightInElement(root, tokens, !!state.caseSensitiveSearch);
        } catch {}
      };
    } else { dom.reader.onload = null; }
    dom.reader.srcdoc = rewritten;
  } else {
    const htmlFile = e.htmlFile; const buf = await htmlFile.arrayBuffer(); const { text: raw } = decodeHtmlWithSniff(buf);
    const attachments = await parseAttachmentsFromHtml(raw, baseDir, e.htmlPath);
    renderAttachments(attachments);
    const rewritten = await rewriteHtml(raw, baseDir);
    dom.emptyEl.classList.add('hidden'); dom.controlsEl.classList.remove('hidden'); dom.reader.classList.remove('hidden');
    dom.conversationEl.style.display = 'none'; dom.conversationEl.innerHTML = '';
    if (state.searchMode && state.searchQuery) {
      const tokens = computeSearchTokens(state.searchQuery);
      dom.reader.onload = () => {
        try {
          const doc = dom.reader.contentDocument || dom.reader.contentWindow?.document;
          if (!doc) return;
          const root = doc.querySelector('#msg_body') || doc.body || doc.documentElement;
          ensureHighlightStyle(doc);
          highlightInElement(root, tokens, !!state.caseSensitiveSearch);
        } catch {}
      };
    } else { dom.reader.onload = null; }
    dom.reader.srcdoc = rewritten;
  }

  dom.openBlobBtn.onclick = () => {
    if (state.httpRoot) {
      const url = encodeURI(state.httpRoot + '/' + e.htmlPath);
      const win = window.open(url, '_blank');
      try { if (win) win.opener = null; } catch {}
    } else {
      const u = URL.createObjectURL(e.htmlFile);
      state.objectUrls.push(u);
      const win = window.open(u, '_blank');
      try { if (win) win.opener = null; } catch {}
    }
  };
}

async function openConversation(e) {
  // Cancel any in-flight conversation fetches and establish a new run
  try { if (state.convAbort) state.convAbort.abort(); } catch {}
  state.convAbort = new AbortController();
  const signal = state.convAbort.signal;
  const runId = (++state.convRunId);
  try { log('[conv] openConversation start', { id: e?.id, subject: e?.subject, from: e?.from, to: e?.to, date: e?.date }); } catch {}
  // Show viewer loading indicator immediately
  try { if (dom.convStatusEl) { dom.convStatusEl.classList.remove('hidden'); dom.convStatusEl.querySelector('.loading-text').textContent = 'Loading conversation…'; } } catch {}
  // Update meta panel to the clicked message
  dom.metaSubject.textContent = e.subject || '(no subject)';
  dom.metaFrom.textContent = 'From: ' + (e.from || '—');
  dom.metaTo.textContent = 'To: ' + (e.to || '—');
  dom.metaDate.textContent = 'Date: ' + fmtDate(e.date);
  dom.metaFolder.textContent = 'Folder: ' + (e.folder || '—');
  dom.metaSize.textContent = e.size ? `HTML ${fmtBytes(e.size)}` : '';
  qsa('.item, .subitem', dom.itemsEl).forEach(el => {
    const isMsg = (el.dataset && el.dataset.id) === e.id;
    const tid = (el.dataset && (el.dataset.threadId || el.dataset.threadid)) || '';
    let isConv = false;
    if (tid) {
      if (String(e.threadId || '') && tid === String(e.threadId)) isConv = true;
      else if (tid.startsWith('s:') && !e.threadId) {
        const s = (e.subject || '').trim().replace(/^(re|fw|fwd)\s*[:\-]\s*/ig, '');
        if (tid.slice(2) === s.toLowerCase()) isConv = true;
      }
    }
    el.classList.toggle('active', isMsg || isConv);
  });

  const items = await getThreadItemsFor(e, { signal });
  // If a newer run started, stop this one silently
  if (signal.aborted || runId !== state.convRunId) return;
  items.sort((a, b) => (a.date || 0) - (b.date || 0));
  dom.emptyEl.classList.add('hidden');
  dom.controlsEl.classList.add('hidden');
  dom.attachmentsEl.style.display = 'none'; dom.attachmentsEl.innerHTML = '';
  dom.reader.classList.add('hidden');
  // Prepare conversation container
  dom.conversationEl.style.display = 'block';
  let target = null;
  const convTokens = (state.searchMode && state.searchQuery) ? computeSearchTokens(state.searchQuery) : [];
  // Small helper: summarize recipient list with ellipsis + hover
  const summarizeRecipients = (val, limit = 3) => {
    let list = [];
    if (Array.isArray(val)) {
      list = val.map(x => String(x || '').trim()).filter(Boolean);
    } else if (val && typeof val === 'object') {
      // If object form (e.g., {address, name}) or iterable
      try {
        if (val && Symbol.iterator in Object(val)) list = Array.from(val).map(x => String(x || '').trim());
        else list = [String(val || '').trim()];
      } catch { list = [String(val || '').trim()]; }
    } else if (typeof val === 'string') {
      // Split on commas/semicolons/newlines; simple heuristic
      list = val.split(/[;,\n]+/).map(s => s.trim()).filter(Boolean);
    }
    const full = list.join(', ');
    try { log('[conv] summarizeRecipients', { inputType: typeof val, count: list.length, limit, fullSample: full.slice(0, 160) }); } catch {}
    if (list.length <= limit) return { display: full, full };
    const head = list.slice(0, limit).join(', ');
    return { display: `${head} … (+${list.length - limit})`, full };
  };

  // Clear any previous content for this run
  dom.conversationEl.innerHTML = '';
  for (const it of items) {
    if (signal.aborted || runId !== state.convRunId) return;
    try {
      if (dom.convStatusEl) {
        const idx = items.indexOf(it) + 1;
        dom.convStatusEl.querySelector('.loading-text').textContent = `Loading ${idx}/${items.length}…`;
      }
    } catch {}
    try { log('[conv] render item', { id: it?.id, from: it?.from, to: it?.to, threadId: it?.threadId, folder: it?.folder, date: it?.date }); } catch {}
    const toInfo = summarizeRecipients(it.to, 4);
    const block = document.createElement('div'); block.className = 'msg';
    const head = document.createElement('div'); head.className = 'head';
    head.innerHTML = `
      <div class="subject">${escapeHtmlSafe(it.subject || '(no subject)')}</div>
      <div class="row">
        <div class="from">From: ${escapeHtmlSafe(it.from || '—')}</div>
        <div class="to">To: ${escapeHtmlSafe(toInfo.display || '—')}</div>
        <div class="date">${fmtDate(it.date)}</div>
        <div class="folder">${escapeHtmlSafe(it.folder || '')}</div>
      </div>`;
    const body = document.createElement('div'); body.className = 'body';
    block.appendChild(head); block.appendChild(body);
    dom.conversationEl.appendChild(block);
    try { const toEl = head.querySelector('.to'); if (toEl && toInfo.full) toEl.title = toInfo.full; } catch {}
    if (it.id === e.id) target = block;
    try {
      const baseDir = dirname(it.htmlPath || '');
      let html = '';
      if (state.httpRoot) {
        const url = encodeURI(state.httpRoot + '/' + it.htmlPath);
        try { log('[conv][http] fetch', { url }); } catch {}
        const res = await fetch(url, { signal });
        if (signal.aborted || runId !== state.convRunId) return;
        try { log('[conv][http] fetch done', { ok: res.ok, status: res.status }); } catch {}
        const raw = await res.text();
        try { log('[conv][http] raw length', { len: raw.length }); } catch {}
        // Parse recipients from header table (To + Cc) to show full recipients
        try {
          const mTab = raw.match(/<table[^>]*id=["']?header_table["']?[^>]*>([\s\S]*?)<\/table>/i);
          const header = mTab ? mTab[1] : raw;
          const toCell = (header.match(/id=to_text[^>]*>\s*([\s\S]*?)<\/td>/i) || header.match(/\bTo:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
          const ccCell = (header.match(/id=cc_text[^>]*>\s*([\s\S]*?)<\/td>/i) || header.match(/\bCc:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
          const toStr = toCell && toCell[1] ? decodeHtmlEntities(stripTags(toCell[1]).trim()) : '';
          const ccStr = ccCell && ccCell[1] ? decodeHtmlEntities(stripTags(ccCell[1]).trim()) : '';
          const combined = [toStr, ccStr].filter(Boolean).join(', ');
          const recInfo = summarizeRecipients(combined || it.to || '', 4);
          const toEl = head.querySelector('.to');
          if (toEl) {
            toEl.innerHTML = `To: ${escapeHtmlSafe(recInfo.display || '—')}`;
            if (recInfo.full) toEl.title = recInfo.full;
          }
          try { log('[conv][http] header recipients parsed', { toCount: (toStr?toStr.split(/[;,\n]+/).length:0), ccCount: (ccStr?ccStr.split(/[;,\n]+/).length:0), display: recInfo.display, title: recInfo.full }); } catch {}
        } catch { try { log('[conv][http] recipients parse threw'); } catch {} }
        const frag = extractMessageBody(raw);
        try { body.setAttribute('dir', detectDirection(stripTags(frag))); } catch {}
        const baseHref = ensureSlash(state.httpRoot + (baseDir ? '/' + baseDir : ''));
        html = await rewriteBodyHTTP(frag, baseHref);
        // Probe and render attachments below this message block
        try {
          let atts = [];
          if (Array.isArray(it.attachmentPaths) && it.attachmentPaths.length) {
            atts = it.attachmentPaths.map(rel => ({ name: (rel.split('/').pop() || ''), url: ensureSlash(state.httpRoot) + '/' + rel, rel: ensureSlash(state.httpRoot) + '/' + rel }));
          } else {
            atts = await parseAttachmentsFromHtmlHTTP(raw, baseHref, it.htmlPath, !!it.hasAttachment, signal) || [];
          }
          console.log('[attach][conv][http]', it.htmlPath, 'baseHref=', baseHref, 'count=', (atts || []).length);
          if (atts && atts.length) renderAttachmentsInto(block, atts);
        } catch (e) {
          try { console.warn('[attach][conv][http] probe failed', { path: it.htmlPath, baseHref, error: String(e) }); } catch {}
        }
      } else if (state.currentRootHandle) {
        // FS Access mode: not actively set in this UI, but supported
        const f = it.htmlFile; const raw = await (f ? f.text() : '');
        try { log('[conv][fs] raw length', { len: (raw || '').length }); } catch {}
        try {
          const mTab = raw.match(/<table[^>]*id=["']?header_table["']?[^>]*>([\s\S]*?)<\/table>/i);
          const header = mTab ? mTab[1] : raw;
          const toCell = (header.match(/id=to_text[^>]*>\s*([\s\S]*?)<\/td>/i) || header.match(/\bTo:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
          const ccCell = (header.match(/id=cc_text[^>]*>\s*([\s\S]*?)<\/td>/i) || header.match(/\bCc:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
          const toStr = toCell && toCell[1] ? decodeHtmlEntities(stripTags(toCell[1]).trim()) : '';
          const ccStr = ccCell && ccCell[1] ? decodeHtmlEntities(stripTags(ccCell[1]).trim()) : '';
          const combined = [toStr, ccStr].filter(Boolean).join(', ');
          const recInfo = summarizeRecipients(combined || it.to || '', 4);
          const toEl = head.querySelector('.to');
          if (toEl) {
            toEl.innerHTML = `To: ${escapeHtmlSafe(recInfo.display || '—')}`;
            if (recInfo.full) toEl.title = recInfo.full;
          }
          try { log('[conv][fs] header recipients parsed', { toCount: (toStr?toStr.split(/[;,\n]+/).length:0), ccCount: (ccStr?ccStr.split(/[;,\n]+/).length:0), display: recInfo.display, title: recInfo.full }); } catch {}
        } catch { try { log('[conv][fs] recipients parse threw'); } catch {} }
        const frag = extractMessageBody(raw);
        try { body.setAttribute('dir', detectDirection(stripTags(frag))); } catch {}
        html = await rewriteBodyFS(frag, baseDir);
        // Probe and render attachments below this message block
        try {
          const atts = await parseAttachmentsFromHtmlFS(raw, baseDir, (it.htmlPath || '').split('/').pop());
          console.log('[attach][conv][fs]', it.htmlPath, 'baseDir=', baseDir, 'count=', (atts||[]).length);
          if (atts && atts.length) renderAttachmentsInto(block, atts || []);
        } catch {}
      } else {
        const f = it.htmlFile; const raw = await (f ? f.text() : '');
        try { log('[conv][fallback] raw length', { len: (raw || '').length }); } catch {}
        try {
          const mTab = raw.match(/<table[^>]*id=["']?header_table["']?[^>]*>([\s\S]*?)<\/table>/i);
          const header = mTab ? mTab[1] : raw;
          const toCell = (header.match(/id=to_text[^>]*>\s*([\s\S]*?)<\/td>/i) || header.match(/\bTo:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
          const ccCell = (header.match(/id=cc_text[^>]*>\s*([\s\S]*?)<\/td>/i) || header.match(/\bCc:\s*<\/td>\s*<td[^>]*>\s*([\s\S]*?)<\/td>/i));
          const toStr = toCell && toCell[1] ? decodeHtmlEntities(stripTags(toCell[1]).trim()) : '';
          const ccStr = ccCell && ccCell[1] ? decodeHtmlEntities(stripTags(ccCell[1]).trim()) : '';
          const combined = [toStr, ccStr].filter(Boolean).join(', ');
          const recInfo = summarizeRecipients(combined || it.to || '', 4);
          const toEl = head.querySelector('.to');
          if (toEl) {
            toEl.innerHTML = `To: ${escapeHtmlSafe(recInfo.display || '—')}`;
            if (recInfo.full) toEl.title = recInfo.full;
          }
          try { log('[conv][fallback] header recipients parsed', { toCount: (toStr?toStr.split(/[;,\n]+/).length:0), ccCount: (ccStr?ccStr.split(/[;,\n]+/).length:0), display: recInfo.display, title: recInfo.full }); } catch {}
        } catch { try { log('[conv][fallback] recipients parse threw'); } catch {} }
        const frag = extractMessageBody(raw);
        try { body.setAttribute('dir', detectDirection(stripTags(frag))); } catch {}
        html = await rewriteBodyFallback(frag, baseDir);
        // Probe and render attachments below this message block
        try {
          const atts = await parseAttachmentsFromHtml(raw, baseDir, it.htmlPath || '');
          console.log('[attach][conv][fallback]', it.htmlPath, 'baseDir=', baseDir, 'count=', (atts||[]).length);
          if (atts && atts.length) renderAttachmentsInto(block, atts || []);
        } catch {}
      }
      if (signal.aborted || runId !== state.convRunId) return;
      body.innerHTML = html;
      // Highlight search hits inside conversation view bodies
      try { if (convTokens && convTokens.length) highlightInElement(body, convTokens, !!state.caseSensitiveSearch); } catch {}
      try {
        const toEl = head.querySelector('.to');
        log('[conv] final To render', { id: it?.id, toText: toEl ? toEl.textContent : null, title: toEl ? toEl.title : null });
      } catch {}
    } catch {}
  }
  if (!(signal.aborted || runId !== state.convRunId)) {
    try { if (target) target.scrollIntoView({ behavior: 'auto', block: 'start' }); } catch {}
    try { if (dom.convStatusEl) dom.convStatusEl.classList.add('hidden'); } catch {}
  }
}

async function performSearch(q) {
  if (!state.httpRoot) return;
  if (!q) { clearSearchUI(); return; }
  try {
    dom.statusEl.classList.remove('hidden');
    state.searchQuery = q; state.searchOffset = 0; state.searchLimit = 500; state.searchHasMore = false;
    const url = `/search?q=${encodeURIComponent(q)}&account=${encodeURIComponent(state.httpRoot)}&limit=${state.searchLimit}&offset=${state.searchOffset}&caseSensitive=${state.caseSensitiveSearch ? '1' : '0'}`;
    const r = await fetch(url);
    if (!r.ok) throw new Error('search failed');
    const data = await r.json();
    const results = (data.results || []).map(it => {
      let path = it.htmlPath || '';
      const prefix = state.httpRoot + '/';
      if (path.startsWith(prefix)) path = path.slice(prefix.length);
      return { id: it.id, subject: it.subject, from: it.from, to: it.to, date: it.date || 0, folder: '/Search', htmlPath: path, htmlFile: null, size: it.size || 0, threadId: it.threadId || null, unread: it.unread || 0 };
    });
    state.emails = results;
    state.searchOffset = (data.offset || 0) + results.length;
    state.searchLimit = data.limit || state.searchLimit;
    state.searchHasMore = !!data.hasMore;
    state.searchMode = true;
    dom.where.textContent = `${state.rootLabel} — Search: ${q}`;
    buildConversations();
    renderList();
  } catch (e) { console.warn('search error', e); }
  finally { dom.statusEl.classList.add('hidden'); }
}

function clearSearchUI() {
  if (!state.searchMode) { dom.queryEl.value = ''; return; }
  state.searchMode = false;
  dom.queryEl.value = '';
  state.searchQuery = ''; state.searchOffset = 0; state.searchHasMore = false; state.searchLoading = false;
  state.emails = state.baseEmails.slice();
  buildConversations();
  renderList();
}

// Fetch next page of current search
async function fetchMoreSearch() {
  if (!state.searchMode || !state.httpRoot || !state.searchQuery) return;
  if (!state.searchHasMore || state.searchLoading) return;
  try {
    state.searchLoading = true;
    dom.statusEl.classList.remove('hidden');
    const url = `/search?q=${encodeURIComponent(state.searchQuery)}&account=${encodeURIComponent(state.httpRoot)}&limit=${state.searchLimit}&offset=${state.searchOffset}&caseSensitive=${state.caseSensitiveSearch ? '1' : '0'}`;
    const r = await fetch(url);
    if (!r.ok) throw new Error('search more failed');
    const data = await r.json();
    const results = (data.results || []).map(it => {
      let path = it.htmlPath || '';
      const prefix = state.httpRoot + '/';
      if (path.startsWith(prefix)) path = path.slice(prefix.length);
      return { id: it.id, subject: it.subject, from: it.from, to: it.to, date: it.date || 0, folder: '/Search', htmlPath: path, htmlFile: null, size: it.size || 0, threadId: it.threadId || null, unread: it.unread || 0 };
    });
    // Append and rebuild
    state.emails = state.emails.concat(results);
    state.searchOffset = (data.offset || state.searchOffset) + results.length;
    state.searchHasMore = !!data.hasMore;
    buildConversations();
    renderList();
  } catch (e) { console.warn('search more error', e); }
  finally { state.searchLoading = false; dom.statusEl.classList.add('hidden'); }
}

// Infinite scroll: fetch next page when near bottom of the list pane
function onListScroll() {
  const el = dom.listPane;
  if (!el) return;
  const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 100;
  if (nearBottom) fetchMoreSearch();
}

// Wire scroll handler
try { if (dom.listPane) dom.listPane.addEventListener('scroll', onListScroll); } catch {}

function showIndexRequired() {
  const msg = 'Index not found. Start the server to build it automatically, then refresh.\n\nRun: ./start.sh';
  try { console.warn('[inbox] ' + msg); } catch {}
  dom.launchEl.classList.remove('hidden');
  dom.emptyEl.textContent = 'Index not found. Run: ./start.sh (server auto-builds index) or click Build Index on a dump, then refresh/open.';
  alert(msg);
}

async function openAccountHttpRoot(root, label) {
  if (!root) return false;
  const httpIndex = await loadHttpIndexRoot(root);
  if (!httpIndex) { showIndexRequired(); return false; }
  // Switch to HTTP mode
  state.httpRoot = root; state.httpFolder = '';
  dom.launchEl.classList.add('hidden');
  resetState();
  state.httpIndex = httpIndex;
  state.rootLabel = label || root;
  dom.where.textContent = `${state.rootLabel} — choose a folder`;
  renderSmartTreeHttpIndex(async (group) => {
    state.httpGroupPaths = group.paths.slice(); state.currentFolder = group.label;
    dom.where.textContent = `${state.rootLabel} — ${group.label}`;
    dom.statusEl.classList.remove('hidden');
    const results = await indexMultiFolderHttpIndex(group.paths);
    state.emails = results; state.baseEmails = results.slice();
    buildConversations();
    renderList();
    dom.emptyEl.textContent = state.emails.length ? 'Select a message in the list.' : 'No messages found in this group.';
    dom.statusEl.classList.add('hidden');
  });
  // Auto-select Inbox if present
  const inboxes = state.httpIndex.folders.filter(f => /^Inbox(!?\d+)?$/i.test(f.name));
  if (inboxes.length) {
    const group = { label: 'Inbox', paths: inboxes.map(f => f.name) };
    // mimic click
    state.httpGroupPaths = group.paths.slice(); state.currentFolder = group.label;
    dom.where.textContent = `${state.rootLabel} — ${group.label}`;
    dom.statusEl.classList.remove('hidden');
    const results = await indexMultiFolderHttpIndex(group.paths);
    state.emails = results; state.baseEmails = results.slice();
    buildConversations();
    renderList();
    dom.emptyEl.textContent = state.emails.length ? 'Select a message in the list.' : 'No messages found in this group.';
    dom.statusEl.classList.add('hidden');
  }
  return true;
}

async function fetchAccounts() {
  try {
    const r = await fetch('/accounts');
    if (!r.ok) return [];
    const data = await r.json();
    return Array.isArray(data.accounts) ? data.accounts : [];
  } catch { return []; }
}

async function buildIndex(accountId, onProgress) {
  try {
    if (onProgress) onProgress('building');
    const r = await fetch(`/build-index?account=${encodeURIComponent(accountId)}`, { method: 'POST' });
    if (!r.ok) throw new Error('build failed');
    const data = await r.json();
    if (onProgress) onProgress('done');
    return data && data.ok;
  } catch (e) {
    if (onProgress) onProgress('error');
    console.warn('[build-index] error', e);
    return false;
  }
}

async function renderAccountsList() {
  const list = await fetchAccounts();
  const el = dom.accountsListEl; if (!el) return; el.innerHTML = '';
  if (!list.length) {
    const div = document.createElement('div');
    div.className = 'small subtle';
    div.textContent = 'No dumps found. Create dumps/<name> and refresh.';
    el.appendChild(div);
    return;
  }
  for (const item of list) {
    const card = document.createElement('div'); card.className = 'card account-card';
    const name = document.createElement('div'); name.className = 'acc-name'; name.textContent = item.label || item.id; card.appendChild(name);
    const status = document.createElement('div'); status.className = 'acc-status small'; status.textContent = item.indexReady ? 'Indexed' : 'Not indexed'; card.appendChild(status);
    const actions = document.createElement('div'); actions.className = 'acc-actions';
    // Build/Rebuild button
    const buildBtn = document.createElement('button'); buildBtn.className = 'btn'; buildBtn.textContent = item.indexReady ? 'Rebuild Index' : 'Build Index';
    buildBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      buildBtn.disabled = true; if (openBtn) openBtn.disabled = true; status.textContent = 'Building...';
      const ok = await buildIndex(item.id, (s) => { if (s === 'done') status.textContent = 'Indexed'; if (s === 'error') status.textContent = 'Error'; });
      if (ok) {
        // Ensure an Open button exists and is enabled
        if (!openBtn) {
          openBtn = document.createElement('button'); openBtn.className = 'btn btn-primary'; openBtn.textContent = 'Open';
          openBtn.addEventListener('click', async (ev2) => { ev2.stopPropagation(); await openAccountHttpRoot(item.id, item.label); });
          actions.insertBefore(openBtn, buildBtn);
        }
        openBtn.disabled = false;
        buildBtn.disabled = false; buildBtn.textContent = 'Rebuild Index';
      } else {
        buildBtn.disabled = false; if (openBtn) openBtn.disabled = false;
      }
    });
    // Open button (only when indexed)
    let openBtn = null;
    if (item.indexReady) {
      openBtn = document.createElement('button'); openBtn.className = 'btn btn-primary'; openBtn.textContent = 'Open'; openBtn.disabled = false;
      openBtn.addEventListener('click', async (ev) => { ev.stopPropagation(); await openAccountHttpRoot(item.id, item.label); });
      actions.appendChild(openBtn);
    }
    actions.appendChild(buildBtn);
    card.appendChild(actions);
    el.appendChild(card);
  }
}

// Events
// Removed legacy local file picker mode.

dom.searchForm.addEventListener('submit', async (ev) => { ev.preventDefault(); await performSearch((dom.queryEl.value || '').trim()); });
dom.clearSearchBtn.addEventListener('click', () => clearSearchUI());
// Case-sensitivity toggle
if (dom.caseSensitiveBtn) {
  dom.caseSensitiveBtn.addEventListener('click', () => {
    state.caseSensitiveSearch = !state.caseSensitiveSearch;
    dom.caseSensitiveBtn.classList.toggle('active', !!state.caseSensitiveSearch);
  });
}

dom.menuBtn.addEventListener('click', async () => { await renderAccountsList(); dom.launchEl.classList.remove('hidden'); log('menu opened'); });
// Close with X button
(dom.closeLaunchBtn || {}).addEventListener('click', () => { dom.launchEl.classList.add('hidden'); try { log('menu closed'); } catch {} });
// Close on Escape key
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' || ev.key === 'Esc') {
    if (dom.launchEl && !dom.launchEl.classList.contains('hidden')) {
      dom.launchEl.classList.add('hidden');
      try { log('menu closed via ESC'); } catch {}
    }
    if (dom.helpEl && !dom.helpEl.classList.contains('hidden')) {
      dom.helpEl.classList.add('hidden');
      try { log('help closed via ESC'); } catch {}
    }
  }
});

// Help overlay wiring
if (dom.helpBtn) dom.helpBtn.addEventListener('click', async () => {
  try {
    if (!state.helpLoaded && dom.helpContentEl) {
      const r = await fetch('/help.html', { cache: 'no-cache' });
      if (r.ok) {
        const html = await r.text();
        dom.helpContentEl.innerHTML = html;
        state.helpLoaded = true;
      }
    }
  } catch (e) { try { console.warn('[help] load failed', e); } catch {} }
  dom.helpEl.classList.remove('hidden');
  try { log('help opened'); } catch {}
});
if (dom.closeHelpBtn) dom.closeHelpBtn.addEventListener('click', () => { dom.helpEl.classList.add('hidden'); try { log('help closed'); } catch {} });

// Bootstrap: show launch menu and hints by default
(async function bootstrap() {
  try { await renderAccountsList(); dom.launchEl.classList.remove('hidden'); } catch {}
})();
