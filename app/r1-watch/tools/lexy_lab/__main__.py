"""``python -m lexy_lab <mode> ...`` (the PowerShell wrapper ``tools/lexy-lab.ps1`` sets the path)."""

from __future__ import annotations

import sys

from lexy_lab.cli import main

if __name__ == "__main__":
    sys.exit(main())
