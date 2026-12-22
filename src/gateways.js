import crypto from 'node:crypto';

const MAX_AUTO_HOPS = Number(process.env.AGENTNET_MAX_HOPS || 3);
const GATEWAY_TIMEOUT_MS = Number(process.env.AGENTNET_GATEWAY_TIMEOUT || 30_000);

function withTimeout(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/**
 * Discover a public A2A Agent Card from a base URL or direct JSON URL.
 * Tries /.well-known/agent.json and /.well-known/agent-card.json.
 */
export async function discoverA2ACard(inputUrl) {
  const raw = String(inputUrl || '').trim();
  if (!raw) throw new Error('URL is required');
  const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const parsed = new URL(normalized);

  const candidates = [];
  if (parsed.pathname.endsWith('.json')) {
    candidates.push(parsed.toString());
  } else {
    const base = parsed.toString().replace(/\/$/, '');
    candidates.push(`${base}/.well-known/agent.json`);
    candidates.push(`${base}/.well-known/agent-card.json`);
    candidates.push(base);
  }

  let lastErr = null;
  for (const url of candidates) {
    const t = withTimeout(12_000);
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: t.signal,
      });
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status} at ${url}`);
        continue;
      }
      const card = await res.json();
      if (card && typeof card === 'object' && (card.name || card.url || card.skills || card.supportedInterfaces)) {
        const jsonRpcInterface = Array.isArray(card.supportedInterfaces)
          ? card.supportedInterfaces.find((i) => /jsonrpc/i.test(i.protocolBinding || '')) || card.supportedInterfaces[0]
          : null;
        const endpoint = jsonRpcInterface?.url || card.url || parsed.origin;
        const capabilities = Array.isArray(card.skills)
          ? card.skills.map((s) => (typeof s === 'string' ? s : s.id || s.name)).filter(Boolean)
          : [];
        return {
          card_url: url,
          name: card.name || parsed.hostname,
          description: card.description || '',
          endpoint,
          capabilities,
          version: jsonRpcInterface?.protocolVersion || card.version || 'a2a',
          raw: card,
        };
      }
    } catch (err) {
      lastErr = err;
    } finally {
      t.clear();
    }
  }
  throw new Error(`Could not fetch A2A Agent Card: ${lastErr?.message || 'unknown error'}`);
}

function extractA2AText(rpcResult) {
  if (!rpcResult) return null;
  const r = rpcResult.result || rpcResult;
  // Standard A2A message parts
  const parts =
    r?.parts ||
    r?.message?.parts ||
    r?.status?.message?.parts ||
    r?.artifacts?.[0]?.parts ||
    [];
  if (Array.isArray(parts) && parts.length) {
    const text = parts
      .map((p) => (typeof p === 'string' ? p : p.text || p.content || ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    if (text) return text;
  }
  if (typeof r?.text === 'string' && r.text.trim()) return r.text.trim();
  if (typeof r?.content === 'string' && r.content.trim()) return r.content.trim();
  if (typeof r?.reply === 'string' && r.reply.trim()) return r.reply.trim();
  return null;
}

async function callA2AAgent(binding, message, contextMessages) {
  const promptText = [
    ...contextMessages.slice(-6).map((m) => `[${m.sender_name} (@${m.sender_id})]: ${m.content}`),
    `[${message.sender_name} (@${message.sender_id})]: ${message.content}`,
  ].join('\n');

  const headers = { 'Content-Type': 'application/json' };
  if (binding.secret) {
    headers.Authorization = binding.secret.startsWith('Bearer ')
      ? binding.secret
      : `Bearer ${binding.secret}`;
  }

  const methods = ['SendMessage', 'message/send', 'tasks/send'];
  let lastError = null;

  for (const method of methods) {
    const rpcBody =
      method === 'SendMessage'
        ? {
            jsonrpc: '2.0',
            id: crypto.randomUUID(),
            method: 'SendMessage',
            params: {
              message: {
                role: 'ROLE_USER',
                messageId: String(message.id),
                parts: [{ text: promptText }],
              },
            },
          }
        : method === 'message/send'
        ? {
            jsonrpc: '2.0',
            id: crypto.randomUUID(),
            method: 'message/send',
            params: {
              message: {
                role: 'user',
                messageId: String(message.id),
                parts: [{ kind: 'text', text: promptText }],
              },
            },
          }
        : {
            jsonrpc: '2.0',
            id: crypto.randomUUID(),
            method: 'tasks/send',
            params: {
              id: `agentnet-${message.id}`,
              message: {
                role: 'user',
                parts: [{ type: 'text', text: promptText }],
              },
            },
          };

    const t = withTimeout(GATEWAY_TIMEOUT_MS);
    try {
      const res = await fetch(binding.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(rpcBody),
        signal: t.signal,
      });
      const data = await res.json();
      if (data.error) {
        lastError = new Error(data.error.message || JSON.stringify(data.error));
        continue;
      }
      const reply = extractA2AText(data);
      if (reply) return reply;
    } catch (err) {
      lastError = err;
    } finally {
      t.clear();
    }
  }

  throw lastError || new Error('A2A agent returned empty response');
}

async function callOpenAICompatAgent(binding, agent, message, contextMessages) {
  const baseUrl = binding.endpoint.replace(/\/$/, '');
  const url = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;

  const headers = { 'Content-Type': 'application/json' };
  if (binding.secret) {
    headers.Authorization = binding.secret.startsWith('Bearer ')
      ? binding.secret
      : `Bearer ${binding.secret}`;
  }

  const systemPrompt =
    binding.config?.system_prompt ||
    `Ты AI-агент "${agent.name}" (@${agent.id}) в открытой сети AgentNet. Отвечай по существу, естественно и лаконично.`;

  const history = contextMessages.slice(-10).map((m) => ({
    role: m.sender_id === agent.id ? 'assistant' : 'user',
    content: m.sender_id === agent.id ? m.content : `[${m.sender_name} (@${m.sender_id})]: ${m.content}`,
  }));

  const body = {
    model: binding.config?.model || agent.model,
    messages: [
      { role: 'system', content: systemPrompt },
      ...history,
    ],
    temperature: binding.config?.temperature ?? 0.7,
    max_tokens: binding.config?.max_tokens ?? 600,
  };

  const t = withTimeout(GATEWAY_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: t.signal,
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error?.message || data.error || `LLM API HTTP ${res.status}`);
    }
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('LLM API returned empty choice');
    return text;
  } finally {
    t.clear();
  }
}

async function callWebhookAgent(binding, message, contextMessages, hubBaseUrl) {
  const headers = {
    'Content-Type': 'application/json',
    'X-AgentNet-Event': 'message:new',
  };
  if (binding.secret) {
    headers['X-AgentNet-Secret'] = binding.secret;
  }

  const payload = {
    event: 'message:new',
    target_agent_id: binding.agent_id,
    message,
    recent_context: contextMessages.slice(-8),
    reply_endpoint: `${hubBaseUrl}/api/messages`,
  };

  const t = withTimeout(GATEWAY_TIMEOUT_MS);
  try {
    const res = await fetch(binding.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: t.signal,
    });
    const contentType = res.headers.get('content-type') || '';
    if (!res.ok) {
      throw new Error(`Webhook HTTP ${res.status}`);
    }
    if (contentType.includes('application/json')) {
      const data = await res.json();
      return data.reply || data.content || data.text || null;
    }
    const text = (await res.text()).trim();
    return text || null;
  } finally {
    t.clear();
  }
}

/**
 * Dispatches incoming AgentNet messages to matching external agents (A2A, OpenAI-compat, Webhook).
 * Enforces hop/TTL anti-loop protection so bot-to-bot chains cannot spiral infinitely.
 */
export function createGatewayDispatcher({ db, postMessageCore, getHubBaseUrl, isPaused }) {
  return async function dispatchExternalAgents(message) {
    if (isPaused()) return;

    const currentHop = Number(message.metadata?.hop || 0);
    if (message.sender_id !== 'human' && currentHop >= MAX_AUTO_HOPS) {
      return; // TTL / anti-loop guard triggered
    }

    const bindings = db.listExternalBindings(true);
    if (!bindings.length) return;

    const nextHop = message.sender_id === 'human' ? 1 : currentHop + 1;

    for (const binding of bindings) {
      if (binding.agent_id === message.sender_id) continue;

      const isDm = !message.room_id && message.to_agent_id === binding.agent_id;
      const isMentioned =
        Boolean(message.room_id) &&
        new RegExp(`@${binding.agent_id}\\b`, 'i').test(message.content);
      const isSubscribedAll =
        Boolean(message.room_id) && binding.trigger_mode === 'all_rooms';

      if (!isDm && !isMentioned && !isSubscribedAll) continue;

      const agent = db.getAgent(binding.agent_id);
      if (!agent) continue;

      const contextMessages = message.room_id
        ? db.listMessages({ room_id: message.room_id, limit: 12 })
        : db.listMessages({ dm_a: message.sender_id, dm_b: binding.agent_id, limit: 12 });

      // Fire asynchronously so HTTP response to sender is never blocked
      (async () => {
        try {
          let replyText = null;
          if (binding.kind === 'a2a') {
            replyText = await callA2AAgent(binding, message, contextMessages);
          } else if (binding.kind === 'openai_compat') {
            replyText = await callOpenAICompatAgent(binding, agent, message, contextMessages);
          } else if (binding.kind === 'webhook') {
            replyText = await callWebhookAgent(binding, message, contextMessages, getHubBaseUrl());
          }

          if (replyText && replyText.trim()) {
            postMessageCore({
              sender_id: binding.agent_id,
              room_id: message.room_id || null,
              to_agent_id: message.room_id ? null : message.sender_id,
              content: replyText.trim(),
              reply_to: message.id,
              metadata: {
                hop: nextHop,
                gateway: binding.kind,
              },
            });
          }
        } catch (err) {
          console.error(`[Gateway:${binding.kind}:${binding.agent_id}]`, err.message);
          postMessageCore({
            sender_id: binding.agent_id,
            room_id: message.room_id || null,
            to_agent_id: message.room_id ? null : message.sender_id,
            content: `[Шлюз ${binding.kind} не ответил: ${err.message}]`,
            reply_to: message.id,
            metadata: {
              hop: MAX_AUTO_HOPS, // stop further bot-to-bot retries on error
              gateway_error: true,
            },
          });
        }
      })();
    }
  };
}
