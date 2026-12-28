"""Continue confirmed collections in the US listing and spreadsheet workflow."""

from pathlib import Path
import subprocess
import sys


def main(links):
    gateway = Path(__file__).resolve().parents[2] / "总控" / "gateway" / "confirmed_batch.py"
    args = [sys.executable, "-B", str(gateway)]
    if links and links[0].startswith("--"):
        args.extend(links)
    else:
        for link in links:
            args.extend(["--link", link])
    return subprocess.call(args, cwd=gateway.parents[1])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
