"""Line-oriented JSON worker used by the Bazaar JavaScript client."""

import asyncio
import json
import sys
from pathlib import Path
from typing import cast

from agents590.bazaar_agent import BazaarAgent
from agents590.contracts import RunContext


async def _handle_request(agent: BazaarAgent, line: str) -> dict[str, object]:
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

    try:
        decision, usage = await agent.run_with_metrics(
            instruction,
            RunContext(cwd=Path(cwd), model=model),
        )
        return {"id": request_id, "decision": decision, "usage": usage}
    except Exception as error:
        return {"id": request_id, "error": f"{type(error).__name__}: {error}"}


async def main() -> None:
    """Handle requests sequentially and keep stdout reserved for JSON responses."""
    agent = BazaarAgent()
    try:
        for line in sys.stdin:
            response = await _handle_request(agent, line)
            print(json.dumps(response, separators=(",", ":")), flush=True)
    finally:
        await agent.close()


if __name__ == "__main__":
    asyncio.run(main())
