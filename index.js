import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './src/app.js';

const app = createApp();
if (!process.env.VERCEL && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8080);
  app.listen(port, '127.0.0.1', () => console.log('SR Furniture API listening at http://127.0.0.1:' + port));
}
export default app;
