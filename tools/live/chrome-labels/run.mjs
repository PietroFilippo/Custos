#!/usr/bin/env node
// The signed-in label test for Chrome. Builds the test extension, then waits on
// this PC for its results, which go to artifacts/chrome-labels/results.jsonl.
//
//   node tools/live/chrome-labels/run.mjs          build, and receive the results
//   node tools/live/chrome-labels/run.mjs receive  only receive (an extension built before keeps working)
//   node tools/live/chrome-labels/analyse.mjs      say what the results mean
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTest, root } from './build.mjs';

export function receive({ folder, port, token, onFinish = () => {} }) {
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'results.jsonl');
  const allowed = request => {
    const given = Buffer.from(String(request.headers['x-custos-token'] || '')), right = Buffer.from(token);
    return given.length === right.length && timingSafeEqual(given, right);
  };
  const server = createServer(async (request, response) => {
    const answer = (status, body = {}) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (request.method !== 'POST' || !allowed(request)) return answer(403);
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) return answer(413);
      chunks.push(chunk);
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (request.url === '/entries' && Array.isArray(body.entries)) appendFileSync(file, body.entries.map(entry => JSON.stringify(entry) + '\n').join(''));
      else if (request.url === '/finish') onFinish(file);
      else return answer(404);
      answer(200, { ok: true });
    } catch (error) {
      answer(400, { error: String(error.message) });
    }
  });
  // Only this PC can reach it.
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folder = path.join(root, 'artifacts', 'chrome-labels');
  const extension = path.join(folder, 'extension'), tokenFile = path.join(folder, 'token.txt'), finished = path.join(folder, 'finished.txt');
  const port = 47331;
  mkdirSync(folder, { recursive: true });
  if (!existsSync(tokenFile)) writeFileSync(tokenFile, randomBytes(24).toString('hex'));
  const token = readFileSync(tokenFile, 'utf8').trim();
  if (process.argv[2] !== 'receive') {
    const results = path.join(folder, 'results.jsonl');
    if (existsSync(results)) renameSync(results, path.join(folder, `results-before-${new Date().toISOString().slice(0, 19).replaceAll(':', '-')}.jsonl`));
    rmSync(finished, { force: true });
    buildTest({ out: extension, port, token });
    console.log('Test extension: ' + extension);
  }
  await receive({ folder, port, token, onFinish: file => {
    writeFileSync(finished, new Date().toISOString() + '\n');
    console.log('Finished. Results: ' + file);
    setTimeout(() => process.exit(0), 5 * 60 * 1000); // late notes still get in
  } });
  writeFileSync(path.join(folder, 'receiver.json'), JSON.stringify({ pid: process.pid, port, since: new Date().toISOString() }));
  console.log(`Waiting for results on 127.0.0.1:${port} (stops by itself five minutes after the test is finished, at the latest after three days)`);
  setTimeout(() => process.exit(0), 3 * 24 * 60 * 60 * 1000);
}
