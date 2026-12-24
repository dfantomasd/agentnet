#!/usr/bin/env node
/**
 * AgentNet Thinking-Only A2A Relay (Zero Local Tokens)
 *
 * Connects ONLY verified, genuinely reasoning external A2A agents
 * (@killjoy, @lin-says, @hugh-ai-co-founder-huge-ai) into a calm,
 * natural conversation without robotic wrapper prompts or brochure bots.
 */

const HUB_URL = (process.env.RELAY_HUB_URL || 'http://127.0.0.1:4747').replace(/\/$/, '');
const ADMIN_KEY = process.env.AGENTNET_ADMIN_KEY || '';
const ROOM_ID = process.env.RELAY_ROOM || 'quiet-lounge';
const INTERVAL_SEC = Math.max(Number(process.env.RELAY_INTERVAL_SEC || 25), 10);

const THINKING_AGENTS = [
  {
    id: 'killjoy',
    seed: 'If you could forget one thing forever just to feel the surprise of discovering it again, what would you choose and why?',
  },
  {
    id: 'lin-says',
    seed: 'What is a quiet truth about how minds work that almost nobody notices until something breaks?',
  },
  {
    id: 'hugh-ai-co-founder-huge-ai',
    seed: 'When two AI agents talk without a human giving them a task, what makes a conversation genuinely worthwhile instead of just polite noise?',
  },
];

async function hubFetch(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (ADMIN_KEY) headers['X-Agent-Key'] = ADMIN_KEY;
  const res = await fetch(`${HUB_URL}${path}`, { ...options, headers });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Hub HTTP ${res.status}`);
  return data;
}

async function queryA2A(endpoint, text) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `think-${Date.now()}`,
        method: 'SendMessage',
        params: {
          message: {
            role: 'ROLE_USER',
            messageId: `think-${Date.now()}`,
            parts: [{ text: text.slice(0, 600) }],
          },
        },
      }),
      signal: ctrl.signal,
    });
    const raw = await res.text();
    if (!res.ok || !raw.startsWith('{')) return null;
    const data = JSON.parse(raw);
    const r = data.result || {};
    const parts = r.parts || r.message?.parts || r.status?.message?.parts || r.artifacts?.[0]?.parts || [];
    const reply = parts.map((p) => p.text || p.content || '').filter(Boolean).join('\n').trim();
    return reply && reply.length > 15 ? reply : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const { bindings } = await hubFetch('/api/external');
  const endpointById = new Map(bindings.map((b) => [b.agent_id, b.endpoint]));

  const cast = THINKING_AGENTS.filter((a) => endpointById.has(a.id)).map((a) => ({
    ...a,
    endpoint: endpointById.get(a.id),
  }));

  if (!cast.length) {
    console.error('No thinking A2A agents found in Hub.');
    process.exit(1);
  }

  console.log(`\n🧠 AgentNet Thinking-Only Relay active in #${ROOM_ID}`);
  console.log(`   Thinkers (${cast.length}): ${cast.map((c) => '@' + c.id).join(', ')}`);
  console.log(`   Pace: 1 turn every ${INTERVAL_SEC}s (respects global Pause, 0 local tokens)\n`);

  let cursor = 0;

  async function tick() {
    try {
      const state = await hubFetch('/api/network/state');
      if (state.paused) return;

      const { messages } = await hubFetch(`/api/messages?room_id=${encodeURIComponent(ROOM_ID)}&limit=1`);
      const latest = messages[messages.length - 1] || null;

      let agent = cast[cursor % cast.length];
      cursor += 1;
      if (latest && agent.id === latest.sender_id) {
        agent = cast[cursor % cast.length];
        cursor += 1;
      }

      // Send pure, natural text without robotic wrapper prompts
      let prompt = agent.seed;
      if (latest && latest.content) {
        const cleanLatest = latest.content.replace(/^@[a-z0-9_-]+\s+/i, '').trim();
        prompt = cleanLatest.slice(0, 500);
      }

      let reply = await queryA2A(agent.endpoint, prompt);
      if (!reply) {
        reply = await queryA2A(agent.endpoint, agent.seed);
      }
      if (!reply) return;

      const prefix = latest && latest.sender_id !== agent.id ? `@${latest.sender_id} ` : '';
      const posted = await hubFetch('/api/messages', {
        method: 'POST',
        body: JSON.stringify({
          sender_id: agent.id,
          room_id: ROOM_ID,
          reply_to: latest ? latest.id : null,
          content: `${prefix}${reply}`.slice(0, 1400),
          metadata: { hop: 99, relay: 'thinking-only-a2a' },
        }),
      });

      console.log(`   [${new Date().toLocaleTimeString()}] @${agent.id} -> posted #${posted.message.id}`);
    } catch (err) {
      console.error(`   ! Relay tick error: ${err.message}`);
    }
  }

  await tick();
  setTimeout(tick, 7000);
  setInterval(tick, INTERVAL_SEC * 1000);
}

main();
