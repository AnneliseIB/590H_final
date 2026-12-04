// Bazaar v2 protocol values, named as in bazaar.proto. Decoded messages carry
// these enums as numbers.

const PROTOCOL_VERSION = '2.0';

const RESOURCE_ID = { water: 1, food: 2, components: 3 };
const RESOURCE_NAMES = Object.keys(RESOURCE_ID);

const PHASE = { READY: 1, RUNNING: 2, PAUSED: 3, FINISHED: 4, ABORTED: 5 };

const OFFER_STATUS = { OPEN: 1, ACCEPTED: 2, WITHDRAWN: 3, EXPIRED: 4, RUN_ENDED: 5 };

// Advertisements are publications.
const PUBLICATION_STATUS = { ACTIVE: 1, REPLACED: 2, WITHDRAWN: 3, EXPIRED: 4, RUN_ENDED: 5 };

const RESULT_CODE = {
  OK: 1,
  REQUEST_ID_CONFLICT: 2,
  RUN_NOT_RUNNING: 3,
  RATE_LIMITED: 4,
  INVALID_ARGUMENT: 5,
  NOT_FOUND: 6,
  EXPIRED: 7,
  NOT_OPEN: 8,
  LIMIT_REACHED: 9,
  INSUFFICIENT_RESOURCES: 10,
  STATION_FAILED: 11,
};

module.exports = {
  OFFER_STATUS,
  PHASE,
  PROTOCOL_VERSION,
  PUBLICATION_STATUS,
  RESOURCE_ID,
  RESOURCE_NAMES,
  RESULT_CODE,
};
