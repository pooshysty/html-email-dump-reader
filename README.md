# HTML Email Dump Reader

This is a local email server for searching and browsing HTML email dumps where the canonical email threading information is missing, incomplete, or unreliable — e.g., sharded subdirs (`Inbox!1`, `Inbox!100`, `Sent!5`, etc. from Zimbra TGZ exports), broken or mismatched `parent_id` and other header mappings, absent IMAP/Gmail thread trees, or missing/partial `.eml` files. The main use case is Zimbra TGZ exports where `.eml` files got converted to HTML/`_files` dirs.

We provide a simple thread reader and search engine by indexing messages and reconstructing conversation threads based on heuristic signals from available metadata. Threads are inferred from subject line, time window, and `to:`/`from:` participants. Shards are grouped into logical folder labels (Inbox, Sent, Archive, Trash, Calendar, Other). Duplicate emails are merged and ignored. This is best-effort: inevitably, some continuous threads will be incorrectly split, some unrelated messages will be incorrectly merged.

Data never leaves your machine; the UI talks only to the local server which reads files from your filesystem.

## Quickstart

Prerequisites

- Python 3.9+ (standard library only)
- Optional: ripgrep (`rg`) for search. MacOS/Linux falls back to `grep`, but Windows requires `rg` search. 
- A dataset of exported HTML email dumps, with optional sibling `.eml.meta` and `.eml` files

Project layout expectations

- Add dump folders to `dumps/<name>/`. Inside each dump folder, there should be exported folder subdirectories (e.g., `Inbox`, `Inbox!2`, `Sent!1`, `Archive`, …). Within these folders, you should find files like `Folder/1234-subject.html` with optional `Folder/1234-subject.eml.meta` and `Folder/1234-subject.eml`.

Example dumps tree

Copy your exported folders under `dumps/<account>/`. For example, a sharded Inbox layout:

```
dumps/
  bob@gmail.com/
    Inbox/
      0001-Subject A.html
      0001-Subject A.eml.meta
      0001-Subject A_files/
        image001.png
    Inbox!2/
      0345-Subject B.html
      0345-Subject B.eml.meta
    Sent!1/
      0777-Re Subject A.html
      0777-Re Subject A.eml.meta
    Archive/
      1200-Older Thread.html
```

Notes:
- Shards like `Inbox!2`, `Sent!1` are treated as the same logical folder as `Inbox`/`Sent`.
- Attachment folders (`*_files/`) are optional but recognized when present.

Run the local server

- Convenience launcher (POSIX, or Git Bash/WSL on Windows): `./start.sh`
  - On Windows shells, if `rg` is missing, the script attempts install after confirmation.
- Linux/macOS (POSIX): `python3 -m server.main --debug`
- Windows (PowerShell/CMD): `py -3 -m server.main --debug` or `python -m server.main --debug`
- The server discovers dumps under `./dumps`, and serves:
  - Static files (via SimpleHTTPServer)
  - JSON endpoints: `/search` and `/thread`
  - Management endpoints: `/accounts` and `/build-index`
  
Indexing

- The landing page shows dumps found in `./dumps`. If a dump isn’t indexed yet, click “Build Index” for that account. This runs locally and creates `index/dumps/<name>/...` on your machine. Nothing is uploaded.
- What “Build Index” does and why it matters:
  - Scans the account for exported mail folders (e.g., `Inbox`, `Sent`, `Archive`) and HTML messages, skipping `*_files` asset folders.
  - Extracts subject/from/to/date and optional thread IDs from `.eml.meta` and/or the HTML header table.
  - Writes compact per‑folder JSON files to `index/dumps/<name>/folders/*.json` plus a summary `folders.json` used by the UI.
  - Computes a checksum (`checksum.json`) so the index rebuilds only when the source data changes.
  - Adds deterministic grouping when thread IDs are missing and collects Inbox digests to hide duplicate Sent copies in search.
  - Loads the index into memory so `/search` (field filters and header matches) and `/thread` are fast and consistent.
- You can run `./start.sh` (Linux/macOS, or Git Bash/WSL on Windows) or run `python -m server.main` directly; either way the server exposes the same endpoints and serves `inbox.html`.

Open the UI

- In a browser, open `http://localhost:8000/inbox.html` (or the port you chose).
- Click an account card. If it shows “Not indexed”, click “Build Index” first; once indexed, click “Open”.

No local/offline mode

- The UI depends on the local server for listing accounts, building the index, searching, and fetching message content. Opening `inbox.html` without the server (as a `file://…` URL) is not supported.

Configure dumps

- Just add/remove directories under `./dumps`. The UI and server pick them up dynamically.

## Search

- Supported filters: `subject:…`, `from:…`, `to:…`, `before:YYYY-MM-DD`, `after:YYYY-MM-DD`, `has:attachment`, `filename:…`.
- Semantics: all provided filters AND the free-text must match (strict AND). Within the same key, multiple values are OR’d.
  - Example: `subject:invoice subject:receipt` matches subjects containing either “invoice” OR “receipt”.
- Free text: matched against message body (via ripgrep/grep) and headers (subject/from/to) via the index.
- Free text: matched against message body (via ripgrep/grep) and headers (subject/from/to) via the index.
  - Case-sensitivity: use the `Aa` toggle on the right side of the search bar to enable case-sensitive search; it’s off by default. Hover shows “toggle case-sensitive search”.
  - Quoted phrases: if your query contains two or more quoted phrases (e.g., `"i love you" "bob ross"`), all phrases must match (AND). If the query is a single quoted phrase, that phrase is used as the search string. Otherwise, unquoted input is treated as a single chunk and is not split on whitespace.
- Quotes: both straight `"…"` and common curly quotes `“…”` are accepted; curly quotes are normalized.
- Attachment filename: `filename:<value>` matches a substring of any attachment basename (case-insensitive), not the path.
  - Note: If you indexed before this feature, click “Build Index” once to populate attachment names.
- Pagination: `/search?q=...&account=<account>&limit=500&offset=0` returns `{ results, total, offset, limit, hasMore }`. Results are globally sorted by date (newest first).

Examples

- `subject:"board meeting"`
- `subject:invoice from:"acme corp"`
- `filename:pdf contract`
- `has:attachment before:2024-01-01 after:2025-01-01`
- `subject:plan filename:"q3 deck" from:alex update`

Search engine

- The server prefers ripgrep (`rg`) for fast free‑text body search; if not found, it falls back to `grep`.
- macOS uses BSD `grep` by default. The code avoids GNU‑specific flags so BSD grep works out of the box. Installing `rg` via Homebrew is recommended for speed:
  - `brew install ripgrep`
- Windows: running `./start.sh` in Git Bash/WSL will prompt to install `rg` via `winget`/`choco`/`scoop` (if available). Otherwise, install `rg` manually from https://github.com/BurntSushi/ripgrep.

Port conflicts

- If the chosen port is busy, the launcher detects it. On POSIX systems, it will offer to kill the listener using `lsof`/`kill` when available. On Windows shells, auto‑kill is disabled; set a different port using `PORT=9000 ./start.sh` (POSIX) or `--port 9000` with `python -m server.main`.
- `/thread?account=<account>&threadId=<id>&subjectKey=<normalized>&seedFrom=…&seedTo=…&seedDate=<epoch>`:
  - Accepts either `threadId` or `subjectKey`/`subject` (or both).
  - Builds the SubjectKey group, adds STP, header, and content edges, takes the anchor‑connected component, then coalesces with any explicit threadId set; results are date‑sorted and deduped.

## How Threads Are Reconstructed (Deterministic)

- SubjectKey normalization: Strip `Re:`, `Fwd:` prefixes; lowercase for equality.
- STP edges (Subject + Time + Participants):
  - Time window W = 45 days between messages.
  - Participant overlap K = 1 (intersection of From ∪ To, excluding the owner account).
  - Take the connected component containing the clicked anchor; this is anchor‑insensitive: any member yields the same thread.
- Header edges (when `.eml` exists):
  - Link `In-Reply-To` → `Message-Id` and any `References` that exist (older → newer only).
- Content quote edges (exact substring):
  - If a quoted block in one message appears verbatim in the “top” body of another, add an edge (older → newer; unique per source).
- Coalesce(ID, STP):
  - Union explicit threadId matches (real or synthetic `h:…`) with the STP/header/content component; sort by date; dedupe by blob digest/heuristics.


## Security

- Local‑only by default: the server binds to `127.0.0.1` unless you pass `--host`. This avoids accidental LAN exposure.
- Safe default viewer: the in‑app reader renders message HTML inside a sandboxed iframe (no scripts), so you can inspect content without executing embedded code.
- Raw HTML isolation: when you click “Open original HTML”, files under `dumps/` and `index/dumps/` are served with a restrictive Content‑Security‑Policy that blocks scripts and all network egress (connect/img/media/font/style are limited to self/data/blob; object/worker/base/form‑action disabled). This preserves readability while preventing call‑outs or active content.
- No tab control: raw pages are opened with `noopener` semantics, so they cannot access the app via `window.opener`.
- Directory listing: the handler still lists directories, but combined with localhost binding this remains a local‑only affordance. If you change `--host`, assume anything under `dumps/` and `index/` becomes visible on that network interface.

Trade‑off: Remote images/scripts in emails will not load in the raw view by design (they’re a common exfil vector). Local attachments and inline styles are still shown.

## TODO:

- Some HTML filenames have mojibake names from bad exports of non-English subject lines. We can do subject/header decoding at indexing: prefer RFC 2047–decoded Subject/From/To from sibling .eml/.eml.meta over the HTML header table; link meta↔HTML via the existing preview/sender match; only fall back to HTML if headers are missing; add simple mojibake detection (e.g., “×…×…”, “äç…”) and try cp1252 before koi8‑r in decode fallbacks.

- ThreadId false positives: sometimes corrupted/misalassigned threadId data creates false‑positive links; it’s unusual but does occur. Forcing STP (subject+time+participants) to override threadId may resolve these, but needs further investigation.

- CSP mode toggle for raw dumps: add a CLI flag (e.g., `--raw-csp=block-scripts|allow-scripts`) to choose between maximum safety and a research mode that allows inline scripts but still blocks network egress.

## License and Use

Code in this repository is dedicated to the public domain via The Unlicense. See `LICENSE` for details. Ensure you have rights to access and process any data you use with this tool, and follow applicable laws and ethical guidelines. Do not commit private data to version control.
