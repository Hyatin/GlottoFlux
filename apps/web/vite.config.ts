import { defineConfig } from 'vite';

// The guest development server can read workspace sources. Keep local API data out of its file graph.
export default defineConfig({
  base:'./',
  server: {
    fs: {
      deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/*.sqlite*', '**/private-fixtures/**', '**/private-fixtures'],
    },
  },
});
