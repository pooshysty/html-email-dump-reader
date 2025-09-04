#!/usr/bin/env python3
from pathlib import Path

# Repository root (one level above the server package)
ROOT = Path(__file__).resolve().parent.parent

# Derived paths used across the server
INDEX_ROOT = ROOT / 'index'
DUMPS_ROOT = ROOT / 'dumps'

