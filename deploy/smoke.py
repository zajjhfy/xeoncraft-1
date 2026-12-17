"""Check access and text chat through HTTPS and WSS on the CI loopback listener."""

import argparse
import base64
import json
import ssl
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from contextlib import contextmanager

from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.sync.client import connect


ORIGIN = "https://tauri.localhost"
REDEEM = "/api/v1/auth/redeem"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Client:
    def __init__(self, base_url, ca_file):
        self.base_url = base_url.rstrip("/")
        self.ws_origin = "wss://" + self.base_url.removeprefix("https://")
        self.ssl_context = ssl.create_default_context(cafile=ca_file)
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            NoRedirect(),
            urllib.request.HTTPSHandler(context=self.ssl_context),
        )

    def socket(self, origin, path="/api/v1/ws"):
        return connect(self.ws_origin + path, ssl=self.ssl_context, origin=origin, proxy=None,
                       ping_interval=None, close_timeout=2)

    @contextmanager
    def subscribed(self, token):
        with self.socket(ORIGIN) as stream:
            stream.send(json.dumps({"type": "auth", "token": token}))
            assert json.loads(stream.recv(timeout=5)) == {"type": "ready"}
            yield stream

    def request(self, method, path, status, *, headers=None, body=None):
        headers = dict(headers or {})
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(self.base_url + path, data=data, headers=headers, method=method)
        try:
            response = self.opener.open(request, timeout=10)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            if response.code != status:
                route = urllib.parse.urlsplit(path).path
                raise AssertionError(f"{method} {route}: expected {status}, got {response.code}")
            payload = response.read()
            if response.headers.get_content_type() == "application/json":
                return json.loads(payload), response.headers
            return payload or None, response.headers


def receive(stream, kind, predicate=lambda frame: True, timeout=8):
    deadline = time.monotonic() + timeout
    while (remaining := deadline - time.monotonic()) > 0:
        frame = json.loads(stream.recv(timeout=remaining))
        if frame["type"] == "ping":
            stream.send(json.dumps({"type": "pong", "id": frame["id"]}))
        elif frame["type"] == kind and predicate(frame):
            return frame
    raise AssertionError(f"Missing event {kind}")


def smoke(base_url, ca_file, admin, restart=None, restart_livekit=None, logs=None):
    client = Client(base_url, ca_file)
    request, socket, subscribed = client.request, client.socket, client.subscribed
    try:
        with socket("https://other.invalid"):
            raise AssertionError("Unexpected upgrade for a foreign Origin")
    except InvalidStatus as error:
        assert error.response.status_code == 403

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
        "purpose": "registration", "nickname": "ci_" + uuid.uuid4().hex[:16], "display_name": "CI Test",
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
    assert screen["user"]["nickname"] == registration["nickname"] and screen["user"]["role"] == "member"
    user_id = screen["user"]["id"]
    reader, _ = request("POST", REDEEM, 200,
                        headers={**guest, "X-Forwarded-For": "100.64.10.3"}, body={
                            "purpose": "registration", "nickname": "ci_" + uuid.uuid4().hex[:16], "display_name": "CI Reader",
                            "code": issue("invite", "create", "--uses", "1"),
                        })
    saved, _ = request("POST", "/api/v1/profile", 200, headers=bearer, body={
        "display_name": "CI Test", "status": "Ready", "bio": "Smoke profile",
    })
    assert saved["nickname"] == registration["nickname"] and saved["status"] == "Ready"
    issue("set-role", "--user-id", user_id, "--role", "admin")
    reader_bearer = {
        "Origin": ORIGIN, "Authorization": "Bearer " + reader["token"],
    }
    shared, _ = request("GET", f"/api/v1/users/{user_id}", 200, headers=reader_bearer)
    assert shared["role"] == "admin" and shared["bio"] == "Smoke profile"
    request("GET", "/api/v1/users", 401, headers={"Origin": ORIGIN})
    members, _ = request("GET", "/api/v1/users", 200, headers=bearer)
    member_by_name = {member["display_name"]: member for member in members}
    assert member_by_name["CI Test"]["status"] == "Ready"
    assert member_by_name["CI Test"]["nickname"] == registration["nickname"]
    assert "status" not in member_by_name["CI Reader"]
    reader_screen, _ = request("GET", "/api/v1/bootstrap", 200, headers=reader_bearer)
    reader_id = reader_screen["user"]["id"]
    with subscribed(reader["token"]) as observer:
        initial = receive(observer, "presence.snapshot")
        assert reader_id in initial["online_user_ids"]
        assert user_id not in initial["online_user_ids"]
        with subscribed(first["token"]) as participant:
            joined = receive(observer, "presence.snapshot", lambda frame: user_id in frame["online_user_ids"])
            assert reader_id in joined["online_user_ids"]
            assert joined["activity"][user_id] == "online"
            participant.send(json.dumps({"type": "presence.set_idle", "idle": True}))
            receive(observer, "presence.snapshot", lambda frame: frame["activity"].get(user_id) == "away")
            participant.send(json.dumps({"type": "presence.set_idle", "idle": False}))
            receive(observer, "presence.snapshot", lambda frame: frame["activity"].get(user_id) == "online")
            participant.send(json.dumps({"type": "presence.set_mode", "mode": "do_not_disturb"}))
            dnd = receive(observer, "presence.snapshot",
                          lambda frame: frame["activity"].get(user_id) == "do_not_disturb")
            assert dnd["own_mode"] == "online"
            participant.send(json.dumps({"type": "presence.set_mode", "mode": "invisible"}))
            hidden = receive(observer, "presence.snapshot", lambda frame: user_id not in frame["online_user_ids"])
            assert user_id not in hidden["activity"] and hidden["own_mode"] == "online"
            with subscribed(first["token"]) as second_device:
                own = receive(second_device, "presence.snapshot")
                assert own["own_mode"] == "invisible" and user_id not in own["activity"]
            participant.send(json.dumps({"type": "presence.set_mode", "mode": "online"}))
            receive(observer, "presence.snapshot", lambda frame: frame["activity"].get(user_id) == "online")
        receive(observer, "presence.snapshot", lambda frame: user_id not in frame["online_user_ids"])
        for status in ("Updated live", ""):
            request("POST", "/api/v1/profile", 200, headers=bearer, body={
                "display_name": "CI Test", "status": status, "bio": "Smoke profile",
            })
            event = receive(observer, "member.updated", lambda frame: frame["member"]["id"] == user_id)
            assert event["member"]["nickname"] == registration["nickname"]
            assert event["member"].get("status") == (status or None)
            assert ("status" in event["member"]) == bool(status)
            assert event["profile"]["status"] == (status or None)
            assert event["profile"]["bio"] == "Smoke profile"
    text_id = next(channel["id"] for channel in screen["channels"] if channel["kind"] == "text")
    voice_id = next(channel["id"] for channel in screen["channels"] if channel["kind"] == "voice")
    channel = f"/api/v1/channels/{text_id}/messages"
    voice_path = f"/api/v1/channels/{voice_id}/voice-token"
    request("POST", voice_path, 401, headers={"Origin": ORIGIN})
    rejected, _ = request("POST", f"/api/v1/channels/{text_id}/voice-token", 403, headers=bearer)
    assert rejected["code"] == "CHANNEL_NOT_VOICE"
    voice, voice_headers = request("POST", voice_path, 200, headers=bearer)
    assert voice_headers["Cache-Control"] == "no-store"
    query = "?" + urllib.parse.urlencode({"access_token": voice["token"], "protocol": 15})
    success, cors = request("GET", "/rtc/validate" + query, 200, headers={"Origin": ORIGIN})
    assert success == b"success" and cors.get_all("Access-Control-Allow-Origin") == [ORIGIN]
    with socket(ORIGIN, "/rtc" + query) as signal:
        assert signal.recv(timeout=5)

    first_message = {"client_message_id": str(uuid.uuid4()), "body": "первое сообщение"}
    with subscribed(reader["token"]) as stream:
        fresh = receive(stream, "voice.snapshot", lambda frame: not frame["snapshot"]["stale"],
                        timeout=15)
        assert fresh["snapshot"]["observed_at"] is not None
        assert fresh["snapshot"]["rooms"] == [{"channel_id": voice_id, "participants": []}]
        created, _ = request("POST", channel, 201, headers=bearer, body=first_message)
        assert receive(stream, "message.created")["message"] == created

    request("GET", "/api/v1/channels", 401, headers={"Origin": ORIGIN})
    denied_channel, _ = request("POST", "/api/v1/channels", 403, headers=reader_bearer, body={
        "name": "От участника", "kind": "text",
    })
    assert denied_channel["code"] == "ADMIN_REQUIRED"
    with subscribed(reader["token"]) as crud_stream:
        admin_text, _ = request("POST", "/api/v1/channels", 201, headers=bearer, body={
            "name": "Новости", "kind": "text",
        })
        assert receive(crud_stream, "channel.created",
                       lambda frame: frame["channel"]["id"] == admin_text["id"])["channel"] == admin_text
        admin_voice, _ = request("POST", "/api/v1/channels", 201, headers=bearer, body={
            "name": "Игровая", "kind": "voice",
        })
        assert receive(crud_stream, "channel.created",
                       lambda frame: frame["channel"]["id"] == admin_voice["id"])["channel"] == admin_voice
        channels_list, _ = request("GET", "/api/v1/channels", 200, headers=reader_bearer)
        assert admin_text in channels_list and admin_voice in channels_list
        member_msg, _ = request("POST", f"/api/v1/channels/{admin_text['id']}/messages", 201,
                                headers=reader_bearer, body={
                                    "client_message_id": str(uuid.uuid4()), "body": "в новом текстовом",
                                })
        assert member_msg["seq"] == "1"
        assert receive(crud_stream, "message.created",
                       lambda frame: frame["message"]["id"] == member_msg["id"])["message"] == member_msg
        message_route = f"/api/v1/channels/{admin_text['id']}/messages"
        original_item = message_route + "/" + member_msg["id"]
        pins_route = f"/api/v1/channels/{admin_text['id']}/pins"
        admin_msg, _ = request("POST", message_route, 201, headers=bearer, body={
            "client_message_id": str(uuid.uuid4()), "body": "ответ участнику", "reply_to_id": member_msg["id"],
        })
        admin_item = message_route + "/" + admin_msg["id"]
        assert admin_msg["reply_to"]["status"] == "available"
        for headers, method, url, body in (
            (reader_bearer, "DELETE", admin_item, None),
            (reader_bearer, "PATCH", admin_item, {"body": "чужая правка"}),
            (bearer, "PATCH", original_item, {"body": "чужая правка"}),
        ):
            denied, _ = request(method, url, 403, headers=headers, body=body)
            assert denied["code"] == "MESSAGE_FORBIDDEN"
        edited, _ = request("PATCH", original_item, 200, headers=reader_bearer, body={"body": "исправлено"})
        assert edited["body"] == "исправлено" and edited["edited_at"]
        assert receive(crud_stream, "message.updated",
                       lambda frame: frame["message"]["id"] == edited["id"])["message"] == edited
        pinned, _ = request("POST", admin_item + "/pin", 200, headers=reader_bearer)
        assert pinned["pinned_by"]["id"] == reader_id
        assert pinned["reply_to"]["body"] == edited["body"]
        assert receive(crud_stream, "message.updated",
                       lambda frame: frame["message"]["id"] == admin_msg["id"])["message"] == pinned
        notice = receive(crud_stream, "message.created",
                         lambda frame: frame["message"].get("kind") == "pin_notice")["message"]
        assert notice["author"]["id"] == reader_id
        assert notice["reply_to"]["id"] == admin_msg["id"]
        assert notice["body"] == "CI Reader закрепляет сообщение"
        replay, _ = request("POST", admin_item + "/pin", 200, headers=bearer)
        assert replay == pinned
        pins, _ = request("GET", pins_route, 200, headers=bearer)
        assert pins == [pinned]
        request("DELETE", message_route + "/" + notice["id"], 204, headers=reader_bearer)
        assert receive(crud_stream, "message.deleted",
                       lambda frame: frame["message_id"] == notice["id"])["channel_id"] == admin_text["id"]
        pins, _ = request("GET", pins_route, 200, headers=bearer)
        assert pins == [pinned]
        unpinned, _ = request("DELETE", admin_item + "/pin", 200, headers=bearer)
        assert "pinned_at" not in unpinned
        assert receive(crud_stream, "message.updated",
                       lambda frame: frame["message"]["id"] == admin_msg["id"])["message"] == unpinned
        request("POST", original_item + "/pin", 200, headers=reader_bearer)
        request("DELETE", original_item, 204, headers=bearer)
        assert receive(crud_stream, "message.deleted",
                       lambda frame: frame["message_id"] == edited["id"])["channel_id"] == admin_text["id"]
        pins, _ = request("GET", pins_route, 200, headers=bearer)
        assert pins == []
        history_after_delete, _ = request("GET", message_route + "?after=0", 200, headers=reader_bearer)
        saved_reply, = [message for message in history_after_delete["messages"] if "kind" not in message]
        notices = [message for message in history_after_delete["messages"] if message.get("kind") == "pin_notice"]
        assert [message["reply_to"]["id"] for message in notices] == [edited["id"]]
        assert notices[0]["reply_to"]["status"] == "deleted"
        assert saved_reply["body"] == admin_msg["body"]
        assert saved_reply["reply_to"] == {"status": "deleted", "id": edited["id"]}
        reader_msg, _ = request("POST", message_route, 201, headers=reader_bearer, body={
            "client_message_id": str(uuid.uuid4()), "body": "своё сообщение",
        })
        request("DELETE", message_route + "/" + reader_msg["id"], 204, headers=reader_bearer)

        png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQ+c8IAAKHAS2xtUYIAAAAAElFTkSuQmCC"
        media_draft = {"client_message_id": str(uuid.uuid4()), "body": "", "images": [png]}
        media, _ = request("POST", message_route, 201, headers=bearer, body=media_draft)
        assert receive(crud_stream, "message.created",
                       lambda frame: frame["message"]["id"] == media["id"])["message"] == media
        image, = media["images"]
        assert (image["width"], image["height"]) == (1, 1)
        image_route = "/api/v1/message-images/" + image["id"]
        request("GET", image_route, 401, headers={"Origin": ORIGIN})
        contents, headers = request("GET", image_route, 200, headers=reader_bearer)
        assert contents == base64.b64decode(png)
        assert headers["Content-Type"] == "image/png" and headers["Cache-Control"] == "no-store"
        media_item = message_route + "/" + media["id"]
        reaction = {"emoji": "👍", "active": True}
        reacted, _ = request("POST", media_item + "/reactions", 200, headers=reader_bearer, body=reaction)
        assert reacted["reactions"] == [{"emoji": "👍", "user_ids": [reader_id]}]
        assert receive(crud_stream, "message.updated",
                       lambda frame: frame["message"]["id"] == media["id"])["message"] == reacted
        replay, _ = request("POST", message_route, 200, headers=bearer, body=media_draft)
        assert replay == reacted
        cleared, _ = request("POST", media_item + "/reactions", 200, headers=reader_bearer,
                             body={**reaction, "active": False})
        assert "reactions" not in cleared
        assert receive(crud_stream, "message.updated",
                       lambda frame: frame["message"]["id"] == media["id"])["message"] == cleared
        request("DELETE", media_item, 204, headers=bearer)
        request("GET", image_route, 404, headers=reader_bearer)
    new_voice_grant, _ = request("POST", f"/api/v1/channels/{admin_voice['id']}/voice-token",
                                 200, headers=reader_bearer)
    new_voice_query = "?" + urllib.parse.urlencode({"access_token": new_voice_grant["token"], "protocol": 15})
    new_voice_ok, _ = request("GET", "/rtc/validate" + new_voice_query, 200, headers={"Origin": ORIGIN})
    assert new_voice_ok == b"success"
    with socket(ORIGIN, "/rtc" + new_voice_query) as new_signal:
        assert new_signal.recv(timeout=5)
    with subscribed(reader["token"]) as voice_stream:
        updated_voice = receive(
            voice_stream, "voice.snapshot",
            lambda frame: not frame["snapshot"]["stale"]
            and any(room["channel_id"] == admin_voice["id"] for room in frame["snapshot"]["rooms"]),
            timeout=15,
        )
        assert any(room["channel_id"] == voice_id for room in updated_voice["snapshot"]["rooms"])

    # Verify CORS preflight, update, and delete on admin-created channels.
    for method in ("PATCH", "DELETE"):
        _, cors_ch = request("OPTIONS", f"/api/v1/channels/{admin_text['id']}", 200, headers={
            "Origin": ORIGIN,
            "Access-Control-Request-Method": method,
            "Access-Control-Request-Headers": "authorization,content-type",
        })
        assert cors_ch["Access-Control-Allow-Origin"] == ORIGIN
    denied_patch, _ = request("PATCH", f"/api/v1/channels/{admin_text['id']}", 403,
                              headers=reader_bearer, body={"name": "Запрещено"})
    assert denied_patch["code"] == "ADMIN_REQUIRED"
    denied_delete, _ = request("DELETE", f"/api/v1/channels/{admin_text['id']}", 403,
                               headers=reader_bearer)
    assert denied_delete["code"] == "ADMIN_REQUIRED"
    with subscribed(reader["token"]) as crud_stream:
        renamed_text, _ = request("PATCH", f"/api/v1/channels/{admin_text['id']}", 200,
                                  headers=bearer, body={"name": "Анонсы", "position": 5})
        assert receive(crud_stream, "channel.updated",
                       lambda frame: frame["channel"]["id"] == admin_text["id"])["channel"] == renamed_text
        renamed_voice, _ = request("PATCH", f"/api/v1/channels/{admin_voice['id']}", 200,
                                   headers=bearer, body={"name": "Комната 2"})
        assert receive(crud_stream, "channel.updated",
                       lambda frame: frame["channel"]["id"] == admin_voice["id"])["channel"] == renamed_voice
        request("DELETE", f"/api/v1/channels/{admin_text['id']}", 204, headers=bearer)
        assert receive(crud_stream, "channel.deleted",
                       lambda frame: frame["channel_id"] == admin_text["id"])["channel_id"] == admin_text["id"]
        request("DELETE", f"/api/v1/channels/{admin_voice['id']}", 204, headers=bearer)
        assert receive(crud_stream, "channel.deleted",
                       lambda frame: frame["channel_id"] == admin_voice["id"])["channel_id"] == admin_voice["id"]
    request("GET", f"/api/v1/channels/{admin_text['id']}/messages", 404, headers=reader_bearer)
    request("POST", f"/api/v1/channels/{admin_voice['id']}/voice-token", 404, headers=reader_bearer)
    with subscribed(reader["token"]) as voice_after_delete:
        cleaned_voice = receive(
            voice_after_delete, "voice.snapshot",
            lambda frame: not frame["snapshot"]["stale"]
            and all(room["channel_id"] != admin_voice["id"] for room in frame["snapshot"]["rooms"]),
            timeout=15,
        )
        assert any(room["channel_id"] == voice_id for room in cleaned_voice["snapshot"]["rooms"])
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
        with subscribed(reader["token"]) as stream:
            receive(stream, "voice.snapshot")
            stream.send(json.dumps({"type": "presence.set_mode", "mode": "invisible"}))
            receive(stream, "presence.snapshot", lambda frame: frame["own_mode"] == "invisible")
            restart()
            try:
                receive(stream, "message.created")
                raise AssertionError("Restarted server still delivered a frame on the old socket")
            except ConnectionClosed:
                pass
        installation, _ = request("GET", "/api/v1/server", 200)
        assert installation == info
        persisted, _ = request("GET", channel, 200, headers=bearer)
        assert persisted["messages"] == [created, second_message] and persisted["snapshot_seq"] == "2"
        during_disconnect, _ = request("POST", channel, 201, headers=bearer, body={
            "client_message_id": str(uuid.uuid4()), "body": "во время переподключения",
        })
        with subscribed(reader["token"]) as stream:
            own = receive(stream, "presence.snapshot")
            assert own["own_mode"] == "invisible" and reader_id not in own["activity"]
            stream.send(json.dumps({"type": "presence.set_mode", "mode": "online"}))
            recovered, _ = request("GET", channel + "?after=2", 200, headers=reader_bearer)
            assert recovered["messages"] == [during_disconnect] and recovered["snapshot_seq"] == "3"
            live, _ = request("POST", channel, 201, headers=bearer, body={
                "client_message_id": str(uuid.uuid4()), "body": "после переподключения",
            })
            assert receive(stream, "message.created")["message"] == live

    if restart_livekit:
        with subscribed(reader["token"]) as stream:
            fresh = receive(stream, "voice.snapshot", lambda frame: not frame["snapshot"]["stale"], timeout=15)
            with restart_livekit():
                stale = receive(stream, "voice.snapshot", lambda frame: frame["snapshot"]["stale"])
                assert stale["snapshot"]["rooms"] == fresh["snapshot"]["rooms"]
                assert stale["snapshot"]["observed_at"] == fresh["snapshot"]["observed_at"]
                available, _ = request("POST", channel, 201, headers=bearer, body={
                    "client_message_id": str(uuid.uuid4()), "body": "чат без LiveKit",
                })
                assert receive(stream, "message.created")["message"] == available
            receive(stream, "voice.snapshot", lambda frame: not frame["snapshot"]["stale"], timeout=15)

    code = issue("login-code", "create", "--user-id", user_id)
    second, _ = request("POST", REDEEM, 200, headers=guest, body={"purpose": "device_login", "code": code})
    session = {"Origin": ORIGIN, "Authorization": "Bearer " + second["token"]}
    restored, _ = request("GET", "/api/v1/bootstrap", 200, headers=session)
    assert restored["user"]["id"] == user_id

    request("POST", "/api/v1/auth/logout", 204, headers=bearer)
    request("GET", "/api/v1/bootstrap", 401, headers=bearer)
    records = issue("sessions", "--user-id", user_id).splitlines()
    session_id, = [line.split("\t")[0] for line in records if line.endswith("\t-")]
    with subscribed(second["token"]) as stream:
        issue("revoke-session", "--session-id", session_id)
        try:
            receive(stream, "message.created", timeout=20)
            raise AssertionError("Expected the revoked WebSocket session to close")
        except ConnectionClosed as error:
            assert error.rcvd is not None and error.rcvd.code == 4401
    request("GET", "/api/v1/bootstrap", 401, headers=session)
    print("HTTPS smoke passed: access, profiles, roles, member roster, channels, message send/replay/conflict, pagination.")
    print("WSS smoke passed: exact Origin, delivery between users, and CLI session revocation.")
    print("Message actions smoke passed: edit, reply, shared pins, own and admin deletion, and WSS updates.")
    print("Chat media smoke passed: image upload/download, reaction updates, and pin notice removal.")
    print("Application presence smoke passed: online, offline, idle, do not disturb, and private invisible mode.")
    print("Profile status smoke passed: live update and clear delivered to another account.")
    if logs:
        assert voice["token"] not in logs(), "A short-lived voice credential appeared in container logs"
    print("Voice smoke passed: scoped token, validated signaling, and initial RoomService snapshot.")
    if restart:
        print("Compose restart smoke passed: persisted messages, REST catch-up, and resumed WSS.")
    if restart_livekit:
        print("LiveKit outage smoke passed: stale presence, continued chat, and presence recovery.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", default="https://localhost:18080")
    parser.add_argument("--ca-file", required=True)
    parser.add_argument("--admin", help="Path to a local admin binary instead of Docker Compose")
    parser.add_argument("--project-name", help="Compose project containing the test server")
    parser.add_argument("--restart-server", action="store_true", help="Verify history across a Compose restart")
    parser.add_argument("--restart-livekit", action="store_true", help="Verify chat during a LiveKit outage")
    args = parser.parse_args()
    if args.admin and (args.restart_server or args.restart_livekit):
        parser.error("restart checks require Docker Compose")
    compose = ["docker", "compose", "--env-file", "deploy/.env.ci"]
    if args.project_name:
        compose += ["--project-name", args.project_name]
    admin = [args.admin] if args.admin else [*compose, "exec", "-T", "server", "xeoncraft-admin"]

    def restart_server():
        subprocess.run([*compose, "restart", "server"], check=True, timeout=60)
        subprocess.run([*compose, "up", "-d", "--no-deps", "--wait", "--wait-timeout", "60", "server"],
                       check=True, timeout=90)

    @contextmanager
    def restart_livekit():
        subprocess.run([*compose, "stop", "livekit"], check=True, timeout=60)
        try:
            yield
        finally:
            subprocess.run([*compose, "start", "livekit"], check=True, timeout=60)

    def logs():
        return subprocess.check_output([*compose, "logs", "--no-color"], text=True, timeout=15)

    smoke(args.base_url.rstrip("/"), args.ca_file, admin,
          restart_server if args.restart_server else None,
          restart_livekit if args.restart_livekit else None, None if args.admin else logs)
