import test from 'node:test';
import assert from 'node:assert/strict';
import { configProblems, checkComposeConfig, startCheck } from '../scripts/check-production-env.mjs';
const base = { INSTANCE_ADMINS: 'operator@huddle.company' };
test('operator credentials, limits and handoff settings share check/start validation without values', () => {
  const cases = [
    [{ ADMIN_API_TOKEN: 'short-secret' }, 'PROD_ENV_ADMIN_API_TOKEN'],
    [{ ADMIN_API_READ_TOKEN: 'short-secret' }, 'PROD_ENV_ADMIN_API_READ_TOKEN'],
    [{ ADMIN_API_TOKEN: 'a'.repeat(32), ADMIN_API_READ_TOKEN: 'a'.repeat(32) }, 'PROD_ENV_ADMIN_API_TOKEN_CONFLICT'],
    [{ MAX_CONCURRENT_PARTICIPANTS: '0' }, 'PROD_ENV_LIMIT'],
    [{ WORKSPACE_UPLOAD_QUOTA_MB: '-1' }, 'PROD_ENV_LIMIT'],
    [{ WORKSPACE_SETTINGS_LINK_LABEL: 'Settings' }, 'PROD_ENV_WORKSPACE_SETTINGS_LINK_PAIR'],
    [{ WORKSPACE_SETTINGS_LINK_LABEL: 'Settings', WORKSPACE_SETTINGS_LINK_URL: 'http://settings.company/{workspaceId}' }, 'PROD_ENV_WORKSPACE_SETTINGS_LINK_URL'],
    [{ WORKSPACE_SETTINGS_LINK_LABEL: 'Settings', WORKSPACE_SETTINGS_LINK_URL: 'https://settings.company/{workspaceId}', WORKSPACE_SETTINGS_LINK_SECRET: 'short-secret' }, 'PROD_ENV_WORKSPACE_SETTINGS_LINK_SECRET'],
  ];
  for (const [extra, code] of cases) {
    const env = { ...base, ...extra };
    assert.ok(configProblems(env).some(p => p.code === code), code);
    const lines = []; assert.equal(startCheck(env, line => lines.push(line)), false);
    assert.ok(lines.some(line => line.includes(code)), code);
    assert.ok(!lines.join('\n').includes('short-secret'));
  }
  assert.deepEqual(configProblems({ ...base, ADMIN_API_READ_TOKEN: 'r'.repeat(32) }), []);
});
test('Compose operator API exposure requires loopback published bindings', () => {
  for (const host_ip of ['0.0.0.0', '::', '', '192.0.2.4']) {
    const result = checkComposeConfig({ services: { app: { environment: base, ports: [{ target: 3000, published: '3000', host_ip }] } } });
    assert.ok(result.invalid.some(p => p.code === 'PROD_ENV_ADMIN_API_BIND_ADDRESS'), host_ip);
  }
  for (const host_ip of ['127.0.0.1', '::1']) {
    assert.equal(checkComposeConfig({ services: { app: { environment: base, ports: [{ target: 3000, published: '3000', host_ip }] } } }).invalid.length, 0);
  }
});

test('public placeholder operator credentials and handoff signing keys stop startup',()=>{
 const placeholder='replace-with-a-random-private-credential-at-least-32-characters';
 for(const name of ['ADMIN_API_TOKEN','ADMIN_API_READ_TOKEN','WORKSPACE_SETTINGS_LINK_SECRET']){
  const lines=[],settings=name==='WORKSPACE_SETTINGS_LINK_SECRET'?{WORKSPACE_SETTINGS_LINK_LABEL:'Settings',WORKSPACE_SETTINGS_LINK_URL:'https://settings.company/{workspaceId}'}:{};
  assert.equal(startCheck({...base,...settings,[name]:placeholder},line=>lines.push(line)),false,name);
  assert.ok(lines.some(line=>line.includes('PROD_ENV_PLACEHOLDER')));assert.ok(lines.every(line=>!line.includes(placeholder)));
 }
});
