"""Transfer a binary SQLite snapshot between the host and a Compose project."""

import argparse
import os
from pathlib import Path
import subprocess
import tempfile


SQLITE_HEADER = b"SQLite format 3\0"
SNAPSHOT = "/tmp/xeoncraft-transfer.sqlite3"


def backup(compose, output):
    if os.path.lexists(output):
        raise FileExistsError(f"Refusing to overwrite {output}")
    staged = None
    try:
        with tempfile.NamedTemporaryFile(mode="w+b", dir=output.parent, delete=False) as copy:
            staged = Path(copy.name)
            subprocess.run(
                [*compose, "run", "--rm", "--no-deps", "-T", "server", "sh", "-ec",
                 f"umask 077; xeoncraft-admin backup --output {SNAPSHOT} >&2; exec cat {SNAPSHOT}"],
                stdin=subprocess.DEVNULL, stdout=copy, check=True,
            )
            copy.seek(0)
            if copy.read(len(SQLITE_HEADER)) != SQLITE_HEADER:
                raise ValueError("The container did not return a SQLite snapshot")
            os.fsync(copy.fileno())
        os.link(staged, output)
        print(f"SQLite backup saved to {output}")
    finally:
        if staged is not None:
            staged.unlink(missing_ok=True)


def restore(compose, source):
    # Docker reads the inherited descriptor directly, so the header probe must not read ahead.
    with source.open("rb", buffering=0) as copy:
        if copy.read(len(SQLITE_HEADER)) != SQLITE_HEADER:
            raise ValueError("Input is not a SQLite snapshot")
        copy.seek(0)
        if subprocess.check_output([*compose, "ps", "-q", "server"]).strip():
            raise RuntimeError("Restore requires a stopped Axum service and an empty database volume")
        subprocess.run(
            [*compose, "run", "--rm", "--no-deps", "-T", "server", "sh", "-ec",
             f"umask 077; cat > {SNAPSHOT}; exec xeoncraft-admin restore --input {SNAPSHOT}"],
            stdin=copy, check=True,
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file")
    parser.add_argument("--project-name")
    parser.add_argument("action", choices=["backup", "restore"])
    parser.add_argument("path", type=Path)
    args = parser.parse_args()
    compose = ["docker", "compose"]
    if args.env_file:
        compose += ["--env-file", args.env_file]
    if args.project_name:
        compose += ["--project-name", args.project_name]
    try:
        (backup if args.action == "backup" else restore)(compose, args.path)
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
