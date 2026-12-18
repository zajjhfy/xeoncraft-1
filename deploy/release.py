"""Bump Xeoncraft version, update Cargo.lock, commit, tag, and push to GitHub."""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys


SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$")
CARGO_VERSION_RE = re.compile(
    r'(\[workspace\.package\][^\[]*?^\s*version\s*=\s*")([^"]+)(")',
    re.MULTILINE | re.DOTALL,
)
PACKAGE_JSON_VERSION_RE = re.compile(
    r'(\A\s*\{\s*\r?\n\s*"name"\s*:\s*"xeoncraft-ui"\s*,\s*\r?\n\s*"version"\s*:\s*")([^"]+)(")',
    re.MULTILINE,
)


def run(
    cmd: list[str],
    *,
    cwd: Path,
    env: dict[str, str] | None = None,
    capture: bool = False,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        cwd=cwd,
        env=env,
        text=True,
        encoding="utf-8",
        capture_output=capture,
        check=check,
    )


def find_cargo(root: Path) -> tuple[str, dict[str, str]]:
    env = os.environ.copy()
    local_cargo_home = root / ".local" / "cargo"
    local_rustup_home = root / ".local" / "rustup"
    local_bin = local_cargo_home / "bin"
    local_cargo = local_bin / ("cargo.exe" if os.name == "nt" else "cargo")

    if local_cargo.is_file():
        env["CARGO_HOME"] = str(local_cargo_home)
        if local_rustup_home.is_dir():
            env["RUSTUP_HOME"] = str(local_rustup_home)
        env["PATH"] = f"{local_bin}{os.pathsep}{env.get('PATH', '')}"
        return str(local_cargo), env

    system_cargo = shutil.which("cargo")
    if system_cargo:
        return system_cargo, env

    raise RuntimeError(
        "Не найден cargo (ни в PATH, ни в .local/cargo/bin). "
        "Установите Rust или проверьте локальный toolchain."
    )


def read_current_version(cargo_toml: Path) -> str:
    content = cargo_toml.read_text(encoding="utf-8")
    match = CARGO_VERSION_RE.search(content)
    if not match:
        raise RuntimeError(f"Не удалось найти [workspace.package].version в {cargo_toml}")
    return match.group(2)


def normalize_version(raw: str) -> str:
    version = raw.strip()
    if version.startswith(("v", "V")):
        version = version[1:]
    if not SEMVER_RE.fullmatch(version):
        raise ValueError(
            f"Некорректная версия '{raw}'. Используйте формат X.Y.Z (например, 0.9.1)."
        )
    return version


def update_file_version(path: Path, pattern: re.Pattern[str], version: str) -> None:
    raw = path.read_bytes()
    newline = "\r\n" if b"\r\n" in raw else "\n"
    text = raw.decode("utf-8")
    updated, count = pattern.subn(rf"\g<1>{version}\g<3>", text, count=1)
    if count != 1:
        raise RuntimeError(f"Не удалось обновить версию в {path}")
    if newline == "\r\n":
        updated = updated.replace("\r\n", "\n").replace("\n", "\r\n")
    path.write_bytes(updated.encode("utf-8"))


def ensure_clean_worktree(root: Path) -> None:
    status = run(["git", "status", "--porcelain"], cwd=root, capture=True).stdout.strip()
    if status:
        raise RuntimeError(
            "В рабочей копии есть незакоммиченные изменения. "
            "Сначала закоммитьте или уберите их в stash, чтобы в релизный коммит попала только версия.\n"
            f"{status}"
        )


def current_branch(root: Path) -> str:
    branch = run(
        ["git", "branch", "--show-current"],
        cwd=root,
        capture=True,
    ).stdout.strip()
    if not branch:
        raise RuntimeError("Не удалось определить текущую ветку Git (detached HEAD).")
    return branch


def ensure_tag_free(root: Path, tag: str, *, check_remote: bool) -> None:
    local = run(
        ["git", "rev-parse", "-q", "--verify", f"refs/tags/{tag}"],
        cwd=root,
        capture=True,
        check=False,
    )
    if local.returncode == 0:
        raise RuntimeError(f"Локальный тег '{tag}' уже существует. Выберите более новую версию.")

    if check_remote:
        remote = run(
            ["git", "ls-remote", "--tags", "origin", f"refs/tags/{tag}"],
            cwd=root,
            capture=True,
        ).stdout.strip()
        if remote:
            raise RuntimeError(
                f"Тег '{tag}' уже существует на GitHub (origin). Выберите более новую версию."
            )


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    cargo_toml = root / "Cargo.toml"
    package_json = root / "apps" / "desktop" / "ui" / "package.json"
    cargo_lock = root / "Cargo.lock"

    current = read_current_version(cargo_toml)

    parser = argparse.ArgumentParser(
        description="Поднять версию Xeoncraft, обновить Cargo.lock, создать коммит, тег и отправить на GitHub."
    )
    parser.add_argument(
        "version",
        nargs="?",
        help=f"Новая версия в формате X.Y.Z (текущая: {current})",
    )
    parser.add_argument(
        "--no-push",
        action="store_true",
        help="Только обновить файлы, сделать коммит и тег локально без git push",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Проверить условия и показать план действий без изменений",
    )
    args = parser.parse_args()

    raw_version = args.version
    if not raw_version:
        print(f"Текущая версия: {current}")
        raw_version = input("Введите новую версию (например, 0.9.1): ").strip()
        if not raw_version:
            print("Отменено: версия не указана.", file=sys.stderr)
            return 1

    try:
        version = normalize_version(raw_version)
        tag = f"v{version}"

        if version == current:
            raise ValueError(f"Версия уже равна {current}. Укажите новую версию.")

        ensure_clean_worktree(root)
        branch = current_branch(root)
        cargo_bin, cargo_env = find_cargo(root)
        ensure_tag_free(root, tag, check_remote=not args.no_push)

        if args.dry_run:
            print(f"[dry-run] Текущая версия: {current} -> новая версия: {version}")
            print(f"[dry-run] Ветка: {branch}, тег: {tag}")
            print("[dry-run] Обновит: Cargo.toml, apps/desktop/ui/package.json, Cargo.lock")
            print(f"[dry-run] Создаст коммит 'Поднять версию до {version}' и тег '{tag}'")
            if not args.no_push:
                print(f"[dry-run] Отправит на origin: ветку '{branch}' и тег '{tag}'")
            return 0

        print(f"Обновляем версию: {current} -> {version}")
        update_file_version(cargo_toml, CARGO_VERSION_RE, version)
        update_file_version(package_json, PACKAGE_JSON_VERSION_RE, version)

        print("Обновляем Cargo.lock...")
        run([cargo_bin, "update", "--workspace", "--offline"], cwd=root, env=cargo_env)

        print("Создаём коммит и тег...")
        run(
            ["git", "add", str(cargo_toml), str(cargo_lock), str(package_json)],
            cwd=root,
        )
        run(["git", "commit", "-m", f"Поднять версию до {version}"], cwd=root)
        run(["git", "tag", tag], cwd=root)

        if args.no_push:
            print(f"Готово локально! Коммит и тег {tag} созданы (без отправки на GitHub).")
            print(f"Для отправки выполните: git push origin {branch}; git push origin {tag}")
            return 0

        print(f"Отправляем ветку {branch} и тег {tag} на GitHub...")
        try:
            run(["git", "push", "origin", branch], cwd=root)
            run(["git", "push", "origin", tag], cwd=root)
        except subprocess.CalledProcessError:
            print(
                f"\nКоммит и тег {tag} созданы локально, но отправка на GitHub не удалась.\n"
                f"Повторите отправку вручную:\n"
                f"  git push origin {branch}\n"
                f"  git push origin {tag}",
                file=sys.stderr,
            )
            return 1

        print(f"\nГотово! Релиз {tag} запущен в GitHub Actions.")
        print("Проверить сборку: https://github.com/zajjhfy/xeoncraft-1/actions")
        print("Страница релизов: https://github.com/zajjhfy/xeoncraft-2/releases")
        return 0
    except (ValueError, RuntimeError, subprocess.CalledProcessError) as exc:
        print(f"Ошибка: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
