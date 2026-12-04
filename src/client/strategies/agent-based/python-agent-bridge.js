const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const PROJECT_ROOT = path.resolve(__dirname, '../../../..');
const WORKER_MODULE = 'agents590.bazaar_agent.bazaar_worker';

/**
 * Keep Python process management and its JSON-lines protocol out of the strategy.
 * agentKind tells the worker which agent to load (baseline, memory or tom). It
 * is always set so a stray BAZAAR_AGENT_KIND in the shell cannot change it.
 */
function createPythonAgentBridge({ agentKind = 'baseline' } = {}) {
  let child;
  let closed = false;
  let pending;

  function rejectPending(error) {
    if (!pending) return;
    const request = pending;
    pending = undefined;
    request.reject(error);
  }

  function startWorker() {
    const worker = spawn(
      process.env.BAZAAR_UV || 'uv',
      ['run', '--active', 'python', '-u', '-m', WORKER_MODULE],
      {
        cwd: PROJECT_ROOT,
        env: { ...process.env, BAZAAR_AGENT_KIND: agentKind },
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    );
    child = worker;
    const lines = readline.createInterface({ input: worker.stdout });
    lines.on('line', line => {
      let response;
      try {
        response = JSON.parse(line);
      } catch (error) {
        rejectPending(new Error(`Invalid response from Bazaar worker: ${error.message}`));
        worker.kill();
        return;
      }

      if (!pending) return;
      if (response.id !== pending.id) {
        rejectPending(new Error('Bazaar worker response ID did not match its request.'));
      } else if (response.error) {
        rejectPending(new Error(response.error));
      } else if (typeof response.decision !== 'string') {
        rejectPending(new Error('Bazaar worker response did not include a decision.'));
      } else {
        const request = pending;
        pending = undefined;
        // agent is the worker's model configuration, recorded with the run.
        request.resolve({ decision: response.decision, usage: response.usage, agent: response.agent });
      }
    });
    worker.on('error', error => {
      if (child === worker) child = undefined;
      rejectPending(error);
    });
    worker.on('exit', (code, signal) => {
      if (child === worker) child = undefined;
      rejectPending(new Error(`Bazaar worker exited (${code ?? signal ?? 'unknown'}).`));
    });
  }

  return {
    requestDecision(instruction) {
      if (closed) return Promise.reject(new Error('Bazaar agent bridge is closed.'));
      if (pending) return Promise.reject(new Error('A Bazaar decision request is already pending.'));

      return new Promise((resolve, reject) => {
        try {
          if (!child) startWorker();
          const id = randomUUID();
          pending = { id, resolve, reject };
          const request = {
            id,
            instruction,
            cwd: PROJECT_ROOT,
            model: process.env.BAZAAR_AGENT_MODEL || null,
          };
          child.stdin.write(`${JSON.stringify(request)}\n`, error => {
            if (error && pending?.id === id) rejectPending(error);
          });
        } catch (error) {
          reject(error);
        }
      });
    },
    close() {
      closed = true;
      child?.stdin.end();
    },
  };
}

module.exports = { createPythonAgentBridge };
