const {
  RESOURCE_ID,
  RESOURCE_NAMES,
  committedOutgoing,
  getOpenOutgoingOffers,
  isValidBundle,
  stationFailed,
} = require('./bazaar-actions');

const OFFER_STATUS_OPEN = 1;
const ADVERTISEMENT_STATUS_ACTIVE = 1;
const RECENT_TRANSACTIONS = 5;

function parsePeerIds(value) {
  if (typeof value !== 'string') return [];
  return [...new Set(value.split(',').map(id => id.trim()).filter(Boolean))];
}

function resourceName(resource) {
  return RESOURCE_NAMES.find(name => RESOURCE_ID[name] === resource) ?? `unknown(${resource})`;
}

function resourceNames(list) {
  return (list?.items || []).map(resourceName);
}

function zeroBundle() {
  return Object.fromEntries(RESOURCE_NAMES.map(name => [name, 0]));
}

function ticksOfSupply(inventory, upkeep) {
  return Object.fromEntries(RESOURCE_NAMES.map(name => {
    const need = upkeep?.[name] || 0;
    return [name, need > 0 ? Math.floor((inventory?.[name] || 0) / need) : null];
  }));
}

/**
 * Per-resource quantities computed from this station's own stock, production
 * and upkeep, so the agent can size trades without arithmetic. Production is
 * last tick's, so it reads as zero before the first tick.
 */
function resourcePlan({ available, upkeep, production, ticksRemaining, horizon }) {
  return Object.fromEntries(RESOURCE_NAMES.map(name => {
    const use = upkeep?.[name] || 0;
    const net = (production?.[name] || 0) - use;
    const projectedEnd = ticksRemaining === null ? null : available[name] + net * ticksRemaining;
    const spareNow = Math.max(available[name] - use, 0);
    return [name, {
      // What can be paid out now while still covering upkeep to the final tick.
      surplus: projectedEnd === null ? spareNow : Math.max(Math.min(spareNow, projectedEnd), 0),
      shortfall_next_ticks: Math.max(-net * horizon - available[name], 0),
      shortfall_by_end: projectedEnd === null ? null : Math.max(-projectedEnd, 0),
      projected_end_stock: projectedEnd,
    }];
  }));
}

/**
 * Peers the station can usefully trade with. The server directory lists every
 * configured station, including ones with no client, so prefer the launcher's
 * list, then stations seen trading or advertising, then the directory.
 */
function tradingPartners(state, peerIds, failedPeers) {
  const selfId = state.self?.stationId;
  const alive = ids => ids.filter(id => id !== selfId && !failedPeers.has(id));
  if (peerIds.length) return { source: 'connected clients', stations: alive(peerIds) };
  const seen = new Set();
  for (const ad of state.advertisements?.items || []) seen.add(ad.stationId);
  for (const item of [...(state.offers?.items || []), ...(state.transactions?.items || [])]) {
    seen.add(item.proposerId);
    seen.add(item.recipientId);
  }
  seen.delete(undefined);
  if (alive([...seen]).length) {
    return { source: 'stations seen trading or advertising', stations: alive([...seen]) };
  }
  return {
    source: 'directory (some stations may have no client)',
    stations: alive((state.directory?.items || []).map(item => item.stationId)),
  };
}

/** A decoded, decision-focused view of the state for the model. */
function buildBriefing(state, { peerIds = [], commandsThisTick = 0, failedPeers = new Set() } = {}) {
  const self = state.self || {};
  const selfId = self.stationId;
  const tick = state.tick;
  const rules = state.rules || {};
  const inventory = self.inventory || zeroBundle();
  const openOutgoing = getOpenOutgoingOffers(state, tick);
  const committed = committedOutgoing(openOutgoing);
  const available = Object.fromEntries(RESOURCE_NAMES.map(name => [
    name, (inventory[name] || 0) - committed[name],
  ]));

  const incoming = (state.offers?.items || [])
    .filter(offer => offer.recipientId === selfId && offer.status === OFFER_STATUS_OPEN
      && offer.expiresTick > tick && !failedPeers.has(offer.proposerId))
    .map(offer => ({
      offer_id: offer.offerId,
      from: offer.proposerId,
      // Offer bundles use the proposer's perspective; restate them for this station.
      you_get: offer.give,
      you_give: offer.receive,
      expires_tick: offer.expiresTick,
      affordable: isValidBundle(offer.receive)
        && RESOURCE_NAMES.every(name => available[name] >= offer.receive[name]),
    }));

  const ads = (state.advertisements?.items || [])
    .filter(ad => ad.status === undefined || ad.status === ADVERTISEMENT_STATUS_ACTIVE)
    .map(ad => ({
      advertisement_id: ad.advertisementId,
      station_id: ad.stationId,
      selling: resourceNames(ad.selling),
      seeking: resourceNames(ad.seeking),
      expires_tick: ad.expiresTick,
    }));

  const commandLimit = rules.newCommandsPerStationPerTick;
  const finalTick = Number.isSafeInteger(rules.durationTicks) ? rules.durationTicks : null;
  const ticksRemaining = finalTick === null ? null : Math.max(finalTick - tick, 0);
  // Offers live this long, so a trade should cover at least this many ticks.
  const horizon = Number.isSafeInteger(rules.maxOfferTtlTicks) && rules.maxOfferTtlTicks > 0
    ? rules.maxOfferTtlTicks : 3;

  return {
    note: 'Decoded summary of current_state. Use these lists to choose actions.',
    tick,
    final_tick: finalTick,
    ticks_remaining: ticksRemaining,
    seconds_per_tick: Number.isSafeInteger(rules.tickDurationMs) ? rules.tickDurationMs / 1000 : null,
    station: {
      id: selfId,
      specialty: self.specialty === undefined ? null : resourceName(self.specialty),
      health: self.health,
      max_health: rules.maxHealth,
      failed: stationFailed(state),
      inventory,
      upkeep_per_tick: self.upkeepPerTick,
      last_production: self.lastProduction,
      last_unmet_upkeep: self.lastUnmetUpkeep,
      ticks_of_supply: ticksOfSupply(inventory, self.upkeepPerTick),
      available_after_open_offers: available,
    },
    plan_horizon_ticks: horizon,
    production_known: tick > 0,
    resource_plan: resourcePlan({
      available,
      upkeep: self.upkeepPerTick,
      production: self.lastProduction,
      ticksRemaining,
      horizon,
    }),
    shortage_damage_per_missing_unit: rules.shortageDamagePerUnit,
    command_budget: {
      new_commands_left_this_tick: Number.isSafeInteger(commandLimit)
        ? Math.max(commandLimit - commandsThisTick, 0) : null,
      open_outgoing_offer_slots_left: Number.isSafeInteger(rules.maxOpenOutgoingOffers)
        ? Math.max(rules.maxOpenOutgoingOffers - openOutgoing.length, 0) : null,
    },
    trading_partners: tradingPartners(state, peerIds, failedPeers),
    // Peers whose trades the server refused because they have failed.
    failed_peers: [...failedPeers],
    incoming_open_offers: incoming,
    my_open_offers: openOutgoing.map(offer => ({
      offer_id: offer.offerId,
      to: offer.recipientId,
      you_give: offer.give,
      you_get: offer.receive,
      expires_tick: offer.expiresTick,
    })),
    my_advertisement: ads.find(ad => ad.station_id === selfId) ?? null,
    peer_advertisements: ads.filter(ad => ad.station_id !== selfId),
    recent_transactions: (state.transactions?.items || []).slice(-RECENT_TRANSACTIONS).map(tx => ({
      transaction_id: tx.transactionId,
      proposer: tx.proposerId,
      recipient: tx.recipientId,
      proposer_gave: tx.give,
      proposer_received: tx.receive,
      settled_tick: tx.settledTick,
    })),
  };
}

/** Raw state without fields the briefing replaces or that grow without bound. */
function compactState(state) {
  const { directory: _directory, requestResults: _requestResults, ...rest } = state;
  return rest;
}

module.exports = { buildBriefing, compactState, parsePeerIds };
