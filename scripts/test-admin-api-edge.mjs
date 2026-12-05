// A real Caddy container and local upstream hit counter. Docker is required.
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { readFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
const exec = promisify(execFile);
const docker = (...args) => exec('docker', args, { timeout: 120_000, maxBuffer: 1024 * 1024 });
const directory = await mkdtemp(path.join(tmpdir(), 'huddle-edge-'));
const name = `huddle-edge-${randomUUID()}`;
let hits = 0;
const upstream = createServer((_req, res) => { hits++; res.end('upstream'); });
await new Promise(resolve => upstream.listen(0, '0.0.0.0', resolve));
try {
  const source = await readFile(new URL('../Caddyfile', import.meta.url), 'utf8');
  const config = source.replace('{$APP_DOMAIN}', ':8080').replace('{$LIVEKIT_DOMAIN}', ':8081')
    // replaceAll: the app host names its upstream twice (the update probe and the normal route).
    .replaceAll('app:3000', `host.docker.internal:${upstream.address().port}`)
    .replace('livekit:7880', `host.docker.internal:${upstream.address().port}`);
  await writeFile(path.join(directory, 'Caddyfile'), config);
  await mkdir(path.join(directory, 'data'));
  await docker('run', '--detach', '--rm', '--name', name, '--add-host', 'host.docker.internal:host-gateway', '-p', '127.0.0.1::8080', '-p', '127.0.0.1::8082', '-v', `${directory}/Caddyfile:/etc/caddy/Caddyfile:ro`, '-v', `${directory}/data:/data:ro`, 'caddy:2.11.2-alpine');
  const { stdout } = await docker('port', name, '8080/tcp');
  const port = Number(stdout.trim().split(':').at(-1));
  const send = (url, method = 'GET') => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: url, method }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.setTimeout(5000, () => req.destroy(new Error('EDGE_TIMEOUT'))); req.end();
  });
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    try { if (await send('/health') === 200) { ready = true; break; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.ok(ready, 'Caddy must become ready');
  let denied = 0;
  for (const url of ['/api/admin', '/api/admin/', '/api/admin/v1/workspace-history', '/api/admin/v1/workspace-history/fixture', '/api/admin/v1/install', '/API/admin/v1/install', '/api//admin/v1/install', '/api/%61dmin/v1/install', '/api/other/../admin/v1/install', '/api/./admin/v1/install', '/api/admin%2fv1/install']) {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      const before = hits;
      assert.equal(await send(url, method), 404, `${method} ${url}`);
      assert.equal(hits, before, `${method} ${url} must never reach upstream`);
      denied++;
    }
  }
  for (const url of ['/', '/login', '/api/health', '/api/administrator']) {
    const before = hits; assert.equal(await send(url), 200); assert.equal(hits, before + 1);
  }
  // Reload the complete configuration after an operator adds a persistent site.
  await mkdir(path.join(directory, 'data', 'sites-enabled'));
  await writeFile(path.join(directory, 'data', 'sites-enabled', 'fixture.caddy'), ':8082 {\n\trespond "operator-managed-site"\n}\n');
  await docker('exec', name, 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile');
  const importedPort = Number((await docker('port', name, '8082/tcp')).stdout.trim().split(':').at(-1));
  const beforeImport = hits;
  const imported = await fetch(`http://127.0.0.1:${importedPort}/`);
  assert.equal(imported.status, 200);
  assert.equal(await imported.text(), 'operator-managed-site');
  assert.equal(await send('/api/admin/v1/install'), 404, 'imported sites preserve the app API boundary');
  assert.equal(hits, beforeImport, 'imported response and denied app request never reach upstream');
  console.log(`Caddy isolation passed: ${denied} denied requests never reached upstream; four public controls did; missing-directory and populated site imports worked.`);
} finally {
  await docker('rm', '-f', name).catch(() => {});
  await new Promise(resolve => upstream.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
