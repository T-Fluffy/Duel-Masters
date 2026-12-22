const test = require('node:test');
const assert = require('node:assert/strict');
const { AuthService } = require('../dist/auth/auth.service.js');

const dotnetPbkdf2Hash =
  'ABEiM0RVZneImaq7zN3u/w==.KggP3tziE5NKkegULS63FlvpScKVYSzkt9h76QriCLY=';

test('verifies the existing .NET PBKDF2-SHA256 password format', async () => {
  assert.equal(
    await AuthService.verifyPassword('correct horse battery staple', dotnetPbkdf2Hash),
    true,
  );
  assert.equal(
    await AuthService.verifyPassword('incorrect password', dotnetPbkdf2Hash),
    false,
  );
});

test('rejects malformed or non-canonical stored password hashes', async () => {
  assert.equal(await AuthService.verifyPassword('password', 'not-a-hash'), false);
  assert.equal(await AuthService.verifyPassword('password', 'AA==.AA=='), false);
  assert.equal(
    await AuthService.verifyPassword(
      'password',
      'ABEiM0RVZneImaq7zN3u/w==.KggP3tziE5NKkegULS63FlvpScKVYSzkt9h76QriCLY',
    ),
    false,
  );
});

test('new password hashes preserve the .NET salt.digest representation', async () => {
  const hash = await AuthService.hashPassword('new password');
  assert.match(hash, /^[A-Za-z0-9+/]{22}==\.[A-Za-z0-9+/]{43}=$/);
  assert.equal(await AuthService.verifyPassword('new password', hash), true);
});
