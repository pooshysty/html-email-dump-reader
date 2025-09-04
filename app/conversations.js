import state from './state.js';

export function normalizeSubject(s) {
  s = (s || '').trim();
  while (/^(re|fw|fwd)\s*[:\-]/i.test(s)) s = s.replace(/^(re|fw|fwd)\s*[:\-]\s*/i, '');
  return s.toLowerCase();
}

export function nameOfSender(s) {
  if (!s) return '';
  const m = String(s).match(/^\s*([^<]+)</);
  if (m) return m[1].trim();
  return String(s).split('<')[0].trim() || String(s).trim();
}

export function buildConversations() {
  const byId = new Map();
  for (const e of state.emails) {
    const ns = normalizeSubject(e.subject);
    const key = (e.threadId || e.threadId === 0) ? String(e.threadId) : (ns ? ('s:' + ns) : ('p:' + (e.htmlPath || e.id)));
    let c = byId.get(key);
    if (!c) {
      c = { id: key, subject: normalizeSubject(e.subject) ? e.subject : (e.subject || '(no subject)'), items: [], latestDate: 0, count: 0, participants: '', folder: '', unread: 0 };
      byId.set(key, c);
    }
    c.items.push(e);
    c.count++;
    c.latestDate = Math.max(c.latestDate || 0, e.date || 0);
    c.unread = c.unread || (e.unread ? 1 : 0);
  }
  const convs = Array.from(byId.values()).map(c => {
    const names = [];
    const seen = new Set();
    for (const it of c.items) {
      const n = nameOfSender(it.from || '') || '';
      if (!n) continue;
      const k = n.toLowerCase();
      if (seen.has(k)) continue; seen.add(k);
      names.push(n);
      if (names.length >= 3) break;
    }
    c.participants = names.join(', ');
    const sorted = c.items.slice().sort((a, b) => (b.date || 0) - (a.date || 0));
    for (const it of sorted) { if (it.subject) { c.subject = it.subject; break; } }
    c.folder = (sorted[0] || {}).folder || '';
    c.items.sort((a, b) => (b.date || 0) - (a.date || 0));
    return c;
  }).sort((a, b) => (b.latestDate || 0) - (a.latestDate || 0));
  state.conversations = convs;
}

export async function getThreadItemsFor(e, opts = {}) {
  const signal = opts && opts.signal ? opts.signal : undefined;
  // In HTTP mode ask server for thread details if available
  if (state.httpRoot) {
    const params = new URLSearchParams();
    params.set('account', state.httpRoot);
    if (e.threadId || e.threadId === 0) params.set('threadId', String(e.threadId));
    const subjKey = normalizeSubject(e.subject || '');
    if (subjKey) params.set('subjectKey', subjKey);
    // Provide seed hints to help server narrow subject-only matches
    if (e.date) params.set('seedDate', String(e.date));
    if (e.from) params.set('seedFrom', e.from);
    if (e.to) params.set('seedTo', e.to);
    const url = `/thread?${params.toString()}`;
    try {
      const r = await fetch(url, { signal });
      if (r.ok) {
        const data = await r.json();
        return (data.items || []).map(it => {
          let path = it.htmlPath || '';
          const prefix = state.httpRoot + '/';
          if (path.startsWith(prefix)) path = path.slice(prefix.length);
          return {
            id: it.id,
            subject: it.subject,
            from: it.from,
            to: it.to,
            date: it.date || 0,
            folder: it.folder || '',
            htmlPath: path,
            htmlFile: null,
            size: it.size || 0,
            threadId: it.threadId || e.threadId,
            unread: it.unread || 0,
            // Carry attachment hint through thread results
            hasAttachment: it.hasAttachment ? 1 : 0,
            attachmentPaths: Array.isArray(it.attachmentPaths) ? it.attachmentPaths : [],
          };
        });
      }
    } catch {}
  }
  // Local fallback: group by normalized subject or explicit threadId
  const ns = normalizeSubject(e.subject);
  const key = (e.threadId || e.threadId === 0) ? String(e.threadId) : (ns ? ('s:' + ns) : ('p:' + (e.htmlPath || e.id)));
  const conv = (state.conversations || []).find(c => c.id === key);
  return conv ? conv.items.slice() : [e];
}
