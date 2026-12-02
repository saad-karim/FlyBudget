import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { execFile } from 'child_process';
import { promisify } from 'util';

process.env.FLYBUDGET_SERVER_MODE = 'true';
const express = (await import('express')).default;
const { migrate } = await import('drizzle-orm/better-sqlite3/migrator');
const { db } = await import('../db/index.js');
const { accounts, budgetSettings, transactions } = await import('../db/schema.js');
const { eq, sql } = await import('drizzle-orm');
const { createPersonalOsRouter } = await import('./personalOs.js');
const { accountsRouter } = await import('./accounts.js');
const { categoriesRouter } = await import('./categories.js');
const { transactionsRouter } = await import('./transactions.js');
const { reportsRouter } = await import('./reports.js');
const { authRouter, requireSession } = await import('./auth.js');
const { setupCode } = await import('../auth/setupCode.js');
const { hostGuard, originGuard, securityHeaders, errorHandler } =
  await import('../middleware/security.js');

const token = 'synthetic_review_token_'.padEnd(40, 'x');
let server: Server;
let base: string;
let cookie: string;
let checking: string;
let card: string;
let groceries: string;
let salary: string;
let rows: { date: string; amount: number; payeeName: string; importedId: string }[];
const send = (method: string, path: string, body?: unknown, auth = true) =>
  fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
async function create(path: string, body: unknown) {
  const res = await send('POST', path, body);
  expect(res.status).toBe(201);
  return await res.json();
}
const review = (
  path = '/personal-os/monthly-review?month=2026-01',
  credential = token,
  method = 'GET',
) => fetch(base + path, { method, headers: { Authorization: `Bearer ${credential}` } });

beforeAll(async () => {
  migrate(db, { migrationsFolder: 'src/db/migrations' });
  db.insert(budgetSettings).values({ id: 'budget', currency: 'USD' }).run();
  const app = express();
  app.use(hostGuard, originGuard, securityHeaders);
  // Account IDs are chosen below by existing account routes, before reads.
  app.use('/api/personal-os', (req, res, next) =>
    createPersonalOsRouter({
      enabled: true,
      token,
      accountIds: checking && card ? `${checking},${card}` : '',
    })(req, res, next),
  );
  app.use('/api/disabled', createPersonalOsRouter({ enabled: false, token, accountIds: 'test' }));
  app.use('/api/unconfigured', createPersonalOsRouter({ enabled: true }));
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use('/api', requireSession);
  app.use('/api/accounts', accountsRouter);
  app.use('/api/categories', categoriesRouter);
  app.use('/api/transactions', transactionsRouter);
  app.use('/api/reports', reportsRouter);
  app.use(errorHandler);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const setup = await fetch(base + '/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'synthetic-owner-password', setupCode: setupCode() }),
  });
  expect(setup.status).toBe(204);
  cookie = setup.headers.get('set-cookie')!.split(';')[0];
  checking = (await create('/accounts', { name: 'Synthetic checking', type: 'checking' })).id;
  card = (await create('/accounts', { name: 'Synthetic card', type: 'credit' })).id;
  const incomeGroup = await create('/categories/groups', { name: 'Income', isIncome: 1 });
  const expenseGroup = await create('/categories/groups', { name: 'Expenses', isIncome: 0 });
  salary = (await create('/categories', { name: 'Salary', groupId: incomeGroup.id })).id;
  groceries = (await create('/categories', { name: 'Groceries', groupId: expenseGroup.id })).id;
  // Use the actual client CSV parser, followed by existing import and edit routes.
  // Load the actual client parser at runtime without pulling client-only browser
  // types into the server's rootDir/type-checking boundary.
  const csv: {
    buildImportRows: (
      raw: string[][],
      roles: string[],
    ) =>
      | { rows: { date: string; amount: number; payeeName: string | null; importedId: string }[] }
      | string;
  } = await import(new URL('../../../client/src/utils/csv.ts', import.meta.url).href);
  const parsed = csv.buildImportRows(
    [
      ['2026-01-05', '5000.00', 'Synthetic salary'],
      ['2026-01-06', '-1200.00', 'Synthetic groceries'],
    ],
    ['date', 'amount', 'payee'],
  );
  if (typeof parsed === 'string') throw new Error('Fixture parsing failed');
  rows = parsed.rows.map((r) => ({ ...r, payeeName: r.payeeName ?? '' }));
  expect(
    (await send('POST', '/transactions/import/confirm', { accountId: checking, rows })).status,
  ).toBe(200);
  const imported = db.select().from(transactions).where(eq(transactions.accountId, checking)).all();
  for (const tx of imported) {
    expect(
      (
        await send('PUT', `/transactions/${tx.id}`, {
          categoryId: tx.amount > 0 ? salary : groceries,
        })
      ).status,
    ).toBe(200);
  }
  await create('/transactions', {
    accountId: card,
    date: '2026-01-07',
    amount: -30000,
    categoryId: groceries,
  });
  await create('/transactions/transfer', {
    fromAccountId: checking,
    toAccountId: card,
    date: '2026-01-08',
    amount: 30000,
  });
});
afterAll(() => server?.close());

describe('scoped monthly review', () => {
  it('reuses existing financial semantics and returns only aggregate data', async () => {
    const res = await review();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const data = await res.json();
    expect(data).toMatchObject({
      version: 1,
      month: '2026-01',
      currency: 'USD',
      scope_account_count: 2,
      income_minor: 500000,
      expenses_minor: 150000,
      net_minor: 350000,
      uncategorized_count: 0,
      spending: [{ category_id: groceries, name: 'Groceries', amount_minor: 150000 }],
      quality_flags: ['coverage_unverified', 'source_freshness_unknown'],
    });
    const appReport = await (
      await send('GET', '/reports/income-vs-expenses?from=2026-01&to=2026-01')
    ).json();
    expect(appReport[0]).toMatchObject({
      income: data.income_minor,
      expenses: data.expenses_minor,
      net: data.net_minor,
    });
    const serialized = JSON.stringify(data);
    for (const privateText of [
      'Synthetic salary',
      'Synthetic checking',
      token,
      'startingBalance',
      'importedId',
    ]) {
      expect(serialized).not.toContain(privateText);
    }
  });

  it('excludes accounts outside the server-configured scope', async () => {
    const other = await create('/accounts', {
      name: 'Synthetic excluded account',
      type: 'checking',
    });
    const tx = await create('/transactions', {
      accountId: other.id,
      date: '2026-01-10',
      amount: 999999,
      categoryId: salary,
    });
    const data = await (await review()).json();
    expect(data).toMatchObject({ scope_account_count: 2, income_minor: 500000, net_minor: 350000 });
    expect(JSON.stringify(data)).not.toContain('Synthetic excluded account');
    expect((await send('DELETE', `/transactions/${tx.id}`)).status).toBe(204);
  });

  it('rejects anonymous/wrong tokens, unsupported methods, paths, origins and query scope', async () => {
    expect((await fetch(base + '/personal-os/monthly-review?month=2026-01')).status).toBe(401);
    expect((await review(undefined, 'wrong')).status).toBe(401);
    for (const method of ['HEAD', 'POST', 'PUT', 'DELETE']) {
      expect((await review(undefined, token, method)).status).toBe(405);
    }
    expect((await review('/personal-os/unknown')).status).toBe(404);
    expect((await review('/personal-os/monthly-review/')).status).toBe(404);
    for (const query of [
      'month=2026-13',
      'month=2026-01&month=2026-02',
      'month=2026-01&accountId=other',
    ]) {
      expect((await review(`/personal-os/monthly-review?${query}`)).status).toBe(400);
    }
    expect(
      (
        await fetch(base + '/personal-os/monthly-review?month=2026-01', {
          headers: { Authorization: `Bearer ${token}`, Origin: 'https://untrusted.example' },
        })
      ).status,
    ).toBe(403);
    expect((await review('/disabled/monthly-review?month=2026-01')).status).toBe(404);
    expect((await review('/unconfigured/monthly-review?month=2026-01')).status).toBe(404);
  });

  it('never grants access to ordinary owner reads or writes', async () => {
    for (const [method, path] of [
      ['GET', '/accounts'],
      ['GET', '/export/backup'],
      ['GET', '/auth/sessions'],
      ['POST', '/transactions/import/confirm'],
      ['POST', '/export/restore'],
      ['POST', '/plaid/sync-all'],
      ['POST', '/simplefin/sync-all'],
    ])
      expect((await review(path, token, method)).status).toBe(401);
  });

  it('preserves manual classification on replay and rejects malformed batches without changes', async () => {
    const replay = await send('POST', '/transactions/import/confirm', {
      accountId: checking,
      rows,
    });
    expect(await replay.json()).toEqual({ imported: 0, skipped: 2 });
    const before = db.select().from(transactions).all();
    expect(before.find((tx) => tx.amount === 500000)?.categoryId).toBe(salary);
    const bad = await send('POST', '/transactions/import/confirm', {
      accountId: checking,
      rows: [rows[0], { ...rows[1], date: '2026-02-30', importedId: 'bad' }],
    });
    expect(bad.status).toBe(400);
    expect(db.select().from(transactions).all()).toEqual(before);
    expect((await (await review()).json()).net_minor).toBe(350000);
  });

  it('rejects unsupported currency, missing/closed scope and unsafe aggregates', async () => {
    db.update(accounts).set({ currency: 'EUR' }).where(eq(accounts.id, card)).run();
    expect((await review()).status).toBe(409);
    db.update(accounts)
      .set({ currency: null, closedAt: '2026-02-01' })
      .where(eq(accounts.id, card))
      .run();
    expect((await review()).status).toBe(409);
    db.update(accounts).set({ closedAt: null }).where(eq(accounts.id, card)).run();
    const original = checking;
    checking = 'missing';
    expect((await review()).status).toBe(409);
    checking = original;
    db.update(budgetSettings).set({ currency: null }).run();
    expect((await review()).status).toBe(409);
    db.update(budgetSettings).set({ currency: 'USD' }).run();
    const tx = db.select().from(transactions).where(eq(transactions.amount, 500000)).get()!;
    db.update(transactions)
      .set({ amount: 9007199254740992 })
      .where(eq(transactions.id, tx.id))
      .run();
    expect((await review()).status).toBe(503);
    db.update(transactions).set({ amount: 500000 }).where(eq(transactions.id, tx.id)).run();
  });

  it('reports unknown coverage for empty months and unresolved activity', async () => {
    const empty = await (await review('/personal-os/monthly-review?month=2025-01')).json();
    expect(empty).toMatchObject({ income_minor: 0, expenses_minor: 0, net_minor: 0, spending: [] });
    expect(empty.quality_flags).toContain('coverage_unverified');
    const tx = await create('/transactions', {
      accountId: checking,
      date: '2026-02-01',
      amount: -100,
    });
    const unknown = await (await review('/personal-os/monthly-review?month=2026-02')).json();
    expect(unknown.uncategorized_count).toBe(1);
    expect(unknown.quality_flags).toContain('uncategorized_activity');
    expect((await send('DELETE', `/transactions/${tx.id}`)).status).toBe(204);
  });

  it.runIf(!!process.env.PERSONAL_OS_REVIEW_CLI)(
    'runs the real Deno consumer against the synthetic HTTP source without financial writes',
    async () => {
      const before = db
        .select({ count: sql<number>`count(*)` })
        .from(transactions)
        .get();
      const { stdout, stderr } = await promisify(execFile)(
        process.env.DENO_BIN ?? 'deno',
        [
          'run',
          '--allow-env=FLYBUDGET_REVIEW_TOKEN',
          '--allow-net=127.0.0.1',
          process.env.PERSONAL_OS_REVIEW_CLI!,
          base.replace(/\/api$/, ''),
          '2026-01',
        ],
        { env: { ...process.env, FLYBUDGET_REVIEW_TOKEN: token }, timeout: 20000 },
      );
      expect(stdout).toContain('Income: $5000.00');
      expect(stdout).toContain('Net expenses: $1500.00');
      expect(stdout).toContain('Net flow: $3500.00');
      expect(stdout).toContain('Surplus: unavailable');
      expect(stdout).toContain('FI: not configured');
      expect(stdout + stderr).not.toContain(token);
      expect(
        db
          .select({ count: sql<number>`count(*)` })
          .from(transactions)
          .get(),
      ).toEqual(before);
    },
  );
});
