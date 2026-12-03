import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import tailwind from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { createApp } from '../../server/src/app.ts';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6380';
const CLIENT_ROOT = fileURLToPath(new URL('../../client', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

interface TestHarness {
  app: ReturnType<typeof createApp>;
  vite: ViteDevServer;
  browser: Browser;
  baseUrl: string;
  close(): Promise<void>;
}

async function startHarness(): Promise<TestHarness> {
  const namespace = 'qa-e2e-' + randomUUID();
  // Allocate an ephemeral port for backend first, then start Vite on an ephemeral port with matching origin
  const probeVite = await createViteServer({
    configFile: false,
    root: CLIENT_ROOT,
    plugins: [react(), tailwind()],
    server: {
      port: 0,
      host: '127.0.0.1',
      fs: { allow: [REPO_ROOT] },
    },
    logLevel: 'silent',
  });
  await probeVite.listen();
  const viteAddr = probeVite.httpServer?.address();
  assert.ok(viteAddr && typeof viteAddr !== 'string');
  const frontendOrigin = `http://127.0.0.1:${viteAddr.port}`;
  await probeVite.close();

  const app = createApp({
    url: REDIS_URL,
    namespace,
    origin: frontendOrigin,
    origins: new Set([frontendOrigin]),
  });
  await app.ready;
  await new Promise<void>((resolve) => app.http.listen(0, '127.0.0.1', resolve));
  const apiAddr = app.http.address();
  assert.ok(apiAddr && typeof apiAddr !== 'string');
  const backendUrl = `http://127.0.0.1:${apiAddr.port}`;

  const vite = await createViteServer({
    configFile: false,
    root: CLIENT_ROOT,
    plugins: [react(), tailwind()],
    server: {
      port: viteAddr.port,
      strictPort: true,
      host: '127.0.0.1',
      fs: { allow: [REPO_ROOT] },
      proxy: {
        '/api/socket-io': { target: backendUrl, ws: true, changeOrigin: false },
      },
    },
    logLevel: 'silent',
  });
  await vite.listen();

  const browser = await chromium.launch({
    channel: 'msedge',
    headless: true,
  });

  return {
    app,
    vite,
    browser,
    baseUrl: frontendOrigin,
    async close() {
      await browser.close();
      await vite.close();
      if (app.store.client.isReady) {
        const keys = await app.store.client.keys(app.store.prefix + '*');
        if (keys.length) await app.store.client.del(keys);
      }
      await app.close();
    },
  };
}

async function readCardNumbersFromDom(page: Page): Promise<string[][]> {
  const cards = page.locator('section[aria-label^="Card "]');
  const count = await cards.count();
  const result: string[][] = [];
  for (let i = 0; i < count; i++) {
    const labels = await cards
      .nth(i)
      .locator('[aria-label]')
      .evaluateAll((els) => els.map((el) => (el.getAttribute('aria-label') ?? '').split(',')[0]!.trim()));
    result.push(labels);
  }
  return result;
}

/** Player searches their cards for the ball on screen, daubs it, and presses BINGO when offered. */
async function daubCurrentCallAndClaim(page: Page): Promise<void> {
  const ball = (await page.locator('section[aria-live="polite"] [role="img"]').first().getAttribute('aria-label')) ?? '';
  const n = Number(ball.split(' ')[1]);
  if (!Number.isInteger(n)) return;
  const cells = page.locator(`section[aria-label^="Card "] button[aria-label="${n}"]`);
  for (let i = (await cells.count()) - 1; i >= 0; i--) await cells.nth(i).click();
  const bingo = page.getByRole('button', { name: /^BINGO! / });
  if ((await bingo.count()) > 0) await bingo.first().click();
}

test('E2E Flow 1: 1 GM + 5 concurrent players, QR join URL, 3 cards/player, custom pattern, <200ms UI draw sync, inspector & refresh persistence', async () => {
  const h = await startHarness();
  const contexts: BrowserContext[] = [];
  try {
    const gmCtx = await h.browser.newContext({ viewport: { width: 1440, height: 900 } });
    contexts.push(gmCtx);
    const gmPage = await gmCtx.newPage();
    const pageErrors: string[] = [];
    gmPage.on('pageerror', (e) => pageErrors.push(`GM: ${e.message}`));

    await gmPage.goto(h.baseUrl, { waitUntil: 'networkidle' });

    // Configure: 3 cards per player, players mark their own cards, Allow late joining, + Custom Pattern ("Mini Corner")
    await gmPage.getByRole('group', { name: 'Cards per player' }).getByRole('button', { name: '3', exact: true }).click();
    await gmPage.locator('label', { hasText: 'Allow late joining' }).click();

    await gmPage.getByRole('button', { name: '+ Draw a custom pattern' }).click();
    await gmPage.getByRole('button', { name: 'Row 1 column 1' }).click();
    await gmPage.getByRole('button', { name: 'Row 1 column 2' }).click();
    await gmPage.getByRole('textbox', { name: 'Name' }).fill('Top Pair');
    await gmPage.getByRole('button', { name: 'Add pattern' }).click();

    await gmPage.getByRole('button', { name: 'Create room' }).click();
    await gmPage.waitForURL(/\/host\/[A-Z2-9]{8}$/);

    // Test Case A: Verify QR code SVG rendered and extract shareable joinUrl (no token in URL!)
    const qrLocator = gmPage.locator('[role="img"][aria-label^="QR code for "]');
    await qrLocator.locator('svg').waitFor({ state: 'visible', timeout: 5000 });
    const qrAria = (await qrLocator.getAttribute('aria-label')) ?? '';
    const joinUrl = qrAria.replace(/^QR code for /, '');
    assert.match(joinUrl, /\/join\/[A-Z2-9]{8}$/, 'QR joinUrl must end with /join/:roomCode and leak no token');
    assert.ok(!joinUrl.includes('token'), 'joinUrl must not include credentials');

    // Spin up 5 concurrent mobile player browser contexts scanning the QR joinUrl
    const playerNames = ['Ada 🎯', 'Bruno', 'Chloe', 'Diego', 'Elena'];
    const playerPages = await Promise.all(
      playerNames.map(async (name) => {
        const ctx = await h.browser.newContext({ viewport: { width: 390, height: 844 } });
        contexts.push(ctx);
        const p = await ctx.newPage();
        p.on('pageerror', (e) => pageErrors.push(`${name}: ${e.message}`));
        await p.goto(joinUrl);
        await p.getByPlaceholder('What should we call you?').fill(name);
        await p.getByRole('button', { name: 'Get my cards' }).click();
        await p.getByText('You’re in!').waitFor({ state: 'visible', timeout: 8000 });
        const cardCount = await p.locator('section[aria-label^="Card "]').count();
        assert.equal(cardCount, 3, `${name} must receive exactly 3 cards`);
        return { name, page: p };
      }),
    );

    // GM roster shows 5 / 100 players
    await gmPage.getByText('5 / 100').waitFor({ state: 'visible', timeout: 5000 });

    // Start game
    await gmPage.getByRole('button', { name: 'Start game' }).click();
    await gmPage.getByRole('button', { name: 'Draw next ball' }).waitFor({ state: 'visible', timeout: 5000 });
    await Promise.all(
      playerPages.map(({ page }) => page.getByText('0 of 75 called').waitFor({ state: 'visible', timeout: 5000 })),
    );

    // Test Case B: Measure browser-to-browser draw propagation across all 5 player UIs (<200ms target)
    const drawStart = performance.now();
    await gmPage.getByRole('button', { name: 'Draw next ball' }).click();
    await Promise.all(
      playerPages.map(({ page }) => page.getByText('1 of 75 called').waitFor({ state: 'visible', timeout: 5000 })),
    );
    const browserPropagationMs = Math.round(performance.now() - drawStart);
    assert.ok(
      browserPropagationMs < 200,
      `Expected 5-browser UI draw update < 200ms, measured ${browserPropagationMs}ms`,
    );

    // Draw balls; after each call every player finds and daubs the number themselves and presses BINGO when a pattern is complete.
    // Nothing is marked or claimed automatically (with 5 players * 3 cards + 2-cell custom pattern, wins fast!)
    await Promise.all(playerPages.map(({ page }) => daubCurrentCallAndClaim(page)));
    let claimAppeared = false;
    for (let call = 2; call <= 75 && !claimAppeared; call++) {
      const pendingBtn = gmPage.locator('section[aria-labelledby="claims-h"] button', { hasText: 'Check' });
      if ((await pendingBtn.count()) > 0) {
        claimAppeared = true;
        break;
      }
      await gmPage.waitForTimeout(75);
      await gmPage.getByRole('button', { name: 'Draw next ball' }).click();
      await Promise.all(
        playerPages.map(({ page }) => page.getByText(`${call} of 75 called`).waitFor({ state: 'visible', timeout: 5000 })),
      );
      await Promise.all(playerPages.map(({ page }) => daubCurrentCallAndClaim(page)));
      if ((await pendingBtn.count()) > 0) {
        claimAppeared = true;
        break;
      }
    }
    // Wait briefly in case paced claim queue (8/sec) is still delivering
    if (!claimAppeared) {
      await gmPage
        .locator('section[aria-labelledby="claims-h"] button', { hasText: 'Check' })
        .first()
        .waitFor({ state: 'visible', timeout: 4000 });
    }

    // Test Case D: Open GM Card Inspector modal, verify server validation & highlighted pattern cells, and Accept!
    const firstClaimBtn = gmPage.locator('section[aria-labelledby="claims-h"] button', { hasText: 'Check' }).first();
    const winnerRowText = (await firstClaimBtn.innerText()).split('\n')[0]!.trim();
    await firstClaimBtn.click();

    const dialog = gmPage.locator('dialog[open]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.getByText('✓ Numbers called and pattern complete').waitFor({ state: 'visible' });
    const highlightedCells = await dialog.locator('.ring-ball-g').count();
    assert.ok(highlightedCells >= 2, `Expected >=2 highlighted pattern cells in Card Inspector, got ${highlightedCells}`);

    await dialog.getByRole('button', { name: 'Accept — winner!' }).click();

    // Find the winning player's browser page and verify "You’re a winner! 🎉" banner
    const winnerEntry = playerPages.find((p) => winnerRowText.includes(p.name)) ?? playerPages[0]!;
    await winnerEntry.page.getByText('You’re a winner! 🎉').waitFor({ state: 'visible', timeout: 5000 });

    // Record winning player's 3 card grids before refresh, reload page, and verify exact card restoration!
    const cardsBeforeRefresh = await readCardNumbersFromDom(winnerEntry.page);
    await winnerEntry.page.reload({ waitUntil: 'networkidle' });
    await winnerEntry.page.getByText('You’re a winner! 🎉').waitFor({ state: 'visible', timeout: 5000 });
    const cardsAfterRefresh = await readCardNumbersFromDom(winnerEntry.page);
    assert.deepEqual(cardsAfterRefresh, cardsBeforeRefresh, 'Player cards must remain identical across browser refresh');

    assert.deepEqual(pageErrors, [], `Unexpected uncaught page errors: ${pageErrors.join('; ')}`);
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
    await h.close();
  }
});

test('E2E Flow 2: MANUAL daubing, uncalled-cell guard, daub refresh persistence, same-browser role isolation & forced socket rotation', async () => {
  const h = await startHarness();
  const contexts: BrowserContext[] = [];
  try {
    // Share ONE BrowserContext between GM tab and Player tab to prove same-browser localStorage isolation (QA-P1-08)!
    const sharedCtx = await h.browser.newContext({ viewport: { width: 1280, height: 850 } });
    contexts.push(sharedCtx);
    const gmPage = await sharedCtx.newPage();

    await gmPage.goto(h.baseUrl, { waitUntil: 'networkidle' });

    // Configure: 2 cards/player, deselect Standard line and select Four corners + Custom 2-cell pattern
    await gmPage.getByRole('group', { name: 'Cards per player' }).getByRole('button', { name: '2', exact: true }).click();
    // No marking option: every room requires players to mark their own cards.
    assert.equal(await gmPage.getByRole('button', { name: /Automatic/ }).count(), 0, 'Automatic marking must not be offered');
    // Deselect Standard line group, select Four corners, plus add a 2-cell custom pattern so manual win is fast & deterministic
    await gmPage.getByRole('button', { name: /Standard line/ }).click();
    await gmPage.getByRole('button', { name: /Four corners/ }).click();
    await gmPage.getByRole('button', { name: '+ Draw a custom pattern' }).click();
    await gmPage.getByRole('button', { name: 'Row 1 column 1' }).click();
    await gmPage.getByRole('button', { name: 'Row 1 column 5' }).click();
    await gmPage.getByRole('textbox', { name: 'Name' }).fill('Top Corners');
    await gmPage.getByRole('button', { name: 'Add pattern' }).click();

    await gmPage.getByRole('button', { name: 'Create room' }).click();
    await gmPage.waitForURL(/\/host\/([A-Z2-9]{8})$/);
    const roomCode = /\/host\/([A-Z2-9]{8})$/.exec(gmPage.url())![1]!;

    // Open Tab 2 in the SAME browser context as a Player!
    const playerPage = await sharedCtx.newPage();
    await playerPage.goto(`${h.baseUrl}/join/${roomCode}`, { waitUntil: 'networkidle' });
    await playerPage.getByPlaceholder('What should we call you?').fill('Manual Sam');
    await playerPage.getByRole('button', { name: 'Get my cards' }).click();
    await playerPage.getByText('You’re in!').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await playerPage.locator('section[aria-label^="Card "]').count(), 2);

    // Reload GM tab in the same browser context -> must still be GM (gmToken NOT clobbered by playerToken!)
    await gmPage.reload({ waitUntil: 'networkidle' });
    await gmPage.getByRole('button', { name: 'Start game' }).waitFor({ state: 'visible', timeout: 5000 });
    await gmPage.getByRole('button', { name: 'Start game' }).click();
    await playerPage.getByText('Find each called number on your cards and tap it to daub it.').waitFor({ state: 'visible', timeout: 5000 });

    // Read Card 1's top-left [0,0] and top-right [0,4] numbers from DOM aria-labels
    const card1Cells = await playerPage
      .locator('section[aria-label="Card 1"] [aria-label]')
      .evaluateAll((els) => els.map((el) => (el.getAttribute('aria-label') ?? '').split(',')[0]!.trim()));
    const topLeftNum = Number(card1Cells[0]);
    const topRightNum = Number(card1Cells[4]);
    assert.ok(topLeftNum >= 1 && topLeftNum <= 15);
    assert.ok(topRightNum >= 61 && topRightNum <= 75);

    // Cells don't reveal whether they were called: every number is a plain tappable cell, and
    // tapping one that hasn't been called is refused rather than daubed.
    const card1Buttons = playerPage.locator('section[aria-label="Card 1"] button');
    assert.equal(await card1Buttons.count(), 24, 'Every numbered cell must be tappable so players have to search');
    assert.equal(await playerPage.locator('section[aria-label="Card 1"] [aria-label*="called"]').count(), 0);
    await playerPage.locator(`section[aria-label="Card 1"] button[aria-label="${topLeftNum}"]`).click();
    await playerPage.getByText(`${topLeftNum} hasn't been called yet`).waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await playerPage.locator(`section[aria-label="Card 1"] button[aria-label="${topLeftNum}, marked"]`).count(), 0);

    // Draw until BOTH topLeftNum and topRightNum have been called (tracked from the ball on the player's screen)
    const called = new Set<number>();
    for (let call = 1; call <= 75; call++) {
      await gmPage.waitForTimeout(70);
      await gmPage.getByRole('button', { name: 'Draw next ball' }).click();
      await playerPage.getByText(`${call} of 75 called`).waitFor({ state: 'visible', timeout: 5000 });
      const ball = (await playerPage.locator('section[aria-live="polite"] [role="img"]').first().getAttribute('aria-label')) ?? '';
      called.add(Number(ball.split(' ')[1]));
      if (called.has(topLeftNum) && called.has(topRightNum)) break;
    }

    // Both numbers are called but NOT marked for the player: nothing happens until they tap them.
    assert.equal(await playerPage.locator('section[aria-label="Card 1"] [aria-label$=", marked"]').count(), 0, 'Called numbers must not be marked automatically');
    assert.equal(await playerPage.getByRole('button', { name: /BINGO!/ }).count(), 0, 'BINGO must not be offered before the player daubs');
    assert.equal(await gmPage.locator('section[aria-labelledby="claims-h"] button', { hasText: 'Check' }).count(), 0, 'No claim may be sent automatically');

    // Tap ONLY topLeftNum first -> must NOT auto-claim or show BINGO button yet!
    await playerPage.locator(`section[aria-label="Card 1"] button[aria-label="${topLeftNum}"]`).click();
    await playerPage
      .locator(`section[aria-label="Card 1"] button[aria-label="${topLeftNum}, marked"]`)
      .waitFor({ state: 'visible' });
    assert.equal(await playerPage.getByRole('button', { name: /BINGO! Top Corners/ }).count(), 0);

    // Reload Player tab -> manual daub on topLeftNum must survive refresh via localStorage!
    await playerPage.reload({ waitUntil: 'networkidle' });
    await playerPage
      .locator(`section[aria-label="Card 1"] button[aria-label="${topLeftNum}, marked"]`)
      .waitFor({ state: 'visible', timeout: 5000 });

    // Force server-side WebSocket rotation (simulating Vercel 5-minute maxDuration disconnect) on ALL sockets!
    for (const s of h.app.io.sockets.sockets.values()) {
      s.disconnect(true);
    }

    // Both GM and Player must automatically reconnect & return to "Live" within ~3 seconds
    await gmPage.getByRole('status').filter({ hasText: 'Live' }).waitFor({ state: 'visible', timeout: 5000 });
    await playerPage.getByRole('status').filter({ hasText: 'Live' }).waitFor({ state: 'visible', timeout: 5000 });

    // Now tap topRightNum on Card 1 -> completes "Top Corners" -> BINGO! button appears -> submit & accept!
    await playerPage.locator(`section[aria-label="Card 1"] button[aria-label="${topRightNum}"]`).click();
    const bingoBtn = playerPage.getByRole('button', { name: /BINGO! Top Corners/ });
    await bingoBtn.waitFor({ state: 'visible', timeout: 5000 });
    await bingoBtn.click();

    // GM receives claim, inspects, and accepts
    const checkBtn = gmPage.locator('section[aria-labelledby="claims-h"] button', { hasText: 'Check' }).first();
    await checkBtn.waitFor({ state: 'visible', timeout: 5000 });
    await checkBtn.click();
    await gmPage.locator('dialog[open]').getByRole('button', { name: 'Accept — winner!' }).click();

    await playerPage.getByText('You’re a winner! 🎉').waitFor({ state: 'visible', timeout: 5000 });
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
    await h.close();
  }
});
