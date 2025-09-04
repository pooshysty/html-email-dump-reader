#!/usr/bin/env python3
import http.server
import socketserver
import urllib.parse
import json
import os
import shutil
import sys
import subprocess
import hashlib
import html as html_lib
from pathlib import Path
from datetime import datetime, timezone
import re
from email.parser import BytesParser
from email.policy import default as email_default_policy

from . import index
from .paths import ROOT, INDEX_ROOT, DUMPS_ROOT
from .index import (
    INDEX_CACHE,
    ensure_index,
    load_index_cache,
    read_meta_json,
    parse_fields_from_html,
    _normalize_subject,
    _extract_email,
    _dedupe_thread_items,
    _extract_body_texts,
)
from .search import run_search


# Dynamic dumps discovery under repo-root/dumps (imported from paths)


def discover_accounts():
    accounts = []
    try:
        if DUMPS_ROOT.exists():
            for entry in sorted(DUMPS_ROOT.iterdir()):
                if entry.is_dir() and not entry.name.startswith('.'):
                    accounts.append(f'dumps/{entry.name}')
    except Exception:
        pass
    return accounts


def index_exists_for(account: str) -> bool:
    try:
        return (INDEX_ROOT / account / 'folders.json').exists()
    except Exception:
        return False


def allowed_account(account: str) -> bool:
    return account in set(discover_accounts())


class ReusableTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    # Enable per-request threads so static file fetches and JSON endpoints don't block each other.
    # Allow immediate rebinding to the same port after a recent shutdown (TIME_WAIT)
    allow_reuse_address = True
    # Ensure worker threads don't block process exit
    daemon_threads = True


def _ts(ts: int) -> str:
    """Format an epoch seconds int for debug logs."""
    try:
        if not ts:
            return '0'
        return datetime.fromtimestamp(int(ts)).strftime('%Y-%m-%d %H:%M:%S')
    except Exception:
        return str(ts)


def build_metadata(rel_html: str):
    p = ROOT / rel_html
    d = {
        'htmlPath': rel_html,
        'id': p.stem,
        'subject': None,
        'from': '',
        'to': '',
        'date': 0,
        'size': p.stat().st_size if p.exists() else 0,
        'threadId': None,
        'unread': 0,
        'hasAttachment': 0,
        'attachmentRoot': None,
        'attachmentPaths': [],
    }
    # rel_html is account/.../file.html (e.g., dumps/<acct>/Inbox/xxx.html)
    parts = rel_html.split('/', 2)
    if len(parts) >= 2:
        account = '/'.join(parts[:2])
        cache = INDEX_CACHE.get(account, {}).get('map')
        if cache and rel_html in cache:
            meta = cache[rel_html]
            d.update({
                'subject': meta.get('subject') or d['subject'],
                'from': meta.get('from') or d['from'],
                'to': meta.get('to') or d['to'],
                'date': meta.get('date') or d['date'],
                'size': meta.get('size') or d['size'],
                'threadId': meta.get('threadId') or d['threadId'],
                'unread': meta.get('unread') or d['unread'],
                'hasAttachment': meta.get('hasAttachment') or 0,
                'attachmentRoot': meta.get('attachmentRoot') or None,
                'attachmentPaths': meta.get('attachmentPaths') or [],
            })
            if index.DEBUG and d.get('threadId') is None:
                try:
                    base = p.with_suffix('')
                    meta_p = Path(str(base) + '.eml.meta')
                    print(f"[debug][meta] cache: missing threadId for {rel_html}; subjKey={_normalize_subject(d.get('subject') or '')!r} emlMetaExists={meta_p.exists()}")
                except Exception:
                    pass
            return d
    # fallback to .eml.meta
    base = p.with_suffix('')
    meta_p = Path(str(base) + '.eml.meta')
    meta = read_meta_json(meta_p) if meta_p.exists() else None
    if meta:
        d['subject'] = meta.get('subject') or d['subject']
        d['from'] = str(meta.get('sender') or '')
        d['to'] = str(meta.get('to') or '')
        d['date'] = int(meta.get('date') or meta.get('change_date') or 0)
        d['threadId'] = meta.get('parent_id') or d['threadId']
        try:
            d['unread'] = int(meta.get('unread') or 0)
        except Exception:
            d['unread'] = d['unread']
    elif index.DEBUG:
        try:
            print(f"[debug][meta] no per-file .eml.meta for {rel_html}; looked for {meta_p.name}")
        except Exception:
            pass
    # Also try parsing from HTML header
    parsed = parse_fields_from_html(p)
    if parsed.get('subject'):
        d['subject'] = parsed['subject']
    if parsed.get('sender'):
        d['from'] = parsed['sender']
    if parsed.get('to'):
        d['to'] = parsed['to']
    if parsed.get('date_ts'):
        d['date'] = parsed['date_ts']
    if not d['subject']:
        name = p.stem
        dash = name.find('-')
        if dash > 0:
            d['subject'] = name[dash+1:]
        else:
            try:
                # Avoid using generic numeric stems like "1 (494)" as a subject placeholder
                d['subject'] = '' if re.match(r'^\d+\s*\(\d+\)$', name) else name
            except Exception:
                d['subject'] = name
    return d


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        """Add no-store to all responses to avoid stale JS/CSS in the browser cache."""
        try:
            hb = getattr(self, '_headers_buffer', None)
            if not hb or not any(b'Cache-Control' in x for x in hb):
                self.send_header('Cache-Control', 'no-store')
            # Basic safety headers for all responses
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'no-referrer')
            # For raw dumps and indexed dump files, apply a very restrictive CSP
            try:
                path_only = urllib.parse.urlparse(getattr(self, 'path', '') or '').path or ''
                if path_only.startswith('/dumps/') or path_only.startswith('/index/dumps/'):
                    # Block all network egress and script execution; allow local assets and inline styles for readability
                    csp = (
                        "default-src 'none'; "
                        "base-uri 'none'; form-action 'none'; frame-ancestors 'self'; connect-src 'none'; "
                        "img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; "
                        "style-src 'self' 'unsafe-inline' data:; script-src 'none'; object-src 'none'; worker-src 'none'"
                    )
                    self.send_header('Content-Security-Policy', csp)
            except Exception:
                pass
        except Exception:
            pass
        return super().end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == '/accounts':
            # Return discovered dumps and index status
            items = []
            for acc in discover_accounts():
                label = acc.split('/', 1)[1] if '/' in acc else acc
                items.append({'id': acc, 'label': label, 'indexReady': index_exists_for(acc)})
            payload = json.dumps({'accounts': items}, ensure_ascii=False)
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(payload.encode('utf-8'))
            return
        if parsed.path == '/search':
            qs = urllib.parse.parse_qs(parsed.query)
            query = (qs.get('q') or [''])[0]
            # Optional: case sensitivity toggle (default off)
            cs_raw = (qs.get('caseSensitive') or [''])[0]
            case_sensitive = str(cs_raw).strip().lower() in ('1', 'true', 'yes', 'on')
            account = (qs.get('account') or [''])[0]
            limit = int((qs.get('limit') or ['500'])[0])
            try:
                offset = int((qs.get('offset') or ['0'])[0])
            except Exception:
                offset = 0
            # Optional override: include Sent duplicates that also appear in Inbox
            show_sent_dups = (qs.get('showSentDups') or [''])[0]
            show_sent_dups = str(show_sent_dups).strip().lower() in ('1', 'true', 'yes', 'on')
            debug_flag = index.DEBUG
            if not allowed_account(account):
                self.send_response(400)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'error': 'unknown account'}).encode('utf-8'))
                return
            base = ROOT / account
            if not query or not base.exists():
                self.send_response(400)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'error': 'bad request'}).encode('utf-8'))
                return
            # Require index to be available
            if account not in INDEX_CACHE:
                self.send_response(503)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'error': 'index not loaded'}).encode('utf-8'))
                return
            if debug_flag:
                print(f"[debug][search] account={account} q={query!r} caseSensitive={case_sensitive} limit={limit}")
            # Compute full ordered matches; pagination applied after metadata
            matches = run_search(base, query, 0, case_sensitive=case_sensitive)
            if debug_flag:
                print(f"[debug][search] matched files={len(matches)}")
                for i, rel in enumerate(matches[:10]):
                    print(f"[debug][search]   match[{i}]: {rel}")
            # Hide Sent duplicates whose blob_digest appears in Inbox digests (unless explicitly overridden)
            filtered = []
            try:
                inbox_digests = INDEX_CACHE.get(account, {}).get('inboxDigests') or set()
                for rel in matches:
                    # rel format: account/folder/file.html
                    parts = rel.split('/', 2)
                    folder = parts[1] if len(parts) >= 2 else ''
                    is_sent = 'sent' in folder.lower()
                    if is_sent and not show_sent_dups and inbox_digests:
                        try:
                            p_html = ROOT / rel
                            base_p = p_html.with_suffix('')
                            meta_p = Path(str(base_p) + '.eml.meta')
                            meta = read_meta_json(meta_p)
                            dig = meta.get('blob_digest') if meta else None
                            if dig and dig in inbox_digests:
                                # Skip this Sent duplicate
                                continue
                        except Exception:
                            # On errors, fall through and include conservatively
                            pass
                    filtered.append(rel)
            except Exception:
                filtered = matches
            # Build metadata and sort by date desc, then by path for stability
            all_items = [build_metadata(rel) for rel in filtered]
            try:
                all_items.sort(key=lambda x: ((int(x.get('date') or 0)) * -1, str(x.get('htmlPath') or '')))
            except Exception:
                pass
            total = len(all_items)
            if offset < 0:
                offset = 0
            page = all_items[offset: offset + limit] if limit > 0 else all_items
            items = page
            if debug_flag:
                # Aggregate quick stats to understand why chaining may fail.
                with_tid = sum(1 for it in items if it.get('threadId') is not None)
                empty_skey = sum(1 for it in items if not _normalize_subject(it.get('subject') or ''))
                print(f"[debug][search] items={len(items)} (showing up to 5)")
                print(f"[debug][search]   stats: withThreadId={with_tid} withoutThreadId={len(items)-with_tid} emptyNormalizedSubject={empty_skey}")
                for i, it in enumerate(items[:5]):
                    subj_norm = _normalize_subject(it.get('subject') or '')
                    print(f"[debug][search]   item[{i}]: date={_ts(it.get('date'))} from={it.get('from')!r} tid={it.get('threadId')} subj={it.get('subject')!r} subjKey={subj_norm!r} path={it.get('htmlPath')}")
                # For a few items missing threadId, also dump normalized top and first-quote
                try:
                    missing = [it for it in items if it.get('threadId') is None][:3]
                    for it in missing:
                        p = ROOT / (it.get('htmlPath') or '')
                        try:
                            s, _enc = index.read_html_text(p)
                            top, quote = _extract_body_texts(s)
                            print(f"[debug][search][body] path={it.get('htmlPath')} top={top[:160]!r} quote={quote[:160]!r}")
                        except Exception:
                            pass
                except Exception:
                    pass
            has_more = (offset + (len(items) if limit > 0 else total)) < total
            payload = json.dumps({'results': items, 'total': total, 'offset': offset, 'limit': limit, 'hasMore': has_more}, ensure_ascii=False)
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(payload.encode('utf-8'))
            return
        if parsed.path == '/thread':
            qs = urllib.parse.parse_qs(parsed.query)
            account = (qs.get('account') or [''])[0]
            if not allowed_account(account):
                self.send_response(400)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'error': 'unknown account'}).encode('utf-8'))
                return
            thread_id_raw = (qs.get('threadId') or [''])[0]
            subj_key = (qs.get('subjectKey') or [''])[0]
            # Allow passing full subject; we'll normalize it server-side
            subj_full = (qs.get('subject') or [''])[0]
            if subj_full and not subj_key:
                try:
                    subj_key = _normalize_subject(subj_full)
                except Exception:
                    subj_key = subj_full.strip().lower()
            # Anchor fields (deterministic): used only to identify the component
            def _split_emails(s: str) -> set:
                out = set()
                for part in re.split(r'[;,]', s or ''):
                    em = _extract_email(part)
                    if em:
                        out.add(em)
                return out
            try:
                seed_date = int((qs.get('seedDate') or [''])[0] or '0')
            except Exception:
                seed_date = 0
            seed_from = _extract_email((qs.get('seedFrom') or [''])[0] or '')
            seed_to = _split_emails((qs.get('seedTo') or [''])[0] or '')
            # STP constants (deterministic)
            window_secs = 45 * 24 * 3600  # W = 45 days
            min_overlap = 1               # K = 1
            debug_flag = index.DEBUG
            # Require account and either a threadId or a subjectKey to proceed
            if not account or (not thread_id_raw and not subj_key):
                if debug_flag:
                    try:
                        seed_date_dbg = int((qs.get('seedDate') or [''])[0] or '0')
                    except Exception:
                        seed_date_dbg = 0
                    seed_from_dbg = (qs.get('seedFrom') or [''])[0] or ''
                    seed_to_dbg = (qs.get('seedTo') or [''])[0] or ''
                    print(f"[debug][thread] bad_request: account={account!r} threadIdRaw={thread_id_raw!r} subjKey={subj_key!r} subjFull={subj_full!r} seedFrom={seed_from_dbg!r} seedTo={seed_to_dbg!r} seedDate={_ts(seed_date_dbg)}")
                self.send_response(400)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'error': 'bad request'}).encode('utf-8'))
                return
            # Load cache
            cache = INDEX_CACHE.get(account)
            if not cache:
                ensure_index(account)
                load_index_cache(account)
                cache = INDEX_CACHE.get(account)
            mapping = cache.get('map') if cache else {}
            # normalize thread id
            try:
                thread_num = int(thread_id_raw)
            except Exception:
                thread_num = None
            if debug_flag:
                print(f"[debug][thread] account={account} threadIdRaw={thread_id_raw!r} parsedNum={thread_num} subjKey={subj_key!r} seedFrom={seed_from!r} seedTo={sorted(list(seed_to))[:3]} seedDate={_ts(seed_date)} mapSize={len(mapping)}")

            # Helper: build payload item from (key, meta)
            def _payload_from(key: str, meta: dict) -> dict:
                rel = meta.get('htmlPath') or key.split('/', 1)[-1]
                return {
                    'htmlPath': f"{account}/{rel}",
                    'id': meta.get('id') or Path(rel).stem,
                    'subject': meta.get('subject'),
                    'from': meta.get('from') or '',
                    'to': meta.get('to') or '',
                    'date': meta.get('date') or 0,
                    'size': meta.get('size') or 0,
                    'threadId': meta.get('threadId'),
                    'unread': meta.get('unread') or 0,
                    'folder': '/' + rel.split('/', 1)[0] if '/' in rel else '/',
                    'hasAttachment': meta.get('hasAttachment') or 0,
                    'attachmentRoot': meta.get('attachmentRoot') or None,
                    'attachmentPaths': meta.get('attachmentPaths') or [],
                }

            # 1) ID-Thread set (if any)
            id_items = []
            if thread_id_raw:
                for key, meta in mapping.items():
                    tid = meta.get('threadId')
                    if tid is not None and ((thread_num is not None and tid == thread_num) or (str(tid) == thread_id_raw)):
                        id_items.append(_payload_from(key, meta))
            if debug_flag:
                print(f"[debug][thread] idSet={len(id_items)}")

            # 2) SubjectKey group (deterministic)
            skey = None
            if subj_key:
                skey = subj_key.strip().lower()
            elif id_items:
                # Derive SubjectKey from any ID item if not provided
                try:
                    skey = _normalize_subject(id_items[0].get('subject') or '')
                except Exception:
                    skey = None

            # Fast-path guard: if there is no usable subject key and we already have
            # some ID-based items, avoid scanning the entire account to build a
            # subject group. This prevents pathological hangs when a message has
            # an empty/missing subject and a (possibly negative) threadId.
            if (not skey) and id_items:
                try:
                    if debug_flag:
                        print(f"[debug][thread] fastPath:noSubjectKey idItems={len(id_items)} -> returning ID set only")
                except Exception:
                    pass
                # Ensure stable ordering (oldest→newest as elsewhere before coalesce)
                id_items.sort(key=lambda x: x.get('date') or 0)
                payload = json.dumps({'items': id_items}, ensure_ascii=False)
                self.send_response(200)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                self.wfile.write(payload.encode('utf-8'))
                return

            # 3) Build candidate set for STP/header/content graph within the subject group
            stp_candidates = []  # (key, meta)
            subj_groups = {}
            for key, meta in mapping.items():
                try:
                    subj = str(meta.get('subject') or '')
                except Exception:
                    subj = ''
                if not subj:
                    continue
                try:
                    norm = _normalize_subject(subj)
                except Exception:
                    norm = subj.strip().lower()
                if skey and norm != skey:
                    continue
                stp_candidates.append((key, meta))
                subj_groups.setdefault(norm, []).append((key, meta))

            # Owner email (account holder) for excluding from participant overlap
            owner_email = ''
            try:
                parts = (account.split('/', 1)[1] if '/' in account else account).split('@', 1)
                if len(parts) == 2:
                    owner_email = parts[0].lower() + '@' + parts[1].lower()
            except Exception:
                owner_email = ''

            # Build graph nodes from stp_candidates
            n = len(stp_candidates)
            tops = [''] * n
            quotes = [''] * n
            dates = [0] * n
            parts_list = [set() for _ in range(n)]
            ids = [''] * n
            folders = [''] * n
            msg_ids = [None] * n
            in_reply_to = [None] * n
            refs = [None] * n
            # Map of Message-Id -> node index
            msgid_to_idx = {}
            idx_to_msgid = {}

            for i, (key, meta) in enumerate(stp_candidates):
                rel = meta.get('htmlPath') or key.split('/', 1)[-1]
                abs_html = ROOT / account / rel
                ids[i] = meta.get('id') or Path(rel).stem
                folders[i] = '/' + rel.split('/', 1)[0] if '/' in rel else '/'
                try:
                    dates[i] = int(meta.get('date') or 0)
                except Exception:
                    dates[i] = 0
                p = parse_fields_from_html(abs_html)
                sender = _extract_email(p.get('sender') or '')
                to_parts = set()
                for part in re.split(r'[;,]', p.get('to') or ''):
                    em = _extract_email(part)
                    if em:
                        to_parts.add(em)
                if owner_email in to_parts:
                    to_parts.discard(owner_email)
                parts_list[i] = set([x for x in [sender] if x]) | to_parts
                # Attempt to extract headers from a sibling .eml when present
                try:
                    base_p = abs_html.with_suffix('')
                    eml_p = Path(str(base_p) + '.eml')
                    if eml_p.exists():
                        data = eml_p.read_bytes()
                        msg = BytesParser(policy=email_default_policy).parsebytes(data)
                        m_id = (msg['Message-Id'] or '').strip() or None
                        irr = (msg['In-Reply-To'] or '').strip() or None
                        rfs = (msg['References'] or '').strip() or None
                        if m_id:
                            msg_ids[i] = m_id
                            msgid_to_idx[m_id] = i
                            idx_to_msgid[i] = m_id
                        if irr:
                            in_reply_to[i] = irr
                        if rfs:
                            refs[i] = rfs
                except Exception:
                    pass
                # Body snippets (top + quote) for content-edge detection
                try:
                    s, _enc = index.read_html_text(abs_html)
                    top, quote = _extract_body_texts(s)
                    tops[i] = top or ''
                    quotes[i] = quote or ''
                except Exception:
                    continue

            # Graph adjacency (undirected for components)
            adj = [set() for _ in range(n)]

            # Header edges (older → newer for references and in-reply-to)
            header_edges = 0
            for i in range(n):
                # In-Reply-To
                irr = in_reply_to[i]
                if irr and irr in msgid_to_idx:
                    j = msgid_to_idx[irr]
                    if j != i:
                        adj[i].add(j)
                        adj[j].add(i)
                        header_edges += 1
                # References (may include multiple IDs)
                rfs = refs[i]
                if rfs:
                    for m in re.findall(r'<[^>]+>', rfs):
                        if m in msgid_to_idx:
                            j = msgid_to_idx[m]
                            if j != i:
                                adj[i].add(j)
                                adj[j].add(i)
                                header_edges += 1

            # Content quote edges (exact substring with uniqueness)
            def _tokens(s: str) -> set:
                return set(re.findall(r'[a-z0-9]{5,}', s or ''))

            token_index = {}
            for j in range(n):
                top = tops[j]
                if not top:
                    continue
                for tok in list(_tokens(top))[:50]:
                    token_index.setdefault(tok, []).append(j)

            quote_edges = 0
            for i in range(n):
                q = quotes[i]
                if not q or len(q) < 15:
                    continue
                toks = _tokens(q)
                if not toks:
                    continue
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
                me_date = int(dates[i] or 0)
                for j in candidates:
                    if j == i:
                        continue
                    top = tops[j]
                    if not top:
                        continue
                    if q in top:
                        his_date = int(dates[j] or 0)
                        if his_date and me_date and his_date > me_date:
                            continue
                        matches.append(j)
                        if len(matches) > 1:
                            break
                if len(matches) == 1:
                    j = matches[0]
                    if j not in adj[i]:
                        adj[i].add(j)
                        adj[j].add(i)
                        quote_edges += 1

            # 4) Anchor neighbors within subject group (virtual anchor node)
            seed_parts = set()
            if seed_from:
                seed_parts.add(seed_from)
            seed_parts.update(seed_to)
            if owner_email in seed_parts:
                seed_parts.discard(owner_email)
            # Option B: if removing owner makes the seed empty, keep seed_from (owner) to allow self-sent anchors
            owner_fallback_anchor = False
            if not seed_parts and seed_from:
                seed_parts.add(seed_from)
                owner_fallback_anchor = True
            if debug_flag:
                try:
                    print(f"[debug][thread] ownerEmail={owner_email} seedFrom={seed_from} seedTo={sorted(list(seed_to))[:3]} seedPartsAfterOwner={sorted(list(seed_parts))[:3]} ownerFallback={1 if owner_fallback_anchor else 0}")
                except Exception:
                    pass

            start_nodes = []
            if seed_date and seed_parts and n > 0:
                for i in range(n):
                    if dates[i] and parts_list[i] and abs(dates[i] - seed_date) <= window_secs and len(parts_list[i].intersection(seed_parts)) >= min_overlap:
                        start_nodes.append(i)

            # 5) Connected component containing the Anchor (via start_nodes)
            stp_indices = set()
            if start_nodes:
                stack = list(start_nodes)
                seen = set(start_nodes)
                while stack:
                    x = stack.pop()
                    stp_indices.add(x)
                    for y in adj[x]:
                        if y not in seen:
                            seen.add(y)
                            stack.append(y)

            # Materialize STP items
            stp_items = []
            for idx in sorted(stp_indices):
                key, meta = stp_candidates[idx]
                stp_items.append(_payload_from(key, meta))

            if debug_flag:
                print(f"[debug][thread] stpSet={len(stp_items)} startNodes={len(start_nodes)} groupSize={n}")
                try:
                    print(f"[debug][thread] headerEdges={header_edges} quoteEdges={quote_edges}")
                except Exception:
                    pass

            # 6) Coalesce(ID, STP): union, sort, dedupe
            combined = []
            seen_keys = set()
            for it in id_items + stp_items:
                # use (htmlPath) as a stable key for union before content dedupe
                k = it.get('htmlPath')
                if k in seen_keys:
                    continue
                seen_keys.add(k)
                combined.append(it)
            combined.sort(key=lambda x: x.get('date') or 0)
            before = len(combined)
            combined = _dedupe_thread_items(combined)
            after = len(combined)

            if debug_flag:
                print(f"[debug][thread] coalesce: id={len(id_items)} stp={len(stp_items)} union={before} afterDedupe={after}")
                for i, it in enumerate(combined[:10]):
                    subj_norm = _normalize_subject(it.get('subject') or '')
                    print(f"[debug][thread]   item[{i}]: date={_ts(it.get('date'))} from={it.get('from')!r} tid={it.get('threadId')} subj={it.get('subject')!r} subjKey={subj_norm!r} folder={it.get('folder')} path={it.get('htmlPath')}")

            # Option C: If still empty, include one best candidate from the subject group near the seedDate
            if not combined and n > 0:
                try:
                    # Prefer exact date match; then nearest by abs distance.
                    # Tie-breaker: prefer Inbox over Sent when both exist.
                    def _folder_bias(i: int) -> int:
                        try:
                            f = (folders[i] or '').lower()
                            if 'inbox' in f:
                                return 0
                            if 'sent' in f:
                                return 2
                            return 1
                        except Exception:
                            return 1

                    if seed_date:
                        exact = [i for i in range(n) if int(dates[i] or 0) == int(seed_date or 0)]
                    else:
                        exact = []
                    if exact:
                        best_idx = sorted(exact, key=lambda i: (_folder_bias(i), i))[0]
                    else:
                        best_idx = min(range(n), key=lambda i: (abs(int(dates[i] or 0) - int(seed_date or 0)) if seed_date else 0, _folder_bias(i), i))
                    key, meta = stp_candidates[best_idx]
                    picked = _payload_from(key, meta)
                    combined = [picked]
                    if debug_flag:
                        try:
                            print(f"[debug][thread] fallback: empty coalesce -> picked one candidate path={picked.get('htmlPath')} date={_ts(picked.get('date'))} folder={picked.get('folder')}")
                        except Exception:
                            pass
                except Exception:
                    pass

            payload = json.dumps({'items': combined}, ensure_ascii=False)
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(payload.encode('utf-8'))
            return
        return super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == '/build-index':
            qs = urllib.parse.parse_qs(parsed.query)
            account = (qs.get('account') or [''])[0]
            if not allowed_account(account):
                self.send_response(400)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'error': 'unknown account'}).encode('utf-8'))
                return
            ok = ensure_index(account)
            if ok:
                load_index_cache(account)
            status = {
                'account': account,
                'ok': bool(ok),
                'indexReady': index_exists_for(account),
                'loaded': account in INDEX_CACHE,
            }
            self.send_response(200 if ok else 500)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(json.dumps(status).encode('utf-8'))
            return
        return super().do_POST()
