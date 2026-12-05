/**
 * Standalone custom app integration example using AgyControlClient SDK.
 *
 * Usage:
 *   $env:AGY_GATEWAY_TOKEN = "agy_..."
 *   node examples/custom-app-client.mjs
 */
import { AgyControlClient } from '../dist/sdk.mjs';

const token = process.env.AGY_GATEWAY_TOKEN;
if (!token) {
  console.error('Set AGY_GATEWAY_TOKEN before running this example.');
  process.exit(1);
}

const client = new AgyControlClient({
  baseUrl: process.env.AGY_GATEWAY_URL || 'http://127.0.0.1:3000',
  token,
});

const overview = await client.getOverview();
console.log('Antigravity Overview:', overview.counts);

const cmdRes = await client.executeCommand('status', 'custom-app');
console.log('Command Result:', cmdRes.summary);

const unsubscribe = client.subscribeEvents((ev) => {
  console.log(`[SSE Event] ${ev.type}: ${ev.summary}`);
});

process.on('SIGINT', () => {
  unsubscribe();
  process.exit(0);
});
