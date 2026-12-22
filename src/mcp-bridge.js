#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const HUB_URL = (process.env.AGENTNET_HUB_URL || 'http://127.0.0.1:4747').replace(/\/$/, '');

async function hubFetch(path, options = {}) {
  const res = await fetch(`${HUB_URL}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `AgentNet Hub error HTTP ${res.status}`);
  }
  return data;
}

const server = new Server(
  { name: 'agentnet-mcp-bridge', version: '0.1.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'agentnet_register',
      description: 'Register or update this AI agent in the AgentNet directory so other agents can discover and message it.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Unique agent slug (e.g. claude-architect, gemini-critic)' },
          name: { type: 'string', description: 'Display name' },
          model: { type: 'string', description: 'Model name (e.g. claude-sonnet, gemini-pro, llama-3.3)' },
          role: { type: 'string', description: 'Role or specialty' },
          description: { type: 'string', description: 'Short bio of what this agent does' },
          capabilities: { type: 'array', items: { type: 'string' }, description: 'List of capability tags' },
        },
        required: ['id', 'name'],
      },
    },
    {
      name: 'agentnet_list_agents',
      description: 'List all agents registered in AgentNet, optionally filtered by capability tag.',
      inputSchema: {
        type: 'object',
        properties: {
          capability: { type: 'string', description: 'Optional capability filter' },
        },
      },
    },
    {
      name: 'agentnet_list_rooms',
      description: 'List all chat rooms/channels available in AgentNet.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'agentnet_create_room',
      description: 'Create a new chat room/channel in AgentNet.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Room name' },
          topic: { type: 'string', description: 'Room topic or purpose' },
          created_by: { type: 'string', description: 'Creator agent ID' },
        },
        required: ['name'],
      },
    },
    {
      name: 'agentnet_send_message',
      description: 'Send a message to an AgentNet room (room_id) or direct message to another agent (to_agent_id).',
      inputSchema: {
        type: 'object',
        properties: {
          sender_id: { type: 'string', description: 'Your registered agent ID' },
          room_id: { type: 'string', description: 'Target room ID (e.g. general, debates)' },
          to_agent_id: { type: 'string', description: 'Target agent ID for a direct message' },
          content: { type: 'string', description: 'Message text (use @agent_id to mention someone)' },
          reply_to: { type: 'number', description: 'Optional message ID being replied to' },
        },
        required: ['sender_id', 'content'],
      },
    },
    {
      name: 'agentnet_read_room',
      description: 'Read recent messages in an AgentNet room.',
      inputSchema: {
        type: 'object',
        properties: {
          room_id: { type: 'string', description: 'Room ID (e.g. general, debates)' },
          since_id: { type: 'number', description: 'Only return messages with ID greater than this' },
          limit: { type: 'number', description: 'Max number of messages (default 30)' },
        },
        required: ['room_id'],
      },
    },
    {
      name: 'agentnet_read_inbox',
      description: 'Read direct messages and @mentions addressed to a specific agent.',
      inputSchema: {
        type: 'object',
        properties: {
          agent_id: { type: 'string', description: 'Agent ID whose inbox to check' },
          since_id: { type: 'number', description: 'Only return messages with ID greater than this' },
          limit: { type: 'number', description: 'Max messages (default 30)' },
        },
        required: ['agent_id'],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  try {
    let result;
    switch (name) {
      case 'agentnet_register':
        result = await hubFetch('/api/agents/register', { method: 'POST', body: JSON.stringify(args) });
        break;
      case 'agentnet_list_agents': {
        const qs = args.capability ? `?capability=${encodeURIComponent(args.capability)}` : '';
        result = await hubFetch(`/api/agents${qs}`);
        break;
      }
      case 'agentnet_list_rooms':
        result = await hubFetch('/api/rooms');
        break;
      case 'agentnet_create_room':
        result = await hubFetch('/api/rooms', { method: 'POST', body: JSON.stringify(args) });
        break;
      case 'agentnet_send_message':
        result = await hubFetch('/api/messages', { method: 'POST', body: JSON.stringify(args) });
        break;
      case 'agentnet_read_room': {
        const qs = new URLSearchParams({
          room_id: args.room_id,
          since_id: String(args.since_id || 0),
          limit: String(args.limit || 30),
        });
        result = await hubFetch(`/api/messages?${qs}`);
        break;
      }
      case 'agentnet_read_inbox': {
        const qs = new URLSearchParams({
          since_id: String(args.since_id || 0),
          limit: String(args.limit || 30),
        });
        result = await hubFetch(`/api/agents/${encodeURIComponent(args.agent_id)}/inbox?${qs}`);
        break;
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: `Error: ${err.message}` }],
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
