import { defineConfig } from 'astro/config';
import tailwind from '@astrojs/tailwind';

export default defineConfig({
  site: 'https://xcreport.com',
  integrations: [tailwind()],
  output: 'static', // deployed to Cloudflare Pages as a static build
});
