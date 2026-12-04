const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMemoryAgentStrategy, createTomAgentStrategy } = require('../../../strategies/agent-based/conditions');
const { advertisement } = require('../../helpers/strategy-fixtures');

const state = (overrides = {}) => ({
	runId: 'run-1',
	snapshotSequence: 1,
	worldVersion: 2,
	tick: 0,
	self: { stationId: 'P01', inventory: { water: 30, food: 30, components: 30 } },
	rules: {
		newCommandsPerStationPerTick: 10,
		maxOpenOutgoingOffers: 5,
		maxOfferTtlTicks: 6,
		maxPublicationTtlTicks: 12,
	},
	offers: { items: [] },
	advertisements: { items: [advertisement('ad-1', [2], [1])] },
	...overrides,
});

const settle = () => new Promise(resolve => setImmediate(resolve));

const tomOffer = JSON.stringify({
	action: 'offer',
	recipient_id: 'P02',
	give: { water: 2, food: 0, components: 0 },
	receive: { water: 0, food: 1, components: 0 },
	reason: 'P02 seeks water and sells food.',
	predicted_acceptance: 0.7,
	belief_updates: [{ station_id: 'P02', likely_specialty: 'food', likely_needs: ['water'], confidence: 0.6 }],
});

function run(createStrategy, decisions) {
	const sent = [];
	const requests = [];
	const report = [];
	const strategy = createStrategy({
		sendClientMessage: message => sent.push(message),
		peerIds: ['P01', 'P02'],
		agentBridge: {
			requestDecision: async instruction => {
				requests.push(JSON.parse(instruction));
				return { decision: decisions[requests.length - 1] ?? '{"action":"wait"}' };
			},
			close() {},
		},
		runReportLogger: {
			recordSnapshot() {},
			recordDecision: decision => report.push({ type: 'decision', ...decision }),
			recordAttempt: (action, details) => report.push({ type: 'attempt', action, ...details }),
			recordResult() {},
		},
	});
	return { strategy, sent, requests, report };
}

test('tom-agent stores belief updates and returns them in the next prompt', async () => {
	const { strategy, sent, requests, report } = run(createTomAgentStrategy, [tomOffer]);
	strategy.onState(state());
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();

	assert.deepEqual(requests[0].peer_beliefs, []);
	assert.equal(requests[0].peer_facts[0].station_id, 'P02');
	assert.deepEqual(requests[0].replay_buffer.map(event => event.type), ['advertised']);

	// Agent metadata stays in the client; the server gets only the command.
	const command = sent[1].offer;
	assert.deepEqual(Object.keys(command.body).sort(), ['expiresTick', 'give', 'receive', 'recipientId']);
	const decision = report.find(entry => entry.type === 'decision');
	assert.equal(decision.prediction, 0.7);
	assert.equal(decision.beliefs[0].station_id, 'P02');
	assert.equal(report.find(entry => entry.type === 'attempt').prediction, 0.7);

	strategy.onResult({ runId: 'run-1', requestId: command.requestId, ok: true });
	strategy.onState(state({ snapshotSequence: 2, worldVersion: 3 }));
	await settle();
	assert.equal(requests.length, 2);
	assert.deepEqual(requests[1].peer_beliefs, [{
		station_id: 'P02', likely_specialty: 'food', likely_needs: ['water'], confidence: 0.6, updated_tick: 0,
	}]);
	strategy.close();
});

test('tom-agent tells the model when a belief update is rejected', async () => {
	const badBelief = JSON.stringify({
		action: 'wait', belief_updates: [{ station_id: 'P02', likely_specialty: 'gold' }],
	});
	const { strategy, requests } = run(createTomAgentStrategy, [badBelief]);
	strategy.onState(state());
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();
	strategy.onState(state({ snapshotSequence: 2, worldVersion: 3 }));
	await settle();

	const rejected = requests[1].recent_events.find(event => event.type === 'belief_updates_rejected');
	assert.match(rejected.message.reasons[0], /likely_specialty/);
	assert.deepEqual(requests[1].peer_beliefs, []);
	strategy.close();
});

test('memory-agent sends peer facts and the replay buffer but no beliefs', async () => {
	const { strategy, requests } = run(createMemoryAgentStrategy, [tomOffer]);
	strategy.onState(state());
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();
	assert.equal(requests[0].peer_beliefs, undefined);
	assert.equal(requests[0].peer_facts.length, 1);
	assert.equal(requests[0].replay_buffer.length, 1);
	strategy.close();
});
