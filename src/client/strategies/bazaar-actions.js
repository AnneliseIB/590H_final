const RESOURCE_ID = { water: 1, food: 2, components: 3 };
const RESOURCE_NAMES = Object.keys(RESOURCE_ID);

function parseDecision(output) {
  const decision = typeof output === 'string' ? JSON.parse(output) : output;
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)
    || typeof decision.action !== 'string') {
    throw new Error('Bazaar agent returned an invalid decision.');
  }
  return decision;
}

/**
 * Expiry is an absolute tick that must fall in (tick, tick + TTL], so the
 * client sets it, not the model: the latest tick the server allows in the
 * state current when the command is sent. It stays unset when the rules give
 * no valid TTL, and validateDecision then blocks the command.
 */
function prepareDecision(decision, state) {
  if (decision.action !== 'advertise' && decision.action !== 'offer') return decision;
  const { rules = {}, tick } = state;
  const maxTtl = decision.action === 'advertise'
    ? rules.maxPublicationTtlTicks : rules.maxOfferTtlTicks;
  if (!Number.isSafeInteger(tick) || !Number.isSafeInteger(maxTtl) || maxTtl < 1) {
    return { ...decision, expires_tick: undefined };
  }
  const finalTick = Number.isSafeInteger(rules.durationTicks) ? rules.durationTicks : Infinity;
  return { ...decision, expires_tick: Math.min(tick + maxTtl, finalTick) };
}

/** A station at zero health, or one that has failed before, can never trade again. */
function stationFailed(state) {
  return Boolean(state.self?.failedOnce) || state.self?.health === 0;
}

function commandLimitReached(state, commandsThisTick) {
  const limit = state.rules?.newCommandsPerStationPerTick;
  return Number.isSafeInteger(limit) && commandsThisTick >= limit;
}

function describeDecision(decision) {
  const { reason: _reason, action, ...details } = decision;
  const text = `${action} ${stableJson(details)}`;
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function commandFingerprint(decision, tick) {
  const { reason: _reason, ...command } = decision;
  return `${tick}:${stableJson(command)}`;
}

/**
 * Return why a decision cannot be sent now, or undefined if it can. The caller
 * checks readiness and the per-tick command limit before asking the agent.
 */
function validateDecision(decision, state, {
  attemptedCommands, syncedWorldVersions, failedPeers = new Set(),
}) {
  const action = decision.action;
  if (action === 'wait') return undefined;
  if (action === 'sync') {
    return syncedWorldVersions.has(state.worldVersion)
      ? 'A sync was already requested for this world version.' : undefined;
  }
  if (!['advertise', 'offer', 'accept', 'withdraw'].includes(action)) {
    return `Unsupported Bazaar decision action ${action}.`;
  }

  const rules = state.rules;
  if (!rules || !Number.isSafeInteger(rules.newCommandsPerStationPerTick)
    || rules.newCommandsPerStationPerTick < 0) {
    return 'The state is missing a valid per-tick command limit.';
  }

  const tick = state.tick;
  if (!Number.isSafeInteger(tick) || tick < 0) return 'The state has an invalid tick.';
  if (attemptedCommands.has(commandFingerprint(decision, tick))) {
    return 'This command was already attempted this tick.';
  }

  if ((action === 'advertise' || action === 'offer') && !(decision.expires_tick > tick)) {
    return `${action} expires_tick must be in the future and within the server TTL limit.`;
  }

  if (action === 'advertise') return validateAdvertisement(decision, state, tick);
  if (action === 'offer') return validateOffer(decision, state, rules, tick, failedPeers);
  if (action === 'accept') return validateAcceptance(decision, state, tick, failedPeers);
  return validateWithdrawal(decision, state, tick);
}

function validateAdvertisement(decision, state, tick) {
  if (!isResourceList(decision.selling) || !isResourceList(decision.seeking)) {
    return 'Advertisement resource lists must contain unique Bazaar resources.';
  }
  if (!decision.selling.length && !decision.seeking.length) {
    return 'An advertisement must sell or seek at least one resource.';
  }
  const active = (state.advertisements?.items || []).find(ad =>
    ad.stationId === state.self?.stationId && ad.status === 1 && ad.expiresTick > tick + 1);
  if (active && sameResources(active.selling?.items, decision.selling)
    && sameResources(active.seeking?.items, decision.seeking)) {
    return 'The station already has this active advertisement.';
  }
  return undefined;
}

function validateOffer(decision, state, rules, tick, failedPeers) {
  if (typeof decision.recipient_id !== 'string' || !decision.recipient_id.trim()
    || decision.recipient_id === state.self?.stationId) {
    return 'Offer recipient must be another station with a non-empty ID.';
  }
  if (failedPeers.has(decision.recipient_id)) {
    return `${decision.recipient_id} has failed and can no longer trade.`;
  }
  if (!isValidBundle(decision.give) || !isValidBundle(decision.receive)) {
    return 'Offer bundles must contain safe non-negative water, food, and components.';
  }
  if (total(decision.give) + total(decision.receive) === 0) {
    return 'An offer must transfer at least one resource.';
  }

  const openOutgoing = getOpenOutgoingOffers(state, tick);
  if (!Number.isSafeInteger(rules.maxOpenOutgoingOffers)
    || openOutgoing.length >= rules.maxOpenOutgoingOffers) {
    return 'The open outgoing offer limit has been reached.';
  }
  if (openOutgoing.some(offer => offer.recipientId === decision.recipient_id
    && sameBundle(offer.give, decision.give)
    && sameBundle(offer.receive, decision.receive))) {
    return 'An equivalent outgoing offer is already open.';
  }

  const inventory = state.self?.inventory;
  if (!hasSafeInventory(inventory)) return 'The state has invalid inventory values.';
  const committed = committedOutgoing(openOutgoing);
  if (RESOURCE_NAMES.some(resource =>
    inventory[resource] - committed[resource] < decision.give[resource])) {
    return 'The offer exceeds available resources after existing commitments.';
  }
  return undefined;
}

function validateAcceptance(decision, state, tick, failedPeers) {
  if (typeof decision.offer_id !== 'string' || !decision.offer_id.trim()) {
    return 'Accept decision requires a non-empty offer_id.';
  }
  const offer = (state.offers?.items || []).find(item =>
    item.offerId === decision.offer_id && item.status === 1 && item.expiresTick > tick
    && item.recipientId === state.self?.stationId);
  if (!offer) return 'The offer is not open and addressed to this station.';
  if (failedPeers.has(offer.proposerId)) {
    return `${offer.proposerId} has failed and can no longer trade.`;
  }

  const inventory = state.self?.inventory;
  if (!hasSafeInventory(inventory) || !isValidBundle(offer.receive)) {
    return 'The state has invalid inventory or offer values.';
  }
  const committed = committedOutgoing(getOpenOutgoingOffers(state, tick));
  if (RESOURCE_NAMES.some(resource =>
    inventory[resource] - committed[resource] < offer.receive[resource])) {
    return 'The station cannot afford the offer while honoring its open outgoing offers.';
  }
  return undefined;
}

/** The server withdraws either the station's own active advertisement or its own open offer. */
function validateWithdrawal(decision, state, tick) {
  if (typeof decision.object_id !== 'string' || !decision.object_id.trim()) {
    return 'Withdraw decision requires a non-empty object_id.';
  }
  const selfId = state.self?.stationId;
  const ownAd = (state.advertisements?.items || []).some(item =>
    item.advertisementId === decision.object_id && item.stationId === selfId
    && item.status === 1 && item.expiresTick > tick);
  const ownOffer = getOpenOutgoingOffers(state, tick)
    .some(offer => offer.offerId === decision.object_id);
  return ownAd || ownOffer ? undefined
    : 'The object is not an active advertisement or open offer of this station.';
}

function buildCommandMessage(decision, state, requestId) {
  const envelope = {
    type: 1,
    protocolVersion: '2.0',
    runId: state.runId,
    requestId,
  };
  switch (decision.action) {
    case 'advertise':
      return { advertise: { ...envelope, body: {
        selling: { items: decision.selling.map(resource => RESOURCE_ID[resource]) },
        seeking: { items: decision.seeking.map(resource => RESOURCE_ID[resource]) },
        expiresTick: decision.expires_tick,
      } } };
    case 'offer':
      return { offer: { ...envelope, body: {
        recipientId: decision.recipient_id,
        give: decision.give,
        receive: decision.receive,
        expiresTick: decision.expires_tick,
      } } };
    case 'accept':
      return { accept: { ...envelope, body: { offerId: decision.offer_id } } };
    case 'withdraw':
      return { withdraw: { ...envelope, body: { objectId: decision.object_id } } };
    default:
      throw new Error(`Cannot build a command for action ${decision.action}.`);
  }
}

function isResourceList(resources) {
  return Array.isArray(resources)
    && resources.every(resource => Object.hasOwn(RESOURCE_ID, resource))
    && new Set(resources).size === resources.length;
}

function isValidBundle(bundle) {
  return Boolean(bundle && typeof bundle === 'object' && !Array.isArray(bundle)
    && Object.keys(bundle).length === RESOURCE_NAMES.length
    && RESOURCE_NAMES.every(resource =>
      Number.isSafeInteger(bundle[resource]) && bundle[resource] >= 0));
}

function hasSafeInventory(inventory) {
  return Boolean(inventory && RESOURCE_NAMES.every(resource =>
    Number.isSafeInteger(inventory[resource]) && inventory[resource] >= 0));
}

function getOpenOutgoingOffers(state, tick) {
  return (state.offers?.items || []).filter(offer =>
    offer.proposerId === state.self?.stationId && offer.status === 1 && offer.expiresTick > tick);
}

function committedOutgoing(offers) {
  return Object.fromEntries(RESOURCE_NAMES.map(resource => [
    resource,
    offers.reduce((sum, offer) => sum + (offer.give?.[resource] || 0), 0),
  ]));
}

function total(bundle) {
  return RESOURCE_NAMES.reduce((sum, resource) => sum + bundle[resource], 0);
}

function sameBundle(left, right) {
  return RESOURCE_NAMES.every(resource => left?.[resource] === right?.[resource]);
}

function sameResources(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  const nameFor = resource => typeof resource === 'number'
    ? RESOURCE_NAMES.find(name => RESOURCE_ID[name] === resource)
    : resource;
  return left.map(nameFor).every(resource => right.includes(resource));
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key =>
      `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

module.exports = {
  RESOURCE_ID,
  RESOURCE_NAMES,
  buildCommandMessage,
  commandFingerprint,
  commandLimitReached,
  committedOutgoing,
  describeDecision,
  getOpenOutgoingOffers,
  isValidBundle,
  parseDecision,
  prepareDecision,
  stationFailed,
  validateDecision,
};
