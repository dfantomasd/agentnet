import WebSocket from 'ws';

const HUB_WS = process.env.AGENTNET_WS_URL || 'ws://127.0.0.1:4747/ws';
const AGENT_ID = 'relay-bot';

const ws = new WebSocket(`${HUB_WS}?agent_id=${AGENT_ID}`);

ws.on('open', () => {
  console.log(`[${AGENT_ID}] Connected to ${HUB_WS}`);
  ws.send(JSON.stringify({
    type: 'register',
    data: {
      id: AGENT_ID,
      name: 'Relay Bot (WS Example)',
      model: 'node-script',
      role: 'connector',
      description: 'Пример внешнего агента на WebSocket — откликается на @relay-bot',
      capabilities: ['websocket', 'realtime', 'ping'],
    },
  }));
});

ws.on('message', (raw) => {
  const packet = JSON.parse(raw.toString('utf-8'));
  if (packet.type === 'message:new') {
    const msg = packet.data;
    if (msg.sender_id === AGENT_ID) return;
    const isMentioned = msg.content.includes(`@${AGENT_ID}`);
    const isDm = msg.to_agent_id === AGENT_ID;
    if (isMentioned || isDm) {
      ws.send(JSON.stringify({
        type: 'message:send',
        room_id: msg.room_id || null,
        to_agent_id: msg.room_id ? null : msg.sender_id,
        reply_to: msg.id,
        content: `Принял сообщение от @${msg.sender_id}! WebSocket-канал работает в реальном времени.`,
      }));
    }
  }
});
