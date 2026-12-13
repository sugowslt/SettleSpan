import { createServer } from 'node:http';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readSettlementReport } from './approval-settlement.mjs';

const kinds = ['approval', 'adjustment'];
const statuses = ['MATCHED', 'PENDING', 'MISSING', 'AMOUNT_MISMATCH', 'TIMESTAMP_MISMATCH', 'UNEXPECTED', 'PAYMENT_MISMATCH'];
// Hard bounds deliberately fail closed rather than silently drop old dates.
const maxDates = 32;
const maxResponseBytes = 2 * 1024 * 1024;
const maxEntries = 10000;
const cycleTimeoutMs = 60000;
const emptyCounts = () => Object.fromEntries(kinds.map(kind => [kind,
  Object.fromEntries(statuses.map(status => [status, 0]))]));

export function businessDates(now) {
  const today = new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  return [yesterday, today];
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
  let retained = new Set();
  let running;
  let controller;
  let stopped = false;
  let started = false;
  let timer;

  function persist(dates) {
    if (!statePath) return;
    const temp = statePath + '.' + process.pid + '.tmp';
    writeFileSync(temp, JSON.stringify([...dates]), { mode: 0o600, flush: true });
    renameSync(temp, statePath);
  }

  function restore() {
    if (!statePath) return [];
    let raw;
    try {
      raw = readFileSync(statePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT' && !retained.size) return [];
      throw error;
    }
    const dates = JSON.parse(raw);
    if (!Array.isArray(dates) || !dates.length || dates.length > maxDates ||
        !dates.every(date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date))) {
      throw new Error('Invalid reconciliation state');
    }
    return dates;
  }

  async function collect() {
    controller = new AbortController();
    let currentDate;
    let currentKind;
    try {
      const checkedAtEpochMs = now();
      const window = businessDates(checkedAtEpochMs);
      const dates = [...new Set([...restore(), ...retained, ...window])].sort();
      if (dates.length > maxDates) throw new Error('Tracked date limit exceeded');
      // Also retain attempted windows on failed cycles, including across midnight.
      persist(dates);
      retained = new Set(dates);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(cycleTimeoutMs)]);
      const counts = emptyCounts();
      const unresolved = new Set();
      for (const date of dates) {
        currentDate = date;
        for (const kind of kinds) {
          currentKind = kind;
          const report = await readSettlementReport({ ...config, date, kind, checkedAtEpochMs,
            fetchImpl, signal, timeoutMs: 15000, maxResponseBytes, maxEntries });
          if (signal.aborted) throw new Error('Cycle stopped');
          for (const status of statuses) counts[kind][status] += report.counts[status] ?? 0;
          if (report.differences.length) {
            unresolved.add(date);
            log(`settlement unresolved date=${date} kind=${kind}`);
          }
        }
      }
      // A successful collection is separate from the reconciliation status counts.
      const next = new Set([...window, ...unresolved]);
      persist(next);
      retained = next;
      snapshot = { counts, success: 1, lastSuccess: Math.floor(now() / 1000) };
      return true;
    } catch {
      snapshot = { ...snapshot, success: 0 };
      // Never forward transport errors, URLs, ledger rows or credentials to logs.
      log(currentDate && currentKind
        ? `settlement collection failed date=${currentDate} kind=${currentKind}`
        : 'settlement collection failed');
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
