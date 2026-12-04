const { OFFER_STATUS, RESOURCE_NAMES } = require('./constants');

/** A station at zero health, or one that has failed before, can never trade again. */
function stationFailed(state) {
  return Boolean(state.self?.failedOnce) || state.self?.health === 0;
}

function commandLimitReached(state, commandsThisTick) {
  const limit = state.rules?.newCommandsPerStationPerTick;
  return Number.isSafeInteger(limit) && commandsThisTick >= limit;
}

/** This station's offers that are open and unexpired at the given tick. */
function getOpenOutgoingOffers(state, tick) {
  return (state.offers?.items || []).filter(offer =>
    offer.proposerId === state.self?.stationId && offer.status === OFFER_STATUS.OPEN
    && offer.expiresTick > tick);
}

/** What the given offers promise to pay; the server does not reserve it. */
function committedOutgoing(offers) {
  return Object.fromEntries(RESOURCE_NAMES.map(name => [
    name,
    offers.reduce((sum, offer) => sum + (offer.give?.[name] || 0), 0),
  ]));
}

module.exports = {
  commandLimitReached,
  committedOutgoing,
  getOpenOutgoingOffers,
  stationFailed,
};
