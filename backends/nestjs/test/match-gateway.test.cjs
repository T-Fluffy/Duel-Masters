const test = require('node:test');
const assert = require('node:assert/strict');
const { BadRequestException } = require('@nestjs/common');
const { MatchGateway } = require('../dist/matches/match.gateway.js');

function createClient() {
  const emitted = [];
  return {
    client: {
      id: 'socket-test',
      data: { userId: 'b582476e-72c2-42f3-a96b-34e54d92172a' },
      emit: (...args) => emitted.push(args),
    },
    emitted,
  };
}

test('successful Socket.IO actions return an acknowledgement envelope', async () => {
  const matches = {
    performActionWithResult: async () => ({
      deliveries: [],
      privateResult: {
        kind: 'ShieldPeek',
        card: { id: 'private-shield', name: 'Private Shield' },
      },
    }),
  };
  const gateway = new MatchGateway(matches, {});
  const { client, emitted } = createClient();

  const acknowledgement = await gateway.action(client, {
    type: 'ActivateTapAbilityShield',
    actionId: 'shield-peek-ack-test',
    creatureIndex: 0,
    shieldIndex: 1,
  });

  assert.deepEqual(acknowledgement, {
    ok: true,
    privateResult: {
      kind: 'ShieldPeek',
      card: { id: 'private-shield', name: 'Private Shield' },
    },
  });
  assert.deepEqual(emitted, []);
});

test('rejected Socket.IO actions return an error acknowledgement instead of null', async () => {
  const matches = {
    performActionWithResult: async () => {
      throw new BadRequestException('The action is not legal right now.');
    },
  };
  const gateway = new MatchGateway(matches, {});
  const { client, emitted } = createClient();

  const acknowledgement = await gateway.action(client, {
    type: 'SummonCreature',
    actionId: 'rejected-action-ack-test',
    handIndex: 0,
  });

  assert.deepEqual(acknowledgement, {
    ok: false,
    error: 'The action is not legal right now.',
  });
  assert.deepEqual(emitted, [
    ['ReceiveActionError', 'The action is not legal right now.'],
  ]);
});
