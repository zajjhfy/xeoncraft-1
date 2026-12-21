"""Transfer a binary SQLite snapshot and externalized chat media between the host and a Compose project."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import uuid


SQLITE_HEADER = b"SQLite format 3\0"
MIN_FREE_HEADROOM_BYTES = 64 * 1024 * 1024
DATA_DIR = "/var/lib/xeoncraft"
MEDIA_DIR = f"{DATA_DIR}/media"


def default_media_dir(snapshot_path):
    if snapshot_path.suffix:
        return snapshot_path.with_suffix(".media")
    return snapshot_path.parent / f"{snapshot_path.name}.media"


def is_valid_uuid(name):
    try:
        return str(uuid.UUID(name)) == name
    except ValueError:
        return False


def check_backup_space(compose, output_dir):
    probe = subprocess.check_output(
        [
            *compose, "run", "--rm", "--no-deps", "-T", "server", "sh", "-ec",
            (
                f"db=0; for f in {DATA_DIR}/xeoncraft.sqlite3 {DATA_DIR}/xeoncraft.sqlite3-wal; do "
                "[ -f \"$f\" ] && db=$((db + $(stat -c %s \"$f\"))); done; "
                f"avail_kb=$(df -Pk {DATA_DIR} | awk 'NR==2 {{print $4}}'); "
                "printf '%s %s\\n' \"$db\" \"$avail_kb\""
            ),
        ],
        text=True,
    ).strip().split()
    live_bytes = int(probe[0])
    volume_free = int(probe[1]) * 1024
    required_volume = live_bytes + MIN_FREE_HEADROOM_BYTES
    if volume_free < required_volume:
        raise RuntimeError(
            f"Insufficient free space on {DATA_DIR}: {volume_free} B free, need at least {required_volume} B"
        )
    host_free = shutil.disk_usage(output_dir).free
    required_host = live_bytes * 2 + MIN_FREE_HEADROOM_BYTES
    if host_free < required_host:
        raise RuntimeError(
            f"Insufficient free space in {output_dir}: {host_free} B free, need at least {required_host} B"
        )


def sync_media_backup(compose, media_path, explicit):
    listing = subprocess.check_output(
        [
            *compose, "run", "--rm", "--no-deps", "-T", "server", "sh", "-ec",
            f"if [ -d {MEDIA_DIR} ]; then ls -1 {MEDIA_DIR}; fi",
        ],
        text=True,
    )
    remote_ids = [line.strip() for line in listing.splitlines() if is_valid_uuid(line.strip())]
    if not remote_ids:
        if explicit:
            media_path.mkdir(parents=True, exist_ok=True)
        return 0
    media_path.mkdir(parents=True, exist_ok=True)
    if os.name == "posix":
        os.chmod(media_path, 0o700)
    missing = [name for name in remote_ids if not (media_path / name).is_file()]
    if not missing:
        return 0
    missing_set = set(missing)
    # Batch <= 200 UUIDs (< 8 KiB on stdin) and stream tar output to avoid buffering large media in RAM.
    batch_size = 200
    copied = 0
    for start in range(0, len(missing), batch_size):
        batch = missing[start:start + batch_size]
        batch_set = set(batch)
        proc = subprocess.Popen(
            [
                *compose, "run", "--rm", "--no-deps", "-T", "server", "sh", "-ec",
                f"exec tar -cf - -C {MEDIA_DIR} -T -",
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        )
        assert proc.stdin is not None and proc.stdout is not None
        try:
            proc.stdin.write(("\n".join(batch) + "\n").encode())
            proc.stdin.close()
            with tarfile.open(fileobj=proc.stdout, mode="r|") as tar:
                for member in tar:
                    name = Path(member.name).name
                    if not member.isfile() or member.name != name or name not in batch_set:
                        raise ValueError(f"Unexpected media archive entry: {member.name}")
                    extracted = tar.extractfile(member)
                    if extracted is None:
                        raise ValueError(f"Missing media file content: {name}")
                    staged = None
                    try:
                        with tempfile.NamedTemporaryFile(mode="wb", dir=media_path, delete=False) as out:
                            staged = Path(out.name)
                            shutil.copyfileobj(extracted, out)
                            out.flush()
                            os.fsync(out.fileno())
                        if os.name == "posix":
                            os.chmod(staged, 0o600)
                        os.replace(staged, media_path / name)
                        staged = None
                        copied += 1
                    finally:
                        if staged is not None:
                            staged.unlink(missing_ok=True)
            proc.stdout.close()
            status = proc.wait()
            if status != 0:
                raise subprocess.CalledProcessError(status, proc.args)
        except Exception:
            proc.kill()
            proc.wait()
            raise
    if copied != len(missing_set):
        raise RuntimeError(f"Expected {len(missing_set)} media files, backed up {copied}")
    return copied


def restore_media(compose, media_path):
    files = sorted(
        entry for entry in media_path.iterdir()
        if entry.is_file() and is_valid_uuid(entry.name)
    )
    if not files:
        return 0
    batch_size = 200
    for start in range(0, len(files), batch_size):
        batch = files[start:start + batch_size]
        proc = subprocess.Popen(
            [
                *compose, "run", "--rm", "--no-deps", "-T", "server", "sh", "-ec",
                f"umask 077; mkdir -p {MEDIA_DIR} && exec tar -xf - -C {MEDIA_DIR}",
            ],
            stdin=subprocess.PIPE,
        )
        assert proc.stdin is not None
        try:
            with tarfile.open(fileobj=proc.stdin, mode="w|") as tar:
                for entry in batch:
                    tar.add(entry, arcname=entry.name)
            proc.stdin.close()
            status = proc.wait()
            if status != 0:
                raise subprocess.CalledProcessError(status, proc.args)
        except Exception:
            proc.kill()
            proc.wait()
            raise
    return len(files)


def backup(compose, output, media_dir=None):
    if os.path.lexists(output):
        raise FileExistsError(f"Refusing to overwrite {output}")
    output.parent.mkdir(parents=True, exist_ok=True)
    check_backup_space(compose, output.parent)
    staged = None
    try:
        with tempfile.NamedTemporaryFile(mode="w+b", dir=output.parent, delete=False) as copy:
            staged = Path(copy.name)
            subprocess.run(
                [
                    *compose, "run", "--rm", "--no-deps", "-T", "server", "sh", "-ec",
                    (
                        f"umask 077; tmp=\"{DATA_DIR}/.transfer-backup-$$.sqlite3\"; "
                        "trap 'rm -f \"$tmp\"' EXIT; "
                        "xeoncraft-admin backup --output \"$tmp\" >&2; "
                        "cat \"$tmp\""
                    ),
                ],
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
    target_media = Path(media_dir) if media_dir is not None else default_media_dir(output)
    copied = sync_media_backup(compose, target_media, explicit=media_dir is not None)
    if copied > 0:
        print(f"Synced {copied} new media file(s) to {target_media}")


def restore(compose, source, media_dir=None):
    # Docker reads the inherited descriptor directly, so the header probe must not read ahead.
    with source.open("rb", buffering=0) as copy:
        if copy.read(len(SQLITE_HEADER)) != SQLITE_HEADER:
            raise ValueError("Input is not a SQLite snapshot")
        copy.seek(0)
        if subprocess.check_output([*compose, "ps", "-q", "server"]).strip():
            raise RuntimeError("Restore requires a stopped Axum service and an empty database volume")
        subprocess.run(
            [
                *compose, "run", "--rm", "--no-deps", "-T", "server", "sh", "-ec",
                (
                    f"umask 077; tmp=\"{DATA_DIR}/.transfer-restore-$$.sqlite3\"; "
                    "trap 'rm -f \"$tmp\"' EXIT; "
                    "cat > \"$tmp\"; "
                    "xeoncraft-admin restore --input \"$tmp\""
                ),
            ],
            stdin=copy, check=True,
        )
    if media_dir is not None:
        source_media = Path(media_dir)
        if not source_media.is_dir():
            raise FileNotFoundError(f"Media directory not found: {source_media}")
        restored = restore_media(compose, source_media)
        print(f"Restored {restored} media file(s) from {source_media}")
    else:
        sibling = default_media_dir(source)
        if sibling.is_dir():
            restored = restore_media(compose, sibling)
            if restored > 0:
                print(f"Restored {restored} media file(s) from {sibling}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file")
    parser.add_argument("--project-name")
    parser.add_argument("--media-dir", type=Path, help="Host directory for externalized chat media files")
    parser.add_argument("action", choices=["backup", "restore"])
    parser.add_argument("path", type=Path)
    args = parser.parse_args()
    compose = ["docker", "compose"]
    if args.env_file:
        compose += ["--env-file", args.env_file]
    if args.project_name:
        compose += ["--project-name", args.project_name]
    try:
        (backup if args.action == "backup" else restore)(compose, args.path, media_dir=args.media_dir)
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
