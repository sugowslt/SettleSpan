import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const paymentPath = '/api/v1/internal/approval-settlements';
const actualPath = '/api/v1/approval-settlements';
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const seoulDate = new Intl.DateTimeFormat('en', {
  timeZone: 'Asia/Seoul', calendar: 'iso8601', numberingSystem: 'latn',
  year: 'numeric', month: '2-digit', day: '2-digit',
});

export function businessDateForInstant(epochMs) {
  if (!Number.isSafeInteger(epochMs) || epochMs <= 0 || !Number.isFinite(new Date(epochMs).getTime())) {
    throw new Error('Invalid ledger business date');
  }
  const parts = Object.fromEntries(seoulDate.formatToParts(epochMs).map(({ type, value }) => [type, value]));
  return parts.year.padStart(4, '0') + '-' + parts.month + '-' + parts.day;
}
const idPattern = /^[1-9]\d{0,18}(?![\s\S])/;
const amountPattern = /^(-?)(0|[1-9]\d{0,15})(?:\.(\d{1,2}))?$/;
const validId = id => typeof id === 'string' && idPattern.test(id) && BigInt(id) <= 9223372036854775807n;

function inCents(amount) {
  const parts = typeof amount === 'string' && amountPattern.exec(amount);
  if (!parts || parts[0] !== amount) throw new Error('Invalid ledger amount');
  const [, sign, whole, fraction = ''] = parts;
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  return sign ? -cents : cents;
}

function asAmount(cents) {
  const digits = (cents < 0n ? -cents : cents).toString().padStart(3, '0');
  return `${cents < 0n ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

function ledgerById(rows, idField, date) {
  if (!Array.isArray(rows)) throw new Error('Invalid ledger response');
  const byId = new Map();
  for (const row of rows) {
    const id = row[idField];
    if (!validId(row.paymentId) || !validId(id) ||
        !Number.isSafeInteger(row.requestedAtEpochMs) || row.currency !== 'KRW' ||
        byId.has(id)) {
      throw new Error('Invalid or duplicate ledger entry');
    }
    if (businessDateForInstant(row.requestedAtEpochMs) !== date) {
      throw new Error('Invalid ledger business date');
    }
    const gross = inCents(row.grossAmount);
    const net = inCents(row.settlementAmount);
    if (idField === 'cancellationId' ? gross >= 0n || net > 0n || net < gross : gross <= 0n || net < 0n || net > gross) {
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
  const expected = ledgerById(expectedRows, idField, date);
  const actual = ledgerById(actualRows, idField, date);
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

async function request(base, path, options, transport = {}) {
  const { fetchImpl = fetch, signal, timeoutMs = 15000, maxResponseBytes } = transport;
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetchImpl(new URL(path, base), {
    ...options,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  // The two ledger APIs return a whole business day, not pages. A valid JSON
  // subset can silently hide an unresolved adjustment or suggest a false replay.
  const ranged = response.headers.has('content-range');
  if (!response.ok || (options.method === 'GET' && (response.status !== 200 || ranged))) {
    await response.body?.cancel();
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    throw new Error(`Incomplete ledger response: ${path} (HTTP ${response.status}${ranged ? ', Content-Range' : ''})`);
  }
  if (maxResponseBytes === undefined) return response.json();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) throw new Error('Ledger response limit exceeded');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

// Read-only path shared by the CLI and monitor. Fetch actual first so a newly
// created expected entry cannot be mistaken for an unexpected actual entry.
export async function readSettlementReport({
  date, kind = 'approval', paymentUrl = 'http://127.0.0.1:8080',
  settlementUrl = 'http://127.0.0.1:8081', token = 'local-dashboard-replay-token',
  graceSeconds = 300, checkedAtEpochMs = Date.now(), maxEntries, includeIdDigests = false, ...transport
}) {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!datePattern.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error('A valid business date in YYYY-MM-DD format is required');
  }
  if (!['approval', 'adjustment'].includes(kind)) throw new Error('Invalid ledger kind');
  if (!Number.isSafeInteger(graceSeconds * 1000) || graceSeconds < 0) throw new Error('Invalid grace');
  const suffix = kind === 'adjustment' ? '/adjustments' : '';
  const actual = await request(settlementUrl, `${actualPath}${suffix}?date=${date}`, { method: 'GET' }, transport);
  const expected = await request(paymentUrl, `${paymentPath}${suffix}?date=${date}`, {
    method: 'GET', headers: { 'X-Webhook-Replay-Token': token },
  }, transport);
  if (maxEntries !== undefined && (!Array.isArray(actual) || !Array.isArray(expected) ||
      actual.length > maxEntries || expected.length > maxEntries)) throw new Error('Ledger entry limit exceeded');
  const idField = kind === 'adjustment' ? 'cancellationId' : 'paymentId';
  const report = reconcile(date, expected, actual, graceSeconds, checkedAtEpochMs, idField);
  if (includeIdDigests) {
    const digest = rows => createHash('sha256').update(JSON.stringify(rows.map(row => row[idField]).sort())).digest('hex');
    report.expected.idDigest = digest(expected);
    report.actual.idDigest = digest(actual);
  }
  return report;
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
  const report = await readSettlementReport({ date: value, kind: adjustment ? 'adjustment' : 'approval',
    paymentUrl, settlementUrl, token, graceSeconds });
  console.log(JSON.stringify(report, null, 2));
  if (report.differences.some(({ status }) => status !== 'PENDING')) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
