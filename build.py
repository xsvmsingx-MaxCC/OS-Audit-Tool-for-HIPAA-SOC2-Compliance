#!/usr/bin/env python3
"""Rebuild the embedded audit scripts inside apps-script/Code.gs.

The standalone files in scripts/ are the source of truth. Code.gs holds copies of
them as JavaScript template literals (MAC_SCRIPT, WIN_SCRIPT and LINUX_SCRIPT) so the web app can
serve them. Run this after editing either script:

    python3 build.py           rewrite Code.gs
    python3 build.py --check   exit 1 if Code.gs is out of date (for CI or a pre-commit hook)
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CODE = ROOT / 'apps-script' / 'Code.gs'
MAC = ROOT / 'scripts' / 'macos_compliance_audit.sh'
WIN = ROOT / 'scripts' / 'windows_compliance_audit.ps1'
LINUX = ROOT / 'scripts' / 'linux_compliance_audit.sh'

BANNER = (
    '\n\n// ============================================================\n'
    '// Audit scripts served to users (plain text, edit with care).\n'
    '// A literal backtick must be written as \\` and a literal ${ as \\${\n'
    '// ============================================================\n\n'
)
MARKER = '\n\n// ============================================================\n// Audit scripts served to users'


def esc(s: str) -> str:
    """Make text safe inside a JavaScript template literal."""
    return s.replace('\\', '\\\\').replace('`', '\\`').replace('${', '\\${')


def build() -> str:
    code = CODE.read_text(encoding='utf-8')
    if MARKER not in code:
        sys.exit('Could not find the "Audit scripts served to users" banner in Code.gs.')
    head = code[:code.index(MARKER)]
    mac = MAC.read_text(encoding='utf-8')
    win = WIN.read_text(encoding='utf-8')
    linux = LINUX.read_text(encoding='utf-8')
    return (head + BANNER
            + 'const MAC_SCRIPT = `' + esc(mac) + '`;\n\n'
            + 'const WIN_SCRIPT = `' + esc(win) + '`;\n\n'
            + 'const LINUX_SCRIPT = `' + esc(linux) + '`;\n')


def main() -> None:
    new = build()
    old = CODE.read_text(encoding='utf-8')
    if '--check' in sys.argv:
        if new != old:
            sys.exit('Code.gs is out of date. Run: python3 build.py')
        print('Code.gs is up to date.')
        return
    if new == old:
        print('Code.gs already up to date.')
        return
    CODE.write_text(new, encoding='utf-8', newline='\n')
    print('Code.gs rebuilt.')


if __name__ == '__main__':
    main()
