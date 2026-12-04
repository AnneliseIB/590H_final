const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPeerModel } = require('../../../strategies/agent-based/peer-model');
const { advertisement } = require('../../helpers/strategy-fixtures');

const bundle = (water = 0, food = 0, components = 0) => ({ water, food, components });

function snapshot(tick, { offers = [], advertisements = [], transactions = [], runId = 'run-1' } = {}) {
	return {
		runId,
		tick,
		self: { stationId: 'P01' },
		offers: { items: offers },
		advertisements: { items: advertisements },
		transactions: { items: transactions },
	};
}

const offer = (offerId, proposerId, recipientId, give, receive, status, extra = {}) => ({
	offerId, proposerId, recipientId, give, receive, status, createdTick: 1, expiresTick: 4, ...extra,
});

test('counts peer facts and records peer-attributed events once', () => {
	const model = createPeerModel();
	const mine = offer('o-1', 'P01', 'P02', bundle(2), bundle(0, 1), 1);
	const theirs = offer('o-2', 'P02', 'P01', bundle(0, 3), bundle(1), 1);
	model.observe(snapshot(1, {
		offers: [mine, theirs],
		advertisements: [advertisement('ad-1', [2], [1], { createdTick: 1 })],
	}));
	// The same state again must not double count.
	model.observe(snapshot(1, {
		offers: [mine, theirs],
		advertisements: [advertisement('ad-1', [2], [1], { createdTick: 1 })],
	}));
	model.observe(snapshot(2, {
		advertisements: [advertisement('ad-1', [2], [1], { createdTick: 1 })],
		offers: [
			{ ...mine, status: 2, closedTick: { value: 2 } },
			{ ...theirs, status: 4, closedTick: { value: 4 } },
			offer('o-3', 'P03', 'P04', bundle(0, 0, 5), bundle(0, 2), 1),
		],
		transactions: [
			{ transactionId: 't-1', offerId: 'o-1', proposerId: 'P01', recipientId: 'P02', give: bundle(2), receive: bundle(0, 1), settledTick: 2 },
			{ transactionId: 't-2', offerId: 'o-9', proposerId: 'P03', recipientId: 'P04', give: bundle(0, 0, 4), receive: bundle(3), settledTick: 2 },
		],
	}));

	const { peer_facts: facts, replay_buffer: events, peer_beliefs: beliefs } = model.forPrompt();
	const p02 = facts.find(entry => entry.station_id === 'P02');
	assert.deepEqual(p02.my_offers_to_them, { accepted: 1, expired: 0, withdrawn: 0, ended: 0, open: 0 });
	assert.deepEqual(p02.their_offers_to_me, { accepted_by_me: 0, expired: 1, withdrawn: 0, ended: 0, open: 0 });
	assert.equal(p02.offers_proposed, 1);
	assert.deepEqual(p02.offered_to_give, bundle(0, 3));
	// Trades are restated from the peer's side: P02 gave the food.
	assert.deepEqual(p02.gave_in_trades, bundle(0, 1));
	assert.deepEqual(p02.received_in_trades, bundle(2));
	assert.equal(p02.trades_with_me, 1);
	assert.equal(p02.top_supplied_resource, 'food');
	assert.deepEqual(p02.current_advertisement, { selling: ['food'], seeking: ['water'], expires_tick: 6 });
	assert.equal(p02.last_active_tick, 2);

	const p03 = facts.find(entry => entry.station_id === 'P03');
	assert.equal(p03.trades_with_others, 1);
	assert.equal(p03.top_supplied_resource, 'components');
	assert.ok(!facts.some(entry => entry.station_id === 'P01'), 'no facts about this station itself');

	assert.deepEqual(events.map(event => event.type), [
		'advertised', 'offer_to_me', 'offer_between_peers', 'accepted_my_offer', 'trade_between_peers',
	]);
	assert.match(events[3].detail, /P02 accepted your offer: you gave 2 water, got 1 food/);
	assert.deepEqual(beliefs, []);
});

test('keeps only the newest events and resets on a new run', () => {
	const model = createPeerModel({ maxEvents: 2 });
	for (let tick = 1; tick <= 4; tick += 1) {
		model.observe(snapshot(tick, { advertisements: [advertisement(`ad-${tick}`, [2], [], { createdTick: tick })] }));
	}
	assert.deepEqual(model.forPrompt().replay_buffer.map(event => event.tick), [3, 4]);

	model.applyBeliefUpdates([{ station_id: 'P02', likely_specialty: 'food' }], 4);
	model.observe(snapshot(0, { runId: 'run-2' }));
	assert.deepEqual(model.forPrompt(), { peer_facts: [], replay_buffer: [], peer_beliefs: [] });
});

test('merges valid belief updates and reports invalid ones', () => {
	const model = createPeerModel();
	model.observe(snapshot(1));
	const first = model.applyBeliefUpdates([
		{ station_id: 'P02', likely_specialty: 'food', likely_needs: ['water'], confidence: 1.4,
			cooperativeness: 'high', evidence: 'Sells food; accepted water.' },
		{ station_id: 'P01', likely_specialty: 'water' },
		{ station_id: 'P03', likely_specialty: 'gold' },
		{ station_id: 'P04' },
	], 1);
	assert.deepEqual(first.applied, ['P02']);
	assert.equal(first.rejected.length, 3);

	// Fields left out keep their earlier values.
	model.applyBeliefUpdates([{ station_id: 'P02', cooperativeness: 'low', likely_needs: null }], 3);
	assert.deepEqual(model.forPrompt().peer_beliefs, [{
		station_id: 'P02',
		likely_specialty: 'food',
		likely_needs: ['water'],
		cooperativeness: 'low',
		confidence: 1,
		evidence: 'Sells food; accepted water.',
		updated_tick: 3,
	}]);
	assert.deepEqual(model.applyBeliefUpdates('P02 is nice', 3).rejected, ['belief_updates must be a list.']);
});

test('the memory-only control keeps facts and events but no beliefs', () => {
	const model = createPeerModel({ includeBeliefs: false });
	model.observe(snapshot(1, { advertisements: [advertisement('ad-1', [2], [])] }));
	assert.deepEqual(model.applyBeliefUpdates([{ station_id: 'P02', likely_specialty: 'food' }], 1),
		{ applied: [], rejected: [] });
	const prompt = model.forPrompt();
	assert.equal(prompt.peer_beliefs, undefined);
	assert.equal(prompt.peer_facts.length, 1);
	assert.equal(prompt.replay_buffer.length, 1);
});

test('marks a failed peer once', () => {
	const model = createPeerModel();
	model.observe(snapshot(1));
	model.markFailed('P05', 1);
	model.markFailed('P05', 2);
	const { peer_facts: facts, replay_buffer: events } = model.forPrompt();
	assert.equal(facts.find(entry => entry.station_id === 'P05').failed, true);
	assert.deepEqual(events.map(event => event.type), ['peer_failed']);
});
