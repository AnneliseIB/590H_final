"""Line-oriented JSON worker used by the Bazaar JavaScript client."""

import asyncio
import json
import os
import sys
from pathlib import Path
from typing import cast

from agents590.bazaar_agent import BazaarAgent
from agents590.bazaar_memory_agent import MemoryBazaarAgent
from agents590.bazaar_tom_agent import TomBazaarAgent
from agents590.contracts import RunContext

# The JavaScript bridge sets BAZAAR_AGENT_KIND for each strategy.
AGENT_KINDS: dict[str, type[BazaarAgent]] = {
    "baseline": BazaarAgent,
    "memory": MemoryBazaarAgent,
    "tom": TomBazaarAgent,
}


def create_agent(kind: str | None) -> BazaarAgent:
    """Return the agent for a kind; unset means the baseline."""
    name = kind or "baseline"
    agent_class = AGENT_KINDS.get(name)
    if agent_class is None:
        raise ValueError(
            f"Unknown BAZAAR_AGENT_KIND {name!r}; expected one of {', '.join(AGENT_KINDS)}."
        )
    return agent_class()


async def handle_request(
    agent: BazaarAgent, line: str, kind: str = "baseline"
) -> dict[str, object]:
    request_id: object = None
    try:
        request: object = json.loads(line)
    except json.JSONDecodeError as error:
        return {"id": request_id, "error": f"Invalid request JSON: {error}"}
    if not isinstance(request, dict):
        return {"id": request_id, "error": "Worker request must be a JSON object."}

    request_fields = cast(dict[str, object], request)
    request_id = request_fields.get("id")
    instruction = request_fields.get("instruction")
    cwd = request_fields.get("cwd")
    model = request_fields.get("model")
    if not isinstance(request_id, str) or not request_id:
        return {"id": request_id, "error": "Worker request requires a non-empty id."}
    if not isinstance(instruction, str) or not isinstance(cwd, str):
        return {"id": request_id, "error": "Worker request requires instruction and cwd strings."}
    if model is not None and not isinstance(model, str):
        return {"id": request_id, "error": "Worker model must be a string or null."}

    context = RunContext(cwd=Path(cwd), model=model)
    try:
        decision, usage = await agent.run_with_metrics(instruction, context)
        settings = agent.provider_settings(context)
        # The client records which configuration produced each run.
        info = {"kind": kind, **agent.describe(settings.model)}
        return {"id": request_id, "decision": decision, "usage": usage, "agent": info}
    except Exception as error:
        return {"id": request_id, "error": f"{type(error).__name__}: {error}"}


async def main() -> None:
    """Handle requests sequentially and keep stdout reserved for JSON responses."""
    try:
        kind = os.environ.get("BAZAAR_AGENT_KIND") or "baseline"
        agent = create_agent(kind)
    except ValueError as error:
        # Fail at startup: the bridge reports the exit to the strategy.
        print(error, file=sys.stderr)
        raise SystemExit(2) from error
    try:
        for line in sys.stdin:
            response = await handle_request(agent, line, kind)
            print(json.dumps(response, separators=(",", ":")), flush=True)
    finally:
        await agent.close()


if __name__ == "__main__":
    asyncio.run(main())
