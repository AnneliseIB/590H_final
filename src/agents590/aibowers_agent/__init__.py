"""Aibowers simple prelim agent"""

import subprocess
from typing import Any

from agents590.contracts import RunContext
from agents590.provider import UNCOpenAISettings


class MyAgent:
    """A simple agent!"""

    MAX_TURNS = 30

    def provider_settings(self, context: RunContext) -> UNCOpenAISettings:
        """Prefer the per-run model to the environment's configured deployment."""
        return UNCOpenAISettings.from_env(model=context.model)

    def run_shell_command(self, command: str, context: RunContext) -> dict[str, Any]:
        """Run a shell command and return the output."""
        type = ""
        p = subprocess.Popen(
            command,
            shell=True,
            cwd=context.cwd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

        try:
            out, err = p.communicate(timeout=60)
            type = "exit"

        except subprocess.TimeoutExpired:
            p.kill()
            out, err = p.communicate()
            type = "timeout"

        return {"stdout": out, "stderr": err, "outcome": {"type": type, "exit_code": p.returncode}}

    async def run(self, instruction: str, context: RunContext) -> str:
        settings = self.provider_settings(context)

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
                    return response.output_text

                for item in shell_calls:
                    results: list[dict[str, Any]] = []
                    for command in item.action.commands:
                        results.append(self.run_shell_command(command, context))

                    history.append(
                        {"type": "shell_call_output", "call_id": item.call_id, "output": results}
                    )

            raise RuntimeError(f"Agent exceeded the maximum of {self.MAX_TURNS} model turns.")
