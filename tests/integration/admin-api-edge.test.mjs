import test from 'node:test';
// Explicit integration lane: also run by make test-admin-api-edge in required CI.
// Docker is mandatory; failures are never skipped or converted to success.
test('real Caddy denies normalized operator paths without upstream hits', async () => {
  await import('../../scripts/test-admin-api-edge.mjs');
});
