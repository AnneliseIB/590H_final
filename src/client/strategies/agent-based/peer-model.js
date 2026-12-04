const {
  OFFER_STATUS,
  PUBLICATION_STATUS,
  RESOURCE_NAMES,
  resourceName,
  zeroBundle,
} = require('../bazaar');

// What this station can observe about its peers, kept in two layers:
// - facts: counted by the client from each state, never by the model, so they
//   are always correct and cost no tokens to derive;
// - beliefs: the model's own interpretation (likely specialty, needs, terms it
//   accepts), written back through belief_updates and fed to the next prompt.
// A replay buffer of peer-attributed events lets the model see how peers have
// behaved recently, including toward each other when the server shows it.

const DEFAULT_MAX_EVENTS = 12;
const MAX_TEXT_LENGTH = 200;
const STATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const COOPERATIVENESS = ['high', 'medium', 'low', 'unknown'];
// The status names peer facts count offers under.
const OFFER_STATUS_NAME = {
  [OFFER_STATUS.OPEN]: 'open',
  [OFFER_STATUS.ACCEPTED]: 'accepted',
  [OFFER_STATUS.WITHDRAWN]: 'withdrawn',
  [OFFER_STATUS.EXPIRED]: 'expired',
  [OFFER_STATUS.RUN_ENDED]: 'ended',
};

function addBundle(target, source) {
  for (const name of RESOURCE_NAMES) target[name] += Number(source?.[name]) || 0;
}

function describeBundle(bundle) {
  return RESOURCE_NAMES.filter(name => bundle?.[name] > 0)
    .map(name => `${bundle[name]} ${name}`).join(', ') || 'nothing';
}

function resourceNames(list) {
  return (list?.items || [])
    .map(resourceName)
    .filter(Boolean);
}

/** The resource a peer has handed over most in trades, or null if none yet. */
function topResource(bundle) {
  const best = RESOURCE_NAMES.reduce((top, name) => (bundle[name] > (bundle[top] ?? 0) ? name : top), null);
  return best && bundle[best] > 0 ? best : null;
}

function clip(value) {
  const text = String(value);
  return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH - 3)}...` : text;
}

function createPeerFacts(stationId) {
  return {
    station_id: stationId,
    failed: false,
    last_active_tick: null,
    // Trade bundles restated from this peer's side.
    gave_in_trades: zeroBundle(),
    received_in_trades: zeroBundle(),
    trades_with_me: 0,
    trades_with_others: 0,
    offers_proposed: 0,
    // Totals over every offer the peer proposed, to anyone.
    offered_to_give: zeroBundle(),
    asked_to_receive: zeroBundle(),
    my_offers_to_them: { accepted: 0, expired: 0, withdrawn: 0, ended: 0, open: 0 },
    their_offers_to_me: { accepted_by_me: 0, expired: 0, withdrawn: 0, ended: 0, open: 0 },
    current_advertisement: null,
    ever_advertised_selling: [],
    ever_advertised_seeking: [],
  };
}

/** Validate one model-written belief; returns [belief] or [undefined, reason]. */
function validateBelief(update, selfId) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    return [undefined, 'Each belief update must be an object.'];
  }
  const id = update.station_id;
  if (typeof id !== 'string' || !STATION_ID_PATTERN.test(id)) {
    return [undefined, 'A belief update needs a valid station_id.'];
  }
  if (id === selfId) return [undefined, `${id} is this station; beliefs are about peers.`];

  const belief = {};
  if (update.likely_specialty !== undefined && update.likely_specialty !== null) {
    if (update.likely_specialty !== 'unknown' && !RESOURCE_NAMES.includes(update.likely_specialty)) {
      return [undefined, `${id}: likely_specialty must be a resource or "unknown".`];
    }
    belief.likely_specialty = update.likely_specialty;
  }
  if (update.likely_needs !== undefined && update.likely_needs !== null) {
    if (!Array.isArray(update.likely_needs)
      || !update.likely_needs.every(name => RESOURCE_NAMES.includes(name))) {
      return [undefined, `${id}: likely_needs must list Bazaar resources.`];
    }
    belief.likely_needs = [...new Set(update.likely_needs)];
  }
  if (update.cooperativeness !== undefined && update.cooperativeness !== null) {
    if (!COOPERATIVENESS.includes(update.cooperativeness)) {
      return [undefined, `${id}: cooperativeness must be one of ${COOPERATIVENESS.join(', ')}.`];
    }
    belief.cooperativeness = update.cooperativeness;
  }
  if (update.confidence !== undefined && update.confidence !== null) {
    if (!Number.isFinite(update.confidence)) return [undefined, `${id}: confidence must be a number.`];
    belief.confidence = Math.min(Math.max(update.confidence, 0), 1);
  }
  for (const key of ['acceptance_terms', 'evidence']) {
    if (update[key] !== undefined && update[key] !== null) belief[key] = clip(update[key]);
  }
  if (!Object.keys(belief).length) return [undefined, `${id}: the update changes nothing.`];
  return [{ station_id: id, ...belief }];
}

/**
 * @param {{ maxEvents?: number, includeBeliefs?: boolean }} options
 *   includeBeliefs false gives the memory-only control: the same facts and
 *   replay buffer, with no belief store in the prompt.
 */
function createPeerModel({ maxEvents = DEFAULT_MAX_EVENTS, includeBeliefs = true } = {}) {
  let runId;
  let selfId;
  let facts = new Map();
  let beliefs = new Map();
  let events = [];
  // Last status seen per offer, and IDs already counted, so each change counts once.
  let offerStatus = new Map();
  let seenTransactions = new Set();
  let advertisementByStation = new Map();

  function reset(nextRunId) {
    runId = nextRunId;
    facts = new Map();
    beliefs = new Map();
    events = [];
    offerStatus = new Map();
    seenTransactions = new Set();
    advertisementByStation = new Map();
  }

  function peer(id) {
    if (!id || id === selfId) return undefined;
    if (!facts.has(id)) facts.set(id, createPeerFacts(id));
    return facts.get(id);
  }

  function touch(id, tick) {
    const entry = peer(id);
    if (entry && Number.isSafeInteger(tick)) {
      entry.last_active_tick = Math.max(entry.last_active_tick ?? tick, tick);
    }
  }

  function record(tick, type, stations, detail) {
    events.push({ tick: Number.isSafeInteger(tick) ? tick : null, type, stations, detail });
    if (events.length > maxEvents) events.splice(0, events.length - maxEvents);
  }

  function observeAdvertisements(state) {
    const active = new Map();
    for (const ad of state.advertisements?.items || []) {
      if (ad.status !== undefined && ad.status !== PUBLICATION_STATUS.ACTIVE) continue;
      if (!ad.stationId || ad.stationId === selfId) continue;
      active.set(ad.stationId, ad);
    }
    for (const [stationId, ad] of active) {
      const entry = peer(stationId);
      const selling = resourceNames(ad.selling);
      const seeking = resourceNames(ad.seeking);
      entry.current_advertisement = { selling, seeking, expires_tick: ad.expiresTick ?? null };
      entry.ever_advertised_selling = [...new Set([...entry.ever_advertised_selling, ...selling])];
      entry.ever_advertised_seeking = [...new Set([...entry.ever_advertised_seeking, ...seeking])];
      if (advertisementByStation.get(stationId) !== ad.advertisementId) {
        advertisementByStation.set(stationId, ad.advertisementId);
        touch(stationId, ad.createdTick ?? state.tick);
        record(ad.createdTick ?? state.tick, 'advertised', [stationId],
          `${stationId} advertises selling ${selling.join(', ') || 'nothing'}; seeking ${seeking.join(', ') || 'nothing'}`);
      }
    }
    // The server hides expired, withdrawn and failed stations' advertisements.
    for (const stationId of [...advertisementByStation.keys()]) {
      if (active.has(stationId)) continue;
      advertisementByStation.delete(stationId);
      const entry = peer(stationId);
      if (entry) entry.current_advertisement = null;
    }
  }

  function observeOffers(state) {
    for (const offer of state.offers?.items || []) {
      const id = offer.offerId;
      if (!id) continue;
      const status = OFFER_STATUS_NAME[offer.status] || 'open';
      const previous = offerStatus.get(id);
      if (previous === status) continue;
      offerStatus.set(id, status);
      const fromMe = offer.proposerId === selfId;
      const toMe = offer.recipientId === selfId;

      if (previous === undefined) {
        const proposer = peer(offer.proposerId);
        if (proposer) {
          proposer.offers_proposed += 1;
          addBundle(proposer.offered_to_give, offer.give);
          addBundle(proposer.asked_to_receive, offer.receive);
          touch(offer.proposerId, offer.createdTick ?? state.tick);
        }
        if (toMe && status === 'open') {
          record(offer.createdTick ?? state.tick, 'offer_to_me', [offer.proposerId],
            `${offer.proposerId} offers you ${describeBundle(offer.give)} for ${describeBundle(offer.receive)}`);
        } else if (!fromMe && !toMe && status === 'open') {
          record(offer.createdTick ?? state.tick, 'offer_between_peers', [offer.proposerId, offer.recipientId],
            `${offer.proposerId} offers ${offer.recipientId} ${describeBundle(offer.give)} for ${describeBundle(offer.receive)}`);
        }
      }

      // Count each offer's current status once, moving it out of "open" when it closes.
      if (fromMe) {
        const counts = peer(offer.recipientId)?.my_offers_to_them;
        if (counts) {
          if (previous === 'open') counts.open -= 1;
          counts[status] += 1;
        }
      } else if (toMe) {
        const counts = peer(offer.proposerId)?.their_offers_to_me;
        if (counts) {
          const key = status === 'accepted' ? 'accepted_by_me' : status;
          if (previous === 'open') counts.open -= 1;
          counts[key] += 1;
        }
      }
      // Accepted offers are reported once, as trades; report other closures here.
      const closedTick = offer.closedTick?.value ?? state.tick;
      if (fromMe && (status === 'expired' || status === 'withdrawn')) {
        record(closedTick, `my_offer_${status}`, [offer.recipientId],
          `Your offer to ${offer.recipientId} of ${describeBundle(offer.give)} for ${describeBundle(offer.receive)} was ${status}`
          + (status === 'expired' ? ' without acceptance' : ''));
      } else if (toMe && status === 'withdrawn') {
        record(closedTick, 'offer_to_me_withdrawn', [offer.proposerId],
          `${offer.proposerId} withdrew its offer of ${describeBundle(offer.give)} for ${describeBundle(offer.receive)}`);
      }
    }
  }

  function observeTransactions(state) {
    for (const tx of state.transactions?.items || []) {
      const id = tx.transactionId;
      if (!id || seenTransactions.has(id)) continue;
      seenTransactions.add(id);
      const tick = tx.settledTick ?? state.tick;
      const withMe = tx.proposerId === selfId || tx.recipientId === selfId;
      // Transaction bundles use the proposer's perspective.
      const proposer = peer(tx.proposerId);
      if (proposer) {
        addBundle(proposer.gave_in_trades, tx.give);
        addBundle(proposer.received_in_trades, tx.receive);
      }
      const recipient = peer(tx.recipientId);
      if (recipient) {
        addBundle(recipient.gave_in_trades, tx.receive);
        addBundle(recipient.received_in_trades, tx.give);
      }
      for (const entry of [proposer, recipient].filter(Boolean)) {
        if (withMe) entry.trades_with_me += 1;
        else entry.trades_with_others += 1;
      }
      touch(tx.proposerId, tick);
      touch(tx.recipientId, tick);
      if (tx.proposerId === selfId) {
        record(tick, 'accepted_my_offer', [tx.recipientId],
          `${tx.recipientId} accepted your offer: you gave ${describeBundle(tx.give)}, got ${describeBundle(tx.receive)}`);
      } else if (tx.recipientId === selfId) {
        record(tick, 'i_accepted', [tx.proposerId],
          `You accepted ${tx.proposerId}'s offer: you got ${describeBundle(tx.give)}, gave ${describeBundle(tx.receive)}`);
      } else {
        record(tick, 'trade_between_peers', [tx.proposerId, tx.recipientId],
          `${tx.proposerId} gave ${describeBundle(tx.give)} to ${tx.recipientId} for ${describeBundle(tx.receive)}`);
      }
    }
  }

  return {
    /** Update facts and the replay buffer from a full state snapshot. */
    observe(state) {
      if (!state) return;
      if (String(state.runId) !== runId) reset(String(state.runId));
      selfId = state.self?.stationId ?? selfId;
      observeAdvertisements(state);
      observeOffers(state);
      observeTransactions(state);
    },

    /** The server refused a trade because this peer has failed. */
    markFailed(stationId, tick) {
      const entry = peer(stationId);
      if (!entry || entry.failed) return;
      entry.failed = true;
      record(tick, 'peer_failed', [stationId], `${stationId} has failed and can no longer trade`);
    },

    /**
     * Merge the model's belief_updates. Fields left out keep their old values.
     * Returns { applied, rejected } so the caller can tell the model what failed.
     */
    applyBeliefUpdates(updates, tick) {
      if (!includeBeliefs || updates === undefined || updates === null) return { applied: [], rejected: [] };
      if (!Array.isArray(updates)) return { applied: [], rejected: ['belief_updates must be a list.'] };
      const applied = [];
      const rejected = [];
      for (const update of updates) {
        const [belief, reason] = validateBelief(update, selfId);
        if (!belief) {
          rejected.push(reason);
          continue;
        }
        const merged = {
          ...beliefs.get(belief.station_id),
          ...belief,
          updated_tick: Number.isSafeInteger(tick) ? tick : null,
        };
        beliefs.set(belief.station_id, merged);
        peer(belief.station_id);
        applied.push(belief.station_id);
      }
      return { applied, rejected };
    },

    /** The prompt section: facts and replay buffer, plus beliefs unless disabled. */
    forPrompt() {
      const peerFacts = [...facts.values()]
        .sort((left, right) => left.station_id.localeCompare(right.station_id))
        .map(entry => ({ ...entry, top_supplied_resource: topResource(entry.gave_in_trades) }));
      const section = { peer_facts: peerFacts, replay_buffer: events.map(event => ({ ...event })) };
      if (includeBeliefs) {
        section.peer_beliefs = [...beliefs.values()]
          .sort((left, right) => left.station_id.localeCompare(right.station_id))
          .map(belief => ({ ...belief }));
      }
      return section;
    },
  };
}

module.exports = { createPeerModel, validateBelief };
