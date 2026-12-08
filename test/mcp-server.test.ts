import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer } from "../src/index.js";

async function withMcpClient(
  options: Parameters<typeof createMcpServer>[0],
  run: (client: Client) => Promise<void>,
): Promise<void> {
  const server = createMcpServer(options);
  const client = new Client({
    name: "super-dev-test-client",
    version: "0.0.1",
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();

  try {
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    await run(client);
  } finally {
    await Promise.allSettled([
      client.close(),
      server.close(),
      clientTransport.close(),
      serverTransport.close(),
    ]);
  }
}

function assertMethodNotFound(err: unknown, methodName: string): void {
  assert.ok(
    err instanceof McpError && err.code === ErrorCode.MethodNotFound,
    `Expected ${methodName} to return empty array or MethodNotFound (-32601), got: ${String(err)}`,
  );
}

test("default createMcpServer exposes arch_view and voice_mode tools, arch and toggle-voice-mode prompts, and no rule:// resources", async () => {
  const prevDisable = process.env.SUPER_DEV_DISABLE;
  delete process.env.SUPER_DEV_DISABLE;

  try {
    await withMcpClient(undefined, async (client) => {
      const { tools } = await client.listTools();
      const toolNames = tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, ["arch_view", "voice_mode"]);

      const { prompts } = await client.listPrompts();
      const promptNames = prompts.map((p) => p.name).sort();
      assert.deepEqual(promptNames, ["arch", "toggle-voice-mode"]);

      try {
        const { resources } = await client.listResources();
        assert.deepEqual(
          resources.filter((r) => r.uri.startsWith("rule://")),
          [],
        );
        assert.deepEqual(resources, []);
      } catch (err) {
        assertMethodNotFound(err, "resources/list");
      }

      try {
        const { resourceTemplates } = await client.listResourceTemplates();
        assert.deepEqual(
          resourceTemplates.filter((t) => t.uriTemplate.startsWith("rule://")),
          [],
        );
        assert.deepEqual(resourceTemplates, []);
      } catch (err) {
        assertMethodNotFound(err, "resources/templates/list");
      }
    });
  } finally {
    if (prevDisable === undefined) {
      delete process.env.SUPER_DEV_DISABLE;
    } else {
      process.env.SUPER_DEV_DISABLE = prevDisable;
    }
  }
});

test('createMcpServer({ disabledGroups: new Set(["voice"]) }) disables voice tools and prompts', async () => {
  await withMcpClient(
    { disabledGroups: new Set(["voice"]) },
    async (client) => {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        ["arch_view"],
      );

      const { prompts } = await client.listPrompts();
      assert.deepEqual(
        prompts.map((p) => p.name).sort(),
        ["arch"],
      );
    },
  );
});

test('createMcpServer({ disabledGroups: new Set(["arch"]) }) disables arch tools and prompts', async () => {
  await withMcpClient(
    { disabledGroups: new Set(["arch"]) },
    async (client) => {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        ["voice_mode"],
      );

      const { prompts } = await client.listPrompts();
      assert.deepEqual(
        prompts.map((p) => p.name).sort(),
        ["toggle-voice-mode"],
      );
    },
  );
});
