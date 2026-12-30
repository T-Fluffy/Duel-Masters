const test = require('node:test');
const assert = require('node:assert/strict');
const { MatchService } = require('../dist/matches/match-service.js');
const { Card, CardInstance } = require('../dist/game/model.js');

const hostId = 'c0d26c34-a706-44fe-9d0d-c70d57a41cbc';
const joinerId = 'b582476e-72c2-42f3-a96b-34e54d92172a';
const hostDeckId = '0bdf8307-f55b-45d2-8e29-9275fd95e5c1';
const joinerDeckId = '182c8496-67b0-4623-8fc7-c78fbdcbe740';

function catalogRows(count = undefined) {
  return Array.from({ length: 10 }, (_, index) => ({
    id: `VANILLA-${index}`,
    name: `Vanilla ${index}`,
    civilization: 'Fire',
    cardType: 'Creature',
    manaCost: 1,
    power: 1000,
    race: '',
    keywords: [],
    rulesData: {
      evolutionOf: '',
      effects: [],
      tapAbilities: [],
      crewCivilization: null,
    },
    count,
  }));
}

function createDatabase() {
  const records = new Map();
  const rounds = new Map();
  const results = [];
  const decks = new Map([
    [hostDeckId, hostId],
    [joinerDeckId, joinerId],
  ]);
  const profiles = new Map();
  let snapshotWrites = 0;
  let failSnapshotWrite = false;

  const runQuery = async (text, values = []) => {
    if (text.includes('FROM decks d')) {
      return { rows: catalogRows(4), rowCount: 10 };
    }
    if (text.includes('FROM cards')) {
      return { rows: catalogRows(), rowCount: 10 };
    }
    if (text.includes('FROM decks WHERE id = $1')) {
      const owner = decks.get(values[0]);
      return { rows: owner ? [{ userId: owner }] : [], rowCount: owner ? 1 : 0 };
    }
    if (text.includes('INSERT INTO player_profiles')) {
      const [userId, nickname] = values;
      if (!profiles.has(userId)) {
        profiles.set(userId, {
          userId,
          nickname,
          rating: 1000,
          onlineWins: 0,
          onlineLosses: 0,
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('FROM player_profiles') && text.includes('FOR UPDATE')) {
      const rows = [values[0], values[1]]
        .map((userId) => profiles.get(userId))
        .filter(Boolean);
      return { rows, rowCount: rows.length };
    }
    if (text.includes('UPDATE player_profiles')) {
      assert.match(text, /THEN \$3::integer ELSE \$4::integer/);
      const [player1Id, player2Id, player1Rating, player2Rating, winnerId] = values;
      const player1 = profiles.get(player1Id);
      const player2 = profiles.get(player2Id);
      if (player1 && player2) {
        player1.rating = player1Rating;
        player2.rating = player2Rating;
        const winner = profiles.get(winnerId);
        const loser = winnerId === player1Id ? player2 : player1;
        winner.onlineWins += 1;
        loser.onlineLosses += 1;
        return { rows: [], rowCount: 2 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (text.includes('INSERT INTO match_records')) {
      const [code, hostUserId, hostName, hostDeckId, isBotMatch = false] = values;
      if (records.has(code)) {
        return { rows: [], rowCount: 0 };
      }
      records.set(code, {
        code,
        hostUserId,
        hostName,
        hostDeckId,
        joinerUserId: null,
        joinerName: '',
        joinerDeckId: null,
        snapshotJson: null,
        snapshotRevision: 0,
        winnerSide: null,
        finishedAtUtc: null,
        isRanked: false,
        isBotMatch,
      });
      return { rows: [{ code }], rowCount: 1 };
    }
    if (text.includes('UPDATE match_records') && text.includes('joiner_name =')) {
      const [joinerUserIdValue, joinerName, joinerDeckId, isRanked, snapshot, code] = values;
      const record = records.get(code);
      if (!record || record.joinerName !== '' || record.finishedAtUtc !== null) {
        return { rows: [], rowCount: 0 };
      }
      record.joinerUserId = joinerUserIdValue;
      record.joinerName = joinerName;
      record.joinerDeckId = joinerDeckId;
      record.isRanked = isRanked;
      record.snapshotJson = JSON.parse(snapshot);
      record.snapshotRevision = 1;
      return { rows: [{ code }], rowCount: 1 };
    }
    if (text.includes('UPDATE match_records') && text.includes('finished_at_utc = NULL')) {
      const [snapshot, revision, code, previousRevision] = values;
      const record = records.get(code);
      if (!record || record.snapshotRevision !== previousRevision) {
        return { rows: [], rowCount: 0 };
      }
      record.snapshotJson = JSON.parse(snapshot);
      record.snapshotRevision = revision;
      record.winnerSide = null;
      record.finishedAtUtc = null;
      snapshotWrites += 1;
      return { rows: [{ code }], rowCount: 1 };
    }
    if (text.includes('UPDATE match_records') && text.includes('snapshot_revision = $2')) {
      if (failSnapshotWrite) {
        failSnapshotWrite = false;
        throw new Error('Forced snapshot persistence failure.');
      }
      const [snapshot, revision, winnerSide, code, previousRevision] = values;
      const record = records.get(code);
      if (!record || record.snapshotRevision !== previousRevision) {
        return { rows: [], rowCount: 0 };
      }
      record.snapshotJson = JSON.parse(snapshot);
      record.snapshotRevision = revision;
      if (winnerSide !== null) {
        record.winnerSide = winnerSide;
        record.finishedAtUtc = new Date();
      }
      snapshotWrites += 1;
      return { rows: [{ code }], rowCount: 1 };
    }
    if (text.includes('INSERT INTO match_rounds')) {
      const [id] = values;
      rounds.set(id, { finished: false });
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('UPDATE match_rounds')) {
      const round = rounds.get(values[1]);
      if (round && !round.finished) {
        round.finished = true;
        return { rows: [{ id: values[1] }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (text.includes('SELECT id FROM match_rounds')) {
      const exists = rounds.has(values[0]);
      return { rows: exists ? [{ id: values[0] }] : [], rowCount: exists ? 1 : 0 };
    }
    if (text.includes('INSERT INTO duel_results')) {
      results.push(values);
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('FROM match_records WHERE code')) {
      const record = records.get(values[0]);
      return { rows: record ? [record] : [], rowCount: record ? 1 : 0 };
    }
    throw new Error(`Unexpected SQL in match test: ${text}`);
  };

  return {
    records,
    results,
    rounds,
    profiles,
    get snapshotWrites() {
      return snapshotWrites;
    },
    failNextSnapshotWrite() {
      failSnapshotWrite = true;
    },
    query: async (text, values) => (await runQuery(text, values)).rows,
    transaction: async (work) => work({ query: runQuery }),
  };
}

test('match service hosts, joins, persists actions once, and restores a seat after restart', async () => {
  const database = createDatabase();
  const service = new MatchService(database);
  service.markConnected('socket-host');
  service.markConnected('socket-joiner');

  const host = await service.hostMatch('socket-host', hostId, {
    yourName: 'Host',
    deckId: hostDeckId,
  });
  assert.match(host.matchCode, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(host.yourSide, 'Player1');

  const joined = await service.joinMatch('socket-joiner', joinerId, {
    matchCode: host.matchCode,
    yourName: 'Joiner',
    deckId: joinerDeckId,
  });
  assert.equal(joined.info.yourSide, 'Player2');
  assert.deepEqual(
    joined.deliveries.map((delivery) => delivery.state.yourSide).sort(),
    ['Player1', 'Player2'],
  );
  assert.equal(database.records.get(host.matchCode).snapshotRevision, 1);

  const started = await service.performAction('socket-host', {
    type: 'StartTurn',
    actionId: 'start-1',
  });
  assert.equal(started[0].state.phase, 'Draw');
  const snapshotWritesBeforeRetry = database.snapshotWrites;
  const retried = await service.performAction('socket-host', {
    type: 'StartTurn',
    actionId: 'start-1',
  });
  assert.equal(database.snapshotWrites, snapshotWritesBeforeRetry);
  assert.equal(retried[0].state.phase, 'Draw');

  await service.performAction('socket-host', {
    type: 'Draw',
    actionId: 'draw-1',
  });
  await service.performAction('socket-host', {
    type: 'Surrender',
    actionId: 'surrender-1',
  });
  assert.equal(database.records.get(host.matchCode).winnerSide, 'Player2');
  assert.equal(database.results.length, 2);
  assert.equal(database.profiles.get(hostId).rating, 984);
  assert.equal(database.profiles.get(hostId).onlineLosses, 1);
  assert.equal(database.profiles.get(joinerId).rating, 1016);
  assert.equal(database.profiles.get(joinerId).onlineWins, 1);
  await service.performAction('socket-host', {
    type: 'Surrender',
    actionId: 'surrender-1',
  });
  assert.equal(database.results.length, 2);
  assert.equal(database.profiles.get(joinerId).onlineWins, 1);

  service.disconnect('socket-joiner');
  const legacySnapshot = database.records.get(host.matchCode).snapshotJson;
  legacySnapshot.version = 1;
  delete legacySnapshot.rematchRequestedSides;
  const restartedService = new MatchService(database);
  restartedService.markConnected('socket-joiner-reconnected');
  const rejoined = await restartedService.rejoinMatch(
    'socket-joiner-reconnected',
    joinerId,
    { matchCode: host.matchCode, yourSide: 'Player2' },
  );
  assert.equal(rejoined.info.yourSide, 'Player2');
  assert.equal(rejoined.deliveries[0].state.isGameOver, true);
  assert.equal(rejoined.deliveries[0].state.winnerId, 'Player2');
});

test('match service rejects a duplicate room join and unauthorized post-restart seat claim', async () => {
  const database = createDatabase();
  const service = new MatchService(database);
  service.markConnected('socket-host');
  service.markConnected('socket-joiner');
  const host = await service.hostMatch('socket-host', hostId, { yourName: 'Host' });
  await service.joinMatch('socket-joiner', joinerId, {
    matchCode: host.matchCode,
    yourName: 'Joiner',
  });

  await assert.rejects(
    () => service.joinMatch('socket-third', null, { matchCode: host.matchCode }),
    /already full/,
  );

  const restartedService = new MatchService(database);
  restartedService.markConnected('socket-unauthorized');
  await assert.rejects(
    () => restartedService.rejoinMatch(
      'socket-unauthorized',
      null,
      { matchCode: host.matchCode, yourSide: 'Player1' },
    ),
    /authenticated owner/,
  );
});

test('hostMatch starts a vs-AI match and drives the bot turn', async () => {
  const database = createDatabase();
  const service = new MatchService(database);
  service.markConnected('socket-host');
  const host = await service.hostMatch('socket-host', hostId, {
    yourName: 'Host',
    vsAi: true,
  });
  assert.equal(database.records.get(host.matchCode).isBotMatch, true);
  assert.equal(host.opponentName, 'AI (Standard)');

  await service.performAction('socket-host', { type: 'StartTurn' });
  await service.performAction('socket-host', { type: 'Draw' });
  await service.performAction('socket-host', { type: 'EndMainPhase' });
  await service.performAction('socket-host', { type: 'EndTurn' });
  const state = service.markConnected && await service.rejoinMatch(
    'socket-host',
    hostId,
    { matchCode: host.matchCode, yourSide: 'Player1' },
  );
  assert.equal(state.deliveries[0].state.activeSide, 'Player1');
});

test('targeted summon and spell actions require an explicit target', async () => {
  const service = new MatchService(createDatabase());
  service.markConnected('socket-host');
  const host = await service.hostMatch('socket-host', hostId, {
    yourName: 'Host',
    vsAi: true,
  });
  await service.performAction('socket-host', { type: 'StartTurn' });
  await service.performAction('socket-host', { type: 'Draw' });

  await assert.rejects(
    () => service.performAction('socket-host', {
      type: 'SummonCreatureTargeted',
      handIndex: 0,
    }),
    /targetSide and targetIndex are required/,
  );
  await assert.rejects(
    () => service.performAction('socket-host', {
      type: 'CastSpellTargeted',
      handIndex: 0,
    }),
    /targetSide and targetIndex are required/,
  );
  await assert.rejects(
    () => service.performAction('socket-host', {
      type: 'ActivateTapAbilityTargeted',
      creatureIndex: 0,
    }),
    /targetSide and targetIndex are required/,
  );
  await assert.rejects(
    () => service.performAction('socket-host', {
      type: 'ActivateTapAbilityScry',
      creatureIndex: 0,
    }),
    /creature index is out of range/,
  );
  await assert.rejects(
    () => service.performAction('socket-host', {
      type: 'SubmitScryOrder',
      orderedScryIds: ['not-a-scry-token'],
    }),
    /Each scry token must identify a card/,
  );
  await assert.rejects(
    () => service.performAction('socket-host', {
      type: 'AttackDecisionAccept',
      shieldIndices: [],
    }),
    /There is no pending attack-decision choice/,
  );
  await assert.rejects(
    () => service.performAction('socket-host', {
      type: 'AttackDecisionAcceptTargeted',
      targetSide: 'Player2',
      targetIndex: 0,
    }),
    /pending attack choice is not a destroy choice/,
  );

  const state = await service.rejoinMatch('socket-host', hostId, {
    matchCode: host.matchCode,
    yourSide: 'Player1',
  });
  assert.equal(state.deliveries[0].state.phase, 'Main');
  assert.equal(state.deliveries[0].state.players[0].hand.length, 6);
});

test('shield-peek result is caller-only and idempotent across restart', async () => {
  const database = createDatabase();
  const service = new MatchService(database);
  service.markConnected('socket-host');
  const host = await service.hostMatch('socket-host', hostId, {
    yourName: 'Host',
    vsAi: true,
  });
  await service.performAction('socket-host', { type: 'StartTurn' });
  await service.performAction('socket-host', { type: 'Draw' });

  const room = service.rooms.get(host.matchCode);
  const game = room.game;
  const shield = new Card({
    id: 'PRIVATE-SHIELD',
    name: 'Private Shield',
    civilization: 'Water',
    cardType: 'Creature',
    manaCost: 2,
    power: 2000,
  });
  game.player1.shields[0] = shield;
  const ability = new Card({
    id: 'SHIELD-LOOKER',
    name: 'Shield Looker',
    civilization: 'Light',
    cardType: 'Creature',
    manaCost: 2,
    power: 2000,
    tapAbilities: [{
      id: 'Tap_ChooseShieldLook',
      target: 'None',
      value: 0,
      data: '',
    }],
  });
  const abilityInstance = new CardInstance(ability, game.player1);
  abilityInstance.zone = 'BattleZone';
  game.player1.battleZone.push(abilityInstance);

  const input = {
    type: 'ActivateTapAbilityShield',
    creatureIndex: 0,
    shieldIndex: 0,
    actionId: 'peek-shield-1',
  };
  const first = await service.performActionWithResult('socket-host', input);
  assert.equal(first.privateResult.kind, 'ShieldPeek');
  assert.equal(first.privateResult.card.name, 'Private Shield');
  assert.equal(first.privateResult.card.instanceId, 'Shield:0');
  assert.equal(JSON.stringify(first.deliveries).includes('Private Shield'), false);

  const revisionAfterPeek = database.records.get(host.matchCode).snapshotRevision;
  service.disconnect('socket-host');
  const restartedService = new MatchService(database);
  restartedService.markConnected('socket-host-reconnected');
  await restartedService.rejoinMatch('socket-host-reconnected', hostId, {
    matchCode: host.matchCode,
    yourSide: 'Player1',
  });
  const retried = await restartedService.performActionWithResult(
    'socket-host-reconnected',
    input,
  );
  assert.equal(retried.privateResult.card.name, 'Private Shield');
  assert.equal(database.records.get(host.matchCode).snapshotRevision, revisionAfterPeek);
});

test('one connection cannot claim multiple seats through concurrent host requests', async () => {
  const database = createDatabase();
  const service = new MatchService(database);
  service.markConnected('socket-host');

  const results = await Promise.allSettled([
    service.hostMatch('socket-host', hostId, { yourName: 'Host A' }),
    service.hostMatch('socket-host', hostId, { yourName: 'Host B' }),
  ]);

  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(database.records.size, 1);
});

test('a failed snapshot write rolls back the action until reconnect reloads durable state', async () => {
  const database = createDatabase();
  const service = new MatchService(database);
  service.markConnected('socket-host');
  service.markConnected('socket-joiner');
  const host = await service.hostMatch('socket-host', hostId, { yourName: 'Host' });
  await service.joinMatch('socket-joiner', joinerId, {
    matchCode: host.matchCode,
    yourName: 'Joiner',
  });
  database.failNextSnapshotWrite();

  await assert.rejects(
    () => service.performAction('socket-host', {
      type: 'StartTurn',
      actionId: 'start-after-recovery',
    }),
    /could not be saved/,
  );
  await assert.rejects(
    () => service.performAction('socket-host', { type: 'StartTurn' }),
    /paused until a player reconnects/,
  );

  const rejoined = await service.rejoinMatch(
    'socket-host',
    hostId,
    { matchCode: host.matchCode, yourSide: 'Player1' },
  );
  assert.equal(rejoined.deliveries[0].state.phase, 'Untap');
  const resumed = await service.performAction('socket-host', {
    type: 'StartTurn',
    actionId: 'start-after-recovery',
  });
  assert.equal(resumed[0].state.phase, 'Draw');
});

test('restart recovery rejects malformed persisted pending-block state', async () => {
  const database = createDatabase();
  const service = new MatchService(database);
  service.markConnected('socket-host');
  service.markConnected('socket-joiner');
  const host = await service.hostMatch('socket-host', hostId, { yourName: 'Host' });
  await service.joinMatch('socket-joiner', joinerId, {
    matchCode: host.matchCode,
    yourName: 'Joiner',
  });
  database.records.get(host.matchCode).snapshotJson.pendingBlock = {
    attackerIndex: -1,
    blocksAvailable: 0,
  };

  const restartedService = new MatchService(database);
  restartedService.markConnected('socket-host-reconnected');
  await assert.rejects(
    () => restartedService.rejoinMatch(
      'socket-host-reconnected',
      hostId,
      { matchCode: host.matchCode, yourSide: 'Player1' },
    ),
    /unsupported or invalid format/,
  );
});

test('rematch waits for both players and resumes the original decks after restart', async () => {
  const database = createDatabase();
  const service = new MatchService(database);
  service.markConnected('socket-host');
  service.markConnected('socket-joiner');
  const host = await service.hostMatch('socket-host', hostId, { yourName: 'Host' });
  await service.joinMatch('socket-joiner', joinerId, {
    matchCode: host.matchCode,
    yourName: 'Joiner',
  });
  await assert.rejects(
    () => service.requestRematch('socket-host'),
    /match has not ended/,
  );
  await service.performAction('socket-host', { type: 'StartTurn' });
  await service.performAction('socket-host', { type: 'Draw' });
  await service.performAction('socket-host', { type: 'Surrender' });

  const firstRequest = await service.requestRematch('socket-host');
  assert.equal(firstRequest.restarted, false);
  assert.deepEqual(
    database.records.get(host.matchCode).snapshotJson.rematchRequestedSides,
    ['Player1'],
  );

  service.disconnect('socket-host');
  service.disconnect('socket-joiner');
  const restartedService = new MatchService(database);
  restartedService.markConnected('socket-host-reconnected');
  restartedService.markConnected('socket-joiner-reconnected');
  await restartedService.rejoinMatch('socket-host-reconnected', hostId, {
    matchCode: host.matchCode,
    yourSide: 'Player1',
  });
  await restartedService.rejoinMatch('socket-joiner-reconnected', joinerId, {
    matchCode: host.matchCode,
    yourSide: 'Player2',
  });
  const nextRound = await restartedService.requestRematch('socket-joiner-reconnected');

  assert.equal(nextRound.restarted, true);
  assert.equal(nextRound.deliveries.length, 2);
  assert.equal(database.rounds.size, 2);
  assert.equal(database.records.get(host.matchCode).finishedAtUtc, null);
  assert.equal(database.records.get(host.matchCode).winnerSide, null);
  assert.equal(database.records.get(host.matchCode).snapshotJson.roundNumber, 2);
  assert.deepEqual(
    database.records.get(host.matchCode).snapshotJson.rematchRequestedSides,
    [],
  );
  assert.equal(nextRound.deliveries[0].state.phase, 'Untap');
  assert.equal(nextRound.deliveries[0].state.turnNumber, 1);
});
