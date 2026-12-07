"""Tests for the memory-only and theory-of-mind Bazaar agents."""

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from typing import cast
from unittest.mock import AsyncMock, Mock

import pytest

from agents590.bazaar_agent import BAZAAR_TOOLS, DECISION_INSTRUCTIONS, BazaarAgent
from agents590.bazaar_agent.bazaar_worker import create_agent, handle_request
from agents590.bazaar_memory_agent import MEMORY_INSTRUCTIONS, MemoryBazaarAgent
from agents590.bazaar_tom_agent import TOM_INSTRUCTIONS, TOM_TOOLS, TomBazaarAgent
from agents590.contracts import RunContext
from agents590.provider import UNCOpenAISettings

OFFER_ARGUMENTS: dict[str, object] = {
    "recipient_id": "P02",
    "give": {"water": 2, "food": 0, "components": 0},
    "receive": {"water": 0, "food": 1, "components": 0},
    "reason": "P02 seeks water and sells food.",
    "predicted_acceptance": 0.7,
    "belief_updates": [
        {
            "station_id": "P02",
            "likely_specialty": "food",
            "likely_needs": ["water"],
            "cooperativeness": None,
            "confidence": 0.6,
            "acceptance_terms": None,
            "evidence": "Advertises food; asked for water twice.",
        }
    ],
}


def _agent_with_reply(agent: BazaarAgent, name: str, arguments: dict[str, object]) -> Mock:
    agent.provider_settings = Mock(
        return_value=UNCOpenAISettings(api_key="test-key", model="test-deployment")
    )
    client = Mock()
    client.responses.create = AsyncMock(
        return_value=SimpleNamespace(
            output=[
                SimpleNamespace(type="function_call", name=name, arguments=json.dumps(arguments))
            ],
            usage=None,
        )
    )
    agent._client = client  # pyright: ignore[reportPrivateUsage]
    return client


def _tools_by_name(tools: list[object]) -> dict[str, dict[str, object]]:
    return {cast(str, tool["name"]): tool for tool in cast(list[dict[str, object]], tools)}


def _assert_strict(schema: dict[str, object], path: str) -> None:
    """Strict function tools need every property required and no extra ones."""
    properties = schema.get("properties")
    if isinstance(properties, dict):
        fields = cast(dict[str, dict[str, object]], properties)
        assert sorted(cast(list[str], schema["required"])) == sorted(fields), path
        assert schema["additionalProperties"] is False, path
        for name, child in fields.items():
            _assert_strict(child, f"{path}.{name}")
    items = schema.get("items")
    if isinstance(items, dict):
        _assert_strict(cast(dict[str, object], items), f"{path}[]")
    enum = schema.get("enum")
    if isinstance(enum, list) and isinstance(schema.get("type"), list):
        assert None in enum, f"{path}: a nullable enum must list null"


def test_tom_tools_add_belief_updates_everywhere_and_a_prediction_to_offers() -> None:
    tools = _tools_by_name(cast(list[object], TOM_TOOLS))
    baseline = _tools_by_name(cast(list[object], BAZAAR_TOOLS))

    assert set(tools) == set(baseline)
    for name, tool in tools.items():
        parameters = cast(dict[str, object], tool["parameters"])
        properties = cast(dict[str, object], parameters["properties"])
        baseline_properties = cast(
            dict[str, object], cast(dict[str, object], baseline[name]["parameters"])["properties"]
        )
        assert tool["strict"] is True
        assert "belief_updates" in properties
        assert ("predicted_acceptance" in properties) == (name == "offer")
        # The action arguments themselves are the baseline's.
        assert {key: value for key, value in properties.items() if key in baseline_properties} == (
            baseline_properties
        )
        _assert_strict(parameters, name)


def test_tom_agent_returns_beliefs_and_prediction_with_its_action(tmp_path: Path) -> None:
    agent = TomBazaarAgent()
    client = _agent_with_reply(agent, "offer", OFFER_ARGUMENTS)

    decision = asyncio.run(agent.run("Latest Bazaar state", RunContext(cwd=tmp_path)))

    assert json.loads(decision) == {"action": "offer", **OFFER_ARGUMENTS}
    request = client.responses.create.await_args.kwargs
    assert request["instructions"] == DECISION_INSTRUCTIONS + MEMORY_INSTRUCTIONS + TOM_INSTRUCTIONS
    assert request["tools"] == TOM_TOOLS
    assert request["timeout"] == BazaarAgent.REQUEST_TIMEOUT_SECONDS


def test_tom_agent_accepts_wait_with_empty_belief_updates(tmp_path: Path) -> None:
    agent = TomBazaarAgent()
    _agent_with_reply(agent, "wait", {"belief_updates": []})

    decision = asyncio.run(agent.run("Latest Bazaar state", RunContext(cwd=tmp_path)))

    assert json.loads(decision) == {"action": "wait", "belief_updates": []}


def test_tom_agent_rejects_a_tool_call_without_belief_updates(tmp_path: Path) -> None:
    agent = TomBazaarAgent()
    _agent_with_reply(agent, "wait", {})

    with pytest.raises(ValueError, match="invalid parameter set"):
        asyncio.run(agent.run("Latest Bazaar state", RunContext(cwd=tmp_path)))


@pytest.mark.parametrize(
    ("kind", "agent_class"),
    [
        (None, BazaarAgent),
        ("", BazaarAgent),
        ("baseline", BazaarAgent),
        ("memory", MemoryBazaarAgent),
        ("tom", TomBazaarAgent),
    ],
)
def test_worker_creates_the_agent_for_its_kind(
    kind: str | None, agent_class: type[BazaarAgent]
) -> None:
    assert type(create_agent(kind)) is agent_class


def test_worker_rejects_an_unknown_kind() -> None:
    with pytest.raises(ValueError, match="Unknown BAZAAR_AGENT_KIND 'oracle'"):
        create_agent("oracle")


def test_describe_identifies_each_condition_by_its_prompt_and_tools() -> None:
    baseline = BazaarAgent().describe("test-deployment")
    tom = TomBazaarAgent().describe("test-deployment")

    assert baseline["agent_class"] == "BazaarAgent"
    assert baseline["model"] == "test-deployment"
    assert baseline["reasoning_effort"] == BazaarAgent.REASONING_EFFORT
    assert baseline["request_timeout_seconds"] == BazaarAgent.REQUEST_TIMEOUT_SECONDS
    assert baseline["instructions_sha256"] != tom["instructions_sha256"]
    assert baseline["tools_sha256"] != tom["tools_sha256"]
    assert BazaarAgent().describe("test-deployment") == baseline


def test_worker_reports_the_agent_configuration_with_each_decision(tmp_path: Path) -> None:
    agent = TomBazaarAgent()
    agent.run_with_metrics = AsyncMock(return_value=('{"action":"wait"}', None))
    agent.provider_settings = Mock(
        return_value=UNCOpenAISettings(api_key="test-key", model="test-deployment")
    )
    line = json.dumps({"id": "r1", "instruction": "state", "cwd": str(tmp_path), "model": None})

    response = asyncio.run(handle_request(agent, line, "tom"))

    assert response["decision"] == '{"action":"wait"}'
    assert response["agent"] == {"kind": "tom", **agent.describe("test-deployment")}


def test_memory_agent_describes_peer_history_with_the_baseline_tools(tmp_path: Path) -> None:
    agent = MemoryBazaarAgent()
    arguments: dict[str, object] = {
        "offer_id": "demo-offer-1",
        "reason": "It supplies the water I lack.",
    }
    client = _agent_with_reply(agent, "accept", arguments)

    decision = asyncio.run(agent.run("Latest Bazaar state", RunContext(cwd=tmp_path)))

    assert json.loads(decision) == {"action": "accept", **arguments}
    request = client.responses.create.await_args.kwargs
    assert request["instructions"] == DECISION_INSTRUCTIONS + MEMORY_INSTRUCTIONS
    assert request["tools"] == BAZAAR_TOOLS


# The prompt and tool hashes every game of the tom-vs-base experiment recorded.
# A change here means new runs no longer reproduce that experiment: start a new
# experiment ID and update these values deliberately.
TOM_VS_BASE_HASHES = {
    BazaarAgent: ("cddd8792fe5b", "d8d0c6e6e943"),
    TomBazaarAgent: ("1dbff59d88f4", "55df6879d81b"),
}


@pytest.mark.parametrize("agent_class", list(TOM_VS_BASE_HASHES))
def test_prompts_match_the_tom_vs_base_experiment(agent_class: type[BazaarAgent]) -> None:
    described = agent_class().describe("test-deployment")
    assert (described["instructions_sha256"], described["tools_sha256"]) == (
        TOM_VS_BASE_HASHES[agent_class]
    )
