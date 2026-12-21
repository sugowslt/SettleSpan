import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSettlementReport } from './approval-settlement.mjs';
import { businessDates, createMonitor, monitorConfig, startMonitor } from './settlement-monitor.mjs';

const initialTime = Date.parse('2026-12-10T14:59:59Z');

function temporaryState(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const statePath = join(dir, 'dates.json');
  t.after(() => { rmSync(statePath, { force: true }); rmdirSync(dir); });
  return statePath;
}

const savedDates = path => JSON.parse(readFileSync(path, 'utf8')).days.map(day => day.date);

test('a restart checks retained days before dropping them; corrupt state fails closed', async t => {
  const statePath = temporaryState(t);
  const seen = [];
  const options = { statePath, now: () => initialTime, log: () => {},
    fetchImpl: async url => { seen.push(url.searchParams.get('date')); return Response.json([]); } };
  assert.equal(await createMonitor(options).runOnce(), true);
  seen.length = 0;
  const later = { ...options, now: () => initialTime + 3 * 86400000 };
  assert.equal(await createMonitor(later).runOnce(), true);
  assert.ok(seen.includes('2026-12-09'));
  assert.deepEqual(savedDates(statePath), businessDates(later.now()));
  for (const badState of ['corrupt', '["2026-11-31"]']) {
    writeFileSync(statePath, badState);
    seen.length = 0;
    assert.equal(await createMonitor(later).runOnce(), false);
    assert.equal(seen.length, 0);
    assert.equal(readFileSync(statePath, 'utf8'), badState);
  }
});
const row = (fields = {}) => ({ paymentId: '123456789', currency: 'KRW',
  requestedAtEpochMs: initialTime, grossAmount: '12345.67', settlementAmount: '11975.30', ...fields });
const adjustment = (fields = {}) => row({ cancellationId: '987654321', grossAmount: '-100.00',
  settlementAmount: '-97.00', ...fields });
const ledgerEnd = date => Date.parse(date + 'T23:59:59+09:00');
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
  const f = fixture(call => {
    const fields = { requestedAtEpochMs: ledgerEnd(call.date) };
    return [call.kind === 'adjustment' ? adjustment(fields) : row(fields)];
  });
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
    const f = fixture(call => {
      cycleCalls++;
      if (cycle === 1 && cycleCalls === failedRequest) {
        throw new Error('fixture-private-token 123456789 12345.67 https://secret.invalid');
      }
      const fields = { requestedAtEpochMs: ledgerEnd(call.date) };
      return cycle === 1 ? [call.kind === 'approval' ? row(fields) : adjustment(fields)] : [];
    });
    const monitor = createMonitor(f.options);
    await monitor.runOnce();
    const lastSuccess = metric(monitor, 'settlement_reconciliation_last_success_timestamp_seconds');
    cycle = 1;
    cycleCalls = 0;
    f.setTime(initialTime + 10000);
    assert.equal(await monitor.runOnce(), false);
    assert.equal(cycleCalls, failedRequest);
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
    () => new Response('secret invalid json'),
    call => {
      const record = row({ requestedAtEpochMs: ledgerEnd(call.date) });
      return [record, record];
    },
    () => ({ secret: 'fixture-private-token' })]) {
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
  let watchdog;
  await assert.rejects(readSettlementReport({ date: '2026-12-10', token: 'fixture-private-token', timeoutMs: 10,
    fetchImpl: (url, options) => {
      calls.push({ url, options });
      return new Promise((resolve, reject) => {
        watchdog = setTimeout(() => reject(new Error('expected request abort')), 500);
        options.signal.addEventListener('abort', () => {
          clearTimeout(watchdog);
          reject(options.signal.reason);
        }, { once: true });
      });
    } }), { name: 'TimeoutError' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers, undefined);
});

test('response bytes and ledger rows are bounded and leave metrics unchanged', async () => {
  for (const handler of [() => new Response('x'.repeat(2 * 1024 * 1024 + 1)),
    call => Array.from({ length: 10001 }, (_, i) =>
      row({ paymentId: String(i + 1), requestedAtEpochMs: ledgerEnd(call.date) }))]) {
    const f = fixture(handler);
    const monitor = createMonitor(f.options);
    assert.equal(await monitor.runOnce(), false);
    assert.equal(metric(monitor, 'settlement_reconciliation_success'), 0);
    assert.equal(count(monitor, 'approval', 'MATCHED'), 0);
  }
});

test('all mismatch statuses are aggregated with zero series for unused statuses', async () => {
  const expected = [row({ paymentId: '1' }), row({ paymentId: '2' }), row({ paymentId: '3' })];
  const actual = [row({ paymentId: '1', grossAmount: '12346.67' }),
    row({ paymentId: '2', requestedAtEpochMs: initialTime + 1 }), row({ paymentId: '4' })];
  const f = fixture(call => {
    const items = call.kind === 'approval' ? (call.expected ? expected : actual)
      : [adjustment({ paymentId: call.expected ? '1' : '2' })];
    return items.map(entry => ({ ...entry,
      requestedAtEpochMs: ledgerEnd(call.date) + entry.requestedAtEpochMs - initialTime }));
  });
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
    const fields = { requestedAtEpochMs: ledgerEnd(call.date) };
    return call.expected || clean ? [call.kind === 'approval' ? row(fields) : adjustment(fields)] : [];
  });
  const monitor = createMonitor(f.options);
  const justAfterMidnight = ledgerEnd('2026-12-09') + 1001;
  f.setTime(justAfterMidnight);
  await monitor.runOnce();
  assert.equal(count(monitor, 'approval', 'PENDING'), 1);
  f.setTime(justAfterMidnight + 86400000);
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

test('a failed window and the KST days missed before recovery stay in scope', async () => {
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
    ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13']);
});

test('restart catches a missed cancellation, retries after failure and retires only reconciled days', async t => {
  const statePath = temporaryState(t);
  const state = () => savedDates(statePath).sort();
  let failing = true;
  let recorded = false;
  const f = fixture(call => {
    if (call.date !== '2026-12-11') return [];
    const fields = { requestedAtEpochMs: ledgerEnd(call.date) };
    if (call.kind === 'approval') return [row(fields)];
    if (failing) throw new Error('unavailable');
    return call.expected || recorded ? [adjustment(fields)] : [];
  });
  const restart = () => createMonitor({ ...f.options, statePath });
  assert.equal(await restart().runOnce(), true);
  f.setTime(initialTime + 3 * 86400000);
  assert.equal(await restart().runOnce(), false);
  assert.deepEqual(state(), ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13']);

  failing = false;
  const resumed = restart();
  assert.equal(await resumed.runOnce(), true);
  assert.equal(count(resumed, 'approval', 'MATCHED'), 1);
  assert.equal(count(resumed, 'adjustment', 'MISSING'), 1);
  assert.deepEqual(state(), ['2026-12-11', '2026-12-12', '2026-12-13']);

  recorded = true;
  const recovered = restart();
  assert.equal(await recovered.runOnce(), true);
  assert.equal(count(recovered, 'adjustment', 'MISSING'), 0);
  assert.equal(count(recovered, 'adjustment', 'MATCHED'), 1);
  assert.deepEqual(state(), businessDates(f.now()));
});

test('a partial adjustment response cannot clear an unresolved day across a restart', async t => {
  const statePath = temporaryState(t);
  const missed = '2026-12-09';
  const entry = adjustment({ requestedAtEpochMs: ledgerEnd(missed) });
  let partial = false;
  let recorded = false;
  const f = fixture(call => {
    if (call.date !== missed || call.kind !== 'adjustment') return [];
    if (call.expected && partial) return new Response('[]', { status: 206 });
    return call.expected || recorded ? [entry] : [];
  });
  const restart = () => createMonitor({ ...f.options, statePath });
  const monitor = restart();
  assert.equal(await monitor.runOnce(), true);
  assert.equal(count(monitor, 'adjustment', 'MISSING'), 1);
  const before = monitor.metrics();

  f.setTime(initialTime + 86400000);
  partial = true;
  assert.equal(await monitor.runOnce(), false);
  assert.equal(monitor.metrics(), before.replace('settlement_reconciliation_success 1', 'settlement_reconciliation_success 0'));
  assert.ok(savedDates(statePath).includes(missed));

  partial = false;
  const resumed = restart();
  assert.equal(await resumed.runOnce(), true);
  assert.equal(count(resumed, 'adjustment', 'MISSING'), 1);
  recorded = true;
  assert.equal(await resumed.runOnce(), true);
  assert.equal(count(resumed, 'adjustment', 'MISSING'), 0);
  assert.equal(count(resumed, 'adjustment', 'MATCHED'), 1);
  assert.deepEqual(savedDates(statePath), businessDates(f.now()));
});

test('an HTTP 200 empty response cannot retire a missing adjustment, even after restart', async t => {
  const statePath = temporaryState(t);
  const date = '2026-12-09';
  const entry = adjustment({ requestedAtEpochMs: ledgerEnd(date),
    grossAmount: '-3000.00', settlementAmount: '-2910.00' });
  let phase = 'missing';
  let now = initialTime;
  const logs = [];
  const calls = [];
  const api = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const day = url.searchParams.get('date');
    const expected = url.pathname.includes('/internal/');
    const show = day === date && url.pathname.endsWith('/adjustments') &&
      (phase === 'settled' || (phase === 'missing' && expected));
    calls.push({ day, method: req.method });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(show ? [entry] : []));
  });
  await once(api.listen(0, '127.0.0.1'), 'listening');
  const base = 'http://127.0.0.1:' + api.address().port;
  let service;
  t.after(async () => {
    await service?.stop();
    const closed = once(api, 'close');
    api.close();
    api.closeAllConnections();
    await closed;
  });
  const restart = async (path = statePath) => {
    await service?.stop();
    service = await startMonitor({ statePath: path, now: () => now, log: line => logs.push(line),
      config: { ...config(), port: 0, paymentUrl: base, settlementUrl: base } });
    return service.monitor.runOnce();
  };
  const scrape = async () => {
    const response = await fetch('http://127.0.0.1:' + service.server.address().port + '/metrics');
    assert.equal(response.status, 200);
    return response.text();
  };

  assert.equal(await restart(), true);
  assert.equal(count(service.monitor, 'adjustment', 'MISSING'), 1);
  const previous = await scrape();

  // KST midnight. Both endpoints now return HTTP 200 [] without a Content-Range header.
  phase = 'empty';
  now += 1000;
  assert.equal(await service.monitor.runOnce(), false);
  assert.equal(await scrape(), previous.replace('settlement_reconciliation_success 1', 'settlement_reconciliation_success 0'));
  const saved = readFileSync(statePath, 'utf8');
  assert.match(saved, /2026-12-09/);
  assert.doesNotMatch(saved + logs.join('\n'), /987654321|123456789|3000\.00|2910\.00|fixture-private-token/);

  assert.equal(await restart(), false);
  assert.equal(metric(service.monitor, 'settlement_reconciliation_success'), 0);
  assert.equal(metric(service.monitor, 'settlement_reconciliation_last_success_timestamp_seconds'), 0);
  assert.match(logs.at(-1), /date=2026-12-09 kind=adjustment reason=row_count_decreased side=expected/);

  // A separate database can start clean without resetting the original checkpoint.
  assert.equal(await restart(temporaryState(t)), true);
  assert.equal(readFileSync(statePath, 'utf8'), saved);
  phase = 'missing';
  assert.equal(await restart(), true);
  assert.equal(count(service.monitor, 'adjustment', 'MISSING'), 1);
  phase = 'settled';
  assert.equal(await service.monitor.runOnce(), true);
  assert.equal(count(service.monitor, 'adjustment', 'MATCHED'), 1);
  assert.equal(count(service.monitor, 'adjustment', 'MISSING'), 0);
  assert.ok(calls.every(call => call.method === 'GET'));
  calls.length = 0;
  assert.equal(await restart(), true);
  assert.ok(!calls.some(call => call.day === date));
});

test('each day, kind and side has its own floor; growth elsewhere cannot mask a lost row', async () => {
  for (const kind of ['approval', 'adjustment']) for (const expected of [false, true]) {
    let phase = 'initial';
    const f = fixture(call => {
      const target = call.date === '2026-12-09' && call.kind === kind && call.expected === expected;
      const size = phase === 'initial' ? 2 : phase === 'lost' && target ? 1 : 3;
      return Array.from({ length: size }, (_, i) => {
        const fields = { requestedAtEpochMs: ledgerEnd(call.date) };
        return call.kind === 'approval' ? row({ ...fields, paymentId: String(i + 1) })
          : adjustment({ ...fields, cancellationId: String(i + 1) });
      });
    });
    const monitor = createMonitor(f.options);
    assert.equal(await monitor.runOnce(), true);
    phase = 'lost';
    assert.equal(await monitor.runOnce(), false);
    assert.equal(count(monitor, kind, 'MATCHED'), 4);
    assert.match(f.logs.at(-1), new RegExp('kind=' + kind + ' reason=row_count_decreased side=' + (expected ? 'expected' : 'actual')));
    phase = 'late arrivals';
    assert.equal(await monitor.runOnce(), true);
    assert.equal(count(monitor, kind, 'MATCHED'), 6);
  }
});

test('equal counts cannot hide replaced IDs, even across a restart', async t => {
  for (const kind of ['approval', 'adjustment']) {
    for (const side of ['expected', 'actual']) {
      const statePath = temporaryState(t);
      let phase = 'initial';
      const f = fixture(call => {
        if (call.date !== '2026-12-10' || call.kind !== kind) return [];
        const replaced = phase === 'replace' && call.expected === (side === 'expected');
        const ids = ['123456789012345678', replaced ? '55555555555555' : '77777777777777'];
        if (phase === 'reorder') ids.reverse();
        if (phase === 'append') ids.push('88888888888888');
        return ids.map(id => kind === 'approval' ? row({ paymentId: id }) : adjustment({ cancellationId: id }));
      });
      const start = () => createMonitor({ ...f.options, statePath });
      const monitor = start();
      assert.equal(await monitor.runOnce(), true);
      const saved = readFileSync(statePath, 'utf8');
      assert.doesNotMatch(saved, /123456789012345678|77777777777777/);
      phase = 'reorder';
      assert.equal(await monitor.runOnce(), true);
      phase = 'replace';
      assert.equal(await monitor.runOnce(), false);
      assert.equal(count(monitor, kind, 'MATCHED'), 2);
      assert.equal(await start().runOnce(), false);
      assert.equal(readFileSync(statePath, 'utf8'), saved);
      assert.match(f.logs.at(-1), new RegExp('kind=' + kind + ' reason=id_set_changed side=' + side));
      phase = 'append';
      assert.equal(await start().runOnce(), true);
    }
  }
});

test('legacy dates upgrade without skipping the gap; invalid counts fail before ledger access', async t => {
  const statePath = temporaryState(t);
  writeFileSync(statePath, '["2026-12-06","2026-12-07"]');
  const f = fixture(call => call.date === '2026-12-08' && call.kind === 'approval' && call.expected
    ? [row({ requestedAtEpochMs: ledgerEnd(call.date) })] : []);
  const start = () => createMonitor({ ...f.options, statePath });
  assert.equal(await start().runOnce(), true);
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(state.version, 3);
  assert.deepEqual(savedDates(statePath), ['2026-12-08', '2026-12-09', '2026-12-10']);
  const previous = { date: '2026-12-08',
    approval: { expected: 1, actual: 0 }, adjustment: { expected: 0, actual: 0 } };
  assert.equal(state.days[0].approval.expected, 1);
  assert.match(state.days[0].approval.expectedDigest, /^[a-f0-9]{64}$/);
  writeFileSync(statePath, JSON.stringify({ version: 2, days: [previous] }));
  const empty = fixture();
  assert.equal(await createMonitor({ ...empty.options, statePath }).runOnce(), false);
  assert.match(empty.logs.at(-1), /reason=row_count_decreased/);
  assert.equal(await start().runOnce(), true);
  assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), state);
  const invalid = [{ version: 4, days: state.days }, { version: 2, days: [] },
    { version: 3, days: [previous] },
    { version: 3, days: [{ ...state.days[0], approval: { ...state.days[0].approval, expectedDigest: 'broken' } }] },
    { version: 2, days: [state.days[0], state.days[0]] }];
  for (const count of [null, -1, 1.1, '1', 10001, undefined]) {
    invalid.push({ version: 2, days: [{ ...state.days[0], approval: { expected: count, actual: 0 } }] });
  }
  for (const bad of invalid) {
    f.calls.length = 0;
    const bytes = JSON.stringify(bad);
    writeFileSync(statePath, bytes);
    assert.equal(await start().runOnce(), false);
    assert.equal(f.calls.length, 0);
    assert.equal(readFileSync(statePath, 'utf8'), bytes);
  }
});

test('an interrupted cycle cannot advance an earlier floor or erase a known one', async t => {
  const statePath = temporaryState(t);
  let size = 1;
  let failLast = false;
  const f = fixture(call => {
    if (call.date === '2026-12-10' && call.kind === 'adjustment' && call.expected && failLast) {
      return new Response('unavailable', { status: 503 });
    }
    if (call.date !== '2026-12-09' || call.kind !== 'approval') return [];
    return Array.from({ length: size }, (_, i) => row({
      paymentId: String(i + 1), requestedAtEpochMs: ledgerEnd(call.date),
    }));
  });
  const start = () => createMonitor({ ...f.options, statePath });
  const monitor = start();
  assert.equal(await monitor.runOnce(), true);
  const before = readFileSync(statePath, 'utf8');
  size = 2;
  failLast = true;
  assert.equal(await monitor.runOnce(), false);
  assert.equal(readFileSync(statePath, 'utf8'), before);
  size = 1;
  failLast = false;
  const resumed = start();
  assert.equal(await resumed.runOnce(), true);
  size = 0;
  // The live monitor also keeps its last successful observation if an old file reappears.
  writeFileSync(statePath, '["2026-12-09","2026-12-10"]');
  assert.equal(await resumed.runOnce(), false);
  assert.equal(readFileSync(statePath, 'utf8'), before);
  assert.equal(await start().runOnce(), false);
});

test('a leap day is checked once per ledger without refetching a clean gap behind the latest window', async () => {
  const f = fixture(call => call.date === '2024-02-27' && call.expected && call.kind === 'approval'
    ? [row({ requestedAtEpochMs: ledgerEnd(call.date) })] : []);
  const monitor = createMonitor(f.options);
  f.setTime(ledgerEnd('2024-02-28'));
  await monitor.runOnce();
  f.setTime(ledgerEnd('2024-03-02'));
  f.calls.length = 0;
  assert.equal(await monitor.runOnce(), true);
  assert.equal(f.calls.filter(call => call.date === '2024-02-29').length, 4);
  f.calls.length = 0;
  assert.equal(await monitor.runOnce(), true);
  assert.deepEqual([...new Set(f.calls.map(call => call.date))], ['2024-02-27', '2024-03-01', '2024-03-02']);
});

test('a gap of 32 total dates is allowed; a larger gap fails before any partial reads', async () => {
  for (const span of [32, 33]) {
    const f = fixture();
    const monitor = createMonitor(f.options);
    await monitor.runOnce();
    const before = monitor.metrics();
    f.calls.length = 0;
    f.setTime(initialTime + (span - 2) * 86400000);
    assert.equal(await monitor.runOnce(), span === 32);
    assert.equal(f.calls.length, span === 32 ? 32 * 4 : 0);
    if (span > 32) {
      assert.deepEqual(f.logs, ['settlement collection failed date_limit=32']);
      assert.equal(monitor.metrics(), before.replace('settlement_reconciliation_success 1', 'settlement_reconciliation_success 0'));
    }
  }
});

test('too many retained unresolved dates fail closed without silently dropping old work', async () => {
  const f = fixture(call => {
    const fields = { requestedAtEpochMs: ledgerEnd(call.date) };
    return call.expected ? [call.kind === 'approval' ? row(fields) : adjustment(fields)] : [];
  });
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
