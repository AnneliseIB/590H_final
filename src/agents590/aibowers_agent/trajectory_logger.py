from __future__ import annotations

import json
from typing import cast

from openai.types.responses import Response

from agents590.atif import (
    ATIFMetrics,
    ATIFRecorder,
    ATIFToolCall,
    JSONValue,
)


class TrajectoryLogger:
    """Translate Responses API events into steps owned by an ATIF recorder."""

    def __init__(self, recorder: ATIFRecorder, user: str, system: str) -> None:
        self.recorder = recorder
        self.user = user
        self.system = system
        self.tokens_prompt = 0
        self.tokens_cached = 0
        self.tokens_completion = 0
        self.recorder.add("system", system)
        self.recorder.add("user", user)

    def record_response(
        self, response: Response, tool_results: list[tuple[str, str]] | None = None
    ) -> None:
        """Record one model response, including tool calls and token usage."""

        # Parse tool calls
        tool_calls: list[ATIFToolCall] = []
        for item in response.output:
            if item.type == "shell_call":
                tool_calls.append(
                    {
                        "tool_call_id": item.call_id,
                        "function_name": "shell",
                        "arguments": cast(
                            JSONValue,
                            {"commands": list(item.action.commands)},
                        ),
                    }
                )
            elif item.type == "function_call":
                try:
                    parsed_arguments: object = json.loads(item.arguments)
                except json.JSONDecodeError:
                    parsed_arguments = None
                arguments: dict[str, JSONValue]
                if isinstance(parsed_arguments, dict):
                    arguments = cast(dict[str, JSONValue], parsed_arguments)
                else:
                    arguments = {"raw_arguments": item.arguments}
                tool_calls.append(
                    {
                        "tool_call_id": item.call_id,
                        "function_name": item.name,
                        "arguments": cast(JSONValue, arguments),
                    }
                )

        # Update metrics and create metrics object
        metrics: ATIFMetrics | None = None
        if response.usage is not None:
            prompt_tokens = response.usage.input_tokens
            completion_tokens = response.usage.output_tokens
            cached_tokens = response.usage.input_tokens_details.cached_tokens
            self.tokens_prompt += prompt_tokens
            self.tokens_completion += completion_tokens
            self.tokens_cached += cached_tokens
            metrics = {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "cached_tokens": cached_tokens,
            }

        message = response.output_text

        # Record step if there is somethign  to record
        if tool_calls or message or metrics is not None:
            fields: dict[str, JSONValue] = {
                "model_name": response.model or self.recorder.document["agent"]["model_name"]
            }
            if tool_calls:
                fields["tool_calls"] = cast(JSONValue, tool_calls)
                if tool_results:
                    fields["observation"] = cast(
                        JSONValue,
                        {
                            "results": [
                                {"source_call_id": call_id, "content": result}
                                for call_id, result in tool_results
                            ]
                        },
                    )
            if metrics is not None:
                fields["metrics"] = cast(JSONValue, metrics)
            self.recorder.add("agent", message, **fields)

        self.recorder.document["final_metrics"] = {
            "total_prompt_tokens": self.tokens_prompt,
            "total_completion_tokens": self.tokens_completion,
            "total_cached_tokens": self.tokens_cached,
            "total_steps": len(self.recorder.document["steps"]),
        }
        self.recorder.write()
