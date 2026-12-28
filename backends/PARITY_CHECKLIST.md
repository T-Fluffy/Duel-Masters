# Backend Parity Checklist

This checklist measures NestJS against the implemented .NET 10 backend. It is
the acceptance baseline for moving from the NestJS prototype to a supported
alternative backend.

## Transport and lifecycle

| Capability | .NET | NestJS | Verification |
| --- | --- | --- | --- |
| REST authentication | ✅ | ✅ | Auth tests |
| Cards, decks, profiles, rankings | ✅ | ✅ | API/controller tests |
| Explicit cross-database import | ✅ | ✅ | Import script with safety checks |
| Authoritative match hosting | ✅ | ✅ | Match lifecycle tests |
| Authenticated human joining | ✅ | ✅ | Match lifecycle tests |
| Seat recovery after restart | ✅ | ✅ | Match service tests |
| Action retry/deduplication | ✅ | ✅ | Match service tests |
| Viewer-relative hidden state | ✅ | ✅ | Game-state tests |
| Durable snapshots and rollback | ✅ | ✅ | Match service tests |
| Ranked ELO/results | ✅ | ✅ | ELO and match tests |
| Persistent rematches | ✅ | ✅ | Match service tests |
| Basic AI practice matches | ✅ | ✅ | Match and AI tests |
| Godot transport integration | ✅ SignalR | ⚠️ Opt-in Socket.IO client implemented; isolated C# smoke passed | Separate Godot runtime selected NestJS, entered Practice vs AI, and charged mana; C# private shield-peek acknowledgement also passed. Human host/join, reconnect/rematch, and visual private-result acceptance remain pending |
| Horizontal multi-instance coordination | Partial Redis backplane | ✅ Fail-closed single active instance; horizontal scaling unsupported | Isolated two-replica test: second process refused startup; successor acquired the lease after shutdown |

## Match action contract

The NestJS match service implements the following action types:

- `Surrender`
- `BlockAttack`
- `PassBlock`
- `PlayShieldTrigger`
- `PlayShieldTriggerTargeted`
- `DeclineShieldTriggers`
- `StartTurn`
- `Draw`
- `PlayMana`
- `ActivateTapAbility` / `ActivateTapAbilityTargeted` (`Tap_Draw`,
  `Tap_ChargeMana`, `Tap_DiscardRandom`, `Tap_GrantUnblockableCivEot`,
  `Tap_GrantCanAttackUntappedCivEot`, `Tap_GraveToMana`, `Tap_HandToMana`,
  `Tap_ManaToGrave`, `Tap_OpponentDestroysOwnCreature`,
  `Tap_DeckSearchCreatureToHand`, `Tap_DeckSearchDragonSummonEotDestroy`,
  `Tap_ReturnSpellFromManaToHand`, `Tap_ReturnCreatureFromManaToHand`,
  `Tap_ReturnManaCardToHand`, `Tap_ReturnGraveCreatureToHand`,
  `Tap_AddOwnCreatureToShields`, `Tap_BoostPowerEot`,
  `Tap_UntapOwnCivEot`, `Tap_ChooseRaceUntapEot`, `Tap_ChooseRaceToHandEot`,
  `Tap_GrantOwnCivPowerDoubleBreakerDestroyEot`, `Tap_ChooseRaceMustAttackPowerAttackerEot`,
  `Tap_ChooseRaceUnblockableByPowerEot`,
  `Tap_BlockBreaksShieldEot`,
  `Tap_DestroyBlocker`, `Tap_DestroyPowerAtMost`, `Tap_GrantDoubleBreakerEot`,
  `Tap_GrantSlayerEot`, `Tap_GrantSpeedAttackerEot`,
  `Tap_GrantUnblockableEot`, `Tap_ReturnToHand`,
  `Tap_TapOpponentCreature`)
- `ActivateTapAbilityRace` (`Tap_ChooseRaceGrantSlayerEot`,
  `Tap_ChooseRaceUntapEot`, `Tap_ChooseRaceToHandEot`,
  `Tap_ChooseRaceMustAttackPowerAttackerEot`,
  `Tap_ChooseRaceUnblockableByPowerEot`)
- `ActivateTapAbilityShield` (`Tap_ChooseShieldLook`; shield face is returned
  only in the caller's action acknowledgement)
- `ActivateTapAbilityScry` / `SubmitScryOrder` (`Tap_ScryTopCards`)
- `ActivateCrewAbility` / `ActivateCrewAbilityTargeted` /
  `ActivateCrewAbilityRace` (Crew payer must be ready and match the specified
  civilization; currently uses the supported tap-effect set above)
- `SummonCreature`
- `SummonCreatureTargeted`
- `EvolveCreature`
- `EvolveCreatureTargeted`
- `CastSpell`
- `CastSpellTargeted`
- `AttackPlayer`
- `AttackCreature`
- `AttackDecisionAcceptLookAtShields`
- `AttackDecisionAcceptSearchToHand`
- `AttackDecisionAcceptDestroy`
- `AttackDecisionAccept` / `AttackDecisionAcceptTargeted` (SignalR-compatible
  attack-decision actions; explicit NestJS variants remain available)
- `AttackDecisionDecline`
- `EndMainPhase`
- `EndTurn`

The NestJS action payload uses the .NET hub action names where available, with
`targetSide` and `targetIndex` for single-target actions and `targets` for
multi-target spells. Attack-choice variants retain explicit NestJS action names.

All `.NET` hub action names are now routed; rules-effect coverage remains
incremental, and unsupported effects fail closed.

The two `Tap_NotModelled` catalog entries are explicit placeholders with no
structured .NET effect definition; they remain fail-closed rather than being
inferred from their descriptive text.

## Rules parity scenarios

The automated NestJS suite must continue to cover:

1. Start/draw/untap, mana charging, summon, cast, and end-turn flow.
2. Direct attacks, creature attacks, blockers, breakers, and battle outcomes.
3. Shield Trigger windows and attack-choice decisions.
4. Evolution, including matching-race validation, stack cleanup on destruction,
   targeted on-play effects, and targeted summon/cast/shield-trigger actions.
5. Tap abilities for no-target, target, race, shield, and scry behavior.
6. Crew abilities for no-target, target, and race behavior.
7. Cost modifiers and static/attack-time power modifiers.
8. Draw, discard, search, return, destroy, sacrifice, and graveyard effects.
9. Snapshot capture/restore with random state, pending decisions, and deferred
   end-of-turn tap effects and summoned-creature destruction, including
   temporary destruction replacement and power-capped blocking restrictions.
10. Viewer-relative hand, shield, and private-choice redaction.
11. Action deduplication and retry across reconnect.
12. Ranked result creation and ELO updates.
13. Rematch deck reuse across a server restart.
14. AI parity for legal turn flow and deterministic scenario decisions.
15. Multi-instance room ownership or explicit fail-safe behavior.

## Next acceptance gate

The first parity task is complete only when:

- this document matches the implementation and test inventory;
- the contract-inventory test is passing;
- the existing rules, match, snapshot, ELO, and AI tests are passing;
- the Docker NestJS stack remains healthy;
- one documented test scenario is runnable from a clean workstation.
