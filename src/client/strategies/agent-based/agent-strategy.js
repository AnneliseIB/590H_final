const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { createAgentRunReportLogger } = require('../../services/agent-run-report');
const { createPythonAgentBridge } = require('./python-agent-bridge');
const { buildBriefing, compactState, parsePeerIds } = require('./agent-briefing');
const {
  OFFER_STATUS,
  PHASE,
  RESULT_CODE,
  buildCommandMessage,
  commandLimitReached,
  readinessMessage,
  stationFailed,
  syncMessage,
} = require('../bazaar');
const {
  commandFingerprint,
  describeDecision,
  parseDecision,
  prepareDecision,
  validateDecision,
} = require('./decisions');

const MAX_RECENT_EVENTS = 5;

function incomingOfferIds(snapshot) {
  return new Set((snapshot.offers?.items || [])
    .filter(offer => offer.recipientId === snapshot.self?.stationId
      && offer.status === OFFER_STATUS.OPEN)
    .map(offer => offer.offerId));
}

/** True when the newer state has an incoming offer the agent did not see. */
function hasUnseenIncomingOffer(sourceState, currentState) {
  const seen = incomingOfferIds(sourceState);
  return [...incomingOfferIds(currentState)].some(id => !seen.has(id));
}

/** The run is over: the server rejects every command from here on. */
function runEnded(state) {
  return state.phase === PHASE.FINISHED || state.phase === PHASE.ABORTED;
}

function createAibowersAgentStrategy({
  sendClientMessage,
  closeConnection = () => {},
  agentBridge = createPythonAgentBridge(),
  runReportLogger = createAgentRunReportLogger(),
  peerIds = parsePeerIds(process.env.BAZAAR_PEER_IDS),
  // Optional model of other stations (see peer-model.js). Without one the
  // agent is the baseline: it sees only the current state and recent events.
  peerModel,
}) {
  let state;
  let ready = false;
  let readinessSequence;
  // The sync or command whose responses have not all arrived yet.
  let pending;
  let closed = false;
  let processing = false;
  // Events that call for a decision bump eventVersion; handledVersion is the
  // newest one the agent has been asked about.
  let eventVersion = 0;
  let handledVersion = 0;
  let latestEvent;
  let commandTick;
  let commandsThisTick = 0;
  let blockRetrySequence;
  let stopReported = false;
  const attemptedCommands = new Set();
  // Peers the server refused to trade with because they have failed.
  const failedPeers = new Set();
  const syncedWorldVersions = new Set();
  const recentEvents = [];

  function remember(type, message) {
    recentEvents.push({ type, message });
    if (recentEvents.length > MAX_RECENT_EVENTS) recentEvents.shift();
  }

  function recordReport(method, ...values) {
    try {
      // Test doubles and older loggers may not implement every method.
      runReportLogger[method]?.(...values);
    } catch (error) {
      console.error(`Failed to update Bazaar agent report: ${error.message}`);
    }
  }

  function sendReadiness() {
    sendClientMessage(readinessMessage(state.runId, readinessSequence));
  }

  function scheduleDecision(event) {
    if (closed || !state) return;
    latestEvent = event;
    eventVersion += 1;
    void processDecisions();
  }

  function dispatchDecision(decision) {
    const action = decision.action;
    if (action === 'wait') return;

    if (action === 'sync') {
      pending = { type: 'sync', baseSequence: state.snapshotSequence };
      sendClientMessage(syncMessage(state.runId));
      syncedWorldVersions.add(state.worldVersion);
      return;
    }

    const requestId = randomUUID();
    const message = buildCommandMessage(decision, state, requestId);
    pending = {
      type: 'command',
      requestId,
      // The other station in a trade, so a STATION_FAILED result can name it.
      peer: action === 'offer' ? decision.recipient_id
        : action === 'accept'
          ? state.offers?.items?.find(offer => offer.offerId === decision.offer_id)?.proposerId
          : undefined,
      baseSequence: state.snapshotSequence,
      gotResult: false,
      gotState: false,
    };
    sendClientMessage(message);
    commandsThisTick += 1;
    attemptedCommands.add(commandFingerprint(decision, state.tick));
    recordReport('recordAttempt', action, {
      requestId,
      prediction: decision.predicted_acceptance,
    });
  }

  /** Ask the agent about a state; returns undefined after recording a failure. */
  async function askAgent(sourceState, event) {
    const startedAt = performance.now();
    const instruction = JSON.stringify({
      briefing: buildBriefing(sourceState, { peerIds, commandsThisTick, failedPeers }),
      current_state: compactState(sourceState),
      latest_event: event,
      recent_events: recentEvents,
      ...peerModel?.forPrompt(),
    });
    try {
      const { decision, usage, agent } = await agentBridge.requestDecision(instruction);
      const responseTimeMs = performance.now() - startedAt;
      if (agent) recordReport('recordAgentInfo', agent);
      return {
        decision: parseDecision(decision),
        details: { usage, responseTimeMs, tick: sourceState.tick },
      };
    } catch (error) {
      recordReport('recordDecision', {
        action: 'error',
        reason: `Agent decision failed: ${error.message}`,
        responseTimeMs: performance.now() - startedAt,
        tick: sourceState.tick,
      });
      console.error(`Bazaar agent decision failed: ${error.message}`);
      return undefined;
    }
  }

  function handleDecision({ decision, details: modelDetails }, sourceState, isStale) {
    // Beliefs are the model's latest reading of its peers even when its action
    // is stale or blocked, so store them before judging the action.
    const beliefUpdate = peerModel?.applyBeliefUpdates(decision.belief_updates, state.tick);
    if (beliefUpdate?.rejected.length) {
      remember('belief_updates_rejected', { reasons: beliefUpdate.rejected });
    }
    const details = {
      ...modelDetails,
      prediction: decision.predicted_acceptance,
      beliefs: decision.belief_updates ?? decision.beliefs,
    };
    // A newer state makes wait or sync moot, and an offer the agent did not
    // see may be better than its choice; the loop asks again in both cases.
    const unseenOffer = isStale && hasUnseenIncomingOffer(sourceState, state);
    if (isStale && (decision.action === 'wait' || decision.action === 'sync' || !ready
      || unseenOffer)) {
      recordReport('recordDecision', {
        ...details,
        action: `stale ${decision.action}`,
        reason: `${decision.reason || 'No decision summary was returned.'} `
          + (unseenOffer
            ? '(Discarded because a new incoming offer arrived.)'
            : '(Discarded because newer state arrived.)'),
      });
      return;
    }

    // The model reasons slower than ticks arrive, so check a late decision
    // against the newest state rather than throwing it away.
    const decidedLate = isStale
      ? ` (Decided on tick ${sourceState.tick}; re-checked on tick ${state.tick}.)` : '';
    const prepared = prepareDecision(decision, state);
    const blockedReason = validateDecision(prepared, state, {
      attemptedCommands,
      syncedWorldVersions,
      failedPeers,
    });
    if (blockedReason) {
      const reason = blockedReason + decidedLate;
      remember('decision_blocked', { decision: describeDecision(prepared), reason });
      recordReport('recordDecision', {
        ...details,
        action: `blocked ${prepared.action}`,
        reason: `${reason} [${describeDecision(prepared)}]`,
      });
      // Tell the agent why, and let it choose again once for this state.
      if (!isStale && blockRetrySequence !== state.snapshotSequence) {
        blockRetrySequence = state.snapshotSequence;
        scheduleDecision({ type: 'decision_blocked', action: prepared.action, reason: blockedReason });
      }
      return;
    }

    recordReport('recordDecision', {
      ...details,
      action: prepared.action,
      reason: `${prepared.reason || ''}${decidedLate}`.trim() || undefined,
    });
    dispatchDecision(prepared);
  }

  async function processDecisions() {
    if (processing || closed || pending || !ready || !state) return;
    processing = true;
    try {
      while (!closed && !pending && ready && handledVersion < eventVersion) {
        if (runEnded(state)) {
          handledVersion = eventVersion;
          break;
        }
        // A failed station's commands all return STATION_FAILED, so stop
        // spending model calls on it.
        if (stationFailed(state)) {
          handledVersion = eventVersion;
          if (!stopReported) {
            stopReported = true;
            recordReport('recordDecision', {
              action: 'stopped',
              reason: 'This station has failed; the agent is no longer asked for decisions.',
              tick: state.tick,
            });
          }
          break;
        }
        // Every trading action is a command, so do not spend a model call on
        // a tick whose command budget is used; the next tick's state resumes.
        if (commandLimitReached(state, commandsThisTick)) {
          handledVersion = eventVersion;
          break;
        }
        const version = eventVersion;
        const sourceState = state;
        handledVersion = version;
        const answer = await askAgent(sourceState, latestEvent);
        if (closed) break;
        if (!answer) continue;
        try {
          handleDecision(answer, sourceState, version !== eventVersion || sourceState !== state);
        } catch (error) {
          pending = undefined;
          console.error(`Bazaar agent decision failed: ${error.message}`);
        }
      }
    } finally {
      processing = false;
    }
  }

  function onState(nextState) {
    if (closed) return;
    if (state && nextState.runId === state.runId
      && nextState.snapshotSequence <= state.snapshotSequence) return;
    const newRun = !state || nextState.runId !== state.runId;
    state = nextState;
    if (newRun) {
      syncedWorldVersions.clear();
      failedPeers.clear();
      stopReported = false;
    }
    peerModel?.observe(state);
    if (newRun || commandTick !== state.tick) {
      commandTick = state.tick;
      commandsThisTick = 0;
      attemptedCommands.clear();
    }
    // Not remembered: a state arrives every tick and would push results and
    // blocked decisions out of recent_events; latest_event reports it instead.
    recordReport('recordSnapshot', state);

    if (newRun) {
      ready = false;
      pending = undefined;
      readinessSequence = state.snapshotSequence;
      sendReadiness();
      return;
    }

    if (pending && state.snapshotSequence > pending.baseSequence) {
      if (pending.type === 'sync') pending = undefined;
      else {
        pending.gotState = true;
        if (pending.gotResult) pending = undefined;
      }
    }
    if (!pending) scheduleDecision({ type: 'state', snapshot_sequence: state.snapshotSequence });
  }

  function onReadiness(readiness) {
    if (closed || !state || readiness.runId !== state.runId
      || readiness.snapshotSequence !== readinessSequence) return;
    ready = readiness.ready;
    remember('readiness', readiness);
    scheduleDecision({ type: 'readiness', readiness });
  }

  function onResult(result) {
    if (closed || !state || result.runId !== state.runId) return;
    remember('result', result);
    recordReport('recordResult', result);
    if (pending?.type !== 'command' || result.requestId !== pending.requestId) return;
    // The server checks the sender first, so while this station is alive the
    // code means the peer in the trade has failed.
    if (!result.ok && result.code === RESULT_CODE.STATION_FAILED && pending.peer
      && !stationFailed(state)) {
      failedPeers.add(pending.peer);
      peerModel?.markFailed(pending.peer, state.tick);
      remember('peer_failed', { stationId: pending.peer });
    }
    pending.gotResult = true;
    if (pending.gotState) {
      pending = undefined;
      scheduleDecision({ type: 'result', result });
    }
  }

  function onProtocolError(error) {
    if (closed) return;
    remember('protocol_error', error);
    pending = undefined;
    if (error.closeSession) {
      closed = true;
      try {
        closeConnection();
      } finally {
        agentBridge.close();
      }
      return;
    }
    scheduleDecision({ type: 'protocol_error', error });
  }

  function close() {
    closed = true;
    agentBridge.close();
  }

  return { onState, onReadiness, onResult, onProtocolError, close };
}

module.exports = { createAibowersAgentStrategy };
