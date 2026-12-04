"""Tests for Bazaar decision serialization and credential selection."""

import json
from pathlib import Path

import pytest

from agents590.client import bazaar_pb2
from agents590.client.agent_client import build_command, load_station_token


def test_build_advertisement_includes_empty_lists_and_protocol_fields() -> None:
    command = build_command(
        '{"action":"advertise","selling":[],"seeking":["components"],"expires_tick":6}',
        "run-1",
        "request-1",
    )

    assert command is not None
    assert command.WhichOneof("message") == "advertise"
    assert command.advertise.type == bazaar_pb2.ADVERTISE_TYPE_ADVERTISE
    assert command.advertise.protocol_version == "2.0"
    assert command.advertise.run_id == "run-1"
    assert command.advertise.request_id == "request-1"
    assert list(command.advertise.body.selling.items) == []
    assert list(command.advertise.body.seeking.items) == [bazaar_pb2.RESOURCE_COMPONENTS]
    assert command.advertise.body.expires_tick == 6
    assert command.IsInitialized()


def test_build_offer_preserves_explicit_zero_and_large_quantities() -> None:
    command = build_command(
        '{"action":"offer","recipient_id":"P02",'
        '"give":{"water":0,"food":0,"components":0},'
        '"receive":{"water":0,"food":0,"components":18446744073709551615},'
        '"expires_tick":6}',
        "run-1",
        "request-1",
    )

    assert command is not None
    assert command.WhichOneof("message") == "offer"
    assert command.offer.body.give.water == 0
    assert command.offer.body.receive.components == 2**64 - 1
    assert command.IsInitialized()


@pytest.mark.parametrize(
    "decision",
    [
        '{"action":"advertise","selling":["credits"],"seeking":[],"expires_tick":1}',
        '{"action":"offer","recipient_id":"P02","give":{"water":true,"food":0,"components":0},'
        '"receive":{"water":0,"food":0,"components":0},"expires_tick":1}',
    ],
)
def test_build_command_rejects_invalid_decisions(decision: str) -> None:
    with pytest.raises(ValueError):
        build_command(decision, "run-1", "request-1")


def test_wait_and_sync_do_not_require_command_request_ids() -> None:
    assert build_command('{"action":"wait"}', "run-1", "") is None

    command = build_command('{"action":"sync"}', "run-1", "")

    assert command is not None
    assert command.WhichOneof("message") == "sync"
    assert command.sync.run_id == "run-1"
    assert command.IsInitialized()


def test_load_station_token_selects_only_the_requested_station(tmp_path: Path) -> None:
    credentials = tmp_path / "credentials.json"
    credentials.write_text(
        json.dumps(
            {
                "players": [
                    {"station_id": "P01", "token": "temporary-token-1"},
                    {"station_id": "P02", "token": "temporary-token-2"},
                ]
            }
        ),
        encoding="utf-8",
    )

    assert load_station_token(credentials, "P02") == "temporary-token-2"

    with pytest.raises(ValueError, match="exactly one entry"):
        load_station_token(credentials, "P03")
