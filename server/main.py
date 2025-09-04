#!/usr/bin/env python3
import os
import argparse

from . import index
from .paths import ROOT, INDEX_ROOT
from .handler import Handler, ReusableTCPServer, discover_accounts, index_exists_for


def main():
    os.chdir(ROOT)
    parser = argparse.ArgumentParser(description='Lightweight mail index server')
    parser.add_argument('--debug', action='store_true', help='enable debug logging')
    parser.add_argument('--port', type=int, help='port to listen on (default: 8000)')
    parser.add_argument('--host', type=str, default='127.0.0.1', help='host/interface to bind (default: 127.0.0.1)')
    args = parser.parse_args()

    # Set debug flag across modules
    index.DEBUG = bool(args.debug)

    INDEX_ROOT.mkdir(exist_ok=True)

    # Discover dumps and preload caches for those already indexed
    accounts = discover_accounts()
    if not accounts:
        print('[server][error] dumps/ directory is missing or empty. Add dumps under ./dumps/<name>.')
    for acc in accounts:
        if index_exists_for(acc):
            try:
                index.load_index_cache(acc)
            except Exception:
                print(f"[server][warn] failed to load index cache for {acc}")

    host = args.host or '127.0.0.1'
    port = args.port or 8000
    with ReusableTCPServer((host, port), Handler) as httpd:
        disp_host = host if host not in ('0.0.0.0', '::') else 'localhost'
        print(f"[server] serving at http://{disp_host}:{port} (debug={'on' if index.DEBUG else 'off'})")
        print("[server] endpoints: /accounts, /build-index, /search, /thread")
        httpd.serve_forever()


if __name__ == '__main__':
    main()
