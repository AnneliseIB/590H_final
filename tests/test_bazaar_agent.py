"""Tests for Bazaar action tools and client-ready decisions."""

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from agents590.bazaar_agent import BAZAAR_TOOLS, BazaarAgent, _serialize_tool_decision
from agents590.contracts import RunContext
from agents590.provider import UNCOpenAISettings


@pytest.mark.parametrize(
    ("name", "arguments"),
    [
        (
            "advertise",
            {
                "selling": [],
                "seeking": ["components"],
                "reason": "The station needs components.",
            },
        ),
        (
            "offer",
            {
                "recipient_id": "P02",
                "give": {"water": 2, "food": 0, "components": 0},
                "receive": {"water": 0, "food": 1, "components": 0},
                "reason": "Food is needed and water is available to trade.",
            },
        ),
        (
            "accept",
            {"offer_id": "offer-1", "reason": "The offer provides needed resources."},
        ),
        (
            "withdraw",
            {"object_id": "advertisement-1", "reason": "The listing is no longer needed."},
        ),
        ("sync", {}),
        ("wait", {}),
    ],
)
def test_each_action_tool_produces_a_client_decision(
    name: str, arguments: dict[str, object]
) -> None:
    tool_names = {tool["name"] for tool in BAZAAR_TOOLS if tool["type"] == "function"}

    assert name in tool_names
    assert json.loads(_serialize_tool_decision(name, json.dumps(arguments))) == {
        "action": name,
        **arguments,
    }


def test_run_requires_one_tool_call_and_returns_its_decision(tmp_path: Path) -> None:
    agent = BazaarAgent()
    settings = UNCOpenAISettings(api_key="test-key", model="test-deployment")
    agent.provider_settings = Mock(return_value=settings)
    client = Mock()
    client.responses.create = AsyncMock(
        return_value=SimpleNamespace(
            output=[
                SimpleNamespace(
                    type="function_call",
                    name="sync",
                    arguments="{}",
                ),
            ],
            usage=None,
        )
    )
    agent._client = client

    decision = asyncio.run(agent.run("Latest Bazaar state", RunContext(cwd=tmp_path)))

    assert decision == '{"action":"sync"}'
    request = client.responses.create.await_args.kwargs
    assert request["tool_choice"] == "required"
    assert request["parallel_tool_calls"] is False
    assert request["timeout"] == BazaarAgent.REQUEST_TIMEOUT_SECONDS
    tools = {tool["name"]: tool for tool in request["tools"]}
    assert set(tools) == {
        "advertise",
        "offer",
        "accept",
        "withdraw",
        "sync",
        "wait",
    }
    assert tools["sync"]["parameters"]["properties"] == {}
    assert tools["sync"]["parameters"]["required"] == []
    assert tools["wait"]["parameters"]["properties"] == {}
    assert tools["wait"]["parameters"]["required"] == []
    assert (
        "at most 12 words"
        in tools["offer"]["parameters"]["properties"]["reason"]["description"]
    )


def test_run_with_metrics_returns_input_output_and_cached_tokens(tmp_path: Path) -> None:
    agent = BazaarAgent()
    settings = UNCOpenAISettings(api_key="test-key", model="test-deployment")
    agent.provider_settings = Mock(return_value=settings)
    client = Mock()
    client.responses.create = AsyncMock(
        return_value=SimpleNamespace(
            output=[
                SimpleNamespace(
                    type="function_call",
                    name="wait",
                    arguments="{}",
                ),
            ],
            usage=SimpleNamespace(
                input_tokens=20,
                output_tokens=5,
                input_tokens_details=SimpleNamespace(cached_tokens=4),
            ),
        )
    )
    agent._client = client

    decision, usage = asyncio.run(
        agent.run_with_metrics("Latest Bazaar state", RunContext(cwd=tmp_path))
    )

    assert decision == '{"action":"wait"}'
    assert usage == {"inputTokens": 20, "outputTokens": 5, "cachedTokens": 4}


def test_run_accepts_a_valid_json_action_when_no_tool_call_is_returned(
    tmp_path: Path,
) -> None:
    agent = BazaarAgent()
    settings = UNCOpenAISettings(api_key="test-key", model="test-deployment")
    agent.provider_settings = Mock(return_value=settings)
    client = Mock()
    client.responses.create = AsyncMock(
        return_value=SimpleNamespace(
            output=[SimpleNamespace(type="message")],
            output_text=(
                '{"action":"wait"}'
            ),
            status="completed",
            incomplete_details=None,
            usage=None,
        )
    )
    agent._client = client

    decision = asyncio.run(agent.run("Latest Bazaar state", RunContext(cwd=tmp_path)))

    assert decision == '{"action":"wait"}'


def test_run_reports_response_details_when_no_action_is_returned(tmp_path: Path) -> None:
    agent = BazaarAgent()
    settings = UNCOpenAISettings(api_key="test-key", model="test-deployment")
    agent.provider_settings = Mock(return_value=settings)
    client = Mock()
    client.responses.create = AsyncMock(
        return_value=SimpleNamespace(
            output=[SimpleNamespace(type="message", content=[])],
            output_text="I cannot decide.",
            status="completed",
            incomplete_details=None,
        )
    )
    agent._client = client

    with pytest.raises(RuntimeError, match="output_types=\\['message'\\]"):
        asyncio.run(agent.run("Latest Bazaar state", RunContext(cwd=tmp_path)))


def test_tool_decision_rejects_unknown_action_or_wrong_parameters() -> None:
    with pytest.raises(ValueError, match="Unsupported Bazaar action"):
        _serialize_tool_decision("ready", '{"ready":true,"snapshot_sequence":1,"reason":"Ready."}')
    with pytest.raises(ValueError, match="Unsupported Bazaar action"):
        _serialize_tool_decision("cancel", "{}")
    with pytest.raises(ValueError, match="invalid parameter set"):
        _serialize_tool_decision("sync", '{"request_id":"not-used"}')
