import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { HttpError } from '../../src/errors.js';
import { assertPlaceOrderReply, registerGenieTools } from '../../src/mcp-tools.js';

test('MCP place_order keeps the exact-"yes" guard on the worker path', async () => {
  for (const reply of ['haan', 'yep', 'yes please', '', 'yes!', 'ok']) {
    assert.throws(
      () => assertPlaceOrderReply({ preview_id: 'p1', approval: 'approve', user_reply: reply }),
      (error: unknown) => error instanceof HttpError && error.status === 400,
      `reply ${JSON.stringify(reply)} must be rejected`,
    );
  }
  assert.doesNotThrow(() =>
    assertPlaceOrderReply({ preview_id: 'p1', approval: 'approve', user_reply: 'yes' }),
  );
  assert.doesNotThrow(() =>
    assertPlaceOrderReply({ preview_id: 'p1', approval: 'approve', user_reply: ' Yes ' }),
  );

  const executed: string[] = [];
  const server = new McpServer({ name: 'worker-tools', version: '1.0.0' });
  registerGenieTools(
    server,
    async (name, args) => {
      executed.push(name);
      return { name, args };
    },
    () => undefined,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'worker-tools-test', version: '1' });
  await client.connect(clientTransport);

  try {
    const list = await client.listTools();
    assert.equal(list.tools.length, 11);
    const placeOrder = list.tools.find(tool => tool.name === 'place_order');
    assert.ok(placeOrder);
    assert.ok(placeOrder.inputSchema.properties?.user_reply);

    for (const reply of ['haan', 'confirm', 'yes please']) {
      const rejected = await client.callTool({
        name: 'place_order',
        arguments: { preview_id: 'p1', approval: 'approve', user_reply: reply },
      });
      assert.equal(rejected.isError, true, `reply ${JSON.stringify(reply)} must be rejected`);
    }
    assert.deepEqual(executed, []);

    const accepted = await client.callTool({
      name: 'place_order',
      arguments: { preview_id: 'p1', approval: 'approve', user_reply: 'yes' },
    });
    assert.ok(!accepted.isError, JSON.stringify(accepted));
    assert.deepEqual(executed, ['place_order']);
  } finally {
    await client.close();
    await server.close();
  }
});
