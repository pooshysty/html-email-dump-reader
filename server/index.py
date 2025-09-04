#!/usr/bin/env python3
import json
import hashlib
import html as html_lib
import re
from datetime import datetime, timezone
from pathlib import Path
import codecs
from .paths import ROOT, INDEX_ROOT


# Shared in-memory cache
INDEX_CACHE = {}  # account -> { 'map': { htmlPathWithAccount: meta }, 'folders': [names], 'inboxDigests': set }

# Debug flag (set by server on startup)
DEBUG = False


def sanitize_folder_name(name: str) -> str:
    return ''.join(ch if (ch.isalnum() or ch in '_.!-[]@') else '_' for ch in name)


def read_meta_json(p: Path):
    try:
        with p.open('r', encoding='utf-8', errors='ignore') as f:
            return json.load(f)
    except Exception:
        return None


def _clean_charset_label(label: str) -> str:
    if not label:
        return ''
    l = label.strip().strip('"\'').lower()
    # Common normalizations
    if l in ('utf8', 'utf-8', 'utf_8'):
        return 'utf-8'
    if l in ('iso-8859-1', 'latin1', 'latin-1'):
        return 'latin-1'
    if l in ('iso-8859-8-i',):  # Python uses iso-8859-8
        return 'iso-8859-8'
    if l.startswith('windows-'):
        return l
    if l.startswith('cp') and l[2:].isdigit():
        return 'cp' + l[2:]
    if l.startswith('iso8859-'):
        return 'iso-' + l.replace('iso8859-', '8859-')
    return l


def _sniff_html_charset(data: bytes) -> str:
    """Best-effort sniff of HTML charset from bytes.

    Order: BOM -> <meta charset=...> -> <meta http-equiv> -> utf-8 try -> None
    """
    if not data:
        return ''
    # BOMs
    if data.startswith(b"\xEF\xBB\xBF"):
        return 'utf-8'
    if data.startswith(b"\xFF\xFE"):
        return 'utf-16-le'
    if data.startswith(b"\xFE\xFF"):
        return 'utf-16-be'
    # Search first 16KB for meta declarations
    head = data[:16384]
    # <meta charset="...">
    m = re.search(rb'<meta[^>]+charset\s*=\s*["\']?\s*([A-Za-z0-9_\-]+)', head, flags=re.I)
    if m:
        enc = _clean_charset_label(m.group(1).decode('ascii', errors='ignore'))
        try:
            codecs.lookup(enc)
            return enc
        except Exception:
            pass
    # <meta http-equiv="Content-Type" content="text/html; charset=...">
    m2 = re.search(rb'<meta[^>]+http-equiv\s*=\s*["\']?content-type["\']?[^>]+content\s*=\s*["\'][^"\']*charset\s*=\s*([A-Za-z0-9_\-]+)', head, flags=re.I)
    if m2:
        enc = _clean_charset_label(m2.group(1).decode('ascii', errors='ignore'))
        try:
            codecs.lookup(enc)
            return enc
        except Exception:
            pass
    # Try utf-8 strict
    try:
        data.decode('utf-8', errors='strict')
        return 'utf-8'
    except Exception:
        pass
    return ''


def read_html_text(p: Path, max_bytes: int = 300_000) -> tuple[str, str]:
    """Read HTML file as bytes, sniff charset, and return (text, encoding_used).

    Falls back through a set of common encodings when the sniff/decode fails.
    """
    try:
        with p.open('rb') as f:
            data = f.read(max_bytes)
    except Exception:
        return '', ''
    enc = _sniff_html_charset(data) or ''
    tried = set()
    candidates = []
    if enc:
        candidates.append(enc)
    # Reasonable fallbacks for mixed-language dumps
    candidates.extend([
        'utf-8',
        'windows-1255', 'iso-8859-8',
        'windows-1251', 'koi8-r', 'iso-8859-5',
        'cp1252', 'latin-1',
    ])
    text = ''
    used = ''
    for c in candidates:
        c = _clean_charset_label(c)
        if not c or c in tried:
            continue
        tried.add(c)
        try:
            text = data.decode(c, errors='strict')
            used = c
            break
        except Exception:
            continue
    if not text:
        # Last resort with replacement
        try:
            text = data.decode('utf-8', errors='replace')
            used = 'utf-8'
        except Exception:
            text = data.decode('latin-1', errors='replace')
            used = 'latin-1'
    return text, used


def _parse_bencode_preview(meta_str: str) -> str:
    if not meta_str:
        return ''
    try:
        m = re.search(r'1:f(\d+):', meta_str)
        if not m:
            return ''
        n = int(m.group(1))
        start = m.end()
        return meta_str[start:start + n]
    except Exception:
        return ''


def _normalize_text_for_match(s: str) -> str:
    if not s:
        return ''
    try:
        s = html_lib.unescape(s)
    except Exception:
        pass
    s = s.lower()
    s = re.sub(r'\s+', ' ', s).strip()
    return s


def _strip_tags(s: str) -> str:
    return re.sub(r'<[^>]+>', '', s or '')


def _extract_body_texts(html: str) -> tuple:
    def _insert_break_spaces(s: str) -> str:
        s = re.sub(r'<br\s*/?>', ' ', s, flags=re.I)
        s = re.sub(r'</(div|p|li|td|tr|th|h[1-6])\s*>', ' ', s, flags=re.I)
        return s

    def _trim_gmail_on_wrote(s: str) -> str:
        m = re.search(r'\bon\b\s+.{0,200}?\bwrote:\s*', s, flags=re.I)
        return s[:m.start()].strip() if m else s

    try:
        m = re.search(r'<div[^>]*id=["\']?msg_body["\']?[^>]*>([\s\S]*?)$', html, re.I)
        body = m.group(1) if m else html
        body = _insert_break_spaces(body)

        m_q = re.search(r'<blockquote[^>]*>([\s\S]*?)</blockquote>', body, re.I)
        q_inner = _insert_break_spaces(m_q.group(1)) if m_q else ''

        no_quotes = re.sub(r'<blockquote[\s\S]*?</blockquote>', ' ', body, flags=re.I)
        top_raw = _strip_tags(no_quotes)
        top = _normalize_text_for_match(top_raw)

        quote_raw = _strip_tags(q_inner)
        quote_norm = _normalize_text_for_match(quote_raw)
        quote = _trim_gmail_on_wrote(quote_norm)

        return top, quote
    except Exception:
        return '', ''


def _parse_date_string(s: str) -> int:
    if not s:
        return 0
    s = s.strip()
    patterns = [
        '%a, %m/%d/%Y %I:%M:%S %p',
        '%a, %m/%d/%Y %I:%M %p',
        '%m/%d/%Y %I:%M:%S %p',
        '%m/%d/%Y %I:%M %p',
        '%a, %m/%d/%Y %I:%M:%S %p %z',
        '%a, %m/%d/%Y %I:%M %p %z',
        '%m/%d/%Y %I:%M:%S %p %z',
        '%m/%d/%Y %I:%M %p %z',
        '%b %d, %Y %I:%M:%S %p',
        '%B %d, %Y %I:%M:%S %p',
        '%b %d, %Y %I:%M %p',
        '%B %d, %Y %I:%M %p',
        '%b %d, %Y %I:%M:%S %p %z',
        '%B %d, %Y %I:%M:%S %p %z',
        '%b %d, %Y %I:%M %p %z',
        '%B %d, %Y %I:%M %p %z',
        '%a, %d %b %Y %H:%M:%S %z',
        '%a, %d %b %Y %H:%M %z',
        '%d %b %Y %H:%M:%S %z',
        '%d %b %Y %H:%M %z',
        '%b %d, %Y %H:%M:%S %z',
        '%B %d, %Y %H:%M:%S %z',
        '%b %d, %Y %H:%M %z',
        '%B %d, %Y %H:%M %z',
    ]
    s_clean = s
    s_clean = s_clean.replace('\xa0', ' ').strip()
    s_clean = re.sub(r'\s+at\s+', ' ', s_clean, flags=re.I)
    s_clean = re.sub(r'\s*\([^)]*\)\s*$', '', s_clean)
    s_clean = s_clean.replace('GMT+03:00', '+0300').replace('GMT+3', '+0300')
    s_clean = re.sub(r'\s+GMT([+-]\d{1,2})(?::?(\d{2}))?', lambda m: f" {m.group(1).zfill(2)}{(m.group(2) or '00')}", s_clean, flags=re.I)
    s_clean = re.sub(r'\bUTC\b', '+0000', s_clean, flags=re.I)
    for fmt in patterns:
        try:
            dt = datetime.strptime(s_clean, fmt)
            return int(dt.timestamp())
        except Exception:
            continue
    try:
        m = re.match(r'^(\d{1,2})/(\d{1,2})/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*\+?0{4}$', s_clean, flags=re.I)
        if m:
            month, day, year = int(m.group(1)), int(m.group(2)), int(m.group(3))
            hour, minute, second = int(m.group(4)), int(m.group(5)), int(m.group(6) or '0')
            ampm = (m.group(7) or '').upper()
            if ampm == 'PM' and hour < 12:
                hour += 1
            if ampm == 'AM' and hour == 12:
                hour = 0
            dt = datetime(year, month, day, hour, minute, second, tzinfo=timezone.utc)
            return int(dt.timestamp())
    except Exception:
        pass
    try:
        import email.utils as eu
        dtu = eu.parsedate_to_datetime(s_clean)
        if dtu:
            return int(dtu.timestamp())
    except Exception:
        pass
    return 0


def parse_fields_from_html(p: Path):
    out = {'subject': None, 'sender': None, 'to': None, 'date_ts': 0}
    try:
        chunk, _ = read_html_text(p, 300_000)
        header = None
        m_tab = re.search(r'<table[^>]*id=["\']?header_table["\']?[^>]*>([\s\S]*?)</table>', chunk, re.I)
        if m_tab:
            header = m_tab.group(1)
        else:
            header = chunk
        m = re.search(r'id=subject_text[^>]*>\s*([^<]+)', header, re.I) or re.search(r'Subject:\s*</td>\s*<td[^>]*>\s*([\s\S]*?)</td>', header, re.I)
        if m and m.group(1):
            out['subject'] = html_lib.unescape(_strip_tags(m.group(1)).strip())
        fm = re.search(r'id=from_text[^>]*>\s*([\s\S]*?)</td>', header, re.I) or re.search(r'From:\s*</td>\s*<td[^>]*>\s*([\s\S]*?)</td>', header, re.I)
        if fm and fm.group(1):
            out['sender'] = html_lib.unescape(_strip_tags(fm.group(1)).strip())
        tm = re.search(r'id=to_text[^>]*>\s*([\s\S]*?)</td>', header, re.I) or re.search(r'To:\s*</td>\s*<td[^>]*>\s*([\s\S]*?)</td>', header, re.I)
        if tm and tm.group(1):
            out['to'] = html_lib.unescape(_strip_tags(tm.group(1)).strip())
        dm = re.search(r'id=date_text[^>]*>\s*([\s\S]*?)</td>', header, re.I) or re.search(r'Date:\s*</td>\s*<td[^>]*>\s*([\s\S]*?)</td>', header, re.I)
        if dm and dm.group(1):
            ds = html_lib.unescape(_strip_tags(dm.group(1)).strip())
            out['date_ts'] = _parse_date_string(ds) or 0
    except Exception:
        return out
    return out


def _normalize_subject(s: str) -> str:
    if not s:
        return ''
    out = s.strip()
    while True:
        m = re.match(r'^(?:(?i:re|fw|fwd))\s*[:\-]\s*(.*)$', out)
        if not m:
            break
        out = m.group(1).strip()
    return out.lower()


def _extract_email(addr: str) -> str:
    if not addr:
        return ''
    m = re.search(r'<([^>]+)>', str(addr))
    if m:
        return m.group(1).strip().lower()
    return str(addr).strip().lower()


def _dedupe_thread_items(items: list) -> list:
    seen = set()
    out = []
    for it in sorted(items, key=lambda x: x.get('date') or 0):
        digest = None
        try:
            hp = it.get('htmlPath') or ''
            p = ROOT / hp
            base = p.with_suffix('')
            meta_p = Path(str(base) + '.eml.meta')
            meta = read_meta_json(meta_p)
            if meta:
                digest = meta.get('blob_digest') or None
        except Exception:
            digest = None
        if digest:
            key = ('d', digest)
        else:
            key = (
                'h',
                _normalize_subject(it.get('subject') or ''),
                _extract_email(it.get('from') or ''),
                int(it.get('date') or 0),
                int(it.get('size') or 0),
            )
        if key in seen:
            continue
        seen.add(key)
        out.append(it)
    return out


def is_mail_folder(path: Path) -> bool:
    if not path.is_dir():
        return False
    try:
        for entry in path.iterdir():
            if entry.is_file() and entry.suffix.lower() in ('.html', '.htm'):
                return True
    except Exception:
        return False
    return False


def build_account_index(account: str):
    acc_root = ROOT / account
    if not acc_root.exists():
        print(f"[skip] {account} not found")
        return
    out_dir = INDEX_ROOT / account
    folders_out = out_dir / 'folders'
    folders_out.mkdir(parents=True, exist_ok=True)
    folders = []
    try:
        for entry in sorted(acc_root.iterdir()):
            if entry.is_dir() and is_mail_folder(entry) and not entry.name.endswith('_files'):
                folders.append(entry.name)
    except Exception as e:
        print(f"[warn] listing {account}: {e}")
    # Treat account root as a pseudo-folder if it contains HTML/HTM files
    root_has_html = False
    try:
        for entry in acc_root.iterdir():
            if entry.is_file() and entry.suffix.lower() in ('.html', '.htm'):
                root_has_html = True
                break
    except Exception:
        pass
    folder_summaries = []
    # Special token for root processing
    ROOT_TOKEN = '__ROOT__'
    tokens = ([ROOT_TOKEN] if root_has_html else []) + folders
    for folder in tokens:
        is_root = (folder == ROOT_TOKEN)
        label = 'Root' if is_root else folder
        fpath = acc_root if is_root else (acc_root / folder)
        print(f"[index] {account}/{label}")
        items = []
        count = 0
        with_tid = 0
        without_tid = 0
        tids = set()
        metas_by_sender = {}
        meta_total = 0
        try:
            for entry in sorted(fpath.iterdir()):
                if entry.is_file() and entry.suffix.lower() == '.meta' and entry.name.endswith('.eml.meta'):
                    meta = read_meta_json(entry)
                    if not meta:
                        continue
                    sender_em = _extract_email(str(meta.get('sender') or ''))
                    pv = _parse_bencode_preview(str(meta.get('metadata') or ''))
                    pv_n = _normalize_text_for_match(_strip_tags(pv))
                    if not sender_em or not pv_n or len(pv_n) < 15:
                        continue
                    metas_by_sender.setdefault(sender_em, []).append({
                        'preview': pv_n,
                        'parent_id': meta.get('parent_id'),
                        'id': meta.get('id'),
                        'path': entry.name,
                    })
                    meta_total += 1
        except Exception:
            pass
        html_ext = []
        try:
            for entry in sorted(fpath.iterdir()):
                if entry.is_dir():
                    continue
                if entry.suffix.lower() not in ('.html', '.htm'):
                    continue
                base = entry.with_suffix('')
                # NOTE(meta-linking): In some datasets, .eml files are absent but
                # a companion .eml.meta exists. However, the meta filenames may not always
                # share the same stem as the HTML, so this simple lookup will miss many metas.
                # We still keep fast-path for exact matches, and separately scan all metas for
                # preview-based and other heuristics. TODO(later): implement a robust
                # HTML→META linker (subject/sender/close-date/preview digest) and use that
                # mapping to enrich records even when stems diverge.
                meta = read_meta_json(Path(str(base) + '.eml.meta'))
                subject = None
                sender = None
                to = None
                ts = None
                thread_id = None
                unread = 0
                if meta:
                    subject = meta.get('subject') or None
                    sender = str(meta.get('sender') or '') or None
                    to = str(meta.get('to') or '') or None
                    ts = meta.get('date') or meta.get('change_date') or None
                    thread_id = meta.get('parent_id') or None
                    try:
                        unread = int(meta.get('unread') or 0)
                    except Exception:
                        unread = 0
                parsed = parse_fields_from_html(entry)
                if parsed.get('subject'): subject = parsed['subject']
                if parsed.get('sender'): sender = parsed['sender']
                if parsed.get('to'): to = parsed['to']
                if parsed.get('date_ts'): ts = parsed['date_ts']
                if not subject:
                    name = entry.stem
                    dash = name.find('-')
                    if dash > 0:
                        subject = name[dash + 1:]
                    else:
                        try:
                            if re.match(r'^\d+\s*\(\d+\)$', name):
                                subject = ''
                            else:
                                subject = name
                        except Exception:
                            subject = name
                if not ts:
                    try:
                        ts = int(entry.stat().st_mtime)
                    except Exception:
                        ts = 0
                top_txt = ''
                quote_txt = ''
                has_attach = 0
                attachment_names = set()
                attachment_paths = []
                attachment_root = None
                _enc = ''
                try:
                    chunk, _enc = read_html_text(entry, 300_000)
                    lc = chunk.lower()
                    if ('id=attach_table' in lc) or ('id=attach_row' in lc) or ('_files/' in lc):
                        has_attach = 1
                    top_txt, quote_txt = _extract_body_texts(chunk)
                except Exception:
                    top_txt, quote_txt = '', ''
                # Detect and collect attachments from sibling directories (both *_files and same-named)
                try:
                    stem = entry.stem
                    for dname in (stem + '_files', stem):
                        att_dir = entry.parent / dname
                        if not att_dir.exists() or not att_dir.is_dir():
                            continue
                        # Record the first discovered attachment root relative to account
                        if attachment_root is None:
                            attachment_root = (dname if is_root else f"{label}/{dname}")
                        for f in att_dir.rglob('*'):
                            if not f.is_file():
                                continue
                            bn = f.name
                            ext = f.suffix.lower()
                            # Skip HTML/CSS helpers and generic embedded images used by some exports
                            if ext in ('.htm', '.html', '.css'):
                                continue
                            if re.match(r'^img_.*\.(png|gif|jpg)$', bn, re.I):
                                continue
                            attachment_names.add(bn.lower())
                            # Paths relative to account root to keep HTTP/FS addressing simple
                            rel_dir = (dname if is_root else f"{label}/{dname}")
                            rel_path = f"{rel_dir}/{f.relative_to(att_dir).as_posix()}"
                            attachment_paths.append(rel_path)
                    if attachment_names:
                        has_attach = 1
                except Exception:
                    pass
                # For root-level files, html path is just the filename relative to account root
                rel_html = entry.name if is_root else f"{label}/{entry.name}"
                rec = {
                    'htmlPath': rel_html,
                    'id': entry.stem,
                    'subject': subject,
                    'from': sender or '',
                    'to': to or '',
                    'date': ts,
                    'size': int(entry.stat().st_size) if entry.exists() else 0,
                    'threadId': thread_id,
                    'unread': unread,
                    'hasAttachment': has_attach,
                    'attachmentNames': sorted(list(attachment_names)) if attachment_names else [],
                    'attachmentRoot': attachment_root or None,
                    'attachmentPaths': sorted(attachment_paths) if attachment_paths else [],
                    'encoding': _enc or None,
                }
                items.append(rec)
                html_ext.append({
                    'rec': rec,
                    'from_email': _extract_email(sender or ''),
                    'top': top_txt,
                    'quote': quote_txt,
                })
                if thread_id is None:
                    without_tid += 1
                else:
                    with_tid += 1
                    tids.add(thread_id)
                count += 1
        except Exception as e:
            print(f"[warn] folder {fpath}: {e}")
        matched_by_preview = 0
        ambiguous_preview = 0
        for ext in html_ext:
            rec = ext['rec']
            if rec.get('threadId') is not None:
                continue
            sender = ext.get('from_email') or ''
            if not sender:
                continue
            top = ext.get('top') or ''
            cands = metas_by_sender.get(sender) or []
            hits = []
            picked = None
            for m in cands:
                pv = m.get('preview') or ''
                if pv and pv in top:
                    hits.append(m)
                    if len(hits) > 1:
                        break
            if len(hits) == 1:
                picked = hits[0]
                rec['threadId'] = picked.get('parent_id')
                matched_by_preview += 1
                if DEBUG:
                    try:
                        pv_show = (picked.get('preview') or '')[:100]
                        top_show = (top or '')[:120]
                        print(f"[debug][index][preview] {folder}/{rec.get('id')} -> parent_id={picked.get('parent_id')} metaId={picked.get('id')} sender={sender} pv={pv_show!r} top={top_show!r}")
                    except Exception:
                        pass
            elif len(hits) > 1:
                ambiguous_preview += 1
                if DEBUG:
                    try:
                        ids = [h.get('id') for h in hits][:3]
                        print(f"[debug][index][preview-ambiguous] {folder}/{rec.get('id')} sender={sender} metaIds={ids}")
                    except Exception:
                        pass
        def _tokens(s: str) -> set:
            return set(re.findall(r'[a-z0-9]{5,}', s or ''))
        token_index = {}
        for idx, ext in enumerate(html_ext):
            top = ext.get('top') or ''
            for tok in list(_tokens(top))[:50]:
                token_index.setdefault(tok, []).append(idx)
        edges = []
        for i, ext in enumerate(html_ext):
            q = ext.get('quote') or ''
            if len(q) < 15:
                continue
            toks = _tokens(q)
            if not toks:
                continue
            # Use the rarest token as candidate list
            cand_lists = [(len(token_index.get(t, [])), t) for t in toks]
            cand_lists.sort()
            chosen = None
            for _, t in cand_lists[:5]:
                if token_index.get(t):
                    chosen = t
                    break
            if not chosen:
                continue
            candidates = token_index.get(chosen, [])
            matches = []
            for j in candidates:
                if j == i:
                    continue
                top = html_ext[j].get('top') or ''
                if q in top:
                    # Heuristic: if both items have dates, require older→newer
                    d_i = int((html_ext[i]['rec'].get('date') or 0))
                    d_j = int((html_ext[j]['rec'].get('date') or 0))
                    if d_j and d_i and d_j > d_i:
                        continue
                    matches.append(j)
                    if len(matches) > 1:
                        break
            # Unambiguous content edge
            if len(matches) == 1:
                edges.append((i, matches[0]))
        # Debug summary for folder
        if DEBUG:
            try:
                print(f"[index] {account}/{label}: items={count} withTid={with_tid} withoutTid={without_tid} uniqueTids={len(tids)} previewMatches={matched_by_preview} previewAmbiguous={ambiguous_preview} quoteEdges={len(edges)} metasBySender={meta_total}")
            except Exception:
                pass
        # Write per-folder JSON
        safe = sanitize_folder_name(label)
        (folders_out / f"{safe}.json").write_text(json.dumps([it['rec'] for it in html_ext], ensure_ascii=False), encoding='utf-8')
        folder_summaries.append({'name': label, 'count': len(html_ext)})
    # Write summary file
    (out_dir / 'folders.json').write_text(json.dumps({'folders': folder_summaries}, ensure_ascii=False), encoding='utf-8')


def compute_account_checksum(account_dir: Path) -> dict:
    h = hashlib.sha256()
    count = 0
    try:
        for entry in sorted(account_dir.iterdir()):
            if not entry.is_dir():
                # Include top-level HTML files if any
                if entry.is_file() and entry.suffix.lower() in ('.html', '.htm'):
                    st = entry.stat()
                    h.update(entry.name.encode('utf-8'))
                    h.update(str(st.st_size).encode('ascii'))
                    h.update(str(int(st.st_mtime)).encode('ascii'))
                    count += 1
                continue
            name_l = entry.name.lower()
            if name_l.endswith('_files'):
                continue
            # Folder-level HTML files and attachments
            for f in sorted(entry.iterdir()):
                if f.is_file() and f.suffix.lower() in ('.html', '.htm', '.meta'):
                    st = f.stat()
                    h.update((entry.name + '/' + f.name).encode('utf-8'))
                    h.update(str(st.st_size).encode('ascii'))
                    h.update(str(int(st.st_mtime)).encode('ascii'))
                    count += 1
            # Attachment subdirs: both *_files and same-named dir pattern
            for dname in (entry.name + '_files', entry.name):
                att_dir = account_dir / dname
                if not att_dir.exists() or not att_dir.is_dir():
                    continue
                try:
                    for f in sorted(att_dir.rglob('*')):
                        if not f.is_file():
                            continue
                        bn = f.name
                        ext = f.suffix.lower()
                        if ext in ('.htm', '.html', '.css'):
                            continue
                        if re.match(r'^img_.*\.(png|gif|jpg)$', bn, re.I):
                            continue
                        st = f.stat()
                        rel = f"{dname}/{f.relative_to(att_dir).as_posix()}"
                        h.update(rel.encode('utf-8'))
                        h.update(str(st.st_size).encode('ascii'))
                        h.update(str(int(st.st_mtime)).encode('ascii'))
                        count += 1
                except Exception:
                    continue
    except Exception:
        pass
    return {'hash': h.hexdigest(), 'count': count}


def read_saved_checksum(account: str):
    p = INDEX_ROOT / account / 'checksum.json'
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text('utf-8', errors='ignore'))
    except Exception:
        return None


def write_checksum(account: str, data: dict):
    out = INDEX_ROOT / account
    out.mkdir(parents=True, exist_ok=True)
    (out / 'checksum.json').write_text(json.dumps(dict(data)), encoding='utf-8')


def ensure_index(account: str) -> bool:
    acc_dir = ROOT / account
    if not acc_dir.exists():
        print(f"[index][error] account directory missing: {account}")
        return False
    current = compute_account_checksum(acc_dir)
    saved = read_saved_checksum(account)
    # Rebuild only when the underlying data changes or index files are missing
    need_build = saved is None or saved.get('hash') != current.get('hash')
    if not (INDEX_ROOT / account / 'folders.json').exists():
        need_build = True
    if need_build:
        print(f"[index] building index for {account}...")
        build_account_index(account)
        write_checksum(account, current)
    else:
        print(f"[index] up-to-date for {account}")
    ok = (INDEX_ROOT / account / 'folders.json').exists()
    if not ok:
        print(f"[index][error] missing folders.json for {account}")
    return ok


def load_index_cache(account: str):
    base = INDEX_ROOT / account
    folders_file = base / 'folders.json'
    if not folders_file.exists():
        return None
    try:
        folders_data = json.loads(folders_file.read_text('utf-8', errors='ignore'))
    except Exception:
        return None
    mapping = {}
    folders_names = []
    inbox_digests = set()
    for f in folders_data.get('folders', []):
        name = f.get('name')
        if not name:
            continue
        folders_names.append(name)
        safe = sanitize_folder_name(name)
        per_folder = base / 'folders' / f"{safe}.json"
        if not per_folder.exists():
            continue
        try:
            arr = json.loads(per_folder.read_text('utf-8', errors='ignore'))
            for it in arr:
                html_path = it.get('htmlPath') or f"{name}/{it.get('id','')}.html"
                key = f"{account}/{html_path}"
                mapping[key] = it
                try:
                    folder = name or ''
                    if folder.lower().startswith('inbox'):
                        p_html = ROOT / key
                        base_p = p_html.with_suffix('')
                        meta_p = Path(str(base_p) + '.eml.meta')
                        meta = read_meta_json(meta_p)
                        dig = meta.get('blob_digest') if meta else None
                        if dig:
                            inbox_digests.add(dig)
                except Exception:
                    pass
        except Exception:
            continue
    try:
        if len(inbox_digests) < 100:
            acc_dir = ROOT / account
            for entry in sorted(acc_dir.iterdir()):
                if not entry.is_dir():
                    continue
                name_l = entry.name.lower()
                if name_l.startswith('inbox'):
                    for meta_p in entry.rglob('*.eml.meta'):
                        meta = read_meta_json(meta_p)
                        dig = meta.get('blob_digest') if meta else None
                        if dig:
                            inbox_digests.add(dig)
    except Exception:
        pass

    INDEX_CACHE[account] = {'map': mapping, 'folders': folders_names, 'inboxDigests': inbox_digests}
    try:
        print(f"[index] loaded cache for {account}: {len(mapping)} items across {len(folders_names)} folders; inboxDigests={len(inbox_digests)}")
    except Exception:
        print(f"[index] loaded cache for {account}: {len(mapping)} items across {len(folders_names)} folders")
