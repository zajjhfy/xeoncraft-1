"""Check access and text chat through HTTPS on the CI loopback listener."""

import argparse
import json
import ssl
import subprocess
import urllib.error
import urllib.request
import uuid


ORIGIN = "https://tauri.localhost"
REDEEM = "/api/v1/auth/redeem"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def smoke(base_url, ca_file, admin, restart=None):
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        NoRedirect(),
        urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=ca_file)),
    )

    def request(method, path, status, *, headers=None, body=None):
        headers = dict(headers or {})
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(base_url + path, data=data, headers=headers, method=method)
        try:
            response = opener.open(request, timeout=10)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            if response.code != status:
                raise AssertionError(f"{method} {path}: expected {status}, got {response.code}")
            payload = response.read()
            return (json.loads(payload) if payload else None), response.headers

    def issue(*args):
        return subprocess.check_output([*admin, *args], text=True, timeout=15).strip()

    request("GET", "/health/ready", 204)
    info, _ = request("GET", "/api/v1/server", 200)
    assert set(info) == {"server_id", "protocol_version"} and info["protocol_version"] == 1
    uuid.UUID(info["server_id"])
    _, preflight = request("OPTIONS", "/api/v1/bootstrap", 200, headers={
        "Origin": ORIGIN,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization",
    })
    assert preflight["Access-Control-Allow-Origin"] == ORIGIN
    request("GET", "/rtc", 403, headers={"Origin": "https://other.invalid"})
    request("GET", "/twirp/livekit.RoomService/ListRooms", 404)

    registration = {
        "purpose": "registration", "display_name": "CI Test",
        "code": issue("invite", "create", "--uses", "1"),
    }
    host = {"Origin": ORIGIN, "X-Forwarded-For": "100.64.10.1"}
    guest = {"Origin": ORIGIN, "X-Forwarded-For": "100.64.10.2"}
    request("POST", REDEEM, 403, headers={**host, "Origin": "null"}, body=registration)
    _, _ = request("POST", REDEEM, 503, headers={
        "Origin": ORIGIN, "X-Real-IP": "100.64.10.2",
    }, body=registration)
    for _ in range(2):
        error, _ = request("POST", REDEEM, 400, headers=host, body={
            "purpose": "device_login", "code": "invalid",
        })
        assert error["code"] == "CODE_INVALID"
    _, limited = request("POST", REDEEM, 429, headers={
        **host, "X-Forwarded-For": "100.64.10.2, 100.64.10.1", "X-Real-IP": "100.64.10.2",
    }, body=registration)
    assert int(limited["Retry-After"]) > 0

    first, _ = request("POST", REDEEM, 200, headers=guest, body=registration)
    bearer = {"Origin": ORIGIN, "Authorization": "Bearer " + first["token"]}
    screen, _ = request("GET", "/api/v1/bootstrap", 200, headers=bearer)
    assert {channel["kind"] for channel in screen["channels"]} == {"text", "voice"}
    assert screen["user"]["display_name"] == "CI Test"
    user_id = screen["user"]["id"]
    text_id = next(channel["id"] for channel in screen["channels"] if channel["kind"] == "text")
    channel = f"/api/v1/channels/{text_id}/messages"
    first_message = {"client_message_id": str(uuid.uuid4()), "body": "первое сообщение"}
    created, _ = request("POST", channel, 201, headers=bearer, body=first_message)
    assert created["seq"] == "1"
    assert created["author"]["id"] == user_id
    replay, _ = request("POST", channel, 200, headers=bearer, body=first_message)
    assert replay == created
    conflict, _ = request("POST", channel, 409, headers=bearer, body={**first_message, "body": "изменено"})
    assert conflict["code"] == "MESSAGE_CONFLICT"
    second_message, _ = request("POST", channel, 201, headers=bearer, body={
        "client_message_id": str(uuid.uuid4()), "body": "второе сообщение",
    })
    latest, _ = request("GET", channel + "?limit=1", 200, headers=bearer)
    assert latest["messages"] == [second_message] and latest["next_before"] == "2"
    history, _ = request("GET", channel + "?before=2", 200, headers=bearer)
    assert history["messages"] == [created] and history["next_before"] is None
    catch_up, _ = request("GET", channel + "?after=0&until=1", 200, headers=bearer)
    assert catch_up["messages"] == [created] and catch_up["snapshot_seq"] == "1"
    if restart:
        restart()
        installation, _ = request("GET", "/api/v1/server", 200)
        assert installation == info
        persisted, _ = request("GET", channel, 200, headers=bearer)
        assert persisted["messages"] == [created, second_message] and persisted["snapshot_seq"] == "2"

    code = issue("login-code", "create", "--user-id", user_id)
    second, _ = request("POST", REDEEM, 200, headers=guest, body={"purpose": "device_login", "code": code})
    session = {"Origin": ORIGIN, "Authorization": "Bearer " + second["token"]}
    restored, _ = request("GET", "/api/v1/bootstrap", 200, headers=session)
    assert restored["user"]["id"] == user_id

    request("POST", "/api/v1/auth/logout", 204, headers=bearer)
    request("GET", "/api/v1/bootstrap", 401, headers=bearer)
    records = issue("sessions", "--user-id", user_id).splitlines()
    session_id, = [line.split("\t")[0] for line in records if line.endswith("\t-")]
    issue("revoke-session", "--session-id", session_id)
    request("GET", "/api/v1/bootstrap", 401, headers=session)
    print("HTTPS smoke passed: access, channels, message send/replay/conflict, pagination.")
    if restart:
        print("Messages, active session and server ID survived a Compose server restart.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", default="https://localhost:18080")
    parser.add_argument("--ca-file", required=True)
    parser.add_argument("--admin", help="Path to a local admin binary instead of Docker Compose")
    parser.add_argument("--project-name", help="Compose project containing the test server")
    parser.add_argument("--restart-server", action="store_true", help="Verify history across a Compose restart")
    args = parser.parse_args()
    if args.admin and args.restart_server:
        parser.error("--restart-server requires Docker Compose")
    compose = ["docker", "compose", "--env-file", "deploy/.env.ci"]
    if args.project_name:
        compose += ["--project-name", args.project_name]
    admin = [args.admin] if args.admin else [*compose, "exec", "-T", "server", "xeoncraft-admin"]

    def restart_server():
        subprocess.run([*compose, "restart", "server"], check=True, timeout=60)
        subprocess.run([*compose, "up", "-d", "--no-deps", "--wait", "--wait-timeout", "60", "server"],
                       check=True, timeout=90)

    smoke(args.base_url.rstrip("/"), args.ca_file, admin, restart_server if args.restart_server else None)
