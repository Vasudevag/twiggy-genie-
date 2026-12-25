import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AppError } from './store.js';
import {
  searchInput, searchOutput, menuInput, menuOutput, changeInput, cartOutput, previewInput,
  previewOutput, placeInput, placeOutput, trackInput, listOrdersInput, listOrdersOutput, cancelInput, orderOutput, empty,
} from './schemas.js';

export function toolsFor(commerce) {
  return {
    search_restaurants: {
      description: 'Find restaurants and matching dishes for this user. Account diet and allergens always apply. No restaurant descriptions are exposed.',
      input: searchInput, output: searchOutput, readOnly: true, invoke: commerce.search,
    },
    get_menu: {
      description: 'Read the safe menu for a restaurant ID. Filter by diet, allergens, price, spice, dish name or ETA.',
      input: menuInput, output: menuOutput, readOnly: true, invoke: commerce.menu,
    },
    add_to_cart: {
      description: 'Add, set, remove, swap or clear items. Use items for an atomic batch add. Profiles and cart spending and ETA constraints are enforced. Any successful edit invalidates previous confirmations.',
      input: changeInput, output: cartOutput, invoke: commerce.changeCart,
    },
    view_cart: {
      description: 'Show the signed-in user’s current cart, including item quantities, final total and estimated delivery.',
      input: empty, output: cartOutput, readOnly: true, invoke: commerce.viewCart,
    },
    preview_order: {
      description: 'Preview exact quantities, total and ETA. Show this preview to the user and wait for an explicit yes before using the returned confirmation_id. Get a fresh preview after edits or expiry.',
      input: previewInput, output: previewOutput, invoke: commerce.preview,
    },
    place_order: {
      description: 'Place only after the user approved the exact preview. A cart above ₹2,000 returns a second prompt and a new id. Ask again and only then call with the new id and confirm_high_total=true.',
      input: placeInput, output: placeOutput, invoke: commerce.place,
    },
    track_order: {
      description: 'Read the status of an owned order. Use order_id for a specific order, restaurant_name for the latest non-cancelled order from that restaurant, or omit both for the latest order.',
      input: trackInput, output: orderOutput, readOnly: true,
      invoke: (id, args) => commerce.track(id, args.order_id, args.restaurant_name),
    },
    list_orders: {
      description: 'List the signed-in user’s recent orders (newest first) for order history and preference memory such as "my usual". Filter optionally by restaurant_name.',
      input: listOrdersInput, output: listOrdersOutput, readOnly: true,
      invoke: commerce.listOrders,
    },
    cancel_order: {
      description: 'Cancel an owned order before the kitchen starts preparing it.',
      input: cancelInput, output: orderOutput, invoke: (id, args) => commerce.cancel(id, args.order_id),
    },
  };
}

export async function serveMcp(req, res, user, table) {
  const server = new McpServer({ name: 'Twiggy', version: '1.0.0' }, {
    instructions: 'Food delivery simulator. Respect account restrictions and user limits. Always show checkout preview and wait for explicit user approval before placing. Follow the second approval flow for totals above ₹2,000.',
  });
  for (const [name, tool] of Object.entries(table)) {
    server.registerTool(name, {
      description: tool.description, inputSchema: tool.input, outputSchema: tool.output,
      annotations: { readOnlyHint: tool.readOnly ?? false, openWorldHint: false, destructiveHint: !tool.readOnly },
    }, async args => {
      try {
        const result = tool.output.parse(tool.invoke(user.id, args));
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        const payload = { code: error.code, message: error.message, details: error.details };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }] };
      }
    });
  }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

export async function connectMcp(baseUrl, token) {
  const client = new Client({ name: 'Twiggy Genie', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', baseUrl), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

export async function invokeMcp(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 10000 });
  if (!result.isError) return result.structuredContent ?? JSON.parse(result.content[0].text);
  const raw = result.content[0]?.text ?? 'Tool call failed.';
  try {
    const payload = JSON.parse(raw);
    return new AppError(payload.code ?? 'TOOL_ERROR', payload.message ?? raw, 400, payload.details);
  } catch {
    return new AppError('TOOL_ERROR', raw);
  }
}
