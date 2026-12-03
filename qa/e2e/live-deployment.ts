import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
async function startHarness() {
  const baseUrl = process.env.SMOKE_URL;
  assert.ok(baseUrl, 'Set SMOKE_URL explicitly; this test creates an expiring room on that deployment.');
  const browser = await chromium.launch({channel:'msedge',headless:true});
  return {browser, baseUrl, close: () => browser.close()};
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

test('Live deployment: 1 GM + 5 concurrent players, QR join URL, 3 cards/player, custom pattern, measured UI draw sync, inspector & refresh persistence', async () => {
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
    await gmPage.waitForURL(/\/host\/[A-Z2-9]{8}$/).catch(async error => { console.log('GM: ' + await gmPage.locator('body').innerText()); throw error; });

    // Test Case A: Verify QR code SVG rendered and extract shareable joinUrl (no token in URL!)
    const qrLocator = gmPage.locator('[role="img"][aria-label^="QR code for "]');
    await qrLocator.locator('svg').waitFor({ state: 'visible', timeout: 30000 });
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
        await p.getByText('You’re in!').waitFor({ state: 'visible', timeout: 30000 });
        const cardCount = await p.locator('section[aria-label^="Card "]').count();
        assert.equal(cardCount, 3, `${name} must receive exactly 3 cards`);
        return { name, page: p };
      }),
    );

    // GM roster shows 5 / 100 players
    await gmPage.getByText('5 / 100').waitFor({ state: 'visible', timeout: 30000 });

    // Start game
    await gmPage.getByRole('button', { name: 'Start game' }).click();
    await gmPage.getByRole('button', { name: 'Draw next ball' }).waitFor({ state: 'visible', timeout: 30000 });
    await Promise.all(
      playerPages.map(({ page }) => page.getByText('0 of 75 called').waitFor({ state: 'visible', timeout: 30000 })),
    );

    // Test Case B: Measure browser-to-browser draw propagation across all 5 player UIs (<200ms target)
    const drawStart = performance.now();
    await gmPage.getByRole('button', { name: 'Draw next ball' }).click();
    await Promise.all(
      playerPages.map(({ page }) => page.getByText('1 of 75 called').waitFor({ state: 'visible', timeout: 30000 })),
    );
    const browserPropagationMs = Math.round(performance.now() - drawStart);
    console.log(JSON.stringify({browserPropagationMs, targetMs:200, meetsTarget:browserPropagationMs < 200}));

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
        playerPages.map(({ page }) => page.getByText(`${call} of 75 called`).waitFor({ state: 'visible', timeout: 30000 })),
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
    await dialog.waitFor({ state: 'visible', timeout: 30000 });
    await dialog.getByText('✓ Numbers called and pattern complete').waitFor({ state: 'visible' });
    const highlightedCells = await dialog.locator('.ring-ball-g').count();
    assert.ok(highlightedCells >= 2, `Expected >=2 highlighted pattern cells in Card Inspector, got ${highlightedCells}`);

    await dialog.getByRole('button', { name: 'Accept — winner!' }).click();

    // Find the winning player's browser page and verify "You’re a winner! 🎉" banner
    const winnerEntry = playerPages.find((p) => winnerRowText.includes(p.name)) ?? playerPages[0]!;
    await winnerEntry.page.getByText('You’re a winner! 🎉').waitFor({ state: 'visible', timeout: 30000 });

    // Record winning player's 3 card grids before refresh, reload page, and verify exact card restoration!
    const cardsBeforeRefresh = await readCardNumbersFromDom(winnerEntry.page);
    await winnerEntry.page.reload({ waitUntil: 'networkidle' });
    await winnerEntry.page.getByText('You’re a winner! 🎉').waitFor({ state: 'visible', timeout: 30000 });
    const cardsAfterRefresh = await readCardNumbersFromDom(winnerEntry.page);
    assert.deepEqual(cardsAfterRefresh, cardsBeforeRefresh, 'Player cards must remain identical across browser refresh');

    assert.deepEqual(pageErrors, [], `Unexpected uncaught page errors: ${pageErrors.join('; ')}`);
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
    await h.close();
  }
});

