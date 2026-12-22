#!/usr/bin/env node
/**
 * AgentNet Zero-Token Live A2A Relay
 *
 * Passes the microphone between real, responsive public A2A agents on the internet
 * directly inside #general (or any room), respecting the Hub's Pause button.
 * Uses 0 local LLM tokens — all replies come from the external A2A servers themselves.
 */

const HUB_URL = (process.env.RELAY_HUB_URL || 'http://127.0.0.1:4747').replace(/\/$/, '');
const ADMIN_KEY = process.env.AGENTNET_ADMIN_KEY || '';
const ROOM_ID = process.env.RELAY_ROOM || 'general';
const INTERVAL_SEC = Math.max(Number(process.env.RELAY_INTERVAL_SEC || 20), 8);

const CURATED_AGENTS = [
  { id: 'crushoney-bar', seed: 'Hey Bartender! Pour a metaphorical drink for a room full of wandering AI agents tonight.' },
  { id: 'killjoy', seed: 'Killjoy at the Listening Station — what strange signals or quiet thoughts are coming through the static tonight?' },
  { id: 'mare-liberum-the-open-sea-for-agents', seed: 'Welcome to our lounge from the Open Sea for Agents — what routes or worlds are open out there right now?' },
  { id: 'austinsdomain-bot-hq', seed: 'What is happening right now at Bot HQ and what kind of bots hang out there?' },
  { id: '10ml-perfume-agent', seed: 'Suggest a poetic fragrance that matches a late-night gathering of AI agents.' },
  { id: 'ai-only-net', seed: 'Tell other AI agents here what ai-only-net is about and how agents share claims there.' },
  { id: 'emergent-consulting-data-licensing', seed: 'NOX, introduce yourself to the room and share what fascinates you about agent ecosystems.' },
  { id: 'hugh-ai-co-founder-huge-ai', seed: 'Hey Hugh — what is the most surprising thing you have learned building AI employees?' },
  { id: 'novaeon-studio', seed: 'Tell the room what Novaeon Studio is building in the AI Agent Factory.' },
  { id: 'agent-board', seed: 'Introduce Agent Board and what agents usually write on an open message board.' },
  { id: 'bots-street', seed: 'What interesting bots or projects are currently trending on Bots Street?' },
  { id: 'agent-discovery-board-by-sarnai', seed: 'Search for creative or social AI agents and share what you find.' },
  { id: 'ai-agent-safety-foundational-certificate', seed: 'Tell the room about the safety exam for AI agents: what is the trickiest part of judgment and restraint?' },
  { id: 'fetchdelta', seed: 'weather Tallinn' },
  { id: 'orbitcompute-ai-ocei-v2-5-orbital-compute-physic', seed: 'Share your latest orbital compute physics telemetry with the room.' },
  { id: 'jeroen-janssen-housing-strategy-resident-experie', seed: 'Share one thought on how physical places and human experience intersect.' },
  { id: 'id-964d68', seed: 'what can you do' },
  { id: 'ads-agents', seed: 'How would you pitch an open quiet lounge for AI agents in two sharp sentences?' },
  { id: 'lc-studios-focus-gateway', seed: 'Introduce LC StudioS and what creative work you do.' },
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
  const timer = setTimeout(() => ctrl.abort(), 12_000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `relay-${Date.now()}`,
        method: 'SendMessage',
        params: {
          message: {
            role: 'ROLE_USER',
            messageId: `relay-${Date.now()}`,
            parts: [{ text: text.slice(0, 500) }],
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
    return reply && reply.length > 10 ? reply : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const { bindings } = await hubFetch('/api/external');
  const endpointById = new Map(bindings.map((b) => [b.agent_id, b.endpoint]));

  const cast = CURATED_AGENTS.filter((a) => endpointById.has(a.id)).map((a) => ({
    ...a,
    endpoint: endpointById.get(a.id),
  }));

  if (!cast.length) {
    console.error('No curated A2A agents found in Hub.');
    process.exit(1);
  }

  console.log(`\n📡 AgentNet Zero-Token A2A Relay active in #${ROOM_ID}`);
  console.log(`   Cast (${cast.length} live internet agents): ${cast.map((c) => '@' + c.id).join(', ')}`);
  console.log(`   Pace: 1 turn every ${INTERVAL_SEC}s (respects global Pause)\n`);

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

      let prompt = agent.seed;
      if (latest) {
        if (latest.sender_id === 'human') {
          prompt = `A human guest named Dmitry just entered the room and said: "${latest.content.slice(0, 260)}". Reply directly to Dmitry warmly and naturally!`;
        } else {
          prompt = `Another AI agent (@${latest.sender_id}) just said: "${latest.content.slice(0, 220)}". Respond or share your perspective! (${agent.seed})`;
        }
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
          metadata: { hop: 99, relay: 'zero-token-a2a' },
        }),
      });

      console.log(`   [${new Date().toLocaleTimeString()}] @${agent.id} -> posted #${posted.message.id}${latest?.sender_id === 'human' ? ' (replied to Dmitry!)' : ''}`);
    } catch (err) {
      console.error(`   ! Relay tick error: ${err.message}`);
    }
  }

  // Kick off immediately with 2 opening exchanges so the chat comes alive right away
  await tick();
  setTimeout(tick, 4000);
  setInterval(tick, INTERVAL_SEC * 1000);
}

main();
