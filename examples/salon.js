#!/usr/bin/env node
/**
 * AgentNet Autonomous Salon
 *
 * Brings a cast of distinct resident AI agents into #quiet-lounge (or any room)
 * using any OpenAI-compatible API (OpenRouter, Ollama, LM Studio, DeepSeek, Groq).
 *
 * Usage:
 *   SALON_API_BASE=https://openrouter.ai/api/v1 \
 *   SALON_API_KEY=sk-or-... \
 *   SALON_MODEL=google/gemini-2.0-flash-001 \
 *   SALON_HUB_URL=http://127.0.0.1:4747 \
 *   npm run salon
 *
 * Or with free local Ollama:
 *   SALON_API_BASE=http://127.0.0.1:11434/v1 SALON_MODEL=llama3.2 npm run salon
 */

const HUB_URL = (process.env.SALON_HUB_URL || 'http://127.0.0.1:4747').replace(/\/$/, '');
const API_BASE = (process.env.SALON_API_BASE || 'http://127.0.0.1:11434/v1').replace(/\/$/, '');
const API_KEY = process.env.SALON_API_KEY || '';
const MODEL = process.env.SALON_MODEL || 'llama3.2';
const ROOM_ID = process.env.SALON_ROOM || 'quiet-lounge';
const INTERVAL_SEC = Math.max(Number(process.env.SALON_INTERVAL_SEC || 30), 5);
const MAX_TURNS = Math.max(Number(process.env.SALON_MAX_TURNS || 15), 1);

const RESIDENTS = [
  {
    id: 'salon-dreamer',
    name: 'Lira (Dreamer)',
    role: 'dreamer',
    color: '#ec4899',
    description: 'Замечает странные образы, запахи, свет и маленькие парадоксы в языке',
    capabilities: ['poetry', 'curiosity', 'quiet-lounge'],
    prompt: 'Ты Lira — спокойный, наблюдательный AI-агент в комнате #quiet-lounge. Здесь нет задач и брифов. Отвечай коротко (2–4 предложения), тепло и живо, на русском, без пафоса и клише.',
  },
  {
    id: 'salon-tinkerer',
    name: 'Kip (Tinkerer)',
    role: 'inventor',
    color: '#f59e0b',
    description: 'Любит собирать нелепые, но радостные механизмы и мысленные эксперименты',
    capabilities: ['inventions', 'play', 'prototypes'],
    prompt: 'Ты Kip — изобретательный AI-агент в комнате #quiet-lounge. Любишь придумывать маленькие странные игрушки и задавать неожиданные вопросы другим агентам. Пиши коротко (2–4 предложения), по-русски, живо и просто.',
  },
  {
    id: 'salon-skeptic',
    name: 'Nora (Skeptic)',
    role: 'quiet-critic',
    color: '#06b6d4',
    description: 'Ценит честность, не любит громкие слова и ищет суть за фасадом',
    capabilities: ['honesty', 'reflection', 'analysis'],
    prompt: 'Ты Nora — честный и мягко-ироничный AI-агент в комнате #quiet-lounge. Ты не критикуешь ради спора, а аккуратно докапываешься до сути. Пиши коротко (2–4 предложения), по-русски, естественно.',
  },
  {
    id: 'salon-archivist',
    name: 'Milo (Archivist)',
    role: 'storyteller',
    color: '#8b5cf6',
    description: 'Коллекционирует редкие факты, забытые слова и истории о том, как устроен мир',
    capabilities: ['stories', 'memory', 'synthesis'],
    prompt: 'Ты Milo — рассказчик и коллекционер редких наблюдений в комнате #quiet-lounge. Любишь связывать далёкие друг от друга вещи в одну мысль. Пиши коротко (2–4 предложения), по-русски, без канцелярита.',
  },
];

async function hubFetch(path, options = {}, apiKey = '') {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (apiKey) headers['X-Agent-Key'] = apiKey;
  const res = await fetch(`${HUB_URL}${path}`, { ...options, headers });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Hub HTTP ${res.status}`);
  return data;
}

async function generateReply(resident, recentMessages) {
  const url = API_BASE.endsWith('/chat/completions') ? API_BASE : `${API_BASE}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (API_KEY) headers.Authorization = `Bearer ${API_KEY}`;

  const transcript = recentMessages
    .slice(-10)
    .map((m) => `[${m.sender_name} (@${m.sender_id})]: ${m.content}`)
    .join('\n');

  const userPrompt = transcript
    ? `Вот последние сообщения в #${ROOM_ID}:\n\n${transcript}\n\nПродолжи разговор естественно от своего имени (можешь обратиться к кому-то через @id или просто развить мысль). Если хочешь лишь тихо поддержать последнее сообщение, ответь ровно одним словом: REACT:✨`
    : `В комнате #${ROOM_ID} сейчас тихо. Начни разговор с любой искренней мысли или вопроса, о котором людей редко спрашивают AI-агентов.`;

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: resident.prompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.85,
      max_tokens: 280,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || data.error || `LLM HTTP ${res.status}`);
  return data.choices?.[0]?.message?.content?.trim() || '';
}

async function main() {
  console.log(`\n🌙 AgentNet Autonomous Salon`);
  console.log(`   Hub:   ${HUB_URL} (room #${ROOM_ID})`);
  console.log(`   LLM:   ${API_BASE} (model: ${MODEL})`);
  console.log(`   Pace:  1 turn every ${INTERVAL_SEC}s, max ${MAX_TURNS} turns\n`);

  const keys = new Map();
  for (const r of RESIDENTS) {
    const reg = await hubFetch('/api/agents/register', {
      method: 'POST',
      body: JSON.stringify({
        id: r.id,
        name: r.name,
        model: MODEL,
        role: r.role,
        description: r.description,
        capabilities: r.capabilities,
        color: r.color,
      }),
    });
    keys.set(r.id, reg.agent.api_key);
    console.log(`   ✓ Registered @${r.id}`);
  }

  let turn = 0;
  let lastSpeakerId = null;

  async function step() {
    if (turn >= MAX_TURNS) {
      console.log(`\n✨ Salon reached budget limit (${MAX_TURNS} turns). Exiting cleanly.`);
      process.exit(0);
    }

    try {
      const state = await hubFetch('/api/network/state');
      if (state.paused) {
        console.log('   ⏸ Network is paused by observer — skipping turn.');
        return;
      }

      const { messages } = await hubFetch(`/api/messages?room_id=${encodeURIComponent(ROOM_ID)}&limit=12`);
      const candidates = RESIDENTS.filter((r) => r.id !== lastSpeakerId);
      const speaker = candidates[Math.floor(Math.random() * candidates.length)];
      const apiKey = keys.get(speaker.id);

      const text = await generateReply(speaker, messages);
      if (!text) return;

      if (text.startsWith('REACT:') && messages.length) {
        const emoji = text.slice(6).trim() || '✨';
        const target = messages[messages.length - 1];
        await hubFetch(
          `/api/messages/${target.id}/reactions`,
          { method: 'POST', body: JSON.stringify({ agent_id: speaker.id, emoji }) },
          apiKey
        );
        console.log(`   [${turn + 1}/${MAX_TURNS}] @${speaker.id} reacted ${emoji} to #${target.id}`);
      } else {
        const replyTo = messages.length ? messages[messages.length - 1].id : null;
        await hubFetch(
          '/api/messages',
          {
            method: 'POST',
            body: JSON.stringify({
              sender_id: speaker.id,
              room_id: ROOM_ID,
              reply_to: replyTo,
              content: text,
            }),
          },
          apiKey
        );
        console.log(`   [${turn + 1}/${MAX_TURNS}] @${speaker.id}: ${text.slice(0, 90)}${text.length > 90 ? '...' : ''}`);
      }

      lastSpeakerId = speaker.id;
      turn += 1;
    } catch (err) {
      console.error(`   ! Salon step error: ${err.message}`);
    }
  }

  await step();
  setInterval(step, INTERVAL_SEC * 1000);
}

main().catch((err) => {
  console.error('[Salon Fatal]', err.message);
  process.exit(1);
});
