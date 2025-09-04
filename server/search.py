#!/usr/bin/env python3
from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Iterable
from datetime import datetime, timezone

from .paths import ROOT
from .index import INDEX_CACHE
from . import index


def run_search(base_dir: Path, query: str, limit: int = 500, case_sensitive: bool = False):
    """Search emails under base_dir.

    Supports field filters using the prebuilt index when present:
      - from:<text>    substring match on sender (name or email)
      - to:<text>      substring match on recipients
      - before:YYYY-MM-DD  date strictly earlier than the day (UTC)
      - after:YYYY-MM-DD   date on/after the day (UTC)
      - has:attachment    require messages to have attachments

    Remaining text (if any) is matched with grep as before.
    Returns a list of relative html paths (account/.../file.html).
    """
    base_dir = base_dir.resolve()
    if not base_dir.exists():
        return []

    # Derive account from base_dir -> ROOT/account
    try:
        account = base_dir.relative_to(ROOT).as_posix()
    except Exception:
        account = ''

    # Helper: parse field filters and return (filters, free_text)
    def _parse_query(q: str):
        # Normalize curly quotes to straight quotes for robustness
        q = (q or '').replace('“', '"').replace('”', '"').replace('’', "'")
        # Extract tokens like key:value or key:"value with spaces"
        pat = re.compile(r"\b(?P<key>from|to|before|after|has|subject|filename):(?P<val>\"[^\"]+\"|\S+)", re.I)
        filters = {
            'from': [], 'to': [], 'before': None, 'after': None, 'hasAttachment': None,
            'subject': [], 'filename': []
        }
        used_spans = []
        for m in pat.finditer(q or ''):
            k = (m.group('key') or '').lower()
            v = m.group('val') or ''
            if v.startswith('"') and v.endswith('"') and len(v) >= 2:
                v = v[1:-1]
            v = v.strip()
            if not v:
                continue
            if k in ('from', 'to'):
                filters[k].append(v.lower())
            elif k in ('subject', 'filename'):
                filters[k].append(v.lower())
            elif k == 'before':
                try:
                    dt = datetime.strptime(v, '%Y-%m-%d').replace(tzinfo=timezone.utc)
                    filters['before'] = int(dt.timestamp())
                except Exception:
                    pass
            elif k == 'after':
                try:
                    dt = datetime.strptime(v, '%Y-%m-%d').replace(tzinfo=timezone.utc)
                    filters['after'] = int(dt.timestamp())
                except Exception:
                    pass
            elif k == 'has':
                if v.lower() in ('attachment', 'attachments'):
                    filters['hasAttachment'] = True
                else:
                    # ignore unsupported has: values
                    pass
            used_spans.append(m.span())
        # Remove all matched spans from q to yield free text
        if used_spans:
            # Merge overlapping spans and blank them out
            parts = []
            last = 0
            for a, b in sorted(used_spans):
                if a > last:
                    parts.append(q[last:a])
                parts.append(' ')
                last = b
            if last < len(q):
                parts.append(q[last:])
            free = re.sub(r'\s+', ' ', ''.join(parts)).strip()
        else:
            free = (q or '').strip()
        return filters, free

    # Extract phrase tokens per spec:
    # - If two or more quoted phrases exist in free text, search for each phrase (AND semantics across phrases)
    # - Else, treat the entire free text as a single chunk (don't split on whitespace)
    # - If exactly one quoted phrase and free text is exactly that phrase (ignoring leading/trailing spaces), use the inner phrase
    def _extract_tokens(free: str) -> list[str]:
        s = (free or '').strip()
        if not s:
            return []
        # Already normalized to straight quotes in _parse_query
        matches = list(re.finditer(r'"([^\"]+)"', s))
        if len(matches) >= 2:
            toks = [m.group(1).strip() for m in matches]
            return [t for t in toks if t]
        if len(matches) == 1 and s == matches[0].group(0):
            inner = matches[0].group(1).strip()
            return [inner] if inner else []
        return [s]

    filters, free_text = _parse_query(query or '')
    tokens = _extract_tokens(free_text)
    # Treat limit<=0 as unlimited; caller may paginate later
    cap = int(limit) if (isinstance(limit, int) and limit > 0) else None

    # Helper: run grep for free-text matches, returning set of rel paths
    def _grep_hits(text: str, case_sensitive: bool) -> (list, set):
        if not text:
            return [], set()
        try:
            # Prefer ripgrep for speed when available; otherwise use grep.
            tool = shutil.which('rg') and 'rg' or (shutil.which('grep') and 'grep' or None)
            if not tool:
                return [], set()
            if tool == 'rg':
                cmd = [
                    'rg', '-l', '-F', '--no-messages',
                    '-g', '*.html', '-g', '*.htm', '-g', '!*_files/**',
                    text, str(base_dir)
                ]
                if not case_sensitive:
                    cmd.insert(2, '-i')
            else:
                cmd = ['grep', '-RIl', '-F', '-I', text, str(base_dir)]
                if not case_sensitive:
                    cmd.insert(3, '-i')
            out = subprocess.run(cmd, capture_output=True, text=True, cwd=None, check=False)
            lines = out.stdout.splitlines()
            seen = set()
            ordered = []
            for line in lines:
                p = line.strip()
                if not p:
                    continue
                abs_p = Path(p)
                if not abs_p.is_absolute():
                    abs_p = (base_dir / p).resolve()
                try:
                    rel = abs_p.relative_to(ROOT).as_posix()
                except Exception:
                    continue
                if not (rel.endswith('.html') or rel.endswith('.htm')):
                    continue
                if rel in seen:
                    continue
                seen.add(rel)
                ordered.append(rel)
                if cap is not None and len(ordered) >= cap:
                    break
            return ordered, seen
        except Exception as e:
            print('[search] grep/rg error:', e)
            return [], set()

    # Helper: slow path for non-ASCII queries — decode HTML with charset sniff and search text
    def _scan_hits(text: str, case_sensitive: bool) -> (list, set):
        if not text:
            return [], set()
        needle = text
        needle_ci = text.casefold() if text else ''
        out = []
        seen = set()
        try:
            for root, dirs, files in os.walk(base_dir):
                # Prune attachment directories
                dirs[:] = [d for d in dirs if not d.endswith('_files')]
                for name in files:
                    try:
                        if not (name.lower().endswith('.html') or name.lower().endswith('.htm')):
                            continue
                        p = Path(root) / name
                        rel = p.resolve().relative_to(ROOT).as_posix()
                        s, _enc = index.read_html_text(p)
                        if not s:
                            continue
                        if case_sensitive:
                            ok = (needle in s)
                        else:
                            ok = (needle_ci in s.casefold())
                        if ok:
                            if rel not in seen:
                                seen.add(rel)
                                out.append(rel)
                                if cap is not None and len(out) >= cap:
                                    return out, seen
                    except Exception:
                        continue
        except Exception:
            return [], set()
        return out, seen

    # Helper: filter using index cache (if available) for field filters
    def _index_hits() -> (list, set):
        cache = INDEX_CACHE.get(account, {}).get('map') if account else None
        if not cache:
            return [], set()
        want_from = [s for s in filters.get('from') or [] if s]
        want_to = [s for s in filters.get('to') or [] if s]
        want_subject = [s for s in filters.get('subject') or [] if s]
        want_filename = [s for s in filters.get('filename') or [] if s]
        before_ts = filters.get('before')
        after_ts = filters.get('after')
        has_att = bool(filters.get('hasAttachment'))
        need_any = bool(want_from or want_to or want_subject or want_filename or before_ts is not None or after_ts is not None or has_att)
        if not need_any:
            return [], set()
        cands = []
        seen = set()
        for key, meta in cache.items():
            # key is account/Folder/file.html
            try:
                d = int(meta.get('date') or 0)
                f = str(meta.get('from') or '').lower()
                t = str(meta.get('to') or '').lower()
                subj = str(meta.get('subject') or '').lower()
                att_names = [str(x).lower() for x in (meta.get('attachmentNames') or [])]
                ha = int(meta.get('hasAttachment') or 0)
            except Exception:
                d, f, t, subj, att_names, ha = 0, '', '', '', [], 0
            ok = True
            if ok and want_from:
                ok = any(s in f for s in want_from)
            if ok and want_to:
                ok = any(s in t for s in want_to)
            if ok and want_subject:
                ok = any(s in subj for s in want_subject)
            if ok and want_filename:
                if att_names:
                    ok = any(any(q in n for n in att_names) for q in want_filename)
                else:
                    ok = False
            if ok and after_ts is not None:
                ok = (d >= after_ts)
            if ok and before_ts is not None:
                ok = (d < before_ts)
            if ok and has_att:
                ok = (ha > 0)
            if not ok:
                continue
            if key in seen:
                continue
            seen.add(key)
            cands.append((d, key))
        # Newest first for deterministic ordering
        cands.sort(key=lambda x: x[0], reverse=True)
        ordered = [k for _, k in (cands if cap is None else cands[:cap])]
        return ordered, set(ordered)

    # Helper: header (subject/from/to) matches using index cache for free-text
    def _index_header_hits(text: str, case_sensitive: bool) -> (list, set):
        cache = INDEX_CACHE.get(account, {}).get('map') if account else None
        if not cache or not text:
            return [], set()
        needle_raw = text.strip()
        if not needle_raw:
            return [], set()
        needle = needle_raw if case_sensitive else needle_raw.lower()
        cands = []
        for key, meta in cache.items():
            try:
                subj_raw = str(meta.get('subject') or '')
                frm_raw = str(meta.get('from') or '')
                to_raw = str(meta.get('to') or '')
                if case_sensitive:
                    subj, frm, to = subj_raw, frm_raw, to_raw
                else:
                    subj, frm, to = subj_raw.lower(), frm_raw.lower(), to_raw.lower()
                d = int(meta.get('date') or 0)
            except Exception:
                subj, frm, to, d = '', '', '', 0
            if (needle in subj) or (needle in frm) or (needle in to):
                cands.append((d, key))
        # Order newest first for header-only hits
        cands.sort(key=lambda x: x[0], reverse=True)
        ordered = [k for _, k in (cands if cap is None else cands[:cap])]
        return ordered, set(ordered)

    # Helper: order a set of keys by date descending using index cache
    def _order_by_date(keys: Iterable[str]) -> list:
        cache = INDEX_CACHE.get(account, {}).get('map') if account else None
        if not cache:
            return list(keys)
        cands = []
        for k in keys:
            try:
                d = int(cache.get(k, {}).get('date') or 0)
            except Exception:
                d = 0
            cands.append((d, k))
        cands.sort(key=lambda x: x[0], reverse=True)
        return [k for _, k in cands]

    # Compute matches
    # If the query contains non-ASCII characters, prefer ripgrep with explicit encodings; fallback to decoded scan
    has_non_ascii = any(ord(ch) > 127 for ch in (' '.join(tokens) if tokens else ''))
    if has_non_ascii:
        enc_hits_list = []
        enc_hits_set = set()
        used_rg = False
        try:
            v = subprocess.run(['rg', '--version'], capture_output=True, text=True)
            has_rg = (v.returncode == 0)
        except Exception:
            has_rg = False
        if has_rg and tokens:
            used_rg = True
            # Determine encodings to try: from index cache (if any), plus common ones
            encs = set()
            try:
                account_map = INDEX_CACHE.get(account, {}).get('map') or {}
                for meta in account_map.values():
                    enc = str(meta.get('encoding') or '').strip().lower()
                    if enc:
                        encs.add(enc)
            except Exception:
                pass
            for x in ('utf-8', 'windows-1255', 'iso-8859-8', 'cp1252', 'latin-1'):
                encs.add(x)
            # For encoding-aware path with multiple tokens: collect per-token sets and intersect
            per_token_sets = []
            for tok in tokens:
                tok_set = set()
                for enc in list(encs)[:6]:
                    try:
                        cmd = [
                            'rg', '-l', '-F', '--no-messages',
                            f'--encoding={enc}',
                            '-g', '*.html', '-g', '*.htm', '-g', '!*_files/**',
                            tok, str(base_dir),
                        ]
                        if not case_sensitive:
                            cmd.insert(2, '-i')
                        out = subprocess.run(cmd, capture_output=True, text=True, cwd=None, check=False)
                        for line in out.stdout.splitlines():
                            p = Path(line.strip())
                            if not p:
                                continue
                            try:
                                rel = p.resolve().relative_to(ROOT).as_posix()
                            except Exception:
                                continue
                            if not (rel.endswith('.html') or rel.endswith('.htm')):
                                continue
                            tok_set.add(rel)
                        if cap is not None and len(tok_set) >= cap:
                            break
                    except Exception:
                        continue
                per_token_sets.append(tok_set)
            if per_token_sets:
                # Intersect all token sets; preserve order by ordering later by date
                enc_hits_set = set.intersection(*per_token_sets) if len(per_token_sets) > 1 else per_token_sets[0]
                enc_hits_list = list(enc_hits_set)
        if not used_rg and tokens:
            # Fallback: explicit decode + scan (per token, intersect)
            per_token_sets = []
            for tok in tokens:
                _, s = _scan_hits(tok, case_sensitive)
                per_token_sets.append(s)
            if per_token_sets:
                enc_hits_set = set.intersection(*per_token_sets) if len(per_token_sets) > 1 else per_token_sets[0]
                enc_hits_list = list(enc_hits_set)
        # Combine with index header matches and filter matches using strict AND semantics
        # For multiple tokens, intersect header hits across tokens
        idx_filter_list, idx_filter_set = _index_hits()
        if tokens:
            per_token_sets = []
            for tok in tokens:
                _, s = _index_header_hits(tok, case_sensitive)
                per_token_sets.append(s)
            idx_header_set = set.intersection(*per_token_sets) if len(per_token_sets) > 1 else (per_token_sets[0] if per_token_sets else set())
            # Union of (header ∪ body) then apply filters/intersection
            fulltext_union_set = (idx_header_set | enc_hits_set)
            if tokens and idx_filter_set:
                allowed = [rel for rel in fulltext_union_set if rel in idx_filter_set]
                results = _order_by_date(allowed)
            elif tokens and not idx_filter_set:
                results = _order_by_date(list(fulltext_union_set))
            elif (not tokens) and idx_filter_list:
                results = idx_filter_list
            else:
                results = []
    else:
        # ASCII-only free text: combine grep + index matches
        idx_filter_list, idx_filter_set = _index_hits()
        if tokens:
            # Intersect per-token sets
            per_token_body_sets = []
            per_token_header_sets = []
            for tok in tokens:
                _, bs = _grep_hits(tok, case_sensitive)
                per_token_body_sets.append(bs)
                _, hs = _index_header_hits(tok, case_sensitive)
                per_token_header_sets.append(hs)
            body_set = set.intersection(*per_token_body_sets) if len(per_token_body_sets) > 1 else per_token_body_sets[0]
            header_set = set.intersection(*per_token_header_sets) if len(per_token_header_sets) > 1 else per_token_header_sets[0]
            fulltext_union_set = body_set | header_set
            if idx_filter_set:
                allowed = [rel for rel in fulltext_union_set if rel in idx_filter_set]
                results = _order_by_date(allowed)
            else:
                results = _order_by_date(list(fulltext_union_set))
        elif (not tokens) and idx_filter_list:
            results = idx_filter_list
        else:
            results = []
    return results
