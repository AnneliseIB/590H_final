const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAibowersAgentStrategy } = require('../../../strategies/agent-based/agent-strategy');

const state = () => ({
	runId: 'run-1',
	snapshotSequence: 1,
	worldVersion: 2,
	tick: 0,
	self: {
		stationId: 'P01',
		inventory: { water: 30, food: 30, components: 30 },
	},
	rules: {
		newCommandsPerStationPerTick: 10,
		maxOpenOutgoingOffers: 5,
		maxOfferTtlTicks: 6,
		maxPublicationTtlTicks: 12,
	},
	offers: { items: [] },
	advertisements: { items: [] },
});

const settle = () => new Promise(resolve => setImmediate(resolve));

// The real bridge resolves to { decision, usage }; decision is the JSON text.
const answer = decision => ({ decision });

const quietReport = () => ({ recordSnapshot() {}, recordDecision() {}, recordAttempt() {} });

function deferred() {
	let resolve;
	const promise = new Promise(done => { resolve = done; });
	return { promise, resolve };
}

test('strategy sends readiness before asking the agent for an action', async () => {
	const sent = [];
	const requests = [];
	const agentBridge = {
		requestDecision: async instruction => {
			requests.push(JSON.parse(instruction));
			return answer('{"action":"wait"}');
		},
		close() {},
	};
	const strategy = createAibowersAgentStrategy({
		sendClientMessage: message => sent.push(message),
		agentBridge,
		runReportLogger: {
			recordSnapshot() {},
			recordDecision() {},
			recordAttempt() {},
		},
	});

	strategy.onState(state());
	assert.deepEqual(sent[0], {
		ready: {
			type: 1,
			protocolVersion: '2.0',
			runId: 'run-1',
			ready: true,
			snapshotSequence: 1,
		},
	});
	assert.equal(requests.length, 0);

	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();

	assert.equal(requests.length, 1);
	assert.equal(requests[0].current_state.runId, 'run-1');
	assert.equal(sent.length, 1);
	strategy.close();
});

test('strategy maps a model offer and waits for its result and next state', async () => {
	const sent = [];
	const reportEvents = [];
	let calls = 0;
	const strategy = createAibowersAgentStrategy({
		sendClientMessage: message => sent.push(message),
		agentBridge: {
			requestDecision: async () => {
				calls += 1;
				return calls === 1 ? {
					decision: '{"action":"offer","reason":"Trade available resources for food.",'
						+ '"recipient_id":"P02","give":{"water":2,"food":0,"components":0},'
						+ '"receive":{"water":0,"food":1,"components":0},"expires_tick":6}',
					usage: { inputTokens: 25, outputTokens: 8, cachedTokens: 2 },
				}
					: answer('{"action":"wait"}');
			},
			close() {},
		},
		runReportLogger: {
			recordSnapshot() {},
			recordDecision: decision => reportEvents.push({ type: 'decision', ...decision }),
			recordAttempt: action => reportEvents.push({ type: 'attempt', action }),
		},
	});

	strategy.onState(state());
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();

	const command = sent[1].offer;
	assert.equal(command.type, 1);
	assert.equal(command.protocolVersion, '2.0');
	assert.equal(command.runId, 'run-1');
	assert.ok(command.requestId);
	assert.deepEqual(command.body, {
		recipientId: 'P02',
		give: { water: 2, food: 0, components: 0 },
		receive: { water: 0, food: 1, components: 0 },
		expiresTick: 6,
	});
	assert.equal(reportEvents[0].type, 'decision');
	assert.equal(reportEvents[0].action, 'offer');
	assert.equal(reportEvents[0].reason, 'Trade available resources for food.');
	assert.deepEqual(reportEvents[0].usage, {
		inputTokens: 25,
		outputTokens: 8,
		cachedTokens: 2,
	});
	assert.deepEqual(reportEvents[1], { type: 'attempt', action: 'offer' });

	strategy.onResult({ runId: 'run-1', requestId: command.requestId, ok: true });
	await settle();
	assert.equal(calls, 1);

	strategy.onState({ ...state(), snapshotSequence: 2, worldVersion: 3 });
	await settle();
	assert.equal(calls, 2);
	assert.equal(sent.length, 2);
	strategy.close();
});

test('strategy asks the agent about state updates with and without open offers', async () => {
	const requests = [];
	const decisions = [];
	const strategy = createAibowersAgentStrategy({
		sendClientMessage() {},
		agentBridge: {
			requestDecision: async instruction => {
				requests.push(JSON.parse(instruction));
				return answer('{"action":"wait"}');
			},
			close() {},
		},
		runReportLogger: {
			recordSnapshot() {},
			recordDecision: decision => decisions.push(decision),
			recordAttempt() {},
		},
	});

	strategy.onState(state());
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();
	assert.equal(requests.length, 1);

	strategy.onState({
		...state(),
		snapshotSequence: 2,
		self: { stationId: 'P01', inventory: { water: 12, food: 8, components: 4 } },
		advertisements: {
			items: [{ stationId: 'P02', selling: { items: [2] }, seeking: { items: [1] } }],
		},
	});
	await settle();
	assert.equal(requests.length, 2);
	assert.deepEqual(requests[1].current_state.self.inventory, {
		water: 12,
		food: 8,
		components: 4,
	});
	assert.equal(requests[1].current_state.advertisements.items[0].stationId, 'P02');
	assert.equal(decisions.at(-1).action, 'wait');
	assert.equal(decisions.at(-1).reason, undefined);

	strategy.onState({
		...state(),
		snapshotSequence: 3,
		offers: {
			items: [{
				offerId: 'offer-1',
				status: 1,
				expiresTick: 6,
			}],
		},
	});
	await settle();
	assert.equal(requests.length, 3);
	strategy.close();
});

test('strategy sets expiry and re-checks a decision that arrives after a newer state', async () => {
	const sent = [];
	const decisions = [];
	const reply = deferred();
	let calls = 0;
	const strategy = createAibowersAgentStrategy({
		sendClientMessage: message => sent.push(message),
		agentBridge: {
			requestDecision: () => {
				calls += 1;
				return calls === 1 ? reply.promise : Promise.resolve(answer('{"action":"wait"}'));
			},
			close() {},
		},
		runReportLogger: { ...quietReport(), recordDecision: decision => decisions.push(decision) },
	});

	strategy.onState(state());
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();
	strategy.onState({ ...state(), snapshotSequence: 2, worldVersion: 3, tick: 1 });
	reply.resolve(answer('{"action":"offer","reason":"Swap water for food.","recipient_id":"P02",'
		+ '"give":{"water":2,"food":0,"components":0},'
		+ '"receive":{"water":0,"food":1,"components":0}}'));
	await settle();

	assert.equal(sent.length, 2);
	assert.equal(sent[1].offer.body.expiresTick, 7);
	assert.equal(decisions[0].action, 'offer');
	assert.match(decisions[0].reason, /Decided on tick 0; re-checked on tick 1/);
	strategy.close();
});

test('strategy reports a blocked decision to the agent and asks once more', async () => {
	const requests = [];
	const decisions = [];
	const strategy = createAibowersAgentStrategy({
		sendClientMessage() {},
		agentBridge: {
			requestDecision: async instruction => {
				requests.push(JSON.parse(instruction));
				return answer('{"action":"accept","offer_id":"missing","reason":"Take it."}');
			},
			close() {},
		},
		runReportLogger: { ...quietReport(), recordDecision: decision => decisions.push(decision) },
	});

	strategy.onState(state());
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();

	assert.equal(requests.length, 2);
	assert.equal(requests[1].latest_event.type, 'decision_blocked');
	assert.equal(requests[1].recent_events.at(-1).type, 'decision_blocked');
	assert.match(decisions[0].reason, /not open and addressed to this station.*accept/);
	strategy.close();
});

test('strategy skips the agent when the per-tick command limit is used', async () => {
	let calls = 0;
	const sent = [];
	const limited = () => ({ ...state(), rules: { ...state().rules, newCommandsPerStationPerTick: 1 } });
	const strategy = createAibowersAgentStrategy({
		sendClientMessage: message => sent.push(message),
		agentBridge: {
			requestDecision: async () => {
				calls += 1;
				return answer('{"action":"advertise","selling":["water"],"seeking":["food"],"reason":"List."}');
			},
			close() {},
		},
		runReportLogger: quietReport(),
	});

	strategy.onState(limited());
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();
	assert.equal(sent[1].advertise.body.expiresTick, 12);
	strategy.onResult({ runId: 'run-1', requestId: sent[1].advertise.requestId, ok: true });
	strategy.onState({ ...limited(), snapshotSequence: 2, worldVersion: 3 });
	await settle();
	assert.equal(calls, 1);

	strategy.onState({ ...limited(), snapshotSequence: 3, worldVersion: 4, tick: 1 });
	await settle();
	assert.equal(calls, 2);
	strategy.close();
});

test('strategy briefs the agent with decoded, actionable offers and partners', async () => {
	const requests = [];
	const strategy = createAibowersAgentStrategy({
		sendClientMessage() {},
		agentBridge: {
			requestDecision: async instruction => {
				requests.push(JSON.parse(instruction));
				return answer('{"action":"wait"}');
			},
			close() {},
		},
		runReportLogger: quietReport(),
		peerIds: ['P01', 'P02', 'P03'],
	});
	const offer = (offerId, proposerId, recipientId, status) => ({
		offerId, proposerId, recipientId, status, expiresTick: 3,
		give: { water: 0, food: 2, components: 0 },
		receive: { water: 2, food: 0, components: 0 },
	});

	strategy.onState({
		...state(),
		self: { ...state().self, specialty: 1, upkeepPerTick: { water: 2, food: 1, components: 1 } },
		directory: { items: [{ stationId: 'P04' }] },
		offers: { items: [
			offer('open-to-me', 'P02', 'P01', 1),
			offer('accepted', 'P02', 'P01', 2),
			offer('between-peers', 'P03', 'P02', 1),
		] },
		advertisements: { items: [
			{ advertisementId: 'ad-1', stationId: 'P02', status: 1, selling: { items: [2] },
				seeking: { items: [1] }, expiresTick: 3 },
		] },
	});
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();

	const { briefing, current_state: currentState } = requests[0];
	assert.equal(briefing.station.specialty, 'water');
	assert.deepEqual(briefing.station.ticks_of_supply, { water: 15, food: 30, components: 30 });
	assert.deepEqual(briefing.trading_partners.stations, ['P02', 'P03']);
	assert.deepEqual(briefing.incoming_open_offers, [{
		offer_id: 'open-to-me',
		from: 'P02',
		you_get: { water: 0, food: 2, components: 0 },
		you_give: { water: 2, food: 0, components: 0 },
		expires_tick: 3,
		affordable: true,
	}]);
	assert.deepEqual(briefing.peer_advertisements[0].selling, ['food']);
	assert.equal(currentState.directory, undefined);
	strategy.close();
});

test('strategy withdraws its own open offer', async () => {
	const sent = [];
	const strategy = createAibowersAgentStrategy({
		sendClientMessage: message => sent.push(message),
		agentBridge: {
			requestDecision: async () => answer('{"action":"withdraw","object_id":"offer-1","reason":"Free slot."}'),
			close() {},
		},
		runReportLogger: quietReport(),
	});

	strategy.onState({
		...state(),
		offers: { items: [{
			offerId: 'offer-1', proposerId: 'P01', recipientId: 'P02', status: 1, expiresTick: 3,
			give: { water: 2, food: 0, components: 0 }, receive: { water: 0, food: 1, components: 0 },
		}] },
	});
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();

	assert.equal(sent[1].withdraw.body.objectId, 'offer-1');
	strategy.close();
});

test('strategy stops offering to a peer the server reports as failed', async () => {
	const sent = [];
	const requests = [];
	const decisions = [];
	const offerToP02 = '{"action":"offer","reason":"Water for food.","recipient_id":"P02",'
		+ '"give":{"water":2,"food":0,"components":0},"receive":{"water":0,"food":1,"components":0}}';
	const strategy = createAibowersAgentStrategy({
		sendClientMessage: message => sent.push(message),
		agentBridge: {
			requestDecision: async instruction => {
				requests.push(JSON.parse(instruction));
				return answer(requests.length === 2 ? '{"action":"wait"}' : offerToP02);
			},
			close() {},
		},
		runReportLogger: { ...quietReport(), recordDecision: decision => decisions.push(decision) },
		peerIds: ['P01', 'P02', 'P03'],
	});

	strategy.onState(state());
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();
	const { requestId } = sent[1].offer;
	strategy.onResult({ runId: 'run-1', requestId, ok: false, code: 11 });
	strategy.onState({ ...state(), snapshotSequence: 2, worldVersion: 3, tick: 1 });
	await settle();

	assert.deepEqual(requests[1].briefing.failed_peers, ['P02']);
	assert.deepEqual(requests[1].briefing.trading_partners.stations, ['P03']);

	strategy.onState({ ...state(), snapshotSequence: 3, worldVersion: 4, tick: 2 });
	await settle();
	assert.equal(sent.length, 2);
	assert.match(decisions.at(-2).reason, /P02 has failed/);
	strategy.close();
});

test('strategy stops asking the agent once its own station has failed', async () => {
	let calls = 0;
	const decisions = [];
	const strategy = createAibowersAgentStrategy({
		sendClientMessage() {},
		agentBridge: {
			requestDecision: async () => {
				calls += 1;
				return answer('{"action":"wait"}');
			},
			close() {},
		},
		runReportLogger: { ...quietReport(), recordDecision: decision => decisions.push(decision) },
	});
	const failed = sequence => ({
		...state(), snapshotSequence: sequence, tick: sequence,
		self: { ...state().self, health: 0, failedOnce: true },
	});

	strategy.onState(state());
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();
	strategy.onState(failed(2));
	strategy.onState(failed(3));
	await settle();

	assert.equal(calls, 1);
	assert.deepEqual(decisions.map(decision => decision.action), ['wait', 'stopped']);
	strategy.close();
});

test('strategy briefs the agent with surplus and shortfalls from its own numbers', async () => {
	const requests = [];
	const strategy = createAibowersAgentStrategy({
		sendClientMessage() {},
		agentBridge: {
			requestDecision: async instruction => {
				requests.push(JSON.parse(instruction));
				return answer('{"action":"wait"}');
			},
			close() {},
		},
		runReportLogger: quietReport(),
	});
	// P01 at tick 10 of a 30-tick run, producing 4 water a tick.
	const p01 = sequence => ({
		...state(),
		snapshotSequence: sequence,
		tick: 10,
		rules: { ...state().rules, durationTicks: 30, maxOfferTtlTicks: 3 },
		self: {
			stationId: 'P01',
			inventory: { water: 20, food: 4, components: 0 },
			upkeepPerTick: { water: 2, food: 1, components: 1 },
			lastProduction: { water: 4, food: 0, components: 0 },
		},
	});

	strategy.onState(p01(1));
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();
	strategy.onState(p01(2));
	await settle();

	const { briefing, recent_events: recentEvents } = requests[1];
	assert.equal(briefing.plan_horizon_ticks, 3);
	assert.deepEqual(briefing.resource_plan, {
		water: { surplus: 18, shortfall_next_ticks: 0, shortfall_by_end: 0, projected_end_stock: 60 },
		food: { surplus: 0, shortfall_next_ticks: 0, shortfall_by_end: 16, projected_end_stock: -16 },
		components: {
			surplus: 0, shortfall_next_ticks: 3, shortfall_by_end: 20, projected_end_stock: -20,
		},
	});
	assert.ok(recentEvents.every(event => event.type !== 'state'));
	strategy.close();
});

test('strategy discards a late decision when an unseen incoming offer arrived', async () => {
	const sent = [];
	const decisions = [];
	const firstReply = deferred();
	const requests = [];
	const strategy = createAibowersAgentStrategy({
		sendClientMessage: message => sent.push(message),
		agentBridge: {
			requestDecision: instruction => {
				requests.push(JSON.parse(instruction));
				return requests.length === 1 ? firstReply.promise
					: Promise.resolve(answer('{"action":"accept","offer_id":"offer-9","reason":"Water."}'));
			},
			close() {},
		},
		runReportLogger: { ...quietReport(), recordDecision: decision => decisions.push(decision) },
	});
	const incoming = {
		offerId: 'offer-9', proposerId: 'P02', recipientId: 'P01', status: 1, expiresTick: 3,
		give: { water: 0, food: 6, components: 0 }, receive: { water: 6, food: 0, components: 0 },
	};

	strategy.onState(state());
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();
	strategy.onState({ ...state(), snapshotSequence: 2, worldVersion: 3, offers: { items: [incoming] } });
	firstReply.resolve(answer('{"action":"offer","reason":"Mirror.","recipient_id":"P02",'
		+ '"give":{"water":6,"food":0,"components":0},"receive":{"water":0,"food":6,"components":0}}'));
	await settle();

	assert.equal(decisions[0].action, 'stale offer');
	assert.match(decisions[0].reason, /new incoming offer arrived/);
	assert.equal(requests[1].briefing.incoming_open_offers[0].offer_id, 'offer-9');
	assert.equal(sent[1].accept.body.offerId, 'offer-9');
	strategy.close();
});

test('strategy records the agent configuration and stops asking once the run ends', async () => {
	let calls = 0;
	const agentInfo = [];
	const agent = { kind: 'baseline', model: 'test-deployment', instructions_sha256: 'abc' };
	const strategy = createAibowersAgentStrategy({
		sendClientMessage() {},
		agentBridge: {
			requestDecision: async () => {
				calls += 1;
				return { ...answer('{"action":"wait"}'), agent };
			},
			close() {},
		},
		runReportLogger: { ...quietReport(), recordAgentInfo: info => agentInfo.push(info) },
	});

	strategy.onState({ ...state(), phase: 2 });
	strategy.onReadiness({ runId: 'run-1', ready: true, snapshotSequence: 1 });
	await settle();
	// PHASE_FINISHED: every command would be rejected, so no model call is spent.
	strategy.onState({ ...state(), snapshotSequence: 2, tick: 1, phase: 4 });
	await settle();

	assert.equal(calls, 1);
	assert.deepEqual(agentInfo, [agent]);
	strategy.close();
});
