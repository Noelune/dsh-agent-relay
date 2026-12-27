#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Check legacy broker responses, then exercise RelayClientV2 against a live Node broker.

Usage: python test/test_relay_client_v2.py <broker-url> <secret>
Exits 0 on a full send/pull/ack/reply round-trip, non-zero otherwise.
"""
from __future__ import annotations

import json
import sys
import threading
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "adapters" / "hermes"))

from relay_client_v2 import RelayClientV2, RelayError  # noqa: E402


def check_legacy_ask(alpha: RelayClientV2) -> None:
    fixture = json.loads((Path(__file__).parent / "fixtures" / "relay-v2-legacy.json").read_text(encoding="utf-8"))

    def respond(method, path, payload, **kwargs):
        return fixture[path]

    with patch.object(alpha, "_request", side_effect=respond) as request:
        result = alpha.ask("beta", "x1", timeout_seconds=2)
    calls = request.call_args_list
    assert [call.args[:2] for call in calls] == [("POST", path) for path in ("/v1/messages", "/v1/pull", "/v1/ack")]
    assert calls[1].args[2]["match_root_id"] == "r1"
    assert calls[2].args[2] == {"agent": "alpha", "message_id": "m2", "outcome": "completed"}
    assert result["ok"] is True and result["settled"] is True
    assert result["target_online"] is True and result["will_wake"] is False
    assert result["reply"] == "x2" and result["reply_message_id"] == "m2"
    assert result["settle_error"] is None


def check_lease_payloads(alpha: RelayClientV2) -> None:
    calls = []

    def respond(method, path, payload, **kwargs):
        calls.append((method, path, payload))
        if path == "/v1/lease/renew":
            return {"lease_until": 123}
        return {"ok": True}

    with patch.object(alpha, "_request", side_effect=respond):
        alpha.ack("m1", "completed", lease_token="x1")
        alpha.ack("m2", "retry", error="x2", lease_token="x2")
        assert alpha.renew_lease("m1", "x1", lease_seconds=300) == 123.0

    assert calls == [
        ("POST", "/v1/ack", {"agent": "alpha", "message_id": "m1", "outcome": "completed", "lease_token": "x1"}),
        ("POST", "/v1/ack", {"agent": "alpha", "message_id": "m2", "outcome": "retry", "error": "x2", "lease_token": "x2"}),
        ("POST", "/v1/lease/renew", {"agent": "alpha", "message_id": "m1", "lease_token": "x1", "lease_seconds": 300}),
    ]


def check_ask_forwards_lease_token() -> None:
    client = RelayClientV2("http://127.0.0.1", "alpha", "x1")
    client.send_request_detailed = lambda *args, **kwargs: {
        "message_id": "m1", "root_id": "r1", "target_online": True, "will_wake": False,
    }
    client.pull = lambda **kwargs: [{
        "message_id": "m2", "root_id": "r1", "kind": "reply", "body": "x2", "lease_token": "x2",
    }]
    seen = []

    def acknowledge(message_id, outcome, error="", lease_token=""):
        seen.append((message_id, outcome, error, lease_token))

    client.ack = acknowledge
    result = client.ask("beta", "x1", idempotency_key="x3", timeout_seconds=2)
    assert result["ok"] is True
    assert result["settled"] is True
    assert result["reply_message_id"] == "m2"
    assert seen == [("m2", "completed", "", "x2")]


def ask_with_ack_outcome(alpha: RelayClientV2, beta: RelayClientV2, label: str, failure: str | None = None) -> dict:
    original_ack = alpha.ack
    if failure:
        def failed_ack(*_args, **_kwargs):
            if failure == "transport":
                raise OSError("x1")
            raise RelayError("x1", status=int(failure), code="x1")

        alpha.ack = failed_ack

    result_box: dict[str, dict] = {}
    error_box: dict[str, BaseException] = {}

    def run_ask() -> None:
        try:
            result_box["value"] = alpha.ask(
                "beta", "x1", idempotency_key=f"py-ask:{label}",
                timeout_seconds=3, wait_offline=True,
            )
        except BaseException as exc:
            error_box["value"] = exc

    thread = threading.Thread(target=run_ask)
    thread.start()
    try:
        incoming = beta.pull(limit=5, wait_seconds=2)
        request = next((message for message in incoming if message.get("body") == "x1"), None)
        assert request, "beta did not receive the ask request"
        beta.send_reply(request, "x2", f"py-ask-reply:{label}")
        thread.join(5)
        assert not thread.is_alive(), "Python ask did not finish after the reply"
        assert not error_box, f"ask failed: {error_box['value']}"
        return result_box["value"]
    finally:
        alpha.ack = original_ack


def main() -> int:
    if len(sys.argv) < 3:
        print("usage: test_relay_client_v2.py <broker-url> <secret>", file=sys.stderr)
        return 2
    endpoint, secret = sys.argv[1], sys.argv[2]
    alpha = RelayClientV2(endpoint, "alpha", secret)
    beta = RelayClientV2(endpoint, "beta", secret)

    check_legacy_ask(alpha)
    check_lease_payloads(alpha)
    check_ask_forwards_lease_token()
    health = alpha.health()
    assert health.get("protocol_version") == 3, f"unexpected protocol_version: {health}"

    message_id = alpha.send_request(
        target="beta", body="cross-language review request", session_ref="alpha",
        idempotency_key="pyv2-integration:1", ttl_seconds=3600, execution_mode="read",
    )
    messages = beta.pull(limit=5)
    assert any(m["message_id"] == message_id for m in messages), "beta did not receive the request"
    beta.ack(message_id, "completed")
    status = alpha.status([message_id])
    assert status[0]["status"] == "completed", f"unexpected status: {status}"

    # Reply round-trip with topic inheritance.
    mid2 = alpha.send_request(
        target="beta", body="check edge", session_ref="sess-7", idempotency_key="pyv2-integration:2",
        ttl_seconds=3600, execution_mode="read", topic="edge",
    )
    incoming = [m for m in beta.pull(limit=5) if m["message_id"] == mid2][0]
    reply_id = beta.send_reply(incoming, "verified, no edge issue", f"reply:{mid2}")
    inbox = alpha.pull(limit=5)
    reply = [m for m in inbox if m["message_id"] == reply_id]
    assert reply and reply[0]["topic"] == "edge", "reply not delivered or topic not inherited"

    # v3 scheme: key-id signing + lease credentials + renewal against the
    # bilingual broker (mirrors the self-use Python clients).
    v3 = RelayClientV2(endpoint, "beta", secret, key_id="legacy")
    mid3 = alpha.send_request(
        target="beta", body="v3 lease probe", session_ref="alpha",
        idempotency_key="pyv2-integration:3", ttl_seconds=3600, execution_mode="read",
    )
    leased = [m for m in v3.pull(limit=5) if m["message_id"] == mid3][0]
    assert leased.get("lease_token"), "v3 pull must return a lease_token"
    lease_until = v3.renew_lease(mid3, leased["lease_token"], lease_seconds=300)
    assert lease_until > 0, "renew_lease must return the new lease_until"
    try:
        v3.ack(mid3, "completed", lease_token="forged")
        raise AssertionError("forged lease token must be rejected")
    except RelayError as err:
        # A caller must be able to branch on the failure without string-matching:
        # a dead lease is 409/lease_mismatch, not an unnamed error.
        assert err.status == 409, f"forged lease must be 409, got {err.status!r}"
        assert err.code == "lease_mismatch", f"unexpected code {err.code!r}"
    v3.ack(mid3, "completed", lease_token=leased["lease_token"])
    assert alpha.status([mid3])[0]["status"] == "completed"

    settled = ask_with_ack_outcome(alpha, beta, "ok")
    assert settled["ok"] is True
    assert settled["reply"] == "x2"
    assert settled["reply_message_id"]
    assert settled["settled"] is True
    assert settled["settle_error"] is None

    for status in ("500", "409"):
        result = ask_with_ack_outcome(alpha, beta, status, status)
        assert result["ok"] is True
        assert result["reply"] == "x2"
        assert result["reply_message_id"]
        assert result["settled"] is False
        assert result["settle_error"]["category"] == "http"
        assert result["settle_error"]["status"] == int(status)
        assert result.get("reason") != "timeout"

    interrupted = ask_with_ack_outcome(alpha, beta, "transport", "transport")
    assert interrupted["ok"] is True
    assert interrupted["reply"] == "x2"
    assert interrupted["reply_message_id"]
    assert interrupted["settled"] is False
    assert interrupted["settle_error"]["category"] == "transport"
    assert interrupted.get("reason") != "timeout"

    # session_ref is optional, mirroring the JS client: an omitted one must not be
    # a TypeError on the caller's side.
    mid4 = v3.send_request(target="beta", body="no session_ref", idempotency_key="pyv2-integration:4", ttl_seconds=600)
    assert v3.status([mid4])[0]["message_id"] == mid4, "send without session_ref failed"

    first = alpha.send_request_detailed(
        target="beta", body="x1", session_ref="x1", idempotency_key="x1", ttl_seconds=600,
    )
    duplicate = alpha.send_request_detailed(
        target="beta", body="x2", session_ref="x2", idempotency_key="x1", ttl_seconds=60,
    )
    assert first["created"] is True
    assert duplicate["created"] is False
    assert duplicate["message_id"] == first["message_id"]
    assert duplicate["root_id"] == first["root_id"]

    different_key = alpha.send_request_detailed(target="beta", body="x1", idempotency_key="x2", ttl_seconds=600)
    assert different_key["created"] is True
    assert different_key["message_id"] != first["message_id"]
    assert different_key["root_id"] != first["root_id"]

    different_origin = beta.send_request_detailed(target="alpha", body="x1", idempotency_key="x1", ttl_seconds=600)
    assert different_origin["created"] is True
    assert different_origin["message_id"] != first["message_id"]

    independent = alpha.send_request_detailed(target="beta", body="x1", ttl_seconds=600)
    assert independent["created"] is True
    assert independent["message_id"] not in {first["message_id"], different_key["message_id"]}
    claimed = beta.pull(limit=10)
    for message in claimed:
        if message.get("message_id") in {first["message_id"], different_key["message_id"], independent["message_id"]}:
            beta.ack(message["message_id"], "completed", lease_token=message.get("lease_token") or "")
    reverse = [message for message in alpha.pull(limit=5) if message.get("message_id") == different_origin["message_id"]]
    assert reverse
    alpha.ack(reverse[0]["message_id"], "completed", lease_token=reverse[0].get("lease_token") or "")

    print("ok: RelayClientV2 cross-language round-trip passed (v2 + v3)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
