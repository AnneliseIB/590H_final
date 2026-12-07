# Agent Theory of Mind in a Simple trading game

_The following was implemented for the final project in COMP590H (AI Engineering)_

Visit the live Github Pages [here](https://anneliseib.github.io/590H_final/)!

This project seeks to test how theory of mind changes the behavior of a custom agent in a simple trading game. The game, run via websocket performance, tasks clients with trading resources to stay alive and improve surplus. Agent performance across survival, surplus, and strategy metrics is compared to evaluate the effictiveness of ToM.

**Questions**
1. Does implementing theory of mind improve agent strategy in a simple, competitive game?

**Sources**  
- [Theory of Mind for Multi-Agent Collaboration via Large Language Models](https://aclanthology.org/2023.emnlp-main.13/) (Li et al., EMNLP 2023)
- [Hypothetical Minds: Scaffolding Theory of Mind for Multi-Agent Tasks with Large Language Models](https://arxiv.org/abs/2407.07086)(Cross et al.)


## Settings
- Model: <gpt-6-luna> via UNC Azure
- Client: Client runs agent via `bazaar_worker.py`
- Test server: 8000ms tick length, 30 ticks per game.  Full scenario settings reprinted below

### Agent set-up

*BazaarAgent*
- Agent runs in a single-turn prompt with `DECISION_INSTRUCTIONS` to describe game and tools for each game action. Agent recieves game state and short action buffer. 

*MemoryBazaarAgent*
_This agent was not run in the results below, but should be included in future runs to improve benchmark_

- Subclasses BazaarAgent. Agent recieves `peer_facts` and `replay_buffer` constructed in `agent-briefing.js` and determined by `agent-strategy.js`. MemoryBazaarAgent includes `MEMORY_INSTRUCTIONS` describes purpose of history and replay buffer.

*TomBazaarAgent*

- Subclasses BazaarAgent.  Includes `TOM_INSTRUCTIONS` prompt to explain beliefs and prompt model reflection.  Belief schema is stored `BELIEF_UPDATE`, a dict that includes structure predictions on things like `likely_specialty` (stored as an enum) and written descriptions of evidence. The model emits belief updates according to the schema which are stored in `peer-model.js`


## Running the model

The experiement was run on a test server developed in-class to model the Spaceport Bazaar game.  The server repo can be accessed [here](https://github.com/escoats/spaceport_test_server).

The server checks a set of per-client credentials that are regenerated on every run. The credentials should be stored in `validation-credentials.json` under `/src`

Copy the following scenario into the servers `default.json`:

```
{
  "duration_ticks": 30,
  "tick_duration_ms": 8000,
  "economy": {"upkeep": {"water": 2, "food": 1, "components": 1}, "production_per_tick":8, "max_health": 100, "shortage_damage_per_unit": 2, "recovery_per_fully_supplied_tick": 1, "max_offer_ttl_ticks": 3, "max_open_outgoing_offers": 1},
  "stations": [
    {"id": "P01", "specialty": "water", "inventory": {"water": 24, "food": 6, "components": 8}},
    {"id": "P02", "specialty": "food", "inventory": {"water": 0, "food": 16, "components": 12}},
    {"id": "P03", "specialty": "components", "inventory": {"water": 8, "food": 8, "components": 12}}
  ]
}
```
Individual runs can be done with up to 9 clients.  To run an individual run, run the following command: 
```
make run MIN=3
```
Then, in a new terminal, run the following
```
cd /workspaces/590Final_Container/590H_final/src/client
unset BAZAAR_ACCESS_TOKEN BAZAAR_STATION_ID
cp ../../../spaceport_test_server/validation-credentials.json ../validation-credentials.json
npm run start:many -- --count 3 --strategy SET_STRATEGY

```

Support for the multi-strategy comparison run has been added under the aibowers-agent-support branch. Run the following command in the terminal to launch the comparison.

```
git switch aibowers-agent-support
uv run python -m spaceport_test_server.demo_server --scenario scenarios/SCENARIO_FILE.json   --credential-file ./validation-credentials.json --repeat-runs
```

Logs of the scenario will be updated to `client/logs`

## Results

Comparison between BazaarAgent and TomBazaar Agent.  Results based on 4 Games each.  The following table is automatically reproduced per-test run

Each game is one observation. Difference = treatment − baseline, with a 95% bootstrap interval; p is a two-sided permutation test (exact when all splits can be listed).

| Group | Metric | aibowers-agent | tom-agent | Difference [95% CI] | d | p | Favours |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Outcome | **Unmet upkeep units (total)** (primary) | 31.50 ± 9.54 | 4.50 ± 2.52 | -27 [-35.50, -19] | -3.87 | 0.029 | tom-agent |
| Outcome | Mean final health | 83.75 ± 8.86 | 100 ± 0 | 16.25 [8, 24.08] | 2.59 | 0.029 | tom-agent |
| Outcome | Mean lowest health | 81 ± 5.46 | 97.17 ± 1.37 | 16.17 [12, 21.33] | 4.06 | 0.029 | tom-agent |
| Outcome | Shortage ticks (total) | 16.25 ± 4.19 | 2.25 ± 1.26 | -14 [-18, -10.75] | -4.52 | 0.029 | tom-agent |
| Outcome | Stations survived | 3 ± 0 | 3 ± 0 | 0 [0, 0] | — | 1 | — |
| Trading | Trades | 16 ± 1.41 | 21 ± 1.41 | 5 [3.50, 6.75] | 3.54 | 0.029 | tom-agent |
| Trading | Units received in trades | 376.50 ± 13.77 | 488.75 ± 13.23 | 112.25 [96.25, 128.25] | 8.31 | 0.029 | tom-agent |
| Trading | Offers proposed | 23 ± 2.58 | 26.75 ± 0.50 | 3.75 [1.50, 6] | 2.02 | 0.057 | — |
| Trading | Offer acceptance rate | 0.70 ± 0.03 | 0.78 ± 0.05 | 0.09 [0.04, 0.14] | 2.18 | 0.029 | tom-agent |
| Trading | Share of offers targeted | 0.85 ± 0.04 | 0.90 ± 0.06 | 0.06 [-0.01, 0.11] | 1.06 | 0.200 | tom-agent |
| Trading | Targeted offer acceptance rate | 0.70 ± 0.10 | 0.79 ± 0.11 | 0.10 [-0.03, 0.22] | 0.92 | 0.229 | tom-agent |
| Trading | Incoming offers accepted (rate) | 0.70 ± 0.03 | 0.78 ± 0.05 | 0.09 [0.04, 0.14] | 2.18 | 0.029 | — |
| Cost | Tokens | 599312.50 ± 23676.87 | 1009453.25 ± 71380.52 | 410140.75 [344151.25, 466754.50] | 7.71 | 0.029 | aibowers-agent |
| Cost | Mean response time (s) | 1.93 ± 0.11 | 2.34 ± 0.28 | 0.41 [0.18, 0.68] | 1.93 | 0.057 | aibowers-agent |
| Cost | Discarded late decisions | 16.50 ± 6.35 | 17.75 ± 2.63 | 1.25 [-5.25, 6] | 0.26 | 0.914 | aibowers-agent |
| Cost | Blocked decisions | 12.75 ± 5.56 | 17.75 ± 3.59 | 5 [-1, 10] | 1.07 | 0.229 | aibowers-agent |
| Cost | Failed model calls | 0.25 ± 0.50 | 0 ± 0 | -0.25 [-0.75, 0] | -0.71 | 1 | tom-agent |

With these group sizes the smallest possible two-sided p is 0.029.


## Limitations and next steps

- The results of this experiement are limited in their generalizability to Agent ToM as a whole because of the constrained action space of the game. Strategy, both what the agent percieves in others and what is implemented by the agent in response to others, is limited by the range of 6 actions and survival constraints of the game.
- The results above were run between BazaarAgent and TomBazaarAgent.  Because TomBazaarAgent contains more extensive context on actions, it is possible that the results were cause by additional context as opposed to Agent TOM. A new agent, MemoryBazaarAgent, has been added to improve future evaluations.  The agent includes the peer history that TomBazaarAgent has access to, but does not include the TOM prompting and belief repository. 

