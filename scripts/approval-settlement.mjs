import { pathToFileURL } from 'node:url';

const paymentPath = '/api/v1/internal/approval-settlements';
const actualPath = '/api/v1/approval-settlements';
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const paymentIdPattern = /^[1-9]\d{0,18}$/;
const amountPattern = /^(\d+)(?:\.(\d{1,2}))?$/;

function inCents(amount) {
  const parts = typeof amount === 'string' && amountPattern.exec(amount);
  if (!parts) throw new Error('Invalid ledger amount');
  const [, whole, fraction = ''] = parts;
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}

function asAmount(cents) {
  const digits = (cents < 0n ? -cents : cents).toString().padStart(3, '0');
  return `${cents < 0n ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

function ledgerByPayment(rows) {
  if (!Array.isArray(rows)) throw new Error('Invalid ledger response');
  const byId = new Map();
  for (const row of rows) {
    if (typeof row.paymentId !== 'string' || !paymentIdPattern.test(row.paymentId) ||
        !Number.isSafeInteger(row.requestedAtEpochMs) || row.currency !== 'KRW' ||
        byId.has(row.paymentId)) {
      throw new Error('Invalid or duplicate ledger entry');
    }
    byId.set(row.paymentId, {
      ...row,
      gross: inCents(row.grossAmount),
      net: inCents(row.settlementAmount),
    });
  }
  return byId;
}

function totals(ledger) {
  let gross = 0n;
  let net = 0n;
  for (const row of ledger.values()) {
    gross += row.gross;
    net += row.net;
  }
  return { gross, net };
}

function amounts(row) {
  return { grossAmount: asAmount(row.gross), settlementAmount: asAmount(row.net) };
}

export function reconcile(date, expectedRows, actualRows, graceSeconds, checkedAtEpochMs) {
  const expected = ledgerByPayment(expectedRows);
  const actual = ledgerByPayment(actualRows);
  const counts = {
    MATCHED: 0,
    PENDING: 0,
    MISSING: 0,
    AMOUNT_MISMATCH: 0,
    TIMESTAMP_MISMATCH: 0,
    UNEXPECTED: 0,
  };
  const differences = [];

  for (const [paymentId, entry] of expected) {
    const recorded = actual.get(paymentId);
    let status = 'MATCHED';
    if (!recorded) {
      status = checkedAtEpochMs - entry.requestedAtEpochMs < graceSeconds * 1000 ? 'PENDING' : 'MISSING';
    } else if (entry.gross !== recorded.gross || entry.net !== recorded.net) {
      status = 'AMOUNT_MISMATCH';
    } else if (entry.requestedAtEpochMs !== recorded.requestedAtEpochMs) {
      status = 'TIMESTAMP_MISMATCH';
    }
    counts[status]++;
    if (status !== 'MATCHED') {
      differences.push({
        paymentId,
        status,
        expectedRequestedAtEpochMs: entry.requestedAtEpochMs,
        actualRequestedAtEpochMs: recorded?.requestedAtEpochMs ?? null,
        expected: amounts(entry),
        actual: recorded ? amounts(recorded) : null,
      });
    }
  }

  for (const [paymentId, recorded] of actual) {
    if (expected.has(paymentId)) continue;
    counts.UNEXPECTED++;
    differences.push({
      paymentId,
      status: 'UNEXPECTED',
      expectedRequestedAtEpochMs: null,
      actualRequestedAtEpochMs: recorded.requestedAtEpochMs,
      expected: null,
      actual: amounts(recorded),
    });
  }

  const expectedTotals = totals(expected);
  const actualTotals = totals(actual);
  return {
    date,
    timeZone: 'Asia/Seoul',
    currency: 'KRW',
    checkedAt: new Date(checkedAtEpochMs).toISOString(),
    graceSeconds,
    expected: { count: expected.size, ...amounts(expectedTotals) },
    actual: { count: actual.size, ...amounts(actualTotals) },
    expectedMinusActual: {
      count: expected.size - actual.size,
      ...amounts({ gross: expectedTotals.gross - actualTotals.gross, net: expectedTotals.net - actualTotals.net }),
    },
    counts,
    differences,
  };
}

async function request(base, path, options) {
  const response = await fetch(new URL(path, base), {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

async function main([command, value, graceArg, ...extra]) {
  if (extra.length || !value || !['report', 'replay'].includes(command)) {
    throw new Error('Usage: approval-settlement.mjs report YYYY-MM-DD [grace-seconds] | replay PAYMENT_ID');
  }
  const paymentUrl = process.env.PAYMENT_API_URL ?? 'http://127.0.0.1:8080';
  const settlementUrl = process.env.SETTLEMENT_API_URL ?? 'http://127.0.0.1:8081';
  const token = process.env.PAYMENT_WEBHOOK_REPLAY_TOKEN ?? 'local-dashboard-replay-token';
  const headers = { 'X-Webhook-Replay-Token': token };

  if (command === 'replay') {
    if (graceArg !== undefined || !paymentIdPattern.test(value) || BigInt(value) > 9223372036854775807n) {
      throw new Error('A valid payment ID is required');
    }
    const result = await request(paymentUrl, `${paymentPath}/${value}/replay`, { method: 'POST', headers });
    console.log(JSON.stringify({ paymentId: value, ...result }, null, 2));
    return;
  }

  const date = new Date(`${value}T00:00:00Z`);
  if (!datePattern.test(value) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error('A valid business date in YYYY-MM-DD format is required');
  }
  const grace = graceArg ?? '300';
  const graceSeconds = Number(grace);
  if (!/^\d+$/.test(grace) || !Number.isSafeInteger(graceSeconds * 1000)) {
    throw new Error('Grace must be a non-negative integer in seconds');
  }
  const checkedAt = Date.now();
  const actual = await request(settlementUrl, `${actualPath}?date=${value}`);
  const expected = await request(paymentUrl, `${paymentPath}?date=${value}`, { headers });
  const report = reconcile(value, expected, actual, graceSeconds, checkedAt);
  console.log(JSON.stringify(report, null, 2));
  if (report.differences.some(({ status }) => status !== 'PENDING')) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
