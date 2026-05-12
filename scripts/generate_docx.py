#!/usr/bin/env python3
"""
Regenerate SETUP_GUIDE.docx from SETUP_GUIDE.md.

SETUP_GUIDE.md is the source of truth — edit it, then run this script to
produce the Word doc.  The .docx is gitignored; only the .md is committed.

Requires pandoc (https://pandoc.org).
  macOS:  brew install pandoc
  Linux:  apt install pandoc  (or your distro's equivalent)

Optional: provide a reference docx for custom styling.
  Generate a starter template with:
    pandoc --print-default-data-file reference.docx > reference.docx
  Then edit fonts/colors in Word and save.  Point this script at it via
  the --reference flag.

Usage:
  python scripts/generate_docx.py
  python scripts/generate_docx.py --reference path/to/reference.docx
  python scripts/generate_docx.py --input some.md --output some.docx
"""
from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path


def find_repo_root() -> Path:
    """Resolve the project root regardless of where the script is invoked from."""
    return Path(__file__).resolve().parent.parent


def main() -> int:
    repo_root = find_repo_root()

    parser = argparse.ArgumentParser(
        description="Regenerate the Word setup guide from the Markdown source.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        "-i", "--input",
        type=Path,
        default=repo_root / "SETUP_GUIDE.md",
        help="Source markdown file (default: SETUP_GUIDE.md at repo root)",
    )
    parser.add_argument(
        "-o", "--output",
        type=Path,
        default=repo_root / "SETUP_GUIDE.docx",
        help="Output docx file (default: SETUP_GUIDE.docx at repo root)",
    )
    parser.add_argument(
        "-r", "--reference",
        type=Path,
        default=None,
        help="Optional reference docx for custom styling (fonts, colors, headings).",
    )
    parser.add_argument(
        "--toc",
        action="store_true",
        help="Insert a pandoc-generated table of contents (the MD already has a manual one).",
    )
    args = parser.parse_args()

    if not args.input.exists():
        sys.stderr.write(f"error: input file not found: {args.input}\n")
        return 1

    if shutil.which("pandoc") is None:
        sys.stderr.write(
            "error: pandoc is not installed.\n"
            "       macOS:  brew install pandoc\n"
            "       Linux:  apt install pandoc   (or your distro's equivalent)\n"
        )
        return 1

    cmd: list[str] = [
        "pandoc",
        str(args.input),
        "-o", str(args.output),
        "--from", "gfm",          # GitHub-flavored markdown — better tables, fenced code
        "--to", "docx",
        "--standalone",
    ]

    if args.toc:
        cmd += ["--toc", "--toc-depth=2"]

    if args.reference is not None:
        if not args.reference.exists():
            sys.stderr.write(f"error: reference file not found: {args.reference}\n")
            return 1
        cmd += [f"--reference-doc={args.reference}"]

    print(f"→ pandoc {args.input.name} → {args.output.name}")
    try:
        subprocess.run(cmd, check=True)
    except subprocess.CalledProcessError as exc:
        sys.stderr.write(f"error: pandoc exited with status {exc.returncode}\n")
        return exc.returncode

    size_kb = args.output.stat().st_size / 1024
    print(f"✓ wrote {args.output} ({size_kb:.1f} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
