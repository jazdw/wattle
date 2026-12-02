/**
 * A connection's history, built by background jobs (./jobRunner). A login can
 * have both:
 *  - with Investments: investment accounts rebuilt from investment
 *    transactions + daily closes (./backfillCore);
 *  - with Assets: the other accounts' Plaid Asset Report `historical_balances`
 *    (up to 731 days), requested here and collected later (./assetReports).
 *
 * A history load (linking, Reload history), a rebuild (a late transaction) and
 * a fill of days the syncs missed all run as:
 *   history_plan    decide the work; ask for the asset report; for a rebuild,
 *                   drop the previous estimate
 *   history_prices  daily closes for a few tickers each (Tiingo)
 *   history_block   one investment account, one window of days each, sized to
 *                   about JOB_CHUNK_ROWS rows
 *   history_finish  record the outcome; queue today's snapshot
 * Blocks wait for the prices, and the finish for the blocks. Backfilled rows
 * never overwrite synced, imported or manual rows, and every job can run
 * again safely.
 */
import { and, eq, gte, inArray, isNotNull, isNull, lt, lte, max, min, ne, notLike, sql } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { addDays, dateRange, marketDate, type IsoDate } from '../../shared/dates';
import { toMinor } from '../../shared/money';
import { leastFinal, type DailySource } from '../../shared/quality';
import { isPlaidCashSweep } from '../../shared/transactionKinds';
import { PlaidApiError } from '../adapters/plaid';
import { chunkRows, inChunks, runAtomic, runBatch } from '../db/batch';
import { accountDaily, accounts, connections, holdingDaily, holdings, jobs, pricesDaily, securities, syncRuns, transactions as transactionsTable } from '../db/schema';
import type { Tenant } from '../db/tenant';
import type { Deps } from '../ports';
import { reconstructHistory, type BackfillHolding, type BackfillTransaction } from './backfillCore';
import { completeRunStatements, SyncRun, type SyncTrigger } from './activity';
import { encryptToken, loadTokenKeys, tokenAad } from './crypto';
import { enqueue, RetryLater, type JobContext, type JobSpec, type JobType } from './jobRunner';
import { WAITING_FOR_TOMORROW } from './writeBudget';
import { queueReportCollection } from './assetReports';
import { closeLookup, ensureCloses, ensureFx } from './pricing';
import { QUALITY_SET, replaceWhere } from './quality';
import { connectionLease, Lease } from './lease';
import { accessTokenFor, getConnection, HISTORY_DAYS, isActive, type ConnectionRow } from './sync';
import { isCashSecurity, priceOn } from './valuation';

/** A first load (or Reload history), a rebuild after a late transaction, or days the syncs missed. */
export type HistoryMode = 'load' | 'rebuild' | 'missed';

export interface HistoryProgress {
  done: number;
  total: number;
  /** Waiting for the next day's database writes (the daily write budget) until then. */
  waitingUntil: number | null;
}

interface PlanPayload {
  connectionId: string;
  mode: HistoryMode;
  trigger: SyncTrigger;
  webhookUrl: string | null;
  runId: string;
  /** A load for some accounts only (added with Choose accounts): their investment history, and a bank report only if asked for. */
  only?: HistoryScope;
}

export interface HistoryScope {
  accountIds: string[];
  bankReport: boolean;
}

interface PricesPayload {
  tickers: string[];
  start: IsoDate;
  end: IsoDate;
}

interface BlockPayload {
  connectionId: string;
  runId: string;
  accountId: string;
  mode: HistoryMode;
  /** The rebuild walks from `end` back to `start`... */
  start: IsoDate;
  end: IsoDate;
  /** ...and writes the days from `from` to `to`. */
  from: IsoDate;
  to: IsoDate;
}

interface FinishPayload {
  connectionId: string;
  mode: HistoryMode;
  runId: string;
  startedAt: number;
  reportRequested: boolean;
}

const HISTORY_JOBS: JobType[] = ['history_plan', 'history_prices', 'history_block', 'history_finish'];
/** About how many daily closes one ticker's two years add (trading days). */
const CLOSES_PER_TICKER = 520;
/** Price jobs stay well under Workers Free's 50 outside requests per invocation. */
const MAX_TICKERS_PER_JOB = 40;
/** Closes looked up before a block's first day, to carry a price over holidays and gaps. */
export const PRICE_LOOKBACK_DAYS = 21;
/** A busy connection (a sync running) is tried again after this. */
export const BUSY_RETRY_SECONDS = 30;
/** After a fill of missed days fails, the next waits this long. */
const MISSED_RETRY_MS = 6 * 3600 * 1000;
/** A requested asset report is first looked for after this (Plaid takes from seconds to minutes). */
const REPORT_FIRST_CHECK_SECONDS = 60;
/** A rate-limited price provider (Tiingo allows 50 requests an hour) is asked again after this... */
const RATE_LIMITED_RETRY_SECONDS = 30 * 60;
/** ...for at most this long before the price job fails. */
const RATE_LIMITED_GIVE_UP_MS = 24 * 3600 * 1000;

const pricesGroup = (runId: string) => `history:${runId}:prices`;
const blocksGroup = (runId: string) => `history:${runId}:blocks`;

function backfillStatusStatement(tenant: Tenant, connectionId: string, status: ConnectionRow['backfillStatus']) {
  return tenant.db
    .update(connections)
    .set({ backfillStatus: status })
    .where(tenant.scope(connections, eq(connections.id, connectionId)));
}

/** After a fill of missed days: wait before the next if it failed (its days stay carried forward), else none. */
export function missedRetryStatement(deps: Deps, tenant: Tenant, connectionId: string, failed: boolean) {
  return tenant.db
    .update(connections)
    .set({ missedRetryAt: failed ? deps.now().getTime() + MISSED_RETRY_MS : null })
    .where(tenant.scope(connections, eq(connections.id, connectionId)));
}

/** A history job of this connection is queued, waiting or running (other than run `except`'s, whose ids start history:<run>:). */
export async function historyUnderway(tenant: Tenant, connectionId: string, except?: string): Promise<boolean> {
  const [row] = await tenant.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      tenant.scope(
        jobs,
        eq(jobs.connectionId, connectionId),
        inArray(jobs.type, HISTORY_JOBS),
        inArray(jobs.status, ['waiting', 'queued', 'running']),
        ...(except ? [notLike(jobs.id, `history:${except}:%`)] : []),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/**
 * Queue a history load, rebuild or missed-day fill, unless one is underway.
 * `webhookUrl` is where Plaid reports a finished asset report (from the
 * request origin, so no hostname is configured).
 */
export async function queueHistory(
  deps: Deps,
  tenant: Tenant,
  connectionId: string,
  mode: HistoryMode,
  trigger: SyncTrigger,
  webhookUrl: string | null = null,
  only?: HistoryScope,
): Promise<boolean> {
  if (await historyUnderway(tenant, connectionId)) return false;
  const runId = crypto.randomUUID();
  const payload: PlanPayload = { connectionId, mode, trigger, webhookUrl, runId, ...(only ? { only } : {}) };
  await enqueue(deps, tenant, [{ id: `history:${runId}:plan`, type: 'history_plan', payload: { ...payload }, connectionId }]);
  return true;
}

/**
 * Progress of the history loads underway, by connection: of their price and
 * block jobs, how many have finished. A load whose plan hasn't run yet shows
 * as 0 of 0, so a page that asked for it sees it underway straight away.
 */
export async function historyProgress(tenant: Tenant): Promise<Map<string, HistoryProgress>> {
  const underway = await tenant.db
    .selectDistinct({ type: jobs.type, groupId: jobs.groupId, connectionId: jobs.connectionId, runAfter: jobs.runAfter, errorMessage: jobs.errorMessage })
    .from(jobs)
    .where(tenant.scope(jobs, inArray(jobs.type, ['history_plan', 'history_prices', 'history_block']), inArray(jobs.status, ['waiting', 'queued', 'running'])));
  const progress = new Map<string, HistoryProgress>();
  // Waiting for tomorrow at the day's write budget (services/writeBudget.ts): until when.
  const paused = new Map<string, number>();
  for (const row of underway) {
    if (row.connectionId && row.errorMessage?.startsWith(WAITING_FOR_TOMORROW)) paused.set(row.connectionId, Math.max(paused.get(row.connectionId) ?? 0, row.runAfter));
  }
  const withPause = (connectionId: string, entry: { done: number; total: number }): HistoryProgress => ({ ...entry, waitingUntil: paused.get(connectionId) ?? null });
  for (const row of underway) if (row.type === 'history_plan' && row.connectionId) progress.set(row.connectionId, withPause(row.connectionId, { done: 0, total: 0 }));
  // A load's price and block groups share its run id: history:<run>:prices / :blocks.
  const runs = new Set(underway.flatMap((row) => (row.type !== 'history_plan' && row.groupId ? [row.groupId.split(':').slice(0, 2).join(':')] : [])));
  if (runs.size === 0) return progress;
  const parts = await tenant.db
    .select({ connectionId: jobs.connectionId, groupId: jobs.groupId, status: jobs.status })
    .from(jobs)
    .where(tenant.scope(jobs, inArray(jobs.type, ['history_prices', 'history_block']), inArray(jobs.groupId, [...runs].flatMap((run) => [`${run}:prices`, `${run}:blocks`]))));
  for (const part of parts) {
    if (!part.connectionId) continue;
    const entry = progress.get(part.connectionId) ?? withPause(part.connectionId, { done: 0, total: 0 });
    entry.total += 1;
    if (part.status === 'done' || part.status === 'failed') entry.done += 1;
    progress.set(part.connectionId, entry);
  }
  return progress;
}

/**
 * A history load is due: never run; abandoned part-way ("running" with no
 * report outstanding and no jobs underway); or invalidated by a late
 * transaction.
 */
function historyDue(connection: ConnectionRow): HistoryMode | null {
  if (connection.backfillStatus === 'pending') return 'load';
  if (connection.backfillStatus === 'running' && connection.assetReportTokenEnc === null) return 'load';
  if (connection.hasInvestments && connection.historyStaleAt !== null && connection.backfillStatus === 'done') return 'rebuild';
  return null;
}

/**
 * After a sync: queue the history work it found due, a load or rebuild, or a
 * fill of days the syncs missed (not before the first load is in, nor while
 * a report is outstanding).
 */
export async function queueDueHistory(deps: Deps, tenant: Tenant, connectionId: string, trigger: SyncTrigger): Promise<void> {
  const connection = await getConnection(tenant, connectionId);
  if (!connection || !isActive(connection) || (await historyUnderway(tenant, connectionId))) return;
  const due = historyDue(connection);
  if (due) {
    await queueHistory(deps, tenant, connectionId, due, trigger);
    return;
  }
  if (connection.status !== 'ok' || connection.backfillStatus !== 'done' || connection.assetReportTokenEnc) return;
  // A fill that failed is tried again later, not on every sync (webhooks bring several a day).
  if (connection.missedRetryAt !== null && connection.missedRetryAt > deps.now().getTime()) return;
  if (await missedDays(tenant, connection, marketDate(deps.now()))) await queueHistory(deps, tenant, connectionId, 'missed', trigger);
}

/** Days per block for an account holding about `positions` securities. */
export function daysPerBlock(deps: Deps, positions: number): number {
  return Math.min(731, Math.max(7, Math.floor(deps.config.jobChunkRows / Math.max(1, positions))));
}

/** [from, to] windows covering start..end, newest first, `size` days each. */
export function windows(start: IsoDate, end: IsoDate, size: number): [IsoDate, IsoDate][] {
  const result: [IsoDate, IsoDate][] = [];
  for (let to = end; to >= start; to = addDays(to, -size)) {
    const from = addDays(to, -(size - 1));
    result.push([from < start ? start : from, to]);
  }
  return result;
}

/** The securities an account held from `start` on: today's holdings plus any it traded. */
async function involvedSecurities(tenant: Tenant, accountId: string, start: IsoDate): Promise<string[]> {
  const held = await tenant.db.select({ id: holdings.securityId }).from(holdings).where(tenant.scope(holdings, eq(holdings.accountId, accountId)));
  const traded = await tenant.db
    .selectDistinct({ id: transactionsTable.securityId })
    .from(transactionsTable)
    .where(tenant.scope(transactionsTable, eq(transactionsTable.accountId, accountId), eq(transactionsTable.source, 'plaid'), gte(transactionsTable.date, start)));
  return [...new Set([...held.map((row) => row.id), ...traded.flatMap((row) => (row.id ? [row.id] : []))])];
}

/**
 * history_plan: decide the work and queue it. Holds the connection's lease
 * while it asks for the asset report and (for a rebuild) drops the previous
 * estimate, so a sync can't run in between.
 */
export async function planHistory({ deps, tenant, job, renew }: JobContext): Promise<Record<string, unknown>> {
  const plan = job.payload as unknown as PlanPayload;
  const found = await getConnection(tenant, plan.connectionId);
  if (!found || !isActive(found)) return { skipped: 'not syncing' };
  // Often queued by a sync still finishing: wait a moment for its lease.
  const lease = await Lease.acquireWaiting(deps, tenant, connectionLease(found.id));
  if (!lease) throw new RetryLater(BUSY_RETRY_SECONDS, 'The connection is busy.');
  try {
    // Read again under the lease (a sync or another plan may have just changed it).
    const connection = await getConnection(tenant, found.id);
    if (!connection || !isActive(connection)) return { skipped: 'not syncing' };
    // Two plans queued at the same moment: the second finds the first's jobs (added under this lease) and stands down.
    if (await historyUnderway(tenant, connection.id, plan.runId)) return { skipped: 'another history run is underway' };
    const startedAt = deps.now().getTime();
    const today = marketDate(deps.now());
    const run = new SyncRun(deps, tenant, connection.id, 'history', plan.trigger, plan.runId);
    const outcome: BatchItem<'sqlite'>[] = [];
    // Investment accounts to rebuild, each from its first day.
    let investments: { accountId: string; from: IsoDate }[] = [];
    let reportRequested = false;

    if (plan.mode === 'missed') {
      const missed = await missedDays(tenant, connection, today);
      if (!missed) return { skipped: 'nothing missed' };
      run.note = `Filling days missed since ${missed.from}.`;
      await run.begin();
      if (missed.bankFrom && !connection.assetReportTokenEnc) {
        const report = await requestBalanceHistory(deps, tenant, connection, null, run, Math.min(731, dateRange(missed.bankFrom, today).length));
        outcome.push(...report.statements);
        reportRequested = report.requested;
      }
      investments = missed.investments;
    } else {
      if (plan.only) run.note = plan.only.bankReport ? 'History for newly added accounts.' : 'History for newly added accounts, without a bank report.';
      await run.begin();
      outcome.push(backfillStatusStatement(tenant, connection.id, 'running'));
      await ensureFx(deps, addDays(today, -HISTORY_DAYS), today);
      // Two years, asked for on the first load (not again if this plan is running a second time).
      if (plan.mode === 'load' && connection.hasBalanceHistory && (plan.only?.bankReport ?? true) && !connection.assetReportTokenEnc) {
        const report = await requestBalanceHistory(deps, tenant, connection, plan.webhookUrl, run, 731);
        outcome.push(...report.statements);
        reportRequested = report.requested;
      }
      if (connection.hasInvestments) {
        const accountRows = await tenant.db
          .select({ id: accounts.id, type: accounts.type })
          .from(accounts)
          .where(tenant.scope(accounts, eq(accounts.connectionId, connection.id), eq(accounts.isHidden, false)));
        // With Assets, the bank's balance history covers the other accounts.
        const accountIds = accountRows
          .filter((row) => !connection.hasBalanceHistory || row.type === 'investment')
          .filter((row) => !plan.only || plan.only.accountIds.includes(row.id))
          .map((row) => row.id);
        if (plan.mode === 'rebuild' && accountIds.length > 0) {
          // Drop what was rebuilt or carried before (synced, imported and
          // manual rows stay) and reconstruct with every transaction.
          run.note = 'Rebuilt with the latest transactions and share splits.';
          outcome.push(
            tenant.db.delete(accountDaily).where(tenant.scope(accountDaily, inArray(accountDaily.accountId, accountIds), inArray(accountDaily.source, REPLACEABLE))),
            tenant.db.delete(holdingDaily).where(tenant.scope(holdingDaily, inArray(holdingDaily.accountId, accountIds), inArray(holdingDaily.source, REPLACEABLE))),
          );
        }
        // Each account from where its history is known, at most two years back.
        const since = await knownSince(tenant, accountIds);
        investments = accountIds.flatMap((accountId) => {
          const known = since.get(accountId);
          if (!known || known >= today) return [];
          const earliest = addDays(today, -HISTORY_DAYS);
          return [{ accountId, from: known > earliest ? known : earliest }];
        });
      }
    }

    // The work: closes for every public ticker involved, then each account in windows.
    const securityRows = await tenant.db
      .select({ id: securities.id, ticker: securities.ticker, isPublic: securities.isPublic })
      .from(securities)
      .where(tenant.scope(securities));
    const tickerOf = new Map(securityRows.flatMap((row) => (row.isPublic && row.ticker ? [[row.id, row.ticker] as const] : [])));
    const tickers = new Set<string>();
    const specs: JobSpec[] = [];
    let earliest: IsoDate = today;
    for (const { accountId, from } of investments) {
      const involved = await involvedSecurities(tenant, accountId, from);
      for (const id of involved) if (tickerOf.has(id)) tickers.add(tickerOf.get(id)!);
      if (from < earliest) earliest = from;
      for (const [blockFrom, blockTo] of windows(from, today, daysPerBlock(deps, involved.length))) {
        const block: BlockPayload = { connectionId: connection.id, runId: plan.runId, accountId, mode: plan.mode, start: from, end: today, from: blockFrom, to: blockTo };
        // Fixed ids: a plan run again (stopped after adding them) adds none twice.
        specs.push({ id: `history:${plan.runId}:block:${accountId}:${blockFrom}`, type: 'history_block', payload: { ...block }, connectionId: connection.id, groupId: blocksGroup(plan.runId) });
      }
    }
    const perJob = Math.min(MAX_TICKERS_PER_JOB, Math.max(1, Math.floor(deps.config.jobChunkRows / CLOSES_PER_TICKER)));
    const tickerList = [...tickers].sort();
    const priceSpecs: JobSpec[] = [];
    for (let index = 0; index < tickerList.length; index += perJob) {
      const prices: PricesPayload = { tickers: tickerList.slice(index, index + perJob), start: earliest, end: today };
      priceSpecs.push({ id: `history:${plan.runId}:prices:${index}`, type: 'history_prices', payload: { ...prices }, connectionId: connection.id, groupId: pricesGroup(plan.runId) });
    }
    if (priceSpecs.length > 0) for (const spec of specs) spec.waitsFor = pricesGroup(plan.runId);
    // A report still outstanding (this plan asked for it on an attempt that was then stopped, or an earlier one did) is waited for too.
    if (connection.assetReportTokenEnc) reportRequested = true;
    const finish: FinishPayload = { connectionId: connection.id, mode: plan.mode, runId: plan.runId, startedAt, reportRequested };
    if (specs.length > 0) run.count('parts', specs.length);

    await renew();
    await lease.renew();
    await runAtomic(tenant.db, [...outcome, run.statement('running')]);
    await enqueue(deps, tenant, [
      ...priceSpecs,
      ...specs,
      {
        id: `history:${plan.runId}:finish`,
        type: 'history_finish',
        payload: { ...finish },
        connectionId: connection.id,
        waitsFor: specs.length > 0 ? blocksGroup(plan.runId) : priceSpecs.length > 0 ? pricesGroup(plan.runId) : null,
      },
    ]);
    // Check for the report without waiting for Plaid's webhook (none reaches a local app) or the next sync.
    if (reportRequested) {
      const latest = await getConnection(tenant, connection.id);
      if (latest) await queueReportCollection(deps, tenant, latest, plan.trigger, REPORT_FIRST_CHECK_SECONDS);
    }
    return { prices: priceSpecs.length, blocks: specs.length, reportRequested };
  } finally {
    await lease.forceRelease();
  }
}

/**
 * history_prices: daily closes for some tickers over the load's days. A
 * ticker that couldn't be fetched fails the attempt (and so is retried):
 * history built without its closes would be priced at stand-ins, and look right. While
 * the provider is refusing for too many requests, it waits without using up
 * attempts, for up to a day.
 */
export async function historyPrices({ deps, job }: JobContext): Promise<Record<string, unknown>> {
  const { tickers, start, end } = job.payload as unknown as PricesPayload;
  const gaps = await ensureCloses(deps, tickers, start, end);
  if (gaps.failed.length > 0) {
    const message = `Couldn't load prices for ${gaps.failed.join(', ')}.`;
    if (gaps.rateLimited && deps.now().getTime() - job.createdAt < RATE_LIMITED_GIVE_UP_MS) {
      throw new RetryLater(RATE_LIMITED_RETRY_SECONDS, `${message} The price provider is limiting requests; trying again later.`);
    }
    throw Object.assign(new Error(message), { code: 'PRICES_UNAVAILABLE' });
  }
  return { tickers: tickers.length };
}

/** The load's price jobs that failed for good (their tickers' history would be priced at stand-ins). */
async function failedPriceJobs(tenant: Tenant, runId: string): Promise<number> {
  const [row] = await tenant.db
    .select({ count: sql<number>`count(*)` })
    .from(jobs)
    .where(tenant.scope(jobs, eq(jobs.groupId, pricesGroup(runId)), eq(jobs.status, 'failed')));
  return row?.count ?? 0;
}

/**
 * history_block: rebuild one investment account's days from `from` to `to`
 * (walking from today's holdings back through its transactions) and write
 * them. A load inserts what's missing; a missed-day fill also replaces the
 * balances carried forward while syncs were missed, in the same batch.
 */
export async function historyBlock({ deps, tenant, job, renew }: JobContext): Promise<Record<string, unknown>> {
  const block = job.payload as unknown as BlockPayload;
  // Without its prices the history would be wrong but look right: write nothing, and the finish fails the load.
  if (await failedPriceJobs(tenant, block.runId)) return { days: 0, skipped: 'prices' };
  const [account] = await tenant.db
    .select()
    .from(accounts)
    .where(tenant.scope(accounts, eq(accounts.id, block.accountId)));
  if (!account || account.isHidden) return { days: 0 };

  const current = await tenant.db
    .select({ securityId: holdings.securityId, quantity: holdings.quantity })
    .from(holdings)
    .where(tenant.scope(holdings, eq(holdings.accountId, account.id)));
  const transactions = (
    await tenant.db
      .select({
        date: transactionsTable.date,
        securityId: transactionsTable.securityId,
        quantity: transactionsTable.quantity,
        amount: transactionsTable.amount,
        type: transactionsTable.type,
        subtype: transactionsTable.subtype,
        description: transactionsTable.description,
      })
      .from(transactionsTable)
      .where(tenant.scope(transactionsTable, eq(transactionsTable.accountId, account.id), eq(transactionsTable.source, 'plaid'), gte(transactionsTable.date, block.start)))
  ).map(paidOut);
  const involved = new Set([...current.map((row) => row.securityId), ...transactions.flatMap((row) => (row.securityId ? [row.securityId] : []))]);
  const securityRows = [];
  for (const chunk of inChunks([...involved])) {
    securityRows.push(
      ...(await tenant.db
        .select({
          id: securities.id,
          ticker: securities.ticker,
          type: securities.type,
          isPublic: securities.isPublic,
          lastPrice: securities.lastPrice,
          lastPriceDate: securities.lastPriceDate,
        })
        .from(securities)
        .where(tenant.scope(securities, inArray(securities.id, chunk)))),
    );
  }
  const securityById = new Map(securityRows.map((security) => [security.id, security]));
  const tickers = securityRows.flatMap((security) => (security.isPublic && security.ticker ? [security.ticker] : []));
  const closes = await closeLookup(deps, tickers, addDays(block.from, -PRICE_LOOKBACK_DAYS), block.to);
  const splitFactor = await splitLookup(deps, securityRows, transactions, block.start, block.end);
  const isCash = (id: string | null) => {
    const security = id ? securityById.get(id) : undefined;
    return security ? isCashSecurity(security) : false;
  };
  // The cash it holds today, where the walk starts from (a settlement fund, or Plaid's CUR:USD), else any it moved.
  const cashSecurity = current.find((row) => isCash(row.securityId))?.securityId ?? [...involved].find(isCash);
  // Money swept between plain cash and the cash fund stays in the cash: the walk treats both as one.
  const walked = transactions.filter((txn) => !isPlaidCashSweep(txn.type, txn.description, isCash(txn.securityId)));

  const days = reconstructHistory({
    start: block.start,
    end: block.end,
    emitFrom: block.from,
    emitTo: block.to,
    holdings: current,
    transactions: walked,
    cashSecurityId: cashSecurity ?? null,
    price: (securityId, date) => {
      const security = securityById.get(securityId);
      return security ? priceOn(security, date, closes) : null;
    },
    splitFactor,
  });
  // A gap between real snapshots: the walk back must arrive at the holdings
  // synced the day before it, or a transaction is missing or wrong. Then the
  // days stay carried, marked unmatched, rather than rebuilt wrongly.
  if (block.mode === 'missed' && (await gapUnmatched(tenant, account.id, block.start, current, walked, cashSecurity ?? null, splitFactor, block.end))) {
    const lease = await Lease.acquireWaiting(deps, tenant, connectionLease(block.connectionId));
    if (!lease) throw new RetryLater(BUSY_RETRY_SECONDS, 'The connection is busy.');
    try {
      await renew();
      await lease.renew();
      const window = carriedForward(tenant, [account.id], block.from, addDays(block.to, 1));
      const carried = await tenant.db.select({ date: accountDaily.date }).from(accountDaily).where(window);
      await runAtomic(tenant.db, [
        tenant.db
          .update(holdingDaily)
          .set({ unmatched: true })
          .where(tenant.scope(holdingDaily, eq(holdingDaily.accountId, account.id), eq(holdingDaily.source, 'carried'), gte(holdingDaily.date, block.from), lte(holdingDaily.date, block.to))),
        tenant.db.update(accountDaily).set({ unmatched: true }).where(window),
      ]);
      return { days: 0, unmatched: carried.length };
    } finally {
      await lease.forceRelease();
    }
  }
  // Days you imported or entered keep their holdings: the rebuild adds none to them.
  const yours = new Set(
    (
      await tenant.db
        .select({ date: accountDaily.date })
        .from(accountDaily)
        .where(tenant.scope(accountDaily, eq(accountDaily.accountId, account.id), inArray(accountDaily.source, ['import', 'manual']), gte(accountDaily.date, block.from), lte(accountDaily.date, block.to)))
    ).map((row) => row.date),
  );
  const holdingRows = days.filter((day) => !yours.has(day.date)).flatMap((day) =>
    day.positions.map((position) => ({
      householdId: tenant.householdId,
      accountId: account.id,
      securityId: position.securityId,
      date: day.date,
      quantity: position.quantity,
      price: position.price,
      value: position.value,
      currency: account.currency,
      source: 'rebuilt' as const,
      priceSource: position.priceSource,
      unmatched: day.unmatched,
    })),
  );
  const accountRows = days.filter((day) => !yours.has(day.date)).map((day) => ({
    householdId: tenant.householdId,
    accountId: account.id,
    date: day.date,
    balance: day.total,
    currency: account.currency,
    source: 'rebuilt' as const,
    priceSource: leastFinal(day.positions.map((position) => position.priceSource)),
    unmatched: day.unmatched,
  }));
  // Rebuilt rows replace rebuilt and carried ones; synced, imported and manual ones stay.
  const inserts = [
    ...chunkRows(holdingDaily, holdingRows).map((chunk) =>
      tenant.db
        .insert(holdingDaily)
        .values(chunk)
        .onConflictDoUpdate({
          target: [holdingDaily.accountId, holdingDaily.securityId, holdingDaily.date],
          set: { quantity: sql`excluded.quantity`, price: sql`excluded.price`, value: sql`excluded.value`, ...QUALITY_SET },
          setWhere: replaceWhere(holdingDaily.source),
        }),
    ),
    ...chunkRows(accountDaily, accountRows).map((chunk) =>
      tenant.db
        .insert(accountDaily)
        .values(chunk)
        .onConflictDoUpdate({
          target: [accountDaily.accountId, accountDaily.date],
          set: { balance: sql`excluded.balance`, ...QUALITY_SET },
          setWhere: replaceWhere(accountDaily.source),
        }),
    ),
  ];

  // Written holding the connection's lease, like every change to its data.
  const lease = await Lease.acquireWaiting(deps, tenant, connectionLease(block.connectionId));
  if (!lease) throw new RetryLater(BUSY_RETRY_SECONDS, 'The connection is busy.');
  try {
    await renew();
    await lease.renew();
    if (block.mode !== 'missed') {
      // Today's row comes from the regular snapshot; existing rows stay.
      await runBatch(tenant.db, inserts);
      return { days: accountRows.length };
    }
    // Missed days: the carried-forward snapshot rows give way, with their
    // positions, in the same batch (entered and imported ones stay).
    const carriedRows = carriedForward(tenant, [account.id], block.from, addDays(block.to, 1) < block.end ? addDays(block.to, 1) : block.end);
    const carried = (await tenant.db.select({ date: accountDaily.date }).from(accountDaily).where(carriedRows)).map((row) => row.date);
    await runAtomic(tenant.db, [
      ...(carried.length > 0
        ? [
            tenant.db
              .delete(holdingDaily)
              // By subquery, not a list of dates: D1 allows 100 bound values per statement.
              .where(
                tenant.scope(
                  holdingDaily,
                  eq(holdingDaily.accountId, account.id),
                  eq(holdingDaily.source, 'carried'),
                  inArray(holdingDaily.date, tenant.db.select({ date: accountDaily.date }).from(accountDaily).where(carriedRows)),
                ),
              ),
            tenant.db.delete(accountDaily).where(carriedRows),
          ]
        : []),
      ...inserts,
    ]);
    return { days: accountRows.filter((row) => carried.includes(row.date)).length };
  } finally {
    await lease.forceRelease();
  }
}

/**
 * history_finish: add up the blocks and record the outcome with the run's log
 * entry, atomically. Parts that failed (after their retries), prices or
 * blocks, fail the load, which offers Reload history; a missed-day fill
 * that failed leaves its days carried forward, for a sync after
 * MISSED_RETRY_MS to fill. Then today's snapshot is redone.
 */
export async function finishHistory({ deps, tenant, job, renew }: JobContext): Promise<Record<string, unknown>> {
  const finish = job.payload as unknown as FinishPayload;
  const parts = await tenant.db
    .select({ status: jobs.status, result: jobs.result })
    .from(jobs)
    .where(tenant.scope(jobs, eq(jobs.groupId, blocksGroup(finish.runId))));
  const pricesFailed = await failedPriceJobs(tenant, finish.runId);
  const failed = parts.filter((part) => part.status === 'failed').length + pricesFailed;
  const days = parts.reduce((sum, part) => sum + (Number(part.result?.days) || 0), 0);
  const unmatched = parts.reduce((sum, part) => sum + (Number(part.result?.unmatched) || 0), 0);
  const connection = await getConnection(tenant, finish.connectionId);
  if (!connection) return { days, failed };
  const next = finish.mode === 'missed' ? 'Those days keep their carried-forward balances until a later sync fills them.' : 'Reload history to try again.';
  const error =
    pricesFailed > 0
      ? { code: 'PRICES_UNAVAILABLE', message: `Prices for some of the holdings couldn't be loaded, so no history was written. ${next}` }
      : failed > 0
        ? { code: 'PARTS_FAILED', message: `${failed} of ${parts.length} parts of the history couldn't be built. ${next}` }
        : null;
  const statements: BatchItem<'sqlite'>[] = [];
  if (finish.mode === 'missed') {
    statements.push(missedRetryStatement(deps, tenant, connection.id, failed > 0));
  } else {
    statements.push(
      tenant.db
        .update(connections)
        .set({
          // Still waiting for the bank's report, if one was asked for and it
          // hasn't been collected (or given up, failing the load) meanwhile:
          // checked as this writes.
          backfillStatus:
            failed > 0
              ? 'failed'
              : finish.reportRequested
                ? sql`case when ${connections.assetReportTokenEnc} is not null then 'running' when ${connections.backfillStatus} = 'failed' then 'failed' else 'done' end`
                : connection.hasInvestments
                  ? 'done'
                  : 'skipped',
          ...(connection.hasInvestments ? { historyAsOf: marketDate(deps.now()) } : {}),
          // A late transaction that arrived during this load needs another.
          historyStaleAt: sql`case when ${connections.historyStaleAt} < ${finish.startedAt} then null else ${connections.historyStaleAt} end`,
        })
        .where(tenant.scope(connections, eq(connections.id, connection.id))),
    );
  }
  statements.push(
    ...(await completeRunStatements(deps, tenant, finish.runId, {
      counts: { ...(days > 0 ? { days } : {}), ...(unmatched > 0 ? { unmatchedDays: unmatched } : {}) },
      error,
      ...(unmatched > 0 ? { note: `${unmatched} missed day(s) couldn't be rebuilt: the transactions don't lead back to the holdings synced before them, so they keep the carried-forward values.` } : {}),
    })),
  );
  await renew();
  await runAtomic(tenant.db, statements);
  await enqueue(deps, tenant, [
    { id: `history:${finish.runId}:snapshot`, type: 'snapshot', payload: { date: marketDate(deps.now()), trigger: 'change' } },
  ]);
  return { days, failed };
}

/**
 * A history plan or finish that failed for good (after its retries, or
 * stopped part-way every time): record it on the run, and for a load mark the
 * history failed, which offers Reload history.
 */
export async function historyFailed({ deps, tenant, job }: JobContext, error: { code: string | null; message: string }): Promise<void> {
  const { connectionId, mode, runId, trigger } = job.payload as unknown as PlanPayload & FinishPayload;
  const [logged] = await tenant.db.select({ id: syncRuns.id }).from(syncRuns).where(tenant.scope(syncRuns, eq(syncRuns.id, runId)));
  const statements: BatchItem<'sqlite'>[] = [];
  if (logged) {
    statements.push(...(await completeRunStatements(deps, tenant, runId, { error })));
  } else {
    // The plan never got as far as logging the run.
    const run = new SyncRun(deps, tenant, connectionId, 'history', trigger ?? 'nightly', runId);
    run.error = { code: error.code, message: error.message.slice(0, 500) };
    statements.push(run.statement());
  }
  statements.push(mode === 'missed' ? missedRetryStatement(deps, tenant, connectionId, true) : backfillStatusStatement(tenant, connectionId, 'failed'));
  await runAtomic(tenant.db, statements);
}

/** Days around a split in which an institution's own record of it counts as that split. */
const SPLIT_MATCH_DAYS = 5;

/**
 * Split factors by security and date, from the stored prices of the public
 * securities involved. A split the institution recorded itself (a Plaid
 * transaction with subtype split, within a few days) is already undone by
 * that transaction, so the price data's factor is skipped for it.
 */
async function splitLookup(
  deps: Deps,
  securityRows: { id: string; ticker: string | null; isPublic: boolean }[],
  transactions: { date: IsoDate; securityId: string | null; subtype: string | null }[],
  start: IsoDate,
  end: IsoDate,
): Promise<(securityId: string, date: IsoDate) => number> {
  const tickerOf = new Map(securityRows.flatMap((security) => (security.isPublic && security.ticker ? [[security.id, security.ticker.toUpperCase()] as const] : [])));
  const factors = new Map<string, number>();
  for (const chunk of inChunks([...new Set(tickerOf.values())])) {
    const rows = await deps.db
      .select({ ticker: pricesDaily.ticker, date: pricesDaily.date, splitFactor: pricesDaily.splitFactor })
      .from(pricesDaily)
      .where(and(inArray(pricesDaily.ticker, chunk), gte(pricesDaily.date, start), lte(pricesDaily.date, end), isNotNull(pricesDaily.splitFactor), ne(pricesDaily.splitFactor, 1)));
    for (const row of rows) factors.set(`${row.ticker}|${row.date}`, row.splitFactor!);
  }
  const recorded = transactions.filter((txn) => txn.subtype === 'split' && txn.securityId);
  return (securityId, date) => {
    const ticker = tickerOf.get(securityId);
    const factor = ticker ? factors.get(`${ticker}|${date}`) : undefined;
    if (factor === undefined) return 1;
    const own = recorded.some((txn) => txn.securityId === securityId && Math.abs(Date.parse(txn.date) - Date.parse(date)) <= SPLIT_MATCH_DAYS * 86_400_000);
    return own ? 1 : factor;
  };
}

/** Snapshot rows that carried a balance forward because the sync was missed. */
/**
 * A fee always takes money out (positive amount), whatever its sign: an
 * institution has sent one with the sign for money in, which made the walk
 * back find cash below zero.
 */
export function paidOut<T extends { type: string | null; amount: number }>(txn: T): T {
  return txn.type === 'fee' ? { ...txn, amount: Math.abs(txn.amount) } : txn;
}

/**
 * Where each account's history is known from: its first investment
 * transaction, or its first day synced, imported or entered. Days before
 * that aren't rebuilt: today's holdings copied back would be made up.
 */
async function knownSince(tenant: Tenant, accountIds: string[]): Promise<Map<string, IsoDate>> {
  const since = new Map<string, IsoDate>();
  const keep = (accountId: string, date: string | null) => {
    if (date && (!since.has(accountId) || date < since.get(accountId)!)) since.set(accountId, date);
  };
  for (const chunk of inChunks(accountIds)) {
    const transactions = await tenant.db
      .select({ accountId: transactionsTable.accountId, first: min(transactionsTable.date) })
      .from(transactionsTable)
      .where(tenant.scope(transactionsTable, inArray(transactionsTable.accountId, chunk), eq(transactionsTable.source, 'plaid')))
      .groupBy(transactionsTable.accountId);
    for (const row of transactions) keep(row.accountId, row.first);
    const days = await tenant.db
      .select({ accountId: accountDaily.accountId, first: min(accountDaily.date) })
      .from(accountDaily)
      .where(tenant.scope(accountDaily, inArray(accountDaily.accountId, chunk), inArray(accountDaily.source, ['snapshot', 'import', 'manual'])))
      .groupBy(accountDaily.accountId);
    for (const row of days) keep(row.accountId, row.first);
  }
  return since;
}

/**
 * Whether walking back to the day before a gap misses the holdings synced
 * that day: share counts, and cash to the cent. False without a snapshot
 * that day to check against.
 */
async function gapUnmatched(
  tenant: Tenant,
  accountId: string,
  gapStart: IsoDate,
  current: BackfillHolding[],
  transactions: BackfillTransaction[],
  cashSecurityId: string | null,
  splitFactor: (securityId: string, date: IsoDate) => number,
  end: IsoDate,
): Promise<boolean> {
  const before = addDays(gapStart, -1);
  const synced = await tenant.db
    .select({ securityId: holdingDaily.securityId, quantity: holdingDaily.quantity })
    .from(holdingDaily)
    .where(tenant.scope(holdingDaily, eq(holdingDaily.accountId, accountId), eq(holdingDaily.date, before), eq(holdingDaily.source, 'snapshot')));
  if (synced.length === 0) return false;
  const [day] = reconstructHistory({ start: before, end, emitFrom: before, emitTo: before, holdings: current, transactions, cashSecurityId, splitFactor, price: () => ({ price: 1, source: 'close' }) });
  const walked = new Map((day?.positions ?? []).map((position) => [position.securityId, position.quantity]));
  const ids = new Set([...walked.keys(), ...synced.map((row) => row.securityId)]);
  for (const id of ids) {
    const fromWalk = walked.get(id) ?? 0;
    const fromSync = synced.find((row) => row.securityId === id)?.quantity ?? 0;
    if (id === cashSecurityId ? toMinor(fromWalk) !== toMinor(fromSync) : Math.abs(fromWalk - fromSync) > 1e-6) return true;
  }
  return false;
}

/** Rows a rebuild may delete and write again: what it made before, or carried forward. */
const REPLACEABLE: DailySource[] = ['rebuilt', 'carried'];

function carriedForward(tenant: Tenant, accountIds: string[], from: IsoDate, before: IsoDate) {
  return tenant.scope(
    accountDaily,
    inArray(accountDaily.accountId, accountIds),
    eq(accountDaily.source, 'carried'),
    gte(accountDaily.date, from),
    lt(accountDaily.date, before),
  );
}

/* ------------------------------------------------------------------ */
/* Missed days                                                         */
/* ------------------------------------------------------------------ */

interface MissedDays {
  /** The earliest first missed day. */
  from: IsoDate;
  /** Bank-history accounts' first missed day: ask the bank from then. */
  bankFrom: IsoDate | null;
  /** Investment accounts to rebuild, each from its first missed day. */
  investments: { accountId: string; from: IsoDate }[];
}

/**
 * Days the syncs missed, from the stored balances: per account, the day after
 * the last one the institution's figure covers (a reported balance or bank
 * history). Recorded and imported days don't count: the fill never replaces
 * them, and the bank can still fill the days around them.
 */
export async function missedDays(tenant: Tenant, connection: ConnectionRow, today: IsoDate): Promise<MissedDays | null> {
  const accountRows = await tenant.db
    .select({ id: accounts.id, type: accounts.type })
    .from(accounts)
    .where(
      tenant.scope(accounts, eq(accounts.connectionId, connection.id), eq(accounts.source, 'plaid'), eq(accounts.isHidden, false), isNull(accounts.missingSince)),
    );
  if (accountRows.length === 0) return null;
  const known = await tenant.db
    .select({ accountId: accountDaily.accountId, last: max(accountDaily.date) })
    .from(accountDaily)
    .where(
      tenant.scope(
        accountDaily,
        inArray(
          accountDaily.accountId,
          accountRows.map((row) => row.id),
        ),
        inArray(accountDaily.source, ['rebuilt', 'snapshot']),
      ),
    )
    .groupBy(accountDaily.accountId);
  const lastKnown = new Map(known.map((row) => [row.accountId, row.last]));
  // Balances carried forward on days a sync was missed, still there because
  // no fill has replaced them yet (or one failed): those days are missed too,
  // even with known figures after them.
  const carried = await tenant.db
    .select({ accountId: accountDaily.accountId, first: min(accountDaily.date) })
    .from(accountDaily)
    .where(
      and(
        carriedForward(
          tenant,
          accountRows.map((row) => row.id),
          addDays(today, -HISTORY_DAYS),
          today,
        ),
        // A gap already found unmatched isn't tried again on every sync (a full rebuild redoes it).
        eq(accountDaily.unmatched, false),
      ),
    )
    .groupBy(accountDaily.accountId);
  const firstCarried = new Map(carried.map((row) => [row.accountId, row.first]));
  // Today's balance has just been synced (the snapshot follows), so a gap is
  // a day before yesterday with no known figure after it, or a carried day.
  const firstMissed = (accountId: string): IsoDate | null => {
    const last = lastKnown.get(accountId);
    const gap = last && last < addDays(today, -1) ? addDays(last, 1) : null;
    const days = [gap, firstCarried.get(accountId) ?? null].filter((day): day is IsoDate => day !== null).sort();
    return days[0] ?? null;
  };

  // The same split as the first load: with Assets, the bank covers all but investment accounts.
  const rebuilt = (type: string) => connection.hasInvestments && (!connection.hasBalanceHistory || type === 'investment');
  const bankDays = connection.hasBalanceHistory
    ? accountRows.filter((row) => !rebuilt(row.type)).flatMap((row) => firstMissed(row.id) ?? [])
    : [];
  const investments = accountRows.filter((row) => rebuilt(row.type)).flatMap((row) => {
    const from = firstMissed(row.id);
    return from ? [{ accountId: row.id, from }] : [];
  });
  const bankFrom = bankDays.sort()[0] ?? null;
  const from = [bankFrom, ...investments.map((row) => row.from)].filter((day): day is IsoDate => day !== null).sort()[0];
  return from ? { from, bankFrom, investments } : null;
}

/* ------------------------------------------------------------------ */
/* Bank & credit accounts (Plaid Assets)                               */
/* ------------------------------------------------------------------ */

/** Ask Plaid for an asset report; returns the statements recording the request. */
async function requestBalanceHistory(
  deps: Deps,
  tenant: Tenant,
  connection: ConnectionRow,
  webhookUrl: string | null,
  run: SyncRun,
  days: number,
): Promise<{ requested: boolean; statements: BatchItem<'sqlite'>[] }> {
  if (!deps.plaid) return { requested: false, statements: [] };
  const keys = await loadTokenKeys(deps.config.tokenEncKey);
  const accessToken = await accessTokenFor(deps, connection);
  try {
    const report = await run.plaid().createAssetReport(accessToken, days, webhookUrl);
    run.count('assetReportsRequested', 1);
    return {
      requested: true,
      statements: [
        tenant.db
        .update(connections)
        .set({
          assetReportTokenEnc: await encryptToken(keys, report.token, tokenAad(tenant.householdId, connection.id)),
          assetReportId: report.id,
        })
        .where(tenant.scope(connections, eq(connections.id, connection.id))),
      ],
    };
  } catch (error) {
    // No balance history after all: history comes from CSV import instead.
    if (error instanceof PlaidApiError) {
      run.note = `The institution didn't provide balance history (${error.code}); import a CSV instead.`;
      return { requested: false, statements: [] };
    }
    throw error;
  }
}

