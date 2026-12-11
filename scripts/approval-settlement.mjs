import { pathToFileURL } from 'node:url';

const paymentPath = '/api/v1/internal/approval-settlements';
const actualPath = '/api/v1/approval-settlements';
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const idPattern = /^[1-9]\d{0,18}$/;
const amountPattern = /^(-?)(\d+)(?:\.(\d{1,2}))?$/;
const validId = id => typeof id === 'string' && idPattern.test(id) && BigInt(id) <= 9223372036854775807n;

function inCents(amount) {
  const parts = typeof amount === 'string' && amountPattern.exec(amount);
  if (!parts) throw new Error('Invalid ledger amount');
  const [, sign, whole, fraction = ''] = parts;
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  return sign ? -cents : cents;
}

function asAmount(cents) {
  const digits = (cents < 0n ? -cents : cents).toString().padStart(3, '0');
  return `${cents < 0n ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

function ledgerById(rows, idField) {
  if (!Array.isArray(rows)) throw new Error('Invalid ledger response');
  const byId = new Map();
  for (const row of rows) {
    const id = row[idField];
    if (!validId(row.paymentId) || !validId(id) ||
        !Number.isSafeInteger(row.requestedAtEpochMs) || row.currency !== 'KRW' ||
        byId.has(id)) {
      throw new Error('Invalid or duplicate ledger entry');
    }
    const gross = inCents(row.grossAmount);
    const net = inCents(row.settlementAmount);
    if (idField === 'cancellationId' ? gross >= 0n || net > 0n || net < gross : gross < 0n || net < 0n) {
      throw new Error('Invalid ledger amount');
    }
    byId.set(id, { ...row, gross, net });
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

export function reconcile(date, expectedRows, actualRows, graceSeconds, checkedAtEpochMs, idField = 'paymentId') {
  const expected = ledgerById(expectedRows, idField);
  const actual = ledgerById(actualRows, idField);
  const counts = {
    MATCHED: 0,
    PENDING: 0,
    MISSING: 0,
    AMOUNT_MISMATCH: 0,
    TIMESTAMP_MISMATCH: 0,
    UNEXPECTED: 0,
  };
  if (idField === 'cancellationId') counts.PAYMENT_MISMATCH = 0;
  const differences = [];

  for (const [id, entry] of expected) {
    const recorded = actual.get(id);
    let status = 'MATCHED';
    if (!recorded) {
      status = checkedAtEpochMs - entry.requestedAtEpochMs < graceSeconds * 1000 ? 'PENDING' : 'MISSING';
    } else if (entry.paymentId !== recorded.paymentId) {
      status = 'PAYMENT_MISMATCH';
    } else if (entry.gross !== recorded.gross || entry.net !== recorded.net) {
      status = 'AMOUNT_MISMATCH';
    } else if (entry.requestedAtEpochMs !== recorded.requestedAtEpochMs) {
      status = 'TIMESTAMP_MISMATCH';
    }
    counts[status]++;
    if (status !== 'MATCHED') {
      differences.push({
        [idField]: id,
        ...(idField === 'cancellationId' && { paymentId: entry.paymentId }),
        ...(status === 'PAYMENT_MISMATCH' && { actualPaymentId: recorded.paymentId }),
        status,
        expectedRequestedAtEpochMs: entry.requestedAtEpochMs,
        actualRequestedAtEpochMs: recorded?.requestedAtEpochMs ?? null,
        expected: amounts(entry),
        actual: recorded ? amounts(recorded) : null,
      });
    }
  }

  for (const [id, recorded] of actual) {
    if (expected.has(id)) continue;
    counts.UNEXPECTED++;
    differences.push({
      [idField]: id,
      ...(idField === 'cancellationId' && { paymentId: recorded.paymentId }),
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
  if (extra.length || !value || !['report', 'replay', 'report-adjustments', 'replay-adjustment'].includes(command)) {
    throw new Error('Usage: approval-settlement.mjs report|report-adjustments YYYY-MM-DD [grace-seconds] | replay PAYMENT_ID | replay-adjustment CANCELLATION_ID');
  }
  const paymentUrl = process.env.PAYMENT_API_URL ?? 'http://127.0.0.1:8080';
  const settlementUrl = process.env.SETTLEMENT_API_URL ?? 'http://127.0.0.1:8081';
  const token = process.env.PAYMENT_WEBHOOK_REPLAY_TOKEN ?? 'local-dashboard-replay-token';
  const headers = { 'X-Webhook-Replay-Token': token };
  const adjustment = command === 'report-adjustments' || command === 'replay-adjustment';
  const suffix = adjustment ? '/adjustments' : '';
  const idField = adjustment ? 'cancellationId' : 'paymentId';

  if (command === 'replay' || command === 'replay-adjustment') {
    if (graceArg !== undefined || !validId(value)) {
      throw new Error(adjustment ? 'A valid cancellation ID is required' : 'A valid payment ID is required');
    }
    const result = await request(paymentUrl, `${paymentPath}${suffix}/${value}/replay`, { method: 'POST', headers });
    console.log(JSON.stringify({ [idField]: value, ...result }, null, 2));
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
  const actual = await request(settlementUrl, `${actualPath}${suffix}?date=${value}`);
  const expected = await request(paymentUrl, `${paymentPath}${suffix}?date=${value}`, { headers });
  const report = reconcile(value, expected, actual, graceSeconds, checkedAt, idField);
  console.log(JSON.stringify(report, null, 2));
  if (report.differences.some(({ status }) => status !== 'PENDING')) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
