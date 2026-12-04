"""Theory-of-mind Bazaar agent."""

from typing import ClassVar

from openai.types.responses import ToolParam

from agents590.bazaar_agent import (
    DECISION_INSTRUCTIONS,
    RESOURCE_ENUM,
    BazaarAgent,
    build_tools,
)
from agents590.bazaar_memory_agent import MEMORY_INSTRUCTIONS

COOPERATIVENESS = ["high", "medium", "low", "unknown"]

TOM_INSTRUCTIONS = (
    "\nModel the other stations:\n"
    "Each station's stock and specialty are private; you see only its public actions. "
    "peer_beliefs is your own model of each peer from earlier decisions. Before choosing, "
    "consider the peers relevant to your needs:\n"
    "- Specialty: what it gives in trades and offers, or advertises selling.\n"
    "- Needs: what it seeks, asks for, or accepts in exchange.\n"
    "- Terms: which of your offers it accepted and which it let expire.\n"
    "- Health: a station that keeps asking for upkeep resources may be close to failing; "
    "a failed station can no longer supply you.\n"
    "Then act on how each peer is likely to respond. An offer helps only if its recipient "
    "accepts, so give it what it needs from your surplus, at terms like those it accepted "
    "before, and send it to the station most likely to supply what you lack.\n"
    "Every tool takes belief_updates: list only peers whose beliefs the new evidence "
    "changes, otherwise []. Set any field you are not changing to null. Base each update "
    "on peer_facts or replay_buffer and cite that evidence in at most 15 words. "
    "confidence is from 0 to 1.\n"
    "The offer tool takes predicted_acceptance: your calibrated probability, from 0 to 1, "
    "that the recipient accepts before the offer expires."
)


def _nullable(schema: dict[str, object], json_type: str) -> dict[str, object]:
    """Strict tools require every field; null means "leave this belief unchanged"."""
    nullable = {**schema, "type": [json_type, "null"]}
    enum = schema.get("enum")
    if isinstance(enum, list):
        nullable["enum"] = [*enum, None]
    return nullable


BELIEF_UPDATE: dict[str, object] = {
    "type": "object",
    "properties": {
        "station_id": {"type": "string", "minLength": 1},
        "likely_specialty": _nullable(
            {"enum": [*RESOURCE_ENUM, "unknown"], "description": "What it most likely produces."},
            "string",
        ),
        "likely_needs": _nullable(
            {
                "items": {"type": "string", "enum": RESOURCE_ENUM},
                "description": "Resources it most likely lacks.",
            },
            "array",
        ),
        "cooperativeness": _nullable(
            {
                "enum": COOPERATIVENESS,
                "description": "How readily it accepts or makes fair trades.",
            },
            "string",
        ),
        "confidence": _nullable(
            {"minimum": 0, "maximum": 1, "description": "Confidence in this belief, 0 to 1."},
            "number",
        ),
        "acceptance_terms": _nullable(
            {"description": "Terms it is likely to accept, such as 2 water per food."},
            "string",
        ),
        "evidence": _nullable(
            {"description": "The facts or events behind this update, at most 15 words."},
            "string",
        ),
    },
    "required": [
        "station_id",
        "likely_specialty",
        "likely_needs",
        "cooperativeness",
        "confidence",
        "acceptance_terms",
        "evidence",
    ],
    "additionalProperties": False,
}

BELIEF_UPDATES: dict[str, object] = {
    "type": "array",
    "items": BELIEF_UPDATE,
    "description": "Changed beliefs about peers only; [] when nothing changed.",
}

PREDICTED_ACCEPTANCE: dict[str, object] = {
    "type": "number",
    "minimum": 0,
    "maximum": 1,
    "description": "Probability from 0 to 1 that the recipient accepts this offer.",
}

TOM_TOOLS, TOM_TOOL_ARGUMENTS = build_tools(
    shared_properties={"belief_updates": BELIEF_UPDATES},
    extra_properties={"offer": {"predicted_acceptance": PREDICTED_ACCEPTANCE}},
)


class TomBazaarAgent(BazaarAgent):
    """The memory control plus a belief store about peers that it updates."""

    INSTRUCTIONS: ClassVar[str] = DECISION_INSTRUCTIONS + MEMORY_INSTRUCTIONS + TOM_INSTRUCTIONS
    TOOLS: ClassVar[list[ToolParam]] = TOM_TOOLS
    TOOL_ARGUMENTS: ClassVar[dict[str, set[str]]] = TOM_TOOL_ARGUMENTS
