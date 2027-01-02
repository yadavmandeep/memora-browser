import { createRequire } from 'node:module';
import type http from 'node:http';

// http.createServer(). `import 'node:http'` makes Node load its own fetch library as well (5 MB, 17 ms): only for those who
// open a server
export function createServer(handler: http.RequestListener): http.Server {
  return (createRequire(import.meta.url)('node:http') as typeof http).createServer(handler);
}
