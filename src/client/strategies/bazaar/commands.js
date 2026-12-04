const { PROTOCOL_VERSION, RESOURCE_ID } = require('./constants');

// Every client message has type 1 and the protocol version.
function envelope(runId) {
  return { type: 1, protocolVersion: PROTOCOL_VERSION, runId };
}

function readinessMessage(runId, snapshotSequence) {
  return { ready: { ...envelope(runId), ready: true, snapshotSequence } };
}

function syncMessage(runId) {
  return { sync: envelope(runId) };
}

/** A command whose body is already in wire format (numeric resource IDs). */
function commandMessage(kind, runId, requestId, body) {
  return { [kind]: { ...envelope(runId), requestId, body } };
}

/** Build the command for an agent decision, which names resources as strings. */
function buildCommandMessage(decision, state, requestId) {
  const send = (kind, body) => commandMessage(kind, state.runId, requestId, body);
  switch (decision.action) {
    case 'advertise':
      return send('advertise', {
        selling: { items: decision.selling.map(resource => RESOURCE_ID[resource]) },
        seeking: { items: decision.seeking.map(resource => RESOURCE_ID[resource]) },
        expiresTick: decision.expires_tick,
      });
    case 'offer':
      return send('offer', {
        recipientId: decision.recipient_id,
        give: decision.give,
        receive: decision.receive,
        expiresTick: decision.expires_tick,
      });
    case 'accept':
      return send('accept', { offerId: decision.offer_id });
    case 'withdraw':
      return send('withdraw', { objectId: decision.object_id });
    default:
      throw new Error(`Cannot build a command for action ${decision.action}.`);
  }
}

module.exports = { buildCommandMessage, commandMessage, readinessMessage, syncMessage };
