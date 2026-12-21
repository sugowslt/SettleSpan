import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { businessDateForInstant, readSettlementReport } from './approval-settlement.mjs';

const project = 'settlespan-cancel-check-' + randomUUID().slice(0, 8);
const token = randomUUID();
const paymentUrl = 'http://127.0.0.1:18080';
const settlementUrl = 'http://127.0.0.1:18081';
const topic = 'payment-cancellation-settlement.v1';
const group = 'payment-cancellation-settlement-v1';
const apps = [];

function compose(...args) {
  return execFileSync('docker', ['compose', '-p', project, '-f', 'compose.approval-settlement.yaml',
    '-f', 'compose.cancellation-check.yaml', ...args],
    { encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'inherit'] });
}

function kafka(tool, ...args) {
  return compose('exec', '-T', 'kafka', '/opt/kafka/bin/kafka-' + tool + '.sh',
    '--bootstrap-server', 'kafka:9092', ...args);
}

async function start(jar, port, properties) {
  // Do not inherit payment credentials, profiles or database settings from the host.
  const env = Object.fromEntries(['PATH', 'JAVA_HOME', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']
    .filter(name => process.env[name]).map(name => [name, process.env[name]]));
  const app = spawn('java', ['-jar', jar], {
    env: { ...env, SERVER_PORT: String(port), SERVER_ADDRESS: '127.0.0.1',
      KAFKA_BOOTSTRAP_SERVERS: '127.0.0.1:19092', ...properties },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  apps.push(app);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Startup timeout: ' + jar)), 90000);
    let tail = '';
    app.stdout.setEncoding('utf8').on('data', chunk => {
      tail = (tail + chunk).slice(-3000);
      if (/Started \S+ in [\d.]+ seconds/.test(tail)) {
        clearTimeout(timer);
        resolve();
      }
    });
    app.once('error', error => { clearTimeout(timer); reject(error); });
    app.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(jar + ' exited: ' + code + '\n' + tail));
    });
  });
}

async function api(path, status, body, headers = {}, method = 'POST') {
  const result = await fetch(paymentUrl + '/api/v1/' + path, {
    method,
    redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  assert.equal(result.status, status, path + ': HTTP ' + result.status);
  return result.json();
}

async function verifyLedgers(date, expectedCount) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const reports = [];
    for (const kind of ['approval', 'adjustment']) {
      reports.push(await readSettlementReport({ date, kind, paymentUrl, settlementUrl, token, graceSeconds: 0 }));
    }
    const [approval, adjustments] = reports;
    if (reports.every(report => report.differences.length === 0) &&
        approval.counts.MATCHED === 1 && adjustments.counts.MATCHED === expectedCount) {
      assert.equal(approval.actual.settlementAmount, '9700.00');
      assert.equal(adjustments.actual.settlementAmount, ['0.00', '-2910.00', '-9700.00'][expectedCount]);
      return;
    }
    if (attempt === 59) throw new Error(JSON.stringify(reports));
    await wait(500);
  }
}

async function verifyDelivery(finalId) {
  const records = kafka('console-consumer', '--topic', topic, '--partition', '0', '--offset', 'earliest',
    '--max-messages', '3', '--timeout-ms', '15000').trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(records.length, 3);
  assert.notEqual(records[0].cancellationId, finalId);
  assert.equal(records[1].cancellationId, finalId);
  assert.deepEqual(records[2], records[1]);
  // Broker acknowledgement alone does not prove that redelivery reached the consumer.
  for (let attempt = 0; attempt < 8; attempt++) {
    const offsets = kafka('consumer-groups', '--describe', '--group', group);
    const row = offsets.split('\n').map(line => line.trim().split(/\s+/))
      .find(([name, stream]) => name === group && stream === topic);
    if (row?.[3] === '3') {
      assert.deepEqual(row.slice(2, 6), ['0', '3', '3', '0']);
      assert.equal(kafka('get-offsets', '--topic', topic + '-dlt').trim(), topic + '-dlt:0:0');
      return;
    }
    await wait(1000);
  }
  throw new Error('Consumer has not committed all three cancellation records');
}

async function run() {
  const orderId = Date.now();
  const date = businessDateForInstant(orderId);
  const key = () => ({ 'Idempotency-Key': randomUUID() });
  const { id } = await api('payments', 201, { orderId, idempotencyKey: randomUUID(), amount: 10000, method: 'CARD' });
  await api('payments/' + id + '/approve', 200, undefined, key());
  await verifyLedgers(date, 0);
  await api('payments/' + id + '/cancel', 200, { cancelAmount: 3000 }, key());
  await verifyLedgers(date, 1);

  const webhook = { eventType: 'PAYMENT_STATUS_CHANGED', createdAt: new Date().toISOString(),
    data: { orderId: String(orderId), status: 'CANCELED' } };
  const transmission = { 'tosspayments-webhook-transmission-id': randomUUID() };
  for (const result of ['PROCESSED_CANCELED', 'DUPLICATE']) {
    assert.equal((await api('webhooks/toss/payments', 200, webhook, transmission)).result, result);
  }
  assert.equal(businessDateForInstant(Date.now()), date, 'Seoul date changed; rerun the same-day scenario');
  await verifyLedgers(date, 2);
  const path = 'internal/approval-settlements/adjustments';
  const headers = { 'X-Webhook-Replay-Token': token };
  const entries = await api(path + '?date=' + date, 200, undefined, headers, 'GET');
  const final = entries.find(row => row.grossAmount === '-7000.00');
  assert.equal(final?.settlementAmount, '-6790.00');
  assert.equal(final.paymentId, String(id));
  await api(path + '/' + final.cancellationId + '/replay', 202, undefined, headers);
  await verifyDelivery(final.cancellationId);
  await verifyLedgers(date, 2);
  console.log('PASS: approval 9700, adjustments -2910 and -6790, net 0; three records consumed, DLT 0, differences 0');
}

try {
  console.log('Starting', project);
  try {
    compose('up', '-d', '--pull', 'never', '--wait', '--wait-timeout', '135');
  } catch (error) {
    console.error(compose('logs', '--tail', '15', 'kafka'));
    throw error;
  }
  await start('project2/app/build/libs/order-settlement-async-0.0.1-SNAPSHOT.jar', 18081, {
    SPRING_PROFILES_ACTIVE: 'prod,approval-settlement',
    DB_URL: 'jdbc:mysql://127.0.0.1:13307/approval_settlement',
    DB_USERNAME: 'settlement', DB_PASSWORD: 'local-settlement',
  });
  await start('project1/build/libs/kotlin-payment-core-api-0.0.1-SNAPSHOT.jar', 18080, {
    SPRING_PROFILES_ACTIVE: 'approval-settlement', PAYMENT_GATEWAY_PROVIDER: 'local',
    PAYMENT_IDEMPOTENCY_REDIS_ENABLED: 'false', PAYMENT_WEBHOOK_REPLAY_TOKEN: token,
  });
  await run();
} finally {
  for (const app of apps) {
    if (app.exitCode === null && app.signalCode === null && app.pid) {
      const exited = once(app, 'exit');
      app.kill();
      await exited;
    }
  }
  compose('down');
}
