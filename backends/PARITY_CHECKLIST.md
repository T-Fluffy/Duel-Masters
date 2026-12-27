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
| Godot transport integration | ✅ SignalR | ⚠️ Not integrated | End-to-end client tests pending |
| Horizontal multi-instance coordination | Partial Redis backplane | ⚠️ In-memory only | Deployment test pending |

## Match action contract

The NestJS match service implements the following action types:

- `Surrender`
- `BlockAttack`
- `PassBlock`
- `PlayShieldTrigger`
- `DeclineShieldTriggers`
- `StartTurn`
- `Draw`
- `PlayMana`
- `SummonCreature`
- `EvolveCreature`
- `EvolveCreatureTargeted`
- `CastSpell`
- `AttackPlayer`
- `AttackCreature`
- `AttackDecisionAcceptLookAtShields`
- `AttackDecisionAcceptSearchToHand`
- `AttackDecisionAcceptDestroy`
- `AttackDecisionDecline`
- `EndMainPhase`
- `EndTurn`

The NestJS action payload can carry either the same action name as a .NET hub
method or a Nest-specific expanded name for an attack-choice variant. Targeted
spell/summon payloads are represented by additional fields instead of separate
wire action types.

The following `.NET` hub actions are not yet implemented by NestJS:

- `SummonCreatureTargeted`
- `CastSpellTargeted`
- `PlayShieldTriggerTargeted`
- `ActivateTapAbility`
- `ActivateTapAbilityTargeted`
- `ActivateTapAbilityRace`
- `ActivateTapAbilityShield`
- `ActivateTapAbilityScry`
- `SubmitScryOrder`
- `AttackDecisionAccept`
- `AttackDecisionAcceptTargeted`
- `ActivateCrewAbility`
- `ActivateCrewAbilityTargeted`
- `ActivateCrewAbilityRace`

## Rules parity scenarios

The automated NestJS suite must continue to cover:

1. Start/draw/untap, mana charging, summon, cast, and end-turn flow.
2. Direct attacks, creature attacks, blockers, breakers, and battle outcomes.
3. Shield Trigger windows and attack-choice decisions.
4. Evolution, including matching-race validation, stack cleanup on destruction,
   and targeted on-play effects; targeted summon/cast remain pending.
5. Tap abilities for no-target, target, race, shield, and scry behavior.
6. Crew abilities for no-target, target, and race behavior.
7. Cost modifiers and static/attack-time power modifiers.
8. Draw, discard, search, return, destroy, sacrifice, and graveyard effects.
9. Snapshot capture/restore with random state and pending decisions.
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
