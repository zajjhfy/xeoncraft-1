"""Issue a one-time Xeoncraft login code for an account (local Compose or remote VPS)."""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import uuid


DEFAULT_NICK = "zajjhfy"
DEFAULT_TTL_MINUTES = 15
DEFAULT_VPS_HOST = "xeoncraft.tech"
DEFAULT_VPS_USER = "root"
DEFAULT_VPS_PORT = 22
DEFAULT_VPS_DIR = "/opt/xeoncraft"

MIN_TTL_MINUTES = 1
MAX_TTL_MINUTES = 43_200
NICKNAME_RE = re.compile(r"^[A-Za-z0-9_]{3,32}$")
CODE_RE = re.compile(r"^[A-Za-z0-9_-]{20,128}$")

TARGET_ALIASES = {
    "local": "local",
    "l": "local",
    "1": "local",
    "server": "server",
    "vps": "server",
    "remote": "server",
    "prod": "server",
    "s": "server",
    "2": "server",
}


def normalize_nickname(raw: str) -> str:
    nick = raw.strip()
    if not NICKNAME_RE.fullmatch(nick):
        raise ValueError(
            f"Некорректный ник '{raw}'. Ожидаются 3–32 символа: латинские буквы, цифры или '_'."
        )
    return nick.lower()


def validate_ttl(value: int) -> int:
    if not (MIN_TTL_MINUTES <= value <= MAX_TTL_MINUTES):
        raise ValueError(
            f"Срок действия кода должен быть от {MIN_TTL_MINUTES} до {MAX_TTL_MINUTES} минут."
        )
    return value


def validate_code(raw: str) -> str:
    code = raw.strip()
    if not CODE_RE.fullmatch(code):
        raise RuntimeError("Сервер вернул неожиданный формат кода доступа.")
    return code


def validate_uuid(raw: str) -> str:
    value = raw.strip()
    try:
        return str(uuid.UUID(value))
    except ValueError as exc:
        raise RuntimeError(f"Некорректный UUID пользователя: {value!r}") from exc


def choose_target(host: str, user: str) -> str:
    endpoint = format_ssh_target(host, user)
    print("Где выдать код доступа?")
    print("  1. Локальный сервер (Docker Compose в этом репозитории)")
    print(f"  2. Серверный VPS ({endpoint})")
    while True:
        try:
            choice = input("Выберите [1/2]: ").strip().lower()
        except EOFError as exc:
            raise ValueError(
                "Не указан режим запуска. Передайте аргумент 'local' или 'server'."
            ) from exc
        if choice in TARGET_ALIASES:
            return TARGET_ALIASES[choice]
        print("Введите 1 (local) или 2 (server).")


def format_ssh_target(host: str, user: str) -> str:
    host = host.strip()
    user = user.strip()
    if not host:
        raise ValueError("Не указан адрес VPS (--host / XEON_VPS_HOST).")
    if "@" in host or not user or user == "-":
        return host
    return f"{user}@{host}"


def build_compose_cmd(env_file: str | None, project_name: str | None) -> list[str]:
    cmd = ["docker", "compose"]
    if env_file:
        cmd.extend(["--env-file", env_file])
    if project_name:
        cmd.extend(["--project-name", project_name])
    return cmd


def parse_users(output: str) -> list[tuple[str, str, str, str]]:
    users: list[tuple[str, str, str, str]] = []
    for line in output.splitlines():
        line = line.rstrip("\r")
        if not line:
            continue
        parts = line.split("\t")
        if len(parts) != 4:
            raise RuntimeError(f"Неожиданный формат вывода 'xeoncraft-admin users': {line!r}")
        users.append((parts[0], parts[1], parts[2], parts[3]))
    return users


def find_user(users: list[tuple[str, str, str, str]], nick: str) -> tuple[str, str, str, str]:
    matches = [u for u in users if u[2].lower() == nick]
    if not matches:
        available = ", ".join(u[2] for u in users) or "(список пуст)"
        raise RuntimeError(
            f"Аккаунт с ником '{nick}' не найден. Доступные ники: {available}"
        )
    if len(matches) > 1:
        ids = ", ".join(u[0] for u in matches)
        raise RuntimeError(
            f"Найдено несколько аккаунтов с ником '{nick}' ({ids})."
        )
    user_id = validate_uuid(matches[0][0])
    return (user_id, matches[0][1], matches[0][2], matches[0][3])


def issue_local(
    root: Path,
    nick: str,
    ttl_minutes: int,
    *,
    env_file: str | None,
    project_name: str | None,
    dry_run: bool,
) -> tuple[str, str]:
    if not shutil.which("docker"):
        raise RuntimeError("Не найден docker в PATH.")
    compose = build_compose_cmd(env_file, project_name)
    users_cmd = [*compose, "exec", "-T", "server", "xeoncraft-admin", "users"]
    if dry_run:
        issue_cmd = [
            *compose,
            "exec",
            "-T",
            "server",
            "xeoncraft-admin",
            "login-code",
            "create",
            "--user-id",
            f"<uuid:{nick}>",
            "--ttl-minutes",
            str(ttl_minutes),
        ]
        print(f"[dry-run] cwd: {root}")
        print(f"[dry-run] {' '.join(users_cmd)}")
        print(f"[dry-run] {' '.join(issue_cmd)}")
        return ("", "")

    users_res = subprocess.run(
        users_cmd,
        cwd=root,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if users_res.returncode != 0:
        raise RuntimeError(
            "Не удалось получить список пользователей локального сервера. "
            "Проверьте, что стек запущен (docker compose ps / docker compose up -d --wait)."
        )

    user_id, _, _, _ = find_user(parse_users(users_res.stdout), nick)
    issue_cmd = [
        *compose,
        "exec",
        "-T",
        "server",
        "xeoncraft-admin",
        "login-code",
        "create",
        "--user-id",
        user_id,
        "--ttl-minutes",
        str(ttl_minutes),
    ]
    code_res = subprocess.run(
        issue_cmd,
        cwd=root,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if code_res.returncode != 0:
        raise RuntimeError(
            f"Не удалось выдать код доступа для '{nick}' ({user_id})."
        )
    return (user_id, validate_code(code_res.stdout))


def build_remote_script(remote_dir: str, nick: str, ttl_minutes: int) -> str:
    quoted_dir = shlex.quote(remote_dir)
    quoted_nick = shlex.quote(nick)
    return (
        "set -eu\n"
        f"cd {quoted_dir}\n"
        "users_out=$(docker compose exec -T server xeoncraft-admin users </dev/null)\n"
        f"user_id=$(printf '%s\\n' \"$users_out\" | awk -F '\\t' -v nick={quoted_nick} '\n"
        "  BEGIN { count = 0 }\n"
        "  { gsub(/\\r$/, \"\", $3) }\n"
        "  tolower($3) == nick { id = $1; count++ }\n"
        "  END {\n"
        "    if (count == 0) exit 3\n"
        "    if (count > 1) exit 4\n"
        "    print id\n"
        "  }\n"
        "')\n"
        f"code=$(docker compose exec -T server xeoncraft-admin login-code create --user-id \"$user_id\" --ttl-minutes {ttl_minutes} </dev/null)\n"
        "printf '%s\\t%s\\n' \"$user_id\" \"$code\"\n"
    )


def issue_remote(
    nick: str,
    ttl_minutes: int,
    *,
    host: str,
    user: str,
    port: int,
    ssh_key: str | None,
    remote_dir: str,
    dry_run: bool,
) -> tuple[str, str]:
    ssh_bin = shutil.which("ssh")
    if not ssh_bin:
        raise RuntimeError("Не найден ssh в PATH.")
    if not (1 <= port <= 65535):
        raise ValueError(f"Некорректный SSH-порт: {port}.")
    if ssh_key:
        key_path = Path(ssh_key).expanduser()
        if not key_path.is_file():
            raise RuntimeError(f"SSH-ключ не найден: {key_path}")
        ssh_key = str(key_path)

    target = format_ssh_target(host, user)
    remote_script = build_remote_script(remote_dir, nick, ttl_minutes)
    ssh_cmd = [
        ssh_bin,
        "-p",
        str(port),
        "-o",
        "ConnectTimeout=15",
    ]
    if ssh_key:
        ssh_cmd.extend(["-i", ssh_key])
    ssh_cmd.extend([target, "sh -s"])

    if dry_run:
        display = subprocess.list2cmdline(ssh_cmd) if os.name == "nt" else shlex.join(ssh_cmd)
        print(f"[dry-run] {display}")
        print("[dry-run] remote sh script:")
        for line in remote_script.splitlines():
            print(f"  {line}")
        return ("", "")

    # Send LF-only bytes via stdin and keep stderr attached for SSH host-key/passphrase prompts.
    res = subprocess.run(
        ssh_cmd,
        input=remote_script.encode("utf-8"),
        stdout=subprocess.PIPE,
        check=False,
    )
    if res.returncode == 3:
        raise RuntimeError(f"На VPS ({target}) аккаунт с ником '{nick}' не найден.")
    if res.returncode == 4:
        raise RuntimeError(f"На VPS ({target}) найдено несколько аккаунтов с ником '{nick}'.")
    if res.returncode != 0:
        raise RuntimeError(
            f"Не удалось получить код с VPS ({target}), код завершения SSH: {res.returncode}."
        )

    line = res.stdout.decode("utf-8", errors="replace").strip()
    parts = line.split("\t")
    if len(parts) != 2:
        raise RuntimeError("VPS вернул неожиданный формат ответа.")
    return (validate_uuid(parts[0]), validate_code(parts[1]))


def copy_to_clipboard(text: str) -> bool:
    candidates: list[list[str]]
    if os.name == "nt":
        candidates = [["clip"]]
    elif sys.platform == "darwin":
        candidates = [["pbcopy"]]
    else:
        candidates = [
            ["wl-copy"],
            ["xclip", "-selection", "clipboard"],
            ["xsel", "--clipboard", "--input"],
        ]

    payload = text.encode("ascii")
    for cmd in candidates:
        if not shutil.which(cmd[0]):
            continue
        try:
            res = subprocess.run(
                cmd,
                input=payload,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )
            if res.returncode == 0:
                return True
        except OSError:
            continue
    return False


def env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        return int(raw.strip())
    except ValueError as exc:
        raise ValueError(f"Переменная {name} должна быть целым числом, получено: {raw!r}") from exc


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    try:
        default_port = env_int("XEON_VPS_PORT", DEFAULT_VPS_PORT)
    except ValueError as exc:
        print(f"Ошибка: {exc}", file=sys.stderr)
        return 1

    parser = argparse.ArgumentParser(
        description="Выдать одноразовый код доступа Xeoncraft для локального стека или VPS."
    )
    parser.add_argument(
        "target",
        nargs="?",
        choices=["local", "server", "vps", "remote", "prod", "l", "s"],
        help="Где выдать код: local (локальный Docker) или server (VPS по SSH). Без аргумента — интерактивный выбор.",
    )
    parser.add_argument(
        "--nick",
        default=os.environ.get("XEON_LOGIN_NICK", DEFAULT_NICK),
        help=f"Ник аккаунта (по умолчанию: {DEFAULT_NICK}, env: XEON_LOGIN_NICK)",
    )
    parser.add_argument(
        "--ttl-minutes",
        type=int,
        default=DEFAULT_TTL_MINUTES,
        help=f"Срок действия кода в минутах, 1–43200 (по умолчанию: {DEFAULT_TTL_MINUTES})",
    )
    parser.add_argument(
        "--host",
        default=os.environ.get("XEON_VPS_HOST", DEFAULT_VPS_HOST),
        help=f"Хост или SSH-алиас VPS (по умолчанию: {DEFAULT_VPS_HOST}, env: XEON_VPS_HOST)",
    )
    parser.add_argument(
        "--user",
        default=os.environ.get("XEON_VPS_USER", DEFAULT_VPS_USER),
        help=f"SSH-пользователь VPS; '-' для SSH-алиаса без user@ (по умолчанию: {DEFAULT_VPS_USER}, env: XEON_VPS_USER)",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=default_port,
        help=f"SSH-порт VPS (по умолчанию: {DEFAULT_VPS_PORT}, env: XEON_VPS_PORT)",
    )
    parser.add_argument(
        "--ssh-key",
        default=os.environ.get("XEON_VPS_SSH_KEY") or None,
        help="Путь к приватному SSH-ключу для VPS (env: XEON_VPS_SSH_KEY)",
    )
    parser.add_argument(
        "--remote-dir",
        default=os.environ.get("XEON_VPS_DIR", DEFAULT_VPS_DIR),
        help=f"Каталог стека на VPS (по умолчанию: {DEFAULT_VPS_DIR}, env: XEON_VPS_DIR)",
    )
    parser.add_argument(
        "--env-file",
        help="Файл .env для локального docker compose (опционально)",
    )
    parser.add_argument(
        "--project-name",
        help="Имя проекта для локального docker compose (опционально)",
    )
    parser.add_argument(
        "--no-copy",
        action="store_true",
        help="Не копировать выданный код в буфер обмена",
    )
    parser.add_argument(
        "-q",
        "--quiet",
        action="store_true",
        help="Вывести в stdout только сам код доступа",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Показать команды без выполнения",
    )
    args = parser.parse_args()

    try:
        nick = normalize_nickname(args.nick)
        ttl_minutes = validate_ttl(args.ttl_minutes)
        target = TARGET_ALIASES[args.target] if args.target else choose_target(args.host, args.user)

        if target == "local":
            if not args.quiet and not args.dry_run:
                print(f"Выдаю локальный код доступа для '{nick}'...", file=sys.stderr)
            user_id, code = issue_local(
                root,
                nick,
                ttl_minutes,
                env_file=args.env_file,
                project_name=args.project_name,
                dry_run=args.dry_run,
            )
            label = "локальный"
        else:
            endpoint = format_ssh_target(args.host, args.user)
            if not args.quiet and not args.dry_run:
                print(f"Выдаю серверный код доступа для '{nick}' ({endpoint})...", file=sys.stderr)
            user_id, code = issue_remote(
                nick,
                ttl_minutes,
                host=args.host,
                user=args.user,
                port=args.port,
                ssh_key=args.ssh_key,
                remote_dir=args.remote_dir,
                dry_run=args.dry_run,
            )
            label = f"серверный ({endpoint})"

        if args.dry_run:
            return 0

        copied = False if args.no_copy else copy_to_clipboard(code)
        if args.quiet:
            print(code)
        else:
            print()
            print(f"Аккаунт:  {nick} ({user_id})")
            print(f"Источник: {label}")
            print(f"Действует: {ttl_minutes} мин (одноразовый)")
            print(f"Код доступа: {code}")
            if copied:
                print("Скопировано в буфер обмена.")
        return 0
    except KeyboardInterrupt:
        print("\nОтменено.", file=sys.stderr)
        return 130
    except (ValueError, RuntimeError, OSError) as exc:
        print(f"Ошибка: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
