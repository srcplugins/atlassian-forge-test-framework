import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';

// Supervised acceptance only. Jira facts, not agent prose, establish mutation results.
export async function openRovoChat(page, { url, agent, starter, inventory }) {
  const gallery = async () => {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    // Jira remembers an open chat panel across page loads and restores it after the top bar
    // renders, sometimes seconds later; opening it again would close it. Give the panel time
    // to appear, then open it until its menu shows (a click that closed a late panel reopens it).
    // Narrower windows label the chat button "Ask Rovo".
    const menu = page.getByRole('button', { name: 'Menu', exact: true });
    const open = page
      .getByRole('button', { name: 'Open Rovo Chat', exact: true })
      .or(page.getByRole('button', { name: 'Ask Rovo', exact: true }))
      .first();
    await expect(menu.or(open).first()).toBeVisible({ timeout: 45000 });
    await menu.waitFor({ timeout: 10000 }).catch(() => {});
    await expect(async () => {
      if (!(await menu.isVisible())) await open.click({ timeout: 5000 });
      await expect(menu).toBeVisible({ timeout: 10000 });
    }).toPass({ timeout: 60000, intervals: [1000, 3000] });
    await menu.click();
    await page.getByText('View all agents', { exact: true }).click();
    // The gallery first filters the agents it already loaded, which can hold one of two
    // same-named agents (development and production), and only its server search lists them
    // all, a second or more later. Count once that search has answered and the list holds steady.
    const searched = page
      .waitForResponse((response) => isAgentSearch(response.request(), agent), {
        timeout: 45000,
      })
      .catch(() => {
        throw Error(`The agent gallery's search for ${agent} never answered`);
      });
    // The field was a searchbox until November 2026, and is a textbox since.
    await page
      .getByRole('searchbox', { name: 'Search agents', exact: true })
      .or(page.getByRole('textbox', { name: 'Search agents', exact: true }))
      .fill(agent);
    await searched;
    const choices = page.getByRole('button', { name: `Chat with ${agent}`, exact: true });
    await expect(choices.first()).toBeVisible();
    await settledCount(choices);
    return choices;
  };
  const select = async (choices, index) => {
    await choices.nth(index).click();
    // The title changes before agent selection completes. The starter is the readiness gate.
    await expect(page.getByText(starter, { exact: true })).toBeVisible({ timeout: 45000 });
    await expect(rovoComposer(page)).toHaveCount(1);
  };
  let choices = await gallery();
  const count = await choices.count();
  if (count === 1) {
    await select(choices, 0);
    if (inventory) expect(inventory.matches(await askRovo(page, inventory.prompt))).toBe(true);
    return;
  }
  // Jira's gallery gives installed environments identical names and no environment badge.
  // Probe only read-only inventory against an independently prepared unique fixture.
  // Never prepare a draft or confirm an action while selection is ambiguous.
  if (count > 3 || !inventory)
    throw Error('Ambiguous agent environment; verified inventory required');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: new URL(url).origin,
  });
  // A card's Copy link was its own button until November 2026, and is in the card's More actions
  // menu since.
  const copyLink = (card) => {
    const direct = card.getByRole('button', { name: `Copy link to ${agent}`, exact: true });
    const more = card.getByRole('button', { name: `More actions for ${agent}`, exact: true });
    return {
      click: async () => {
        await expect(direct.or(more).first()).toBeVisible();
        if (await direct.isVisible()) return direct.click();
        await more.click();
        // Another card's menu can still be open, so use the one this card's button controls.
        const menu = await more.getAttribute('aria-controls');
        if (!menu) throw Error('Agent card menu not found');
        await page
          .locator(`[id=${JSON.stringify(menu)}]`)
          .getByRole('menuitem', { name: 'Copy link', exact: true })
          .click();
        await page.keyboard.press('Escape');
      },
    };
  };
  const identifiers = async (buttons) => {
    const ids = [];
    for (let index = 0; index < count; index++)
      ids.push(await copyAgentProfile(page, copyLink(buttons.nth(index).locator('..'))));
    expect(new Set(ids).size).toBe(count);
    return ids;
  };
  const ids = await identifiers(choices);
  // A reopened gallery can settle on one of the agents even after its search answered; the count
  // is known by now, so a short gallery is opened again rather than counted.
  const reopen = () => fullGallery(gallery, count);
  const matches = [];
  for (let index = 0; index < ids.length; index++) {
    if (index) choices = await reopen();
    const current = await identifiers(choices);
    const selected = current.indexOf(ids[index]);
    expect(selected).toBeGreaterThanOrEqual(0);
    await select(choices, selected);
    const response = await askRovo(page, inventory.prompt);
    await inventory.capture?.(ids[index], response);
    if (inventory.matches(response)) matches.push(ids[index]);
  }
  expect(matches).toHaveLength(1);
  choices = await reopen();
  const selected = (await identifiers(choices)).indexOf(matches[0]);
  expect(selected).toBeGreaterThanOrEqual(0);
  await select(choices, selected);
  expect(inventory.matches(await askRovo(page, inventory.prompt))).toBe(true);
}
/**
 * Whether a request is the agent gallery's server search for `agent`: a Jira GraphQL query whose
 * variables (in the URL for a persisted query, else in the body) search by that exact name.
 */
export function isAgentSearch(request, agent) {
  let url;
  try {
    url = new URL(request.url());
  } catch {
    return false;
  }
  if (!url.pathname.startsWith('/gateway/api/graphql')) return false;
  let variables;
  try {
    variables = url.searchParams.has('variables')
      ? JSON.parse(url.searchParams.get('variables'))
      : request.postDataJSON()?.variables;
  } catch {
    return false;
  }
  return variables?.input?.name === agent;
}
/**
 * Opens the gallery with `open` until it lists `expected` agents, at most `attempts` times, and
 * returns its choices. `poll` overrides the wait for each opening's count, for offline tests.
 */
export async function fullGallery(
  open,
  expected,
  { attempts = 3, poll = { timeout: 15000, intervals: [1000] } } = {},
) {
  let listed;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const choices = await open();
    try {
      await expect.poll(async () => (listed = await choices.count()), poll).toBe(expected);
      return choices;
    } catch {
      // Rovo kept a short (or long) list; a fresh page load searches again.
    }
  }
  throw Error(
    `The agent gallery listed ${listed} agents instead of ${expected} after ${attempts} openings`,
  );
}
/**
 * Waits until a locator's count is the same on two reads `poll.intervals` apart, and returns it.
 * `poll` overrides the wait (Playwright expect.poll timeout/intervals) for offline tests.
 */
export async function settledCount(locator, poll = { timeout: 15000, intervals: [1500] }) {
  let last = -1;
  let count;
  await expect
    .poll(
      async () => {
        count = await locator.count();
        const steady = count === last;
        last = count;
        return steady;
      },
      { ...poll, message: 'The agent gallery kept changing' },
    )
    .toBe(true);
  return count;
}
const rovoComposer = (page) =>
  page.getByRole('textbox').and(page.locator('[contenteditable="true"]'));
export async function askRovo(page, prompt, { capture = async () => {} } = {}) {
  try {
    await expect(rovoComposer(page)).toHaveCount(1);
    await rovoComposer(page).fill(prompt);
    await page.getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(
      page.getByRole('button', { name: 'Stop generating', exact: true }).first(),
    ).toBeVisible({ timeout: 45000 });
    await expect(page.getByRole('button', { name: 'Stop generating', exact: true })).toHaveCount(
      0,
      { timeout: 180000 },
    );
    return (await page.locator('body').innerText()).split(prompt).at(-1);
  } finally {
    await capture('response');
  }
}

// A successful click can precede the asynchronous clipboard write. Seed a unique
// value so even an unchanged profile link must be freshly copied by this click.
// `poll` overrides the wait (Playwright expect.poll timeout/intervals) for offline tests.
export async function copyAgentProfile(page, button, poll = { timeout: 5000 }) {
  const pending = `forge-test-copy-pending:${randomUUID()}`;
  await page.evaluate((value) => navigator.clipboard.writeText(value), pending);
  await button.click();
  let copied;
  await expect
    .poll(
      async () => {
        copied = await page.evaluate(() => navigator.clipboard.readText());
        return copied !== pending;
      },
      { ...poll, message: 'Agent Copy link did not complete' },
    )
    .toBe(true);
  const link = new URL(copied);
  expect(link.origin).toBe('https://home.atlassian.com');
  expect(link.pathname).toMatch(/^(?:\/o\/[0-9a-f-]{36})?\/people\/agent\/[0-9a-f-]{36}$/);
  expect(link.username + link.password).toBe('');
  return link.pathname;
}
