const test = require('node:test');
const assert = require('node:assert/strict');
const { AuthRateLimitGuard } = require('../dist/auth/auth-rate-limit.guard.js');

function requestContext(ip) {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ ip, socket: { remoteAddress: ip } }),
    }),
  };
}

test('limits auth requests to ten per minute per client IP', () => {
  const guard = new AuthRateLimitGuard();
  const firstIp = requestContext('192.0.2.10');
  const secondIp = requestContext('192.0.2.11');

  for (let request = 0; request < 10; request += 1) {
    assert.equal(guard.canActivate(firstIp), true);
  }
  assert.throws(
    () => guard.canActivate(firstIp),
    (error) => error.getStatus() === 429,
  );
  assert.equal(guard.canActivate(secondIp), true);
});
