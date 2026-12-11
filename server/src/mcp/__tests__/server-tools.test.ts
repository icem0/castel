// Smoke test: the MCP server registers its tools and turns their zod input
// schemas into JSON Schema. Guards the zod major update (the SDK converts
// the schemas itself; a mismatch would only show up when a client connects).

import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcpServer } from '../server.js'

describe('MCP-Server', () => {
  it('listet alle Tools mit Eingabe-Schema', async () => {
    const server = createMcpServer({
      userId: 'mcp-test-user',
      scopes: ['read'],
    } as unknown as Parameters<typeof createMcpServer>[0])
    const [clientSeite, serverSeite] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSeite)
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(clientSeite)

    const { tools } = await client.listTools()
    expect(tools.length).toBeGreaterThan(0)
    const suche = tools.find((t) => t.name === 'castel_search_artikel')
    expect(suche?.inputSchema.type).toBe('object')
    expect(Object.keys(suche?.inputSchema.properties ?? {})).toContain('barcode')

    await client.close()
    await server.close()
  })
})
