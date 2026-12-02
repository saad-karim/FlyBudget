// Server-only, aggregate read capability. Never mount in the browser demo or
// fall through to the app's owner-session routes.
import { createHash, timingSafeEqual } from 'crypto';
import { Router } from 'express';
import { and, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, transactions } from '../db/schema.js';
import { isIncomeOrSpending } from '../services/balances.js';
import { budgetCurrency } from '../services/mainAmountService.js';
import {
  emptyMonthTotals,
  incomeExpenseTotals,
  spendingByCategory,
} from '../services/reportTotals.js';
import { monthBounds } from '../utils/date.js';
import { isMonth } from '../utils/validation.js';

type ReviewConfig = { enabled: boolean; token?: string; accountIds?: string };
const digest = (value: string) => createHash('sha256').update(value).digest();

export function createPersonalOsRouter(config: ReviewConfig): Router {
  const router = Router({ strict: true, caseSensitive: true });
  const token = config.token ?? '';
  const ids = (config.accountIds ?? '').split(',').map((id) => id.trim());
  const configured =
    config.enabled &&
    /^[A-Za-z0-9_-]{32,256}$/.test(token) &&
    ids.length <= 100 &&
    ids.every((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id)) &&
    new Set(ids).size === ids.length;
  const expected = digest(token);

  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!configured) return res.status(404).json({ error: 'Not found' });
    const auth = req.headers.authorization ?? '';
    if (
      auth.length > 263 ||
      !auth.startsWith('Bearer ') ||
      !timingSafeEqual(digest(auth.slice(7)), expected)
    ) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    // Express treats HEAD as GET by default; this capability is explicitly GET-only.
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    next();
  });

  router.get('/monthly-review', (req, res) => {
    const { month } = req.query;
    if (!isMonth(month) || Object.keys(req.query).some((key) => key !== 'month')) {
      return res.status(400).json({ error: 'Invalid month' });
    }
    try {
      const result = db.transaction(() => {
        const scope = db.select().from(accounts).where(inArray(accounts.id, ids)).all();
        if (scope.length !== ids.length || scope.some((a) => a.closedAt !== null)) {
          return { error: 'Invalid review scope' } as const;
        }
        if (budgetCurrency() !== 'USD' || scope.some((a) => (a.currency ?? 'USD') !== 'USD')) {
          return { error: 'Unsupported review currency' } as const;
        }
        const totals = incomeExpenseTotals(month, month, ids)[month] ?? emptyMonthTotals();
        const spending = spendingByCategory(month, month, ids)
          .map((row) => ({
            category_id: row.categoryId,
            name: row.categoryName ?? 'Uncategorized',
            amount_minor: row.totalSpent,
          }))
          .sort((a, b) => (a.category_id ?? '').localeCompare(b.category_id ?? ''));
        const bounds = monthBounds(month);
        const uncategorized =
          db
            .select({ count: sql<number>`count(*)` })
            .from(transactions)
            .where(
              and(
                inArray(transactions.accountId, ids),
                gte(transactions.date, bounds.from),
                lte(transactions.date, bounds.to),
                eq(transactions.isParent, 0),
                isNull(transactions.transferTransactionId),
                isNull(transactions.categoryId),
                isIncomeOrSpending,
              ),
            )
            .get()?.count ?? 0;
        const net = totals.income - totals.expenses;
        if (
          ![
            totals.income,
            totals.expenses,
            net,
            uncategorized,
            ...spending.map((s) => s.amount_minor),
          ].every(Number.isSafeInteger) ||
          totals.expenses < 0 ||
          spending.length > 500
        ) {
          throw new RangeError('Invalid aggregate');
        }
        return {
          version: 1,
          month,
          currency: 'USD',
          generated_at: new Date().toISOString(),
          scope_account_count: ids.length,
          income_minor: totals.income,
          expenses_minor: totals.expenses,
          net_minor: net,
          uncategorized_count: uncategorized,
          spending,
          quality_flags: [
            'coverage_unverified',
            'source_freshness_unknown',
            ...(uncategorized ? ['uncategorized_activity'] : []),
          ],
        };
      });
      if ('error' in result) return res.status(409).json({ error: result.error });
      res.json(result);
    } catch {
      // No provider data, SQL, paths or financial contents in diagnostics.
      res.status(503).json({ error: 'Review unavailable' });
    }
  });
  router.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  return router;
}
