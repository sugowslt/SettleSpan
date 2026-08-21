import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const port = Number(process.env.VERIFY_PORT || 4174);
const baseUrl = `http://127.0.0.1:${port}`;

const pages = [
  { path: '/docs/showcase.html', marker: 'Kotlin Backend Workspace' },
  { path: '/docs/project1-viewer.html', marker: '75 tests' },
  { path: '/docs/project2-viewer.html', marker: '13 tests passed' },
  { path: '/docs/project3-viewer.html', marker: 'false positive 0 / 100' },
];

const server = spawn(process.execPath, ['server.js', 'docs/showcase.html'], {
  cwd: rootDir,
  env: { ...process.env, PORT: String(port) },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let serverOutput = '';
server.stdout.on('data', (chunk) => {
  serverOutput += chunk;
});
server.stderr.on('data', (chunk) => {
  serverOutput += chunk;
});

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitUntilReady() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (server.exitCode !== null) {
      throw new Error(`showcase server exited early\n${serverOutput.trim()}`);
    }

    try {
      const response = await fetch(`${baseUrl}/`, { redirect: 'follow' });
      if (response.ok) return;
    } catch {
      // The server may still be binding the port.
    }

    await delay(250);
  }

  throw new Error(`showcase server did not become ready at ${baseUrl}`);
}

async function verifyPages() {
  await waitUntilReady();

  for (const page of pages) {
    const response = await fetch(`${baseUrl}${page.path}`);
    const body = await response.text();

    if (!response.ok) {
      throw new Error(`${page.path} returned HTTP ${response.status}`);
    }
    if (!body.includes(page.marker)) {
      throw new Error(`${page.path} is missing marker: ${page.marker}`);
    }

    console.log(`PASS ${page.path} (${response.status})`);
  }
}

try {
  await verifyPages();
} finally {
  if (server.exitCode === null) {
    server.kill();
    await Promise.race([once(server, 'exit'), delay(2_000)]);
  }
}
