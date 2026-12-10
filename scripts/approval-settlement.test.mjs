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

test('duplicate API rows fail the report instead of hiding extra amounts', () => {
  assert.throws(() => reconcile(date, [], [payment('1'), payment('1')], 300, requestedAtEpochMs), /duplicate/);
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
