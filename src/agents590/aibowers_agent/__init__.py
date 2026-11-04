import asyncio
import json
from typing import Any

from agents590.aibowers_agent.trajectory_logger import TrajectoryLogger
from agents590.atif import ATIFRecorder
from agents590.contracts import RunContext
from agents590.provider import UNCOpenAISettings


class MyAgent:
    MAX_TURNS = 30

    def provider_settings(self, context: RunContext) -> UNCOpenAISettings:
        """Prefer the per-run model to the environment's configured deployment."""
        return UNCOpenAISettings.from_env(model=context.model)

    async def run_shell_command(self, command: str, context: RunContext) -> dict[str, Any]:
        """Run a shell command and return the output."""
        process = await asyncio.create_subprocess_shell(
            command,
            cwd=context.cwd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=10)
            outcome_type = "exit"
        except TimeoutError:
            process.kill()
            stdout, stderr = await process.communicate()
            outcome_type = "timeout"

        result = {
            "stdout": stdout.decode(errors="replace"),
            "stderr": stderr.decode(errors="replace"),
            "outcome": {"type": outcome_type, "exit_code": process.returncode},
        }
        return result

    async def run(self, instruction: str, context: RunContext) -> str:
        settings = self.provider_settings(context)
        recorder = ATIFRecorder.from_environment(agent="aibowers_agent", model=settings.model)
        trajectory_logger = TrajectoryLogger(recorder, instruction, "")
        # Store a history of commands and results to be appended to each call
        history: list[Any] = [{"role": "user", "content": instruction}]
        response = None

        async with settings.create_async_client() as client:
            # Continue only while the model is requesting shell work.
            for _ in range(self.MAX_TURNS):
                response = await client.responses.create(
                    model=settings.model,
                    input=history,
                    store=False,
                    background=False,
                    tools=[{"type": "shell", "environment": {"type": "local"}}],
                )

                history += response.output
                shell_calls = [item for item in response.output if item.type == "shell_call"]

                if not shell_calls:
                    trajectory_logger.record_response(response)
                    return response.output_text

                tool_results: list[tuple[str, str]] = []
                for item in shell_calls:
                    results: list[dict[str, Any]] = []
                    for command in item.action.commands:
                        results.append(await self.run_shell_command(command, context))

                    history.append(
                        {"type": "shell_call_output", "call_id": item.call_id, "output": results}
                    )
                    tool_results.append((item.call_id, json.dumps(results)))
                trajectory_logger.record_response(response, tool_results)

            raise RuntimeError(f"Agent exceeded the maximum of {self.MAX_TURNS} model turns.")
