"""``orca-bench``: the console's backend with the bench page, for test campaigns on a hand.

Same config resolution and the same safety stack as ``orca-ui`` — torque gate,
current ceiling, e-stop, one operation at a time. It differs in its port, so it
can run next to a console, and in the page it opens.
"""

from __future__ import annotations

import sys

DEFAULT_PORT = 5002


def main(argv=None) -> None:
    from orca_ui.cli import main as console_main

    argv = list(sys.argv[1:] if argv is None else argv)
    if not any(a == "--port" or a.startswith("--port=") for a in argv):
        argv += ["--port", str(DEFAULT_PORT)]
    console_main(argv, product="ORCA BENCH", prog="orca-bench", page="/bench")


if __name__ == "__main__":
    main()
