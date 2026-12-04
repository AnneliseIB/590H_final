const { createAgentRunReportLogger } = require('../../services/agent-run-report');
const { createAibowersAgentStrategy } = require('./agent-strategy');
const { createPeerModel } = require('./peer-model');
const { createPythonAgentBridge } = require('./python-agent-bridge');

// The experimental conditions. All three share the agent loop, validation and
// model settings; they differ only in what the prompt carries about peers:
// - aibowers-agent (baseline): the current state and its own recent events;
// - memory-agent: the baseline plus peer facts and a replay buffer of peer actions;
// - tom-agent: the memory agent plus a belief store the model updates each decision.
function createPeerAwareStrategy({ agentKind, label, includeBeliefs }) {
  return dependencies => createAibowersAgentStrategy({
    ...dependencies,
    agentBridge: dependencies.agentBridge ?? createPythonAgentBridge({ agentKind }),
    runReportLogger: dependencies.runReportLogger ?? createAgentRunReportLogger({
      agentLabel: process.env.BAZAAR_AGENT_LABEL || label,
    }),
    peerModel: dependencies.peerModel ?? createPeerModel({ includeBeliefs }),
  });
}


const createTomAgentStrategy = createPeerAwareStrategy({
  agentKind: 'tom', label: 'tom-agent', includeBeliefs: true,
});

/** Strategy name to factory, for every condition; the registry adds them all. */
const AGENT_CONDITIONS = new Map([
  ['aibowers-agent', createAibowersAgentStrategy],
  ['tom-agent', createTomAgentStrategy],
]);

module.exports = { AGENT_CONDITIONS, createTomAgentStrategy };
