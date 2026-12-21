import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { reconcile } from './approval-settlement.mjs';

const date = '2026-12-10';
const requestedAtEpochMs = Date.parse('2026-12-10T03:00:00Z');
const payment = (paymentId, fields = {}) => ({
  paymentId,
  currency: 'KRW',
  requestedAtEpochMs,
  grossAmount: '100.00',
  settlementAmount: '97.50',
  ...fields,
});
const adjustment = (cancellationId, grossAmount, settlementAmount) =>
  payment('1', { cancellationId, grossAmount, settlementAmount });

test('matched approvals give zero difference with distinct gross and net totals', () => {
  const row = payment('1', { grossAmount: '9007199254740999.99', settlementAmount: '9007199254740990.99' });
  const report = reconcile(date, [row], [row], 300, requestedAtEpochMs);
  assert.equal(report.counts.MATCHED, 1);
  assert.deepEqual(report.expected, { count: 1, grossAmount: row.grossAmount, settlementAmount: row.settlementAmount });
  assert.deepEqual(report.expectedMinusActual, { count: 0, grossAmount: '0.00', settlementAmount: '0.00' });
});

test('a missing actual is pending until the end of the grace interval', () => {
  const before = reconcile(date, [payment('1')], [], 300, requestedAtEpochMs + 299999);
  const after = reconcile(date, [payment('1')], [], 300, requestedAtEpochMs + 300000);
  assert.equal(before.differences[0].status, 'PENDING');
  assert.equal(after.differences[0].status, 'MISSING');
});

test('a late actual removes the difference for that payment only', () => {
  const expected = [payment('1'), payment('2')];
  const late = reconcile(date, expected, [payment('1')], 0, requestedAtEpochMs);
  assert.deepEqual(late.differences.map(row => [row.paymentId, row.status]), [['2', 'MISSING']]);
  assert.deepEqual(reconcile(date, expected, expected, 0, requestedAtEpochMs).differences, []);
});

test('offsetting net errors remain visible even when their daily sum agrees', () => {
  const expected = [payment('1'), payment('2')];
  const actual = [payment('1', { settlementAmount: '98.50' }), payment('2', { settlementAmount: '96.50' })];
  const report = reconcile(date, expected, actual, 0, requestedAtEpochMs);
  assert.equal(report.expectedMinusActual.settlementAmount, '0.00');
  assert.equal(report.counts.AMOUNT_MISMATCH, 2);
});

test('gross mismatches are visible even if net agrees', () => {
  const report = reconcile(date, [payment('1')], [payment('1', { grossAmount: '101.00' })], 300, requestedAtEpochMs);
  assert.equal(report.counts.AMOUNT_MISMATCH, 1);
  assert.equal(report.expectedMinusActual.grossAmount, '-1.00');
});

test('unexpected records and changed request times are visible', () => {
  const actual = [payment('1', { requestedAtEpochMs: requestedAtEpochMs + 1 }), payment('2')];
  const report = reconcile(date, [payment('1')], actual, 300, requestedAtEpochMs);
  assert.equal(report.counts.TIMESTAMP_MISMATCH, 1);
  assert.equal(report.counts.UNEXPECTED, 1);
});

test('approval and cancellation reports reject rows outside the Seoul business day', () => {
  const start = Date.parse('2026-12-09T15:00:00Z');
  const end = Date.parse('2026-12-10T15:00:00Z');
  const bothKinds = [
    ['paymentId', payment('1')],
    ['cancellationId', adjustment('21', '-100.00', '-97.50')],
  ];
  for (const [idField, entry] of bothKinds) {
    for (const requestedAtEpochMs of [start, end - 1]) {
      const row = { ...entry, requestedAtEpochMs };
      assert.equal(reconcile(date, [row], [row], 0, end, idField).counts.MATCHED, 1);
    }
    for (const requestedAtEpochMs of [start - 1, end, Number.MAX_SAFE_INTEGER]) {
      const row = { ...entry, requestedAtEpochMs };
      assert.throws(() => reconcile(date, [row], [], 0, end, idField), /Invalid ledger business date/);
      assert.throws(() => reconcile(date, [], [row], 0, end, idField), /Invalid ledger business date/);
    }
  }
});

test('invalid approval amounts fail the report even when both ledgers agree', () => {
  for (const fields of [
    { grossAmount: '0.00', settlementAmount: '0.00' },
    { grossAmount: '5.00', settlementAmount: '8.00' },
  ]) {
    const invalid = payment('1', fields);
    for (const [expected, actual] of [[[invalid], [invalid]], [[invalid], []], [[], [invalid]]]) {
      assert.throws(() => reconcile(date, expected, actual, 0, requestedAtEpochMs), /Invalid ledger amount/);
    }
  }
  for (const settlementAmount of ['0.00', '100.00']) {
    const row = payment('1', { settlementAmount });
    assert.equal(reconcile(date, [row], [row], 0, requestedAtEpochMs).counts.MATCHED, 1);
  }
});

test('settlement rows follow payment ID and DECIMAL(18,2) wire bounds without losing precision', () => {
  const amount = '9999999999999999.99';
  const limit = payment('9223372036854775807', { grossAmount: amount, settlementAmount: amount });
  const both = reconcile(date, [limit], [limit], 0, requestedAtEpochMs);
  assert.equal(both.counts.MATCHED, 1);
  assert.equal(both.actual.grossAmount, amount);
  for (const grossAmount of ['10000000000000000.00', '0012345.67', '100.00\n', '100.001']) {
    assert.throws(() => reconcile(date, [payment('1', { grossAmount })], [], 0, requestedAtEpochMs), /Invalid ledger amount/);
  }
  assert.throws(() => reconcile(date, [payment('1\n')], [], 0, requestedAtEpochMs), /Invalid or duplicate ledger entry/);
  assert.throws(() => reconcile('1970-01-01', [payment('1', { requestedAtEpochMs: 0 })], [], 0, requestedAtEpochMs),
    /Invalid ledger business date/);
});

test('duplicate API rows fail the report instead of hiding extra amounts', () => {
  assert.throws(() => reconcile(date, [], [payment('1'), payment('1')], 300, requestedAtEpochMs), /duplicate/);
});

test('adjustments reconcile by cancellation ID with distinct signed gross and net totals', () => {
  const first = adjustment('21', '-3000.00', '-2910.00');
  const second = adjustment('22', '-2000.00', '-1940.00');
  const missing = reconcile(date, [first, second], [first], 0, requestedAtEpochMs, 'cancellationId');
  assert.deepEqual(missing.expected, { count: 2, grossAmount: '-5000.00', settlementAmount: '-4850.00' });
  assert.deepEqual(missing.actual, { count: 1, grossAmount: '-3000.00', settlementAmount: '-2910.00' });
  assert.deepEqual(missing.differences.map(({ cancellationId, paymentId, status }) => [cancellationId, paymentId, status]),
    [['22', '1', 'MISSING']]);
  const replayed = reconcile(date, [first, second], [second, first], 0, requestedAtEpochMs, 'cancellationId');
  assert.deepEqual(replayed.expectedMinusActual, { count: 0, grossAmount: '0.00', settlementAmount: '0.00' });
  assert.equal(replayed.counts.MATCHED, 2);
  assert.throws(() => reconcile(date, [first], [first, first], 0, requestedAtEpochMs, 'cancellationId'), /duplicate/);
  const wrongPayment = reconcile(date, [first], [{ ...first, paymentId: '2' }], 0, requestedAtEpochMs, 'cancellationId');
  assert.equal(wrongPayment.counts.PAYMENT_MISMATCH, 1);
  assert.equal(wrongPayment.differences[0].actualPaymentId, '2');
});

test('report CLI distinguishes matching ledgers, actionable differences and invalid input', async () => {
  const cli = fileURLToPath(new URL('./approval-settlement.mjs', import.meta.url));
  const row = payment('1');
  let actual = [row];
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === `/api/v1/internal/approval-settlements?date=${date}`) {
      response.end(JSON.stringify([row]));
    } else if (request.url === `/api/v1/approval-settlements?date=${date}`) {
      response.end(JSON.stringify(actual));
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, PAYMENT_API_URL: url, SETTLEMENT_API_URL: url };
  const exec = promisify(execFile);
  const report = businessDate => exec(process.execPath, [cli, 'report', businessDate, '0'], { env, timeout: 15000 });

  try {
    const matching = await report(date);
    assert.equal(matching.stderr, '');
    assert.deepEqual(JSON.parse(matching.stdout).differences, []);

    actual = [];
    await assert.rejects(report(date), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stderr, '');
      assert.deepEqual(JSON.parse(error.stdout).differences.map(({ paymentId, status }) => [paymentId, status]), [
        ['1', 'MISSING'],
      ]);
      return true;
    });

    await assert.rejects(report('invalid-date'), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /valid business date/);
      return true;
    });
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('report CLI does not turn a partial ledger into a false match or missing payment', async () => {
  const cli = fileURLToPath(new URL('./approval-settlement.mjs', import.meta.url));
  const requests = [];
  let scenario;
  const server = createServer((request, response) => {
    const expected = request.url.includes('/internal/');
    requests.push([request.method, expected]);
    if (scenario.expected === expected) {
      response.writeHead(scenario.status, scenario.headers).end('[]');
    } else {
      response.end(JSON.stringify(expected ? [payment('1')] : []));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, PAYMENT_API_URL: url, SETTLEMENT_API_URL: url };
  try {
    for (scenario of [
      { expected: false, status: 206, headers: { 'Content-Range': 'bytes 0-1/100' } },
      { expected: true, status: 200, headers: { 'Content-Range': 'items 0-0/2' } },
      { expected: true, status: 202 },
    ]) {
      requests.length = 0;
      await assert.rejects(promisify(execFile)(process.execPath, [cli, 'report', date, '0'], { env, timeout: 15000 }),
        error => {
          assert.equal(error.code, 1);
          assert.equal(error.stdout, '');
          assert.match(error.stderr, /Incomplete ledger response/);
          return true;
        });
      assert.deepEqual(requests, scenario.expected ? [['GET', false], ['GET', true]] : [['GET', false]]);
    }
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('CLI reports a missing adjustment and replays only that cancellation ID', async () => {
  const cli = fileURLToPath(new URL('./approval-settlement.mjs', import.meta.url));
  const rows = [adjustment('21', '-3000.00', '-2910.00'), adjustment('22', '-2000.00', '-1940.00')];
  let actual = [rows[0]];
  const requests = [];
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    requests.push(`${request.method} ${request.url}`);
    if (request.url === `/api/v1/internal/approval-settlements/adjustments?date=${date}`) {
      response.end(JSON.stringify(rows));
    } else if (request.url === `/api/v1/approval-settlements/adjustments?date=${date}`) {
      response.end(JSON.stringify(actual));
    } else if (request.method === 'POST' && request.url === '/api/v1/internal/approval-settlements/adjustments/22/replay') {
      actual = rows;
      response.writeHead(202).end(JSON.stringify({ status: 'PUBLISHED' }));
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, PAYMENT_API_URL: url, SETTLEMENT_API_URL: url };
  const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env, timeout: 15000 });
  try {
    await assert.rejects(run('report-adjustments', date, '0'), error => {
      assert.equal(error.code, 2);
      assert.equal(JSON.parse(error.stdout).differences[0].cancellationId, '22');
      return true;
    });
    const replay = await run('replay-adjustment', '22');
    assert.deepEqual(JSON.parse(replay.stdout), { cancellationId: '22', status: 'PUBLISHED' });
    const matching = await run('report-adjustments', date, '0');
    assert.deepEqual(JSON.parse(matching.stdout).differences, []);
    assert.deepEqual(requests.filter(request => request.startsWith('POST ')), [
      'POST /api/v1/internal/approval-settlements/adjustments/22/replay',
    ]);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
