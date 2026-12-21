import { createServer } from 'node:http';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { businessDateForInstant, readSettlementReport } from './approval-settlement.mjs';

const kinds = ['approval', 'adjustment'];
const statuses = ['MATCHED', 'PENDING', 'MISSING', 'AMOUNT_MISMATCH', 'TIMESTAMP_MISMATCH', 'UNEXPECTED', 'PAYMENT_MISMATCH'];
// Hard bounds deliberately fail closed rather than silently drop old dates.
const maxDates = 32;
const maxResponseBytes = 2 * 1024 * 1024;
const maxEntries = 10000;
const cycleTimeoutMs = 60000;
const emptyCounts = () => Object.fromEntries(kinds.map(kind => [kind,
  Object.fromEntries(statuses.map(status => [status, 0]))]));

function previousDay(date) {
  // Shift KST date labels independently of the host time zone.
  return new Date(Date.parse(date + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
}

export function businessDates(now) {
  const today = businessDateForInstant(now);
  return [previousDay(today), today];
}

class DateLimitExceeded extends Error {}
class LedgerChanged extends Error {
  constructor(side, reason) {
    super(reason);
    this.side = side;
  }
}

const sides = ['expected', 'actual'];
const emptyLedger = () => ({ expected: 0, actual: 0, expectedDigest: null, actualDigest: null });
const emptyDay = date => ({ date, approval: emptyLedger(), adjustment: emptyLedger() });

function decodeState(raw) {
  const state = JSON.parse(raw);
  // v1 was just an array of dates; no historical row count can be inferred from it.
  const legacy = Array.isArray(state);
  const days = legacy ? state : [2, 3].includes(state?.version) ? state.days : null;
  if (!Array.isArray(days) || !days.length) throw new Error('Invalid reconciliation state');
  if (days.length > maxDates) throw new DateLimitExceeded();
  const restored = new Map();
  for (const entry of days) {
    const day = legacy ? emptyDay(entry) : entry;
    const date = day?.date;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        new Date(date).toISOString().slice(0, 10) !== date || restored.has(date)) {
      throw new Error('Invalid reconciliation date');
    }
    for (const kind of kinds) for (const side of sides) {
      const count = day[kind]?.[side];
      if (!Number.isSafeInteger(count) || count < 0 || count > maxEntries) {
        throw new Error('Invalid ledger row count');
      }
      const key = side + 'Digest';
      if (state.version === 2) day[kind][key] = null;
      const digest = day[kind][key];
      if (digest !== null && (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))) {
        throw new Error('Invalid ledger ID digest');
      }
    }
    restored.set(date, day);
  }
  return restored;
}

// A successful cycle establishes a lower bound for each append-only ledger.
// Changing the on-disk checkpoint cannot lower a floor already held in memory.
function mergeDays(date, saved, retained) {
  const day = emptyDay(date);
  for (const kind of kinds) for (const side of sides) {
    const floor = Math.max(saved?.[kind][side] ?? 0, retained?.[kind][side] ?? 0);
    day[kind][side] = floor;
    const key = side + 'Digest';
    for (const checkpoint of [retained, saved]) {
      if (checkpoint?.[kind][side] === floor && checkpoint[kind][key]) {
        day[kind][key] = checkpoint[kind][key];
        break;
      }
    }
  }
  return day;
}

function collectionDates(previous, window) {
  // Only bridge from the latest tracked day. Older unresolved days are not a cursor.
  const latest = previous.sort().at(-1);
  const dates = new Set([...previous, ...window]);
  let day = window[0];
  while (latest && latest < day && dates.size <= maxDates) {
    day = previousDay(day);
    dates.add(day);
  }
  if (dates.size > maxDates) throw new DateLimitExceeded();
  return [...dates].sort();
}

function integer(value, fallback, min, max) {
  const raw = value ?? String(fallback);
  const result = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(result) || result < min || result > max) {
    throw new Error('Invalid monitor configuration');
  }
  return result;
}

function localUrl(value, fallback) {
  const url = new URL(value ?? fallback);
  if (!['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password) {
    throw new Error('Monitor upstream must be localhost');
  }
  return url.href;
}

export function monitorConfig(env = process.env) {
  return {
    port: integer(env.SETTLEMENT_MONITOR_PORT, 19120, 1, 65535),
    pollSeconds: integer(env.SETTLEMENT_POLL_SECONDS, 30, 1, 2147483),
    graceSeconds: integer(env.SETTLEMENT_GRACE_SECONDS, 300, 0, Math.floor(Number.MAX_SAFE_INTEGER / 1000)),
    paymentUrl: localUrl(env.PAYMENT_API_URL, 'http://127.0.0.1:8080'),
    settlementUrl: localUrl(env.SETTLEMENT_API_URL, 'http://127.0.0.1:8081'),
    token: env.PAYMENT_WEBHOOK_REPLAY_TOKEN ?? 'local-dashboard-replay-token',
  };
}

export function createMonitor({
  config = monitorConfig(), now = Date.now, fetchImpl = fetch,
  statePath,
  log = message => console.error(message),
  schedule = setTimeout, unschedule = clearTimeout,
} = {}) {
  let snapshot = { counts: emptyCounts(), success: 0, lastSuccess: 0 };
  let retained = new Map();
  let running;
  let controller;
  let stopped = false;
  let started = false;
  let timer;

  function persist(days) {
    if (statePath) {
      const temp = statePath + '.' + process.pid + '.tmp';
      const state = { version: 3, days: [...days.values()] };
      writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flush: true });
      renameSync(temp, statePath);
    }
    retained = days;
  }

  function restore() {
    if (!statePath) return new Map();
    let raw;
    try {
      raw = readFileSync(statePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT' && !retained.size) return new Map();
      throw error;
    }
    return decodeState(raw);
  }

  async function collect() {
    controller = new AbortController();
    let currentDate;
    let currentKind;
    try {
      const checkedAtEpochMs = now();
      const window = businessDates(checkedAtEpochMs);
      const saved = restore();
      const dates = collectionDates([...saved.keys(), ...retained.keys()], window);
      // Save attempted dates before I/O but advance floors only after a full, successful cycle.
      const checkpoint = new Map(dates.map(date => [date, mergeDays(date, saved.get(date), retained.get(date))]));
      persist(checkpoint);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(cycleTimeoutMs)]);
      const counts = emptyCounts();
      const next = new Map();
      for (const date of dates) {
        currentDate = date;
        const observed = emptyDay(date);
        let unresolved = false;
        for (const kind of kinds) {
          currentKind = kind;
          const report = await readSettlementReport({ ...config, date, kind, checkedAtEpochMs,
            fetchImpl, signal, timeoutMs: 15000, maxResponseBytes, maxEntries, includeIdDigests: true });
          if (signal.aborted) throw new Error('Cycle stopped');
          for (const side of sides) {
            const { count, idDigest } = report[side];
            const prior = checkpoint.get(date)[kind];
            const key = side + 'Digest';
            if (count < prior[side]) throw new LedgerChanged(side, 'row_count_decreased');
            if (count === prior[side] && prior[key] && prior[key] !== idDigest) {
              throw new LedgerChanged(side, 'id_set_changed');
            }
            observed[kind][side] = count;
            observed[kind][key] = idDigest;
          }
          for (const status of statuses) counts[kind][status] += report.counts[status] ?? 0;
          if (report.differences.length) {
            unresolved = true;
            log(`settlement unresolved date=${date} kind=${kind}`);
          }
        }
        if (window.includes(date) || unresolved) next.set(date, observed);
      }
      // Retire counts with their date once it is both reconciled and outside the window.
      persist(next);
      snapshot = { counts, success: 1, lastSuccess: Math.floor(now() / 1000) };
      return true;
    } catch (error) {
      snapshot = { ...snapshot, success: 0 };
      // Never forward transport errors, URLs, ledger rows or credentials to logs.
      if (error instanceof DateLimitExceeded) {
        log(`settlement collection failed date_limit=${maxDates}`);
      } else if (error instanceof LedgerChanged) {
        log(`settlement collection failed date=${currentDate} kind=${currentKind} reason=${error.message} side=${error.side}`);
      } else if (currentDate && currentKind) {
        log(`settlement collection failed date=${currentDate} kind=${currentKind}`);
      } else {
        log('settlement collection failed');
      }
      return false;
    }
  }

  function runOnce() {
    if (stopped) return Promise.resolve(false);
    if (!running) running = collect().finally(() => { running = undefined; });
    return running;
  }

  async function tick() {
    await runOnce();
    if (!stopped) timer = schedule(tick, config.pollSeconds * 1000);
  }

  return {
    runOnce,
    start() {
      if (started || stopped) return;
      started = true;
      void tick();
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) unschedule(timer);
      controller?.abort();
      await running;
    },
    metrics() {
      const lines = ['# TYPE settlement_reconciliation_entries gauge'];
      for (const kind of kinds) for (const status of statuses) {
        lines.push(`settlement_reconciliation_entries{kind="${kind}",status="${status}"} ${snapshot.counts[kind][status]}`);
      }
      lines.push('# TYPE settlement_reconciliation_success gauge',
        `settlement_reconciliation_success ${snapshot.success}`,
        '# TYPE settlement_reconciliation_last_success_timestamp_seconds gauge',
        `settlement_reconciliation_last_success_timestamp_seconds ${snapshot.lastSuccess}`);
      return `${lines.join('\n')}\n`;
    },
  };
}

export async function startMonitor(options = {}) {
  const config = options.config ?? monitorConfig();
  const monitor = createMonitor({ ...options, config });
  const server = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/metrics') {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
    response.end(monitor.metrics());
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '127.0.0.1', resolve);
  });
  monitor.start();
  return { monitor, server, async stop() {
    const closing = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await monitor.stop();
    await closing;
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startMonitor({ statePath: process.env.SETTLEMENT_STATE_PATH ?? '.settlement-dates.json' }).then(service => {
    const stop = () => { service.stop().catch(() => { process.exitCode = 1; }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }).catch(() => {
    console.error('settlement monitor startup failed');
    process.exitCode = 1;
  });
}
