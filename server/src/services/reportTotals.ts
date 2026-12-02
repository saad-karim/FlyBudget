// Shared by the app reports and the scoped Personal OS review. Keep the app's
// existing netting, transfer, split and adjustment semantics in one place.
import { and, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { categories, categoryGroups, transactions } from '../db/schema.js';
import { monthBounds } from '../utils/date.js';
import { isIncomeOrSpending, mainAmount } from './balances.js';

export function spendingByCategory(from?: string, to?: string, accountIds?: string[]) {
  const conditions = [
    eq(transactions.isParent, 0),
    isNull(transactions.transferTransactionId),
    isIncomeOrSpending,
    sql`coalesce(${categoryGroups.isIncome}, 0) = 0`,
  ];
  if (from) conditions.push(gte(transactions.date, monthBounds(from).from));
  if (to) conditions.push(lte(transactions.date, monthBounds(to).to));
  if (accountIds) conditions.push(inArray(transactions.accountId, accountIds));
  const rows = db
    .select({
      categoryId: transactions.categoryId,
      categoryName: categories.name,
      categoryIcon: categories.icon,
      groupId: categoryGroups.id,
      groupName: categoryGroups.name,
      totalSpent: sql<number>`coalesce(sum(${mainAmount}), 0)`,
    })
    .from(transactions)
    .leftJoin(categories, eq(transactions.categoryId, categories.id))
    .leftJoin(categoryGroups, eq(categories.groupId, categoryGroups.id))
    .where(and(...conditions))
    .groupBy(transactions.categoryId)
    .all();
  return rows
    .filter((r) => r.totalSpent < 0)
    .map((r) => ({ ...r, totalSpent: Math.abs(r.totalSpent) }));
}

export type MonthTotals = {
  income: number;
  expenses: number;
  expenseNet: number;
  expenseCount: number;
};
export const emptyMonthTotals = (): MonthTotals => ({
  income: 0,
  expenses: 0,
  expenseNet: 0,
  expenseCount: 0,
});

export function incomeExpenseTotals(
  from: string,
  to: string,
  accountIds?: string[],
): Record<string, MonthTotals> {
  const isIncome = sql<number>`coalesce(${categoryGroups.isIncome}, 0)`;
  const conditions = [
    gte(transactions.date, monthBounds(from).from),
    lte(transactions.date, monthBounds(to).to),
    eq(transactions.isParent, 0),
    isNull(transactions.transferTransactionId),
    isIncomeOrSpending,
  ];
  if (accountIds) conditions.push(inArray(transactions.accountId, accountIds));
  const rows = db
    .select({
      month: sql<string>`strftime('%Y-%m', ${transactions.date})`,
      isIncome,
      total: sql<number>`coalesce(sum(${mainAmount}), 0)`,
      outflowCount: sql<number>`sum(case when ${mainAmount} < 0 then 1 else 0 end)`,
    })
    .from(transactions)
    .leftJoin(categories, eq(transactions.categoryId, categories.id))
    .leftJoin(categoryGroups, eq(categories.groupId, categoryGroups.id))
    .where(and(...conditions))
    .groupBy(sql`strftime('%Y-%m', ${transactions.date})`, isIncome)
    .all();
  const totals: Record<string, MonthTotals> = {};
  for (const row of rows) {
    totals[row.month] ??= emptyMonthTotals();
    if (row.isIncome === 1) totals[row.month].income += row.total;
    else {
      totals[row.month].expenses += Math.abs(Math.min(row.total, 0));
      totals[row.month].expenseNet += row.total;
      totals[row.month].expenseCount += row.outflowCount ?? 0;
    }
  }
  return totals;
}
