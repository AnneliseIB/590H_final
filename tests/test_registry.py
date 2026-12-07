"""Exercise discovery of additional agent packages and invalid registrations."""

from collections.abc import Callable
from importlib.metadata import EntryPoint

import pytest

from agents590 import registry
from agents590.bazaar_agent import BazaarAgent

# A real agent class; the tests create agents but never run them, so no model
# request is made.
AGENT_VALUE = "agents590.bazaar_agent:BazaarAgent"


def installed(*points: EntryPoint) -> Callable[..., list[EntryPoint]]:
    """A stand-in for importlib's entry_points that returns only these points."""

    def entry_points(**_selection: str) -> list[EntryPoint]:
        return list(points)

    return entry_points


def test_an_additional_registered_name_uses_the_same_contract(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    points = [EntryPoint(name="custom-agent", value=AGENT_VALUE, group=registry.ENTRY_POINT_GROUP)]
    monkeypatch.setattr(registry, "entry_points", installed(*points))
    assert registry.agent_names() == ["custom-agent"]
    first = registry.create_agent("custom-agent")
    second = registry.create_agent("custom-agent")
    assert isinstance(first, BazaarAgent)
    assert first is not second


def test_duplicate_agent_names_fail_explicitly(monkeypatch: pytest.MonkeyPatch) -> None:
    point = EntryPoint(name="duplicate", value=AGENT_VALUE, group=registry.ENTRY_POINT_GROUP)
    monkeypatch.setattr(registry, "entry_points", installed(point, point))
    with pytest.raises(ValueError, match="Multiple installed packages"):
        registry.create_agent("duplicate")


def test_a_factory_must_return_an_agent(monkeypatch: pytest.MonkeyPatch) -> None:
    point = EntryPoint(name="invalid", value="builtins:object", group=registry.ENTRY_POINT_GROUP)
    monkeypatch.setattr(registry, "entry_points", installed(point))
    with pytest.raises(TypeError, match="async run"):
        registry.create_agent("invalid")
