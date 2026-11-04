import { fileURLToPath } from 'node:url';
import { defineConfig } from '@hey-api/openapi-ts';

// Pinned generator recipe. Regenerate with: npm run generate
export default defineConfig({
  input: fileURLToPath(new URL('./openapi.json', import.meta.url)),
  output: {
    path: fileURLToPath(new URL('./src', import.meta.url)),
    format: false,
    lint: false,
  },
  plugins: [
    '@hey-api/client-fetch',
    // Preserve existing SDK export names when the schema adds operation IDs.
    { name: '@hey-api/sdk', operationId: false },
  ],
});
