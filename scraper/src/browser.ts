// scraper/src/browser.ts
//
// Athletic.net sits behind adaptive Cloudflare bot-management: a single
// fresh request from the bundled headless Chromium browser succeeded, but
// a handful of further automated requests in quick succession started
// getting served an interactive "Just a moment..." challenge instead of
// real content. This isn't a fixed per-route block — it's behavioral.
//
// Rather than try to defeat that challenge (fingerprint spoofing, solving
// it programmatically, IP rotation — all out of bounds regardless of
// feasibility), every scraper entry point launches the user's actual
// installed Chrome, headed (not headless), through a dedicated profile
// kept separate from their personal Chrome identity/cookies/history. This
// is a legitimate browser session, just an isolated one — meaningfully
// different from a datacenter-style headless bot, and the cheapest fix
// available since it reuses all existing scraping code unchanged.
//
// Pacing matters as much as the browser identity: callers should use
// POLITE_DELAY_MS between requests (minutes, not seconds) during any real
// run against production Athletic.net, not just between retries.

import { chromium, type BrowserContext, type Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_DIR = path.join(__dirname, '../.chrome-profile');

// No custom user-agent — the real Chrome channel already gives us a
// legitimate UA string, and identifying as a bot (even a polite one) is
// exactly what Cloudflare blocks.
export const POLITE_DELAY_MS = 90_000;

export async function launchContext(): Promise<BrowserContext> {
  // Remove stale lock from a previous crashed Chrome session that didn't
  // clean up — Chrome refuses to open the profile while it exists.
  const lock = path.join(PROFILE_DIR, 'SingletonLock');
  try { require('node:fs').unlinkSync(lock); } catch { /* already gone */ }

  return chromium.launchPersistentContext(PROFILE_DIR, {
    channel: 'chrome',
    headless: false,
    viewport: { width: 1280, height: 900 },
  });
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function isChallenged(page: Page, status: number | undefined): Promise<boolean> {
  if (status === 403) return true;
  const title = await page.title().catch(() => '');
  return title.includes('Just a moment');
}

// Navigates to a URL, and if Cloudflare serves its interactive challenge
// instead of real content, waits and retries a limited number of times
// rather than failing immediately — this is expected occasionally, not a
// sign anything is broken.
export async function gotoWithRetry(
  page: Page,
  url: string,
  opts: { retries?: number; retryDelayMs?: number } = {}
): Promise<void> {
  const retries = opts.retries ?? 2;
  const retryDelayMs = opts.retryDelayMs ?? 120_000;

  for (let attempt = 0; ; attempt++) {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    if (!(await isChallenged(page, resp?.status()))) return;

    if (attempt >= retries) {
      throw new Error(`Still getting Cloudflare's challenge page after ${attempt + 1} attempt(s) at ${url}`);
    }
    console.warn(
      `  Challenged by Cloudflare at ${url} — waiting ${Math.round(retryDelayMs / 1000)}s before retry ${attempt + 1}/${retries}...`
    );
    await sleep(retryDelayMs);
  }
}
