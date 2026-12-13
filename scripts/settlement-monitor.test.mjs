import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSettlementReport } from './approval-settlement.mjs';
import { businessDates, createMonitor, monitorConfig, startMonitor } from './settlement-monitor.mjs';

const initialTime = Date.parse('2026-12-10T14:59:59Z');

test('a restart checks retained days before dropping them; corrupt state fails closed', async () => {
  const statePath = join(mkdtempSync(join(tmpdir(), 'ledger-')), 'dates.json');
  const seen = [];
  const options = { statePath, now: () => initialTime, log: () => {},
    fetchImpl: async url => { seen.push(url.searchParams.get('date')); return Response.json([]); } };
  assert.equal(await createMonitor(options).runOnce(), true);
  seen.length = 0;
  const later = { ...options, now: () => initialTime + 3 * 86400000 };
  assert.equal(await createMonitor(later).runOnce(), true);
  assert.ok(seen.includes('2026-12-09'));
  assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), businessDates(later.now()));
  writeFileSync(statePath, 'corrupt');
  assert.equal(await createMonitor(later).runOnce(), false);
});
const row = (fields = {}) => ({ paymentId: '123456789', currency: 'KRW',
  requestedAtEpochMs: initialTime, grossAmount: '12345.67', settlementAmount: '11975.30', ...fields });
const adjustment = (fields = {}) => row({ cancellationId: '987654321', grossAmount: '-100.00',
  settlementAmount: '-97.00', ...fields });
const config = () => monitorConfig({ PAYMENT_WEBHOOK_REPLAY_TOKEN: 'fixture-private-token' });
const metric = (monitor, name) => Number(monitor.metrics().match(new RegExp(`^${name} ([0-9]+)$`, 'm'))?.[1]);
const count = (monitor, kind, status) => metric(monitor,
  `settlement_reconciliation_entries\\{kind="${kind}",status="${status}"\\}`);

function fixture(handler = () => []) {
  let time = initialTime;
  const calls = [];
  const logs = [];
  const fetchImpl = async (url, options) => {
    const call = { url, options, date: url.searchParams.get('date'),
      kind: url.pathname.endsWith('/adjustments') ? 'adjustment' : 'approval',
      expected: url.pathname.includes('/internal/') };
    calls.push(call);
    const result = await handler(call, calls.length);
    return result instanceof Response ? result : new Response(JSON.stringify(result));
  };
  return { calls, logs, fetchImpl, now: () => time, setTime: value => { time = value; },
    options: { config: config(), now: () => time, fetchImpl, log: message => logs.push(message) } };
}

test('configuration has fixed loopback defaults and rejects unsafe or invalid overrides', () => {
  assert.deepEqual(monitorConfig({}), { port: 19120, pollSeconds: 30, graceSeconds: 300,
    paymentUrl: 'http://127.0.0.1:8080/', settlementUrl: 'http://127.0.0.1:8081/',
    token: 'local-dashboard-replay-token' });
  const overridden = monitorConfig({ SETTLEMENT_MONITOR_PORT: '19121', SETTLEMENT_POLL_SECONDS: '1',
    SETTLEMENT_GRACE_SECONDS: '0' });
  assert.equal(overridden.port, 19121);
  assert.equal(overridden.pollSeconds, 1);
  assert.equal(overridden.graceSeconds, 0);
  for (const env of [
    { SETTLEMENT_MONITOR_PORT: '0' }, { SETTLEMENT_MONITOR_PORT: '65536' },
    { SETTLEMENT_POLL_SECONDS: '0' }, { SETTLEMENT_POLL_SECONDS: '1.5' },
    { SETTLEMENT_POLL_SECONDS: '2147484' }, { SETTLEMENT_GRACE_SECONDS: '-1' },
    { PAYMENT_API_URL: 'http://0.0.0.0:8080' }, { SETTLEMENT_API_URL: 'https://example.com' },
    { PAYMENT_API_URL: 'http://secret:credential@localhost' },
  ]) assert.throws(() => monitorConfig(env));
});

test('KST window changes at Seoul midnight rather than UTC midnight', () => {
  assert.deepEqual(businessDates(initialTime), ['2026-12-09', '2026-12-10']);
  assert.deepEqual(businessDates(initialTime + 1000), ['2026-12-10', '2026-12-11']);
});

test('initial metrics expose all fourteen zero series and no successful collection', () => {
  const monitor = createMonitor(fixture().options);
  assert.equal(monitor.metrics().split('\n').filter(line => line.startsWith('settlement_reconciliation_entries{')).length, 14);
  assert.equal(metric(monitor, 'settlement_reconciliation_success'), 0);
  assert.equal(metric(monitor, 'settlement_reconciliation_last_success_timestamp_seconds'), 0);
  assert.equal(count(monitor, 'approval', 'PAYMENT_MISMATCH'), 0);
});

test('both dates and kinds use GET actual before expected, token only to payment, no identifiers in output', async () => {
  const f = fixture(call => [call.kind === 'adjustment' ? adjustment() : row()]);
  const monitor = createMonitor(f.options);
  assert.equal(await monitor.runOnce(), true);
  assert.equal(f.calls.length, 8);
  for (let index = 0; index < f.calls.length; index += 2) {
    const [actual, expected] = f.calls.slice(index, index + 2);
    assert.equal(actual.expected, false);
    assert.equal(expected.expected, true);
    assert.equal(actual.date, expected.date);
    assert.equal(actual.kind, expected.kind);
    assert.equal(actual.options.headers, undefined);
    assert.deepEqual(expected.options.headers, { 'X-Webhook-Replay-Token': 'fixture-private-token' });
  }
  for (const { options, url } of f.calls) {
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    assert.doesNotMatch(url.pathname, /replay/);
  }
  assert.equal(count(monitor, 'approval', 'MATCHED'), 2);
  assert.equal(count(monitor, 'adjustment', 'MATCHED'), 2);
  assert.equal(metric(monitor, 'settlement_reconciliation_success'), 1);
  const output = monitor.metrics() + f.logs.join('\n');
  assert.doesNotMatch(output, /123456789|987654321|12345\.67|11975\.30|fixture-private-token|2026-12/);
});

test('grace is pending until its exact boundary; zero grace is immediately missing', async () => {
  const f = fixture(call => call.expected && call.date === '2026-12-10' && call.kind === 'approval' ? [row()] : []);
  const monitor = createMonitor(f.options);
  f.setTime(initialTime + 299999);
  await monitor.runOnce();
  assert.equal(count(monitor, 'approval', 'PENDING'), 1);
  f.setTime(initialTime + 300000);
  await monitor.runOnce();
  assert.equal(count(monitor, 'approval', 'PENDING'), 0);
  assert.equal(count(monitor, 'approval', 'MISSING'), 1);
  const immediate = createMonitor({ ...f.options, config: { ...config(), graceSeconds: 0 } });
  f.setTime(initialTime);
  await immediate.runOnce();
  assert.equal(count(immediate, 'approval', 'MISSING'), 1);
  assert.ok(f.logs.every(line => /^settlement unresolved date=\d{4}-\d{2}-\d{2} kind=(approval|adjustment)$/.test(line)));
});

test('every failed ledger keeps the entire last good snapshot and can recover', async () => {
  for (let failedRequest = 1; failedRequest <= 8; failedRequest++) {
    let cycle = 0;
    let cycleCalls = 0;
    const f = fixture(() => {
      cycleCalls++;
      if (cycle === 1 && cycleCalls === failedRequest) {
        throw new Error('fixture-private-token 123456789 12345.67 https://secret.invalid');
      }
      return cycle === 1 ? [row()] : [];
    });
    const monitor = createMonitor(f.options);
    await monitor.runOnce();
    const lastSuccess = metric(monitor, 'settlement_reconciliation_last_success_timestamp_seconds');
    cycle = 1;
    cycleCalls = 0;
    f.setTime(initialTime + 10000);
    assert.equal(await monitor.runOnce(), false);
    assert.equal(count(monitor, 'approval', 'MATCHED'), 0);
    assert.equal(metric(monitor, 'settlement_reconciliation_success'), 0);
    assert.equal(metric(monitor, 'settlement_reconciliation_last_success_timestamp_seconds'), lastSuccess);
    assert.doesNotMatch(f.logs.join('\n'), /fixture-private-token|123456789|12345\.67|secret.invalid/);
    cycle = 2;
    assert.equal(await monitor.runOnce(), true);
    assert.equal(metric(monitor, 'settlement_reconciliation_success'), 1);
    assert.equal(metric(monitor, 'settlement_reconciliation_last_success_timestamp_seconds'), Math.floor(f.now() / 1000));
  }
});

test('HTTP errors, invalid JSON, duplicate rows and malformed ledgers fail without publishing success', async () => {
  for (const response of [() => new Response('secret', { status: 503 }),
    () => new Response('secret invalid json'), () => [row(), row()], () => ({ secret: 'fixture-private-token' })]) {
    const f = fixture(response);
    const monitor = createMonitor(f.options);
    assert.equal(await monitor.runOnce(), false);
    assert.equal(metric(monitor, 'settlement_reconciliation_success'), 0);
    assert.equal(metric(monitor, 'settlement_reconciliation_last_success_timestamp_seconds'), 0);
    assert.doesNotMatch(f.logs.join('\n'), /secret|fixture-private-token/);
  }
});

test('shared read-only requests time out without reading expected or forwarding token to actual', async () => {
  const calls = [];
  await assert.rejects(readSettlementReport({ date: '2026-12-10', token: 'fixture-private-token', timeoutMs: 10,
    fetchImpl: (url, options) => {
      calls.push({ url, options });
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
    } }), { name: 'TimeoutError' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers, undefined);
});

test('response bytes and ledger rows are bounded and leave metrics unchanged', async () => {
  for (const handler of [() => new Response('x'.repeat(2 * 1024 * 1024 + 1)),
    () => Array.from({ length: 10001 }, () => row())]) {
    const f = fixture(handler);
    const monitor = createMonitor(f.options);
    assert.equal(await monitor.runOnce(), false);
    assert.equal(metric(monitor, 'settlement_reconciliation_success'), 0);
    assert.equal(count(monitor, 'approval', 'MATCHED'), 0);
  }
});

test('all mismatch statuses are aggregated with zero series for unused statuses', async () => {
  const expected = [row({ paymentId: '1' }), row({ paymentId: '2' }), row({ paymentId: '3' })];
  const actual = [row({ paymentId: '1', grossAmount: '1.00' }),
    row({ paymentId: '2', requestedAtEpochMs: initialTime + 1 }), row({ paymentId: '4' })];
  const f = fixture(call => call.kind === 'approval' ? (call.expected ? expected : actual)
    : [adjustment({ paymentId: call.expected ? '1' : '2' })]);
  const monitor = createMonitor({ ...f.options, config: { ...config(), graceSeconds: 0 } });
  await monitor.runOnce();
  for (const status of ['AMOUNT_MISMATCH', 'TIMESTAMP_MISMATCH', 'MISSING', 'UNEXPECTED']) {
    assert.equal(count(monitor, 'approval', status), 2);
  }
  assert.equal(count(monitor, 'adjustment', 'PAYMENT_MISMATCH'), 2);
  assert.equal(count(monitor, 'approval', 'PENDING'), 0);
});

test('rollover retains pending approvals and unresolved adjustments until both become clean', async () => {
  let approvalClean = false;
  let adjustmentClean = false;
  const f = fixture(call => {
    if (call.date !== '2026-12-09') return [];
    const clean = call.kind === 'approval' ? approvalClean : adjustmentClean;
    return call.expected || clean ? [call.kind === 'approval' ? row() : adjustment()] : [];
  });
  const monitor = createMonitor(f.options);
  await monitor.runOnce();
  assert.equal(count(monitor, 'approval', 'PENDING'), 1);
  f.setTime(initialTime + 86400000);
  f.calls.length = 0;
  await monitor.runOnce();
  assert.equal(f.calls.length, 12);
  assert.equal(count(monitor, 'approval', 'MISSING'), 1);
  approvalClean = true;
  await monitor.runOnce();
  f.calls.length = 0;
  await monitor.runOnce();
  assert.ok(f.calls.some(call => call.date === '2026-12-09'));
  adjustmentClean = true;
  await monitor.runOnce();
  f.calls.length = 0;
  await monitor.runOnce();
  assert.equal(f.calls.length, 8);
  assert.ok(f.calls.every(call => call.date !== '2026-12-09'));
});

test('a failed window remains tracked when the clock moves again', async () => {
  let failing = true;
  const f = fixture(() => {
    if (failing) throw new Error('unavailable');
    return [];
  });
  const monitor = createMonitor(f.options);
  await monitor.runOnce();
  f.setTime(initialTime + 3 * 86400000);
  failing = false;
  f.calls.length = 0;
  await monitor.runOnce();
  assert.deepEqual([...new Set(f.calls.map(call => call.date))],
    ['2026-12-09', '2026-12-10', '2026-12-12', '2026-12-13']);
});

test('too many retained unresolved dates fail closed without silently dropping old work', async () => {
  const f = fixture(call => call.expected ? [call.kind === 'approval' ? row() : adjustment()] : []);
  const monitor = createMonitor(f.options);
  for (let day = 0; day <= 30; day++) {
    f.setTime(initialTime + day * 86400000);
    assert.equal(await monitor.runOnce(), true);
  }
  const before = monitor.metrics();
  const callCount = f.calls.length;
  f.setTime(initialTime + 31 * 86400000);
  assert.equal(await monitor.runOnce(), false);
  assert.equal(f.calls.length, callCount);
  assert.equal(monitor.metrics(), before.replace('settlement_reconciliation_success 1', 'settlement_reconciliation_success 0'));
});

test('polling starts immediately, never overlaps and waits thirty seconds after completion', async () => {
  let release;
  let held = true;
  const f = fixture(async () => {
    if (held) { held = false; await new Promise(resolve => { release = resolve; }); }
    return [];
  });
  const scheduled = [];
  const cancelled = [];
  const monitor = createMonitor({ ...f.options,
    schedule: (fn, ms) => { const timer = { fn, ms }; scheduled.push(timer); return timer; },
    unschedule: timer => cancelled.push(timer) });
  monitor.start();
  monitor.start();
  assert.equal(f.calls.length, 1);
  assert.equal(scheduled.length, 0);
  const pending = monitor.runOnce();
  assert.equal(pending, monitor.runOnce());
  assert.equal(f.calls.length, 1);
  release();
  await pending;
  assert.equal(f.calls.length, 8);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 30000);
  await scheduled[0].fn();
  assert.equal(f.calls.length, 16);
  assert.equal(scheduled.length, 2);
  await monitor.stop();
  assert.deepEqual(cancelled, [scheduled[1]]);
  assert.equal(await monitor.runOnce(), false);
});

test('stop aborts an in-flight collection and schedules no further work', async () => {
  const scheduled = [];
  const f = fixture();
  const monitor = createMonitor({ ...f.options, schedule: (...args) => scheduled.push(args),
    fetchImpl: (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    }) });
  monitor.start();
  await monitor.stop();
  assert.equal(scheduled.length, 0);
  assert.equal(metric(monitor, 'settlement_reconciliation_success'), 0);
});

test('HTTP serves only GET /metrics as plain Prometheus text on IPv4 loopback', async () => {
  const f = fixture();
  const service = await startMonitor({ ...f.options, config: { ...config(), port: 0 } });
  try {
    await service.monitor.runOnce();
    assert.equal(service.server.address().address, '127.0.0.1');
    const url = `http://127.0.0.1:${service.server.address().port}`;
    const response = await fetch(`${url}/metrics`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8');
    assert.equal(await response.text(), service.monitor.metrics());
    for (const [path, method] of [['/metrics', 'POST'], ['/replay', 'GET'], ['/metrics?secret=1', 'GET']]) {
      assert.equal((await fetch(url + path, { method })).status, 404);
    }
  } finally { await service.stop(); }
});
