"""Rehearse a cutover between two disposable Compose projects on the same runner."""

import argparse
import base64
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import time
import urllib.error
from urllib.parse import urlencode
import uuid

from smoke import Client, ORIGIN, REDEEM, receive
from transfer import backup, restore


def compose(project):
    return ["docker", "compose", "--env-file", "deploy/.env.ci", "--project-name", project]


def run(project, *args, env=None):
    subprocess.run([*project, *args], env=env, check=True, timeout=200)


def admin(project, *args):
    return subprocess.check_output(
        [*project, "exec", "-T", "server", "xeoncraft-admin", *args], text=True, timeout=15,
    ).strip()


def bearer(token):
    return {"Origin": ORIGIN, "Authorization": "Bearer " + token}


def verify_migration(source, target, url, ca_file):
    assert not subprocess.check_output([*target, "ps", "-a", "-q"]).strip(), "Use a fresh destination project"
    current = Client(url, ca_file)
    original, _ = current.request("GET", "/api/v1/server", 200)

    def register(name, address):
        grant, _ = current.request("POST", REDEEM, 200,
                                   headers={"Origin": ORIGIN, "X-Forwarded-For": address}, body={
                                       "purpose": "registration", "nickname": "ci_" + uuid.uuid4().hex[:16],
                                       "display_name": name,
                                       "code": admin(source, "invite", "create"),
                                   })
        return bearer(grant["token"])

    writer = register("Migration Writer", "100.64.20.1")
    reader = register("Migration Reader", "100.64.20.2")
    writer_screen, _ = current.request("GET", "/api/v1/bootstrap", 200, headers=writer)
    user_id = writer_screen["user"]["id"]
    admin(source, "set-role", "--user-id", user_id, "--role", "admin")
    current.request("POST", "/api/v1/profile", 200, headers=writer, body={
        "display_name": "Migration Writer", "status": "Ready to move", "bio": "Profile before migration",
    })
    channel_id = next(channel["id"] for channel in writer_screen["channels"] if channel["kind"] == "text")
    route = f"/api/v1/channels/{channel_id}/messages"
    png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQ+c8IAAKHAS2xtUYIAAAAAElFTkSuQmCC"
    draft = {"client_message_id": str(uuid.uuid4()), "body": "before migration", "images": [png]}
    recorded, _ = current.request("POST", route, 201, headers=writer, body=draft)
    image_id = recorded["images"][0]["id"]
    image_route = f"/api/v1/message-images/{image_id}"
    # Sending changes the writer's read cursor and the reader's unread count.
    writer_screen, _ = current.request("GET", "/api/v1/bootstrap", 200, headers=writer)
    reader_screen, _ = current.request("GET", "/api/v1/bootstrap", 200, headers=reader)
    assert writer_screen["user"]["role"] == "admin" and writer_screen["user"]["bio"] == "Profile before migration"
    history, _ = current.request("GET", route, 200, headers=reader)
    current.request("POST", "/api/v1/auth/logout", 204, headers=writer)

    with TemporaryDirectory(prefix="xeoncraft-cutover-") as directory:
        snapshot = Path(directory) / "server.sqlite3"
        target_ca = Path(directory) / "root.crt"
        run(source, "stop", "server")
        backup(source, snapshot)
        run(source, "down")  # Keep the source volumes for rollback.

        run(target, "build", "server")
        restore(target, snapshot)
        direct = {**os.environ, "CADDY_INGRESS": "direct", "CADDY_SITE": "https://localhost",
                  "CADDY_HTTPS_PORT": "8080"}
        run(target, "up", "-d", "--wait", "--wait-timeout", "120", env=direct)
        for attempt in range(20):
            try:
                subprocess.run([*target, "cp", "caddy:/data/caddy/pki/authorities/local/root.crt", str(target_ca)],
                               env=direct, check=True, timeout=10, capture_output=True)
                recovered = Client(url, target_ca)
                recovered.request("GET", "/health/ready", 204)
                break
            except (subprocess.CalledProcessError, urllib.error.URLError, OSError):
                if attempt == 19:
                    raise
                time.sleep(1)

        assert recovered.request("GET", "/api/v1/server", 200)[0] == original
        assert recovered.request("GET", "/api/v1/bootstrap", 200, headers=reader)[0] == reader_screen
        assert recovered.request("GET", route, 200, headers=reader)[0] == history
        restored_image, restored_image_headers = recovered.request("GET", image_route, 200, headers=reader)
        assert restored_image == base64.b64decode(png)
        assert restored_image_headers["Content-Type"] == "image/png"
        recovered.request("GET", "/api/v1/bootstrap", 401, headers=writer)

        # Direct ingress uses the socket peer, even if a trusted-proxy header is forged.
        bad_login = {"purpose": "device_login", "code": "invalid"}
        recovered.request("POST", REDEEM, 400, headers={"Origin": ORIGIN}, body=bad_login)
        code = admin(target, "login-code", "create", "--user-id", user_id)
        logged_in, _ = recovered.request("POST", REDEEM, 200, headers={"Origin": ORIGIN},
                                        body={"purpose": "device_login", "code": code})
        _, limited = recovered.request("POST", REDEEM, 429, headers={
            "Origin": ORIGIN, "X-Forwarded-For": "100.64.20.9", "X-Real-IP": "100.64.20.9",
        }, body=bad_login)
        assert int(limited["Retry-After"]) > 0
        new_writer = bearer(logged_in["token"])
        assert recovered.request("GET", "/api/v1/bootstrap", 200, headers=new_writer)[0] == writer_screen
        assert recovered.request("POST", route, 200, headers=new_writer, body=draft)[0] == recorded
        with recovered.subscribed(reader["Authorization"].removeprefix("Bearer ")) as socket:
            receive(socket, "voice.snapshot", lambda frame: not frame["snapshot"]["stale"], timeout=15)
            new_message, _ = recovered.request("POST", route, 201, headers=new_writer, body={
                "client_message_id": str(uuid.uuid4()), "body": "after migration",
            })
            assert new_message["seq"] == str(int(history["snapshot_seq"]) + 1)
            assert receive(socket, "message.created")["message"] == new_message
            catch_up, _ = recovered.request("GET", route + "?after=" + history["snapshot_seq"],
                                            200, headers=reader)
            assert catch_up["messages"] == [new_message]
        voice_id = next(channel["id"] for channel in reader_screen["channels"] if channel["kind"] == "voice")
        voice, _ = recovered.request("POST", f"/api/v1/channels/{voice_id}/voice-token", 200, headers=reader)
        query = urlencode({"access_token": voice["token"], "protocol": 15})
        with recovered.socket(ORIGIN, "/rtc?" + query) as signal:
            assert signal.recv(timeout=5)
    print("Cutover smoke passed: server_id, profiles, roles, sessions, channels, history, replay, seq and WSS.")
    print("RoomService and LiveKit signaling are reachable on the restored stack.")
    print("Direct HTTPS ingress passed: forged proxy headers did not bypass the rate limiter.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, help="Disposable running Compose project with the CI settings")
    parser.add_argument("--target", required=True, help="Separate disposable Compose project with empty volumes")
    parser.add_argument("--ca-file", required=True)
    parser.add_argument("--base-url", default="https://localhost:18080")
    args = parser.parse_args()
    if args.source == args.target:
        parser.error("Use different source and target projects")
    verify_migration(compose(args.source), compose(args.target), args.base_url, args.ca_file)
