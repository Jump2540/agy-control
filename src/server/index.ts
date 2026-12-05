import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createAgyControlServer } from './server.js';

async function main() {
  const server = createAgyControlServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('AGY Control MCP server failed:', err);
  process.exit(1);
});
