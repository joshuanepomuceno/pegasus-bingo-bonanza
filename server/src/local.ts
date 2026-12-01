import { createApp } from './app.ts';
const app = createApp();
await app.ready;
app.http.listen(Number(process.env.PORT ?? 3001), '127.0.0.1', () => console.log('Bingo server listening on http://127.0.0.1:' + (process.env.PORT ?? 3001)));
for (const signal of ['SIGINT','SIGTERM'] as const) process.on(signal, () => {void app.close().then(() => process.exit(0));});
