"""Memory-only control for the theory-of-mind comparison.

The client gives this agent the same peer history as the theory-of-mind agent
(`peer_facts` and `replay_buffer`) but no belief store, and its tools are the
baseline's. Any gain over the baseline is then the value of history alone.

This condition is implemented and unit-tested but was not run in the
tom-vs-base experiment.
"""

from typing import ClassVar

from agents590.bazaar_agent import DECISION_INSTRUCTIONS, BazaarAgent

# Describes the data only; how to reason about peers is the theory-of-mind
# condition's addition, so this text deliberately gives no such guidance.
MEMORY_INSTRUCTIONS = (
    "\nPeer history:\n"
    "- peer_facts: exact counts the client keeps for each other station seen this run: "
    "what it gave and received in trades (from its own side), what it offered and asked "
    "for, how offers between it and you ended, its current and past advertisements, "
    "whether it has failed, and top_supplied_resource, the resource it has handed over "
    "most.\n"
    "- replay_buffer: the latest actions involving other stations, oldest first, each "
    "with its tick and the stations involved.\n"
    "Use this history when choosing an action."
)


class MemoryBazaarAgent(BazaarAgent):
    """The baseline plus a description of the peer history the client supplies."""

    INSTRUCTIONS: ClassVar[str] = DECISION_INSTRUCTIONS + MEMORY_INSTRUCTIONS
