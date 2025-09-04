// Utility helpers and path ops
export const log = (...args) => { try { console.log('[inbox]', ...args); } catch {} };

export const qs = (sel, el = document) => el.querySelector(sel);
export const qsa = (sel, el = document) => Array.from(el.querySelectorAll(sel));

export const fmtBytes = (n) => n < 1024
  ? n + ' B'
  : n < 1024 * 1024
    ? (n / 1024).toFixed(1) + ' KB'
    : (n / 1024 / 1024).toFixed(1) + ' MB';

export const toDate = (ts) => ts ? new Date(Number(ts) * (String(ts).length > 10 ? 1 : 1000)) : null; // seconds vs ms
export const fmtDate = (ts) => {
  if (!ts) return '—';
  const d = toDate(ts);
  if (isNaN(d?.getTime?.())) return '—';
  return d.toLocaleString();
};

// Safely escape for snippets
export const escapeHtmlSafe = (s) => (s || '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

export function parseDateHeader(s) {
  if (!s) return 0;
  let x = String(s).trim().replace(/\u00a0/g, ' ');
  x = x.replace(/\s+at\s+/i, ' ');
  x = x.replace(/\s*\([^)]*\)\s*$/, '');
  // Normalize GMT offsets like GMT+3 or GMT+03:00 -> +0300
  x = x.replace(/\s+GMT([+-]\d{1,2})(?::?(\d{2}))?/i, (_, h, m) => {
    const sign = (h || '')[0] || '+';
    const hh = String(Math.abs(parseInt(h || '0', 10))).padStart(2, '0');
    const mm = (m || '00');
    return ` ${sign}${hh}${mm}`;
  });
  if (/\bUTC\b/i.test(x)) {
    const t = x.replace(/\bUTC\b/i, '').trim();
    const m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
    if (m) {
      let mo = +m[1] - 1, da = +m[2], yr = +m[3], hr = +m[4], mi = +m[5], se = +(m[6] || '0');
      const ap = (m[7] || '').toUpperCase();
      if (ap === 'PM' && hr < 12) hr += 12; if (ap === 'AM' && hr === 12) hr = 0;
      const ms = Date.UTC(yr, mo, da, hr, mi, se);
      return Math.floor(ms / 1000);
    }
    const s2 = x.replace(/\bUTC\b/i, ' +0000');
    const ms2 = Date.parse(s2); if (!isNaN(ms2)) return Math.floor(ms2 / 1000);
  }
  const ms = Date.parse(x);
  if (!isNaN(ms)) return Math.floor(ms / 1000);
  return 0;
}

export const getExt = (p) => (p.split('.').pop() || '').toLowerCase();
export const baseOfPath = (p) => p.replace(/\.(eml\.meta|html|htm|eml)$/i, '');
export const dirname = (p) => { const s = String(p).split('\\\\').join('/'); const parts = s.split('/'); parts.pop(); return parts.join('/'); };
export const join = (...parts) => norm(parts.join('/'));
export function norm(p) {
  const out = [];
  for (const part of String(p).split('\\\\').join('/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return out.join('/');
}

export const ensureSlash = (p) => /\/$/.test(p) ? p : p + '/';

export function decodeHtmlEntities(s) {
  const a = document.createElement('textarea'); a.innerHTML = s; return a.value;
}
export const stripTags = (s) => s.replace(/<[^>]+>/g, '');

// Heuristic: detect predominant direction of text
// Returns 'rtl' if strong RTL chars outnumber basic Latin letters; else 'ltr'
export function detectDirection(s) {
  if (!s) return 'ltr';
  try {
    const text = String(s);
    const rtlMatches = text.match(/[\u0591-\u07FF\uFB1D-\uFDFD\uFE70-\uFEFC]/g) || [];
    const ltrMatches = text.match(/[A-Za-z]/g) || [];
    return (rtlMatches.length > ltrMatches.length) ? 'rtl' : 'ltr';
  } catch { return 'ltr'; }
}

// --- Charset sniffing for HTML bytes (browser) ---
function _cleanLabel(label) {
  if (!label) return '';
  let l = String(label).trim().replace(/["']/g, '').toLowerCase();
  if (l === 'utf8' || l === 'utf-8' || l === 'utf_8') return 'utf-8';
  if (l === 'iso-8859-1' || l === 'latin1' || l === 'latin-1') return 'windows-1252'; // Web default
  if (l === 'iso-8859-8-i') return 'iso-8859-8';
  return l;
}

export function sniffHtmlCharsetFromBytes(buf) {
  try {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    if (u8.length >= 3 && u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) return 'utf-8';
    if (u8.length >= 2 && u8[0] === 0xFF && u8[1] === 0xFE) return 'utf-16le';
    if (u8.length >= 2 && u8[0] === 0xFE && u8[1] === 0xFF) return 'utf-16be';
    const headLen = Math.min(16384, u8.length);
    // Decode head bytes with a single-byte decoder to preserve ASCII
    let head;
    try { head = new TextDecoder('windows-1252').decode(u8.subarray(0, headLen)); }
    catch { head = String.fromCharCode.apply(null, Array.from(u8.subarray(0, headLen))); }
    let m = head.match(/<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9_\-]+)/i);
    if (m && m[1]) return _cleanLabel(m[1]);
    let m2 = head.match(/<meta[^>]+http-equiv\s*=\s*["']?content-type["']?[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([A-Za-z0-9_\-]+)/i);
    if (m2 && m2[1]) return _cleanLabel(m2[1]);
    // Default to utf-8 if no signal
    return 'utf-8';
  } catch { return 'utf-8'; }
}

export function decodeHtmlWithSniff(buf) {
  const enc = sniffHtmlCharsetFromBytes(buf) || 'utf-8';
  try {
    const td = new TextDecoder(enc, { fatal: false });
    return { text: td.decode(buf instanceof Uint8Array ? buf : new Uint8Array(buf)), encoding: enc };
  } catch {
    try { return { text: new TextDecoder('utf-8').decode(buf instanceof Uint8Array ? buf : new Uint8Array(buf)), encoding: 'utf-8' }; }
    catch { return { text: '', encoding: enc } }
  }
}
