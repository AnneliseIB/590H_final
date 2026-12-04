import hashlib
import json
from typing import ClassVar, cast

from openai import AsyncOpenAI
from openai.types.responses import ToolParam

from agents590.contracts import RunContext
from agents590.provider import UNCOpenAISettings

# The baseline goal. Keep it to the station's own interest, so that reasoning
# about other stations stays the variable a theory-of-mind condition adds.
GOAL = "keep your station alive until the final tick, with as much health as possible"

DECISION_INSTRUCTIONS = (
    "You decide the next action for one station in a Bazaar trading game.\n"
    f"Goal: {GOAL}.\n"
    "Rules: every tick, each station consumes its upkeep_per_tick of water, food, and "
    "components; each missing unit costs shortage_damage_per_missing_unit health, and a "
    "station at zero health fails permanently and can no longer trade. A station produces "
    "only its specialty, so it must trade for everything else. Stock left at the end of "
    "the run is worth nothing. Peers that fail can no longer supply you. Generous trades"
    "and frequent trades will help you stay alive.\n"
    "Read `briefing` first: it decodes `current_state` and lists what you can act on. "
    "briefing.resource_plan is computed from your own stock, production, and upkeep:\n"
    "- surplus: what you can pay out now and still cover your own upkeep to the final "
    "tick.\n"
    "- shortfall_next_ticks: what you lack for the next plan_horizon_ticks ticks; "
    "shortfall_by_end: what you lack for the rest of the run.\n"
    "If production_known is false, your specialty's production is not yet measured; "
    "treat your specialty as surplus beyond a few ticks of upkeep.\n"
    "Trading guidance:\n"
    "- Size each trade to a real shortfall: ask for at least shortfall_next_ticks and up "
    "to shortfall_by_end, never just one tick of upkeep.\n"
    "- Pay from surplus, and pay freely: unused surplus is worth nothing to you.\n"
    "- Prefer accepting an incoming offer that reduces a shortfall over making a new one.\n"
    "- Do not republish an unchanged advertisement; it uses a command and moves nothing.\n"
    "Choose exactly one action by calling its tool:\n"
    "- accept: only an offer_id from briefing.incoming_open_offers that is affordable and "
    "gives you something you need. Never accept your own offers or anyone else's.\n"
    "- offer: pay surplus for a shortfall. Address it only to a station in "
    "briefing.trading_partners.stations, never briefing.failed_peers. give is what you "
    "pay; receive is what you ask for; include zero amounts.\n"
    "- advertise: publish what you sell and seek so peers can find you; it moves nothing.\n"
    "- withdraw: remove briefing.my_advertisement by its advertisement_id, or cancel one "
    "of briefing.my_open_offers by its offer_id to free your offer slot.\n"
    "- wait: when no command would help now. The server pushes a new state every tick, so "
    "sync is rarely needed.\n"
    "You may send few commands per tick (see briefing.command_budget), so prefer the most "
    "useful one. Review recent_events for blocked decisions and do not repeat them. The "
    "client sets expires_tick, protocol version, run ID, and request ID. Copy IDs only "
    "from the briefing or state; never invent IDs, stock, or peer information. Include a "
    "concise user-facing reason of at most 12 words; do not provide hidden "
    "chain-of-thought."
)

UINT64_MAX = 2**64 - 1
RESOURCE_ENUM = ["water", "food", "components"]
REASON_PARAMETER: dict[str, str] = {
    "type": "string",
    "description": "A concise user-facing reason of at most 12 words; no hidden chain-of-thought.",
}


RESOURCE_BUNDLE: dict[str, object] = {
    "type": "object",
    "properties": {
        name: {"type": "integer", "minimum": 0, "maximum": UINT64_MAX} for name in RESOURCE_ENUM
    },
    "required": RESOURCE_ENUM,
    "additionalProperties": False,
}
RESOURCE_LIST: dict[str, object] = {
    "type": "array",
    "items": {"type": "string", "enum": RESOURCE_ENUM},
}

# Each action tool's description and arguments. Strict tools require every argument.
_TOOL_SPECS: dict[str, tuple[str, dict[str, object]]] = {
    "advertise": (
        "Create or replace this station's advertisement. One list may be empty, but list at "
        "least one resource. The client sets the expiry.",
        {"selling": RESOURCE_LIST, "seeking": RESOURCE_LIST, "reason": REASON_PARAMETER},
    ),
    "offer": (
        "Propose an exact resource exchange to a trading partner. Give is what this station "
        "pays; receive is what it asks for. Include all resources, including zero amounts. "
        "The client sets the expiry.",
        {
            "recipient_id": {"type": "string"},
            "give": RESOURCE_BUNDLE,
            "receive": RESOURCE_BUNDLE,
            "reason": REASON_PARAMETER,
        },
    ),
    "accept": (
        "Accept an open offer using its exact offer_id from the latest state.",
        {"offer_id": {"type": "string", "minLength": 1}, "reason": REASON_PARAMETER},
    ),
    "withdraw": (
        "Remove this station's advertisement or cancel its own open offer, using the exact "
        "advertisement_id or offer_id from the briefing as object_id.",
        {"object_id": {"type": "string", "minLength": 1}, "reason": REASON_PARAMETER},
    ),
    "sync": (
        "Request a fresh state snapshot. Rarely needed: the server pushes state every tick. "
        "Use only after a protocol error or a suspected missed update.",
        {},
    ),
    "wait": (
        "Send nothing; use this when the next step is to observe server-pushed messages.",
        {},
    ),
}


def _function_tool(name: str, description: str, properties: dict[str, object]) -> ToolParam:
    return {
        "type": "function",
        "name": name,
        "description": description,
        "parameters": {
            "type": "object",
            "properties": properties,
            "required": list(properties),
            "additionalProperties": False,
        },
        "strict": True,
    }


def build_tools(
    shared_properties: dict[str, dict[str, object]] | None = None,
    extra_properties: dict[str, dict[str, dict[str, object]]] | None = None,
) -> tuple[list[ToolParam], dict[str, set[str]]]:
    """Build the action tools and each tool's argument names."""
    tools: list[ToolParam] = []
    arguments: dict[str, set[str]] = {}
    for name, (description, properties) in _TOOL_SPECS.items():
        combined = {
            **properties,
            **(extra_properties or {}).get(name, {}),
            **(shared_properties or {}),
        }
        tools.append(_function_tool(name, description, combined))
        arguments[name] = set(combined)
    return tools, arguments


BAZAAR_TOOLS, TOOL_ARGUMENTS = build_tools()


def _serialize_tool_decision(
    name: str, arguments_json: str, tool_arguments: dict[str, set[str]] | None = None
) -> str:
    expected = TOOL_ARGUMENTS if tool_arguments is None else tool_arguments
    if name not in expected:
        raise ValueError(f"Unsupported Bazaar action tool {name!r}.")
    try:
        parsed = json.loads(arguments_json)
    except json.JSONDecodeError as error:
        raise ValueError(f"Bazaar tool {name!r} returned invalid JSON arguments.") from error
    if not isinstance(parsed, dict):
        raise ValueError(f"Bazaar tool {name!r} arguments must be a JSON object.")
    arguments = cast(dict[str, object], parsed)
    if arguments.keys() != expected[name]:
        raise ValueError(f"Bazaar tool {name!r} returned an invalid parameter set.")
    return json.dumps({"action": name, **arguments}, separators=(",", ":"))


class BazaarAgent:
    """The baseline: it sees the current state and its own recent events only."""

    # Subclasses change only what the model is told and which arguments its
    # tools carry, so the comparison conditions share everything else.
    INSTRUCTIONS: ClassVar[str] = DECISION_INSTRUCTIONS
    TOOLS: ClassVar[list[ToolParam]] = BAZAAR_TOOLS
    TOOL_ARGUMENTS: ClassVar[dict[str, set[str]]] = TOOL_ARGUMENTS

    # The Responses API counts reasoning tokens against this limit as well as
    # the visible tool call. A 256-token cap often ended before a tool call.
    MAX_OUTPUT_TOKENS = 2048
    REASONING_EFFORT = "low"
    # The shared provider allows 30 s, six 5 s ticks without a decision. A failed
    # request is retried at once by the client with the newest state instead.
    REQUEST_TIMEOUT_SECONDS = 10.0

    def __init__(self) -> None:
        self._client: AsyncOpenAI | None = None

    def describe(self, model: str) -> dict[str, object]:
        """The settings that define this condition, recorded with every run.

        The hashes change whenever the prompt or the tools do, so runs made
        with different versions are never pooled by mistake.
        """
        tools_json = json.dumps(self.TOOLS, sort_keys=True, separators=(",", ":"))
        return {
            "agent_class": type(self).__name__,
            "model": model,
            "reasoning_effort": self.REASONING_EFFORT,
            "max_output_tokens": self.MAX_OUTPUT_TOKENS,
            "request_timeout_seconds": self.REQUEST_TIMEOUT_SECONDS,
            "instructions_sha256": hashlib.sha256(self.INSTRUCTIONS.encode()).hexdigest()[:12],
            "tools_sha256": hashlib.sha256(tools_json.encode()).hexdigest()[:12],
        }

    def provider_settings(self, context: RunContext) -> UNCOpenAISettings:
        """Prefer the per-run model to the environment's configured deployment."""
        return UNCOpenAISettings.from_env(model=context.model)

    def _get_client(self, settings: UNCOpenAISettings) -> AsyncOpenAI:
        """Create the HTTP client once; its endpoint and key come from the environment."""
        if self._client is None:
            self._client = settings.create_async_client()
        return self._client

    async def close(self) -> None:
        """Release the persistent HTTP connection pool when the session ends."""
        client, self._client = self._client, None
        if client is not None:
            await client.close()

    async def run_with_metrics(
        self, instruction: str, context: RunContext
    ) -> tuple[str, dict[str, int] | None]:
        settings = self.provider_settings(context)
        client = self._get_client(settings)
        response = await client.responses.create(
            model=settings.model,
            instructions=self.INSTRUCTIONS,
            input=instruction,
            max_output_tokens=self.MAX_OUTPUT_TOKENS,
            reasoning={"effort": self.REASONING_EFFORT},
            store=False,
            background=False,
            tools=self.TOOLS,
            tool_choice="required",
            parallel_tool_calls=False,
            timeout=self.REQUEST_TIMEOUT_SECONDS,
        )
        tool_calls = [item for item in response.output if item.type == "function_call"]
        if not tool_calls:
            output_text = response.output_text
            decision_text = None
            if output_text:
                try:
                    parsed: object = json.loads(output_text)
                except json.JSONDecodeError:
                    parsed = None
                if isinstance(parsed, dict):
                    decision = cast(dict[str, object], parsed)
                    action = decision.get("action")
                    if isinstance(action, str):
                        arguments = {
                            key: value for key, value in decision.items() if key != "action"
                        }
                        decision_text = _serialize_tool_decision(
                            action, json.dumps(arguments), self.TOOL_ARGUMENTS
                        )

            if decision_text is None:
                output_types = [item.type for item in response.output]
                message_content_types = [
                    content.type
                    for item in response.output
                    if item.type == "message"
                    for content in item.content
                ]
                incomplete_details = response.incomplete_details
                incomplete_reason = (
                    None if incomplete_details is None else incomplete_details.reason
                )
                usage = getattr(response, "usage", None)
                output_tokens = None if usage is None else usage.output_tokens
                output_details = None if usage is None else usage.output_tokens_details
                reasoning_tokens = (
                    None if output_details is None else output_details.reasoning_tokens
                )
                raise RuntimeError(
                    "Bazaar model returned no action tool call or valid action JSON "
                    f"(status={response.status!r}, output_types={output_types}, "
                    f"message_content_types={message_content_types}, "
                    f"incomplete_reason={incomplete_reason!r}, "
                    f"output_tokens={output_tokens}, reasoning_tokens={reasoning_tokens}, "
                    f"max_output_tokens={self.MAX_OUTPUT_TOKENS})."
                )
        elif len(tool_calls) != 1:
            raise RuntimeError(f"Expected one Bazaar action tool call; received {len(tool_calls)}.")
        else:
            decision_text = _serialize_tool_decision(
                tool_calls[0].name, tool_calls[0].arguments, self.TOOL_ARGUMENTS
            )
        usage = response.usage
        token_usage = (
            None
            if usage is None
            else {
                "inputTokens": usage.input_tokens,
                "outputTokens": usage.output_tokens,
                "cachedTokens": usage.input_tokens_details.cached_tokens or 0,
            }
        )
        return decision_text, token_usage

    async def run(self, instruction: str, context: RunContext) -> str:
        decision, _ = await self.run_with_metrics(instruction, context)
        return decision
