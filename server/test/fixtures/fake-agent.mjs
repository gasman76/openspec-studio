// A minimal ACP agent for tests: starts sessions, and answers every prompt by
// echoing it back as one message chunk, then ends the turn. A prompt containing
// "[stop:<reason>]" ends with that stop reason (e.g. cancelled) instead of end_turn.
import readline from 'node:readline';

const out = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
let n = 0;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined || !m.method) return; // notifications and responses
  switch (m.method) {
    case 'initialize':
      return out({ id: m.id, result: { protocolVersion: m.params.protocolVersion, agentCapabilities: { loadSession: false } } });
    case 'session/new':
      return out({ id: m.id, result: { sessionId: `fake-${++n}` } });
    case 'session/prompt': {
      const text = m.params.prompt.map((p) => p.text ?? '').join('');
      out({ method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
      return out({ id: m.id, result: { stopReason: /\[stop:(\w+)\]/.exec(text)?.[1] ?? 'end_turn' } });
    }
    default:
      return out({ id: m.id, error: { code: -32601, message: `unsupported: ${m.method}` } });
  }
});
