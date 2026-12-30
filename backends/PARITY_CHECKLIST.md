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
| Godot transport integration | ✅ SignalR (default) | ⚠️ Opt-in Socket.IO client implemented | Isolated Godot runtimes selected NestJS, hosted/joined, recovered after an isolated API restart, and completed a post-recovery surrender. Both Godot clients requested a rematch and returned to turn 1. A separate two-client UI check confirmed P2's Adomis peek displayed the selected shield face only to P2; P1 continued to see five shield backs. C# private shield-peek acknowledgement passed. |
| Match-instance safety | Partial Redis backplane; rooms remain process-local | ✅ Startup guard refuses a second process while the PostgreSQL lease is held; horizontal scaling unsupported | Isolated two-replica test: second process refused startup; successor acquired the advisory lease after shutdown |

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

## Current acceptance status and next gates

The NestJS backend is an independent, opt-in implementation. Its automated
parity slice has passed the NestJS build/test suite, and the isolated two-process
lease check passed. A separate Godot runtime also reached a NestJS Practice vs
AI match and completed a mana action. Two isolated Godot runtimes subsequently
hosted and joined a human match. In the corrected retest, both clients recovered
after an isolated API restart; a surrender completed and both clients then
requested a rematch, which returned them to a fresh turn-1 state. A later
isolated two-client UI check confirmed a shield-peek face is visible only to the
activating player's Godot client. These checks do **not** make NestJS the default
or establish full backend parity.

Remaining acceptance gates before considering NestJS a supported replacement:

- Continue card-effect/rules parity and AI scenario coverage; keep unsupported
  effects fail-closed.
- Repeat the clean-workstation Docker/API and isolated single-instance lease
  checks as part of the final acceptance run.

Until those gates pass, .NET SignalR remains the Godot default and the
fully accepted backend. See `../docs/backend-scaleout.md` for the distinction
between .NET SignalR message fan-out and NestJS's single-instance safety lease.
