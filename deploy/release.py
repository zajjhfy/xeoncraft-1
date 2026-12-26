"""Bump Xeoncraft version, update Cargo.lock, commit, tag, and push to GitHub."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys


NUMBER = r"(?:0|[1-9][0-9]*)"
IDENTIFIER = rf"(?:{NUMBER}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
SEMVER_RE = re.compile(rf"{NUMBER}\.{NUMBER}\.{NUMBER}(?:-{IDENTIFIER}(?:\.{IDENTIFIER})*)?")
HEADING_RE = re.compile(r"##[ \t]+\[([^\]]+)\](?:[ \t]+-[ \t]+[0-9]{4}-[0-9]{2}-[0-9]{2})?")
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


@dataclass(frozen=True)
class Section:
    start: int
    end: int
    notes: str


def parse_changelog(text: str) -> dict[str, Section]:
    sections = {}
    headings = list(re.finditer(r"^##[ \t]+.*$", text, re.MULTILINE))
    for index, heading in enumerate(headings):
        match = HEADING_RE.fullmatch(heading.group().rstrip())
        if not match:
            continue
        key = match[1]
        if key != "Unreleased":
            key = normalize_version(key)
        if key in sections:
            raise ValueError(f"CHANGELOG.md: повторная секция [{key}]")
        end = headings[index + 1].start() if index + 1 < len(headings) else len(text)
        lines = text[heading.end():end].splitlines()
        content = [i for i, line in enumerate(lines) if line.strip()]
        body = ""
        if any(not re.fullmatch(r"###(?:\s+.*)?|[-*]", lines[i].strip()) for i in content):
            body = "\n".join(lines[content[0]:content[-1] + 1])
        sections[key] = Section(heading.start(), end, body)
    return sections


def prepare_changelog(path: Path, version: str, allow_empty: bool) -> tuple[str, bytes | None]:
    raw = path.read_bytes()
    newline = "\r\n" if b"\r\n" in raw else "\n"
    text = raw.decode("utf-8-sig").replace("\r\n", "\n")
    sections = parse_changelog(text)
    existing = sections.get(version)
    if existing and existing.notes:
        return f"использовать готовую секцию [{version}]", None
    pending = sections.get("Unreleased")
    if not pending or not pending.notes:
        if allow_empty:
            return "пропустить заметки (--allow-empty-notes)", None
        raise ValueError(
            f"CHANGELOG.md: нет заметок в [{version}] и [Unreleased]. "
            "Добавьте изменения или укажите --allow-empty-notes для технического хотфикса."
        )

    date = datetime.now(timezone.utc).date().isoformat()
    target = f"[{version}] - {date}"
    # Replace an empty placeholder even if it wasn't directly below Unreleased.
    replacement = f"## [Unreleased]\n\n## {target}\n\n{pending.notes}\n\n"
    edits = [(pending.start, pending.end, replacement)]
    if existing:
        edits.append((existing.start, existing.end, ""))
    for start, end, value in sorted(edits, reverse=True):
        text = text[:start] + value + text[end:]
    updated = (text.rstrip("\n") + "\n").replace("\n", newline)
    return f"перенос [Unreleased] -> {target}", updated.encode("utf-8")


def release_notes(path: Path, version: str, override: str) -> str:
    if override.strip():
        return override.replace("\r\n", "\n").replace("\r", "\n").strip()
    section = parse_changelog(path.read_text(encoding="utf-8-sig")).get(version)
    return section.notes if section and section.notes else f"Xeoncraft v{version} для Windows."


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
            "Сначала закоммитьте изменения или уберите их в stash.\n"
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
    changelog = root / "CHANGELOG.md"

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
    parser.add_argument("--allow-empty-notes", action="store_true", help="Разрешить выпуск без заметок")
    parser.add_argument("--write-notes", type=Path, help="Только записать заметки для GitHub Actions в файл")
    args = parser.parse_args()
    if args.write_notes and (not args.version or args.dry_run):
        parser.error("--write-notes требует версию и несовместим с --dry-run")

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
        if args.write_notes:
            notes = release_notes(changelog, version, os.environ.get("RELEASE_NOTES", ""))
            args.write_notes.write_bytes(notes.encode("utf-8"))
            return 0

        if version == current:
            raise ValueError(f"Версия уже равна {current}. Укажите новую версию.")

        action, updated = prepare_changelog(changelog, version, args.allow_empty_notes)
        if not args.dry_run:
            ensure_clean_worktree(root)
        branch = current_branch(root)
        cargo_bin, cargo_env = find_cargo(root)
        ensure_tag_free(root, tag, check_remote=not args.no_push)

        if args.dry_run:
            print(f"[dry-run] Текущая версия: {current} -> новая версия: {version}")
            print(f"[dry-run] Ветка: {branch}, тег: {tag}")
            print(f"[dry-run] CHANGELOG.md: {action}")
            print("[dry-run] Для выпуска потребуется чистая рабочая копия.")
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
        if updated is not None:
            changelog.write_bytes(updated)

        print("Создаём коммит и тег...")
        run(
            ["git", "add", str(cargo_toml), str(cargo_lock), str(package_json), str(changelog)],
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
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as exc:
        print(f"Ошибка: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
