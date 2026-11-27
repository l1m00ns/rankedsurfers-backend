import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORT, HOST, DB_FILE } from './src/config.mjs';
import { Store } from './src/store.mjs';
import { RealtimeHub } from './src/realtime.mjs';
import { App } from './src/app.mjs';
import { createHttpServer } from './src/http.mjs';

export function start({ port = PORT, host = HOST } = {}) {
  const store = new Store();
  const hub = new RealtimeHub(store);
  const app = new App(store, hub);
  const server = createHttpServer(http, app);
  hub.attach(server);
  server.listen(port, host, () => {
    console.log(`Reverse Surfers listening on http://localhost:${port}/`);
    console.log(`  data: ${DB_FILE}`);
  });
  const shutdown = (signal) => {
    console.log(`\n${signal} — closing Reverse Surfers`);
    server.close(() => { store.close(); process.exit(0); });
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  return { server, store, hub, app };
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry && entry === fileURLToPath(import.meta.url)) start();
