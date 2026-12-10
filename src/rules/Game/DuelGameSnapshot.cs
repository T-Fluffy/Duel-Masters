using System;
using System.Collections.Generic;

namespace DuelMasters.Domain;

/// <summary>Versioned, JSON-friendly representation of an authoritative duel.</summary>
public sealed class DuelGameSnapshot
{
    public const int CurrentVersion = 1;

    public int Version { get; set; } = CurrentVersion;
    public PlayerSnapshot[] Players { get; set; } = Array.Empty<PlayerSnapshot>();
    public CardSnapshot[] Cards { get; set; } = Array.Empty<CardSnapshot>();
    public CardInstanceSnapshot[] Instances { get; set; } = Array.Empty<CardInstanceSnapshot>();

    public int ActiveIndex { get; set; }
    public GamePhase Phase { get; set; }
    public int TurnNumber { get; set; }
    public bool ManaChargedThisTurn { get; set; }
    public bool HasAttackedThisTurn { get; set; }
    public bool CastSpellThisTurn { get; set; }
    public int? WinnerIndex { get; set; }
    public ulong[] RandomState { get; set; } = Array.Empty<ulong>();

    public string[] PendingShieldTriggerIds { get; set; } = Array.Empty<string>();
    public int? ShieldTriggerOwnerIndex { get; set; }
    public int? ScryOwnerIndex { get; set; }
    public string[] ScryCardIds { get; set; } = Array.Empty<string>();

    public DuelGame.AttackDecisionKind AttackDecisionKind { get; set; }
    public string? AttackDecisionSourceId { get; set; }
    public int AttackDecisionValue { get; set; }
    public string[] AttackDecisionTargetIds { get; set; } = Array.Empty<string>();

    public string[] PendingDestroyAfterBattleIds { get; set; } = Array.Empty<string>();
    public string[] PendingDestroyAtEndOfTurnIds { get; set; } = Array.Empty<string>();
    public string[] PendingMustAttackRaces { get; set; } = Array.Empty<string>();
    public PendingTurnEffectSnapshot[] PendingTurnEffects { get; set; } = Array.Empty<PendingTurnEffectSnapshot>();

    /// <summary>Continuation of an attack suspended by an attack-trigger choice.</summary>
    public AttackContinuationSnapshot? AttackContinuation { get; set; }
}

public sealed class PlayerSnapshot
{
    public string Name { get; set; } = "";
    public string[] DeckCardIds { get; set; } = Array.Empty<string>();
    public string[] ShieldCardIds { get; set; } = Array.Empty<string>();
    public string[] HandInstanceIds { get; set; } = Array.Empty<string>();
    public string[] ManaInstanceIds { get; set; } = Array.Empty<string>();
    public string[] BattleInstanceIds { get; set; } = Array.Empty<string>();
    public string[] GraveyardInstanceIds { get; set; } = Array.Empty<string>();
    public bool HasLost { get; set; }
}

public sealed class CardSnapshot
{
    /// <summary>Snapshot-local reference key; separate from the catalog card id.</summary>
    public string Key { get; set; } = "";
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public Civilization Civilization { get; set; }
    public CardType CardType { get; set; }
    public int ManaCost { get; set; }
    public int Power { get; set; }
    public string Race { get; set; } = "";
    public Keyword[] Keywords { get; set; } = Array.Empty<Keyword>();
    public CardEffect[] Effects { get; set; } = Array.Empty<CardEffect>();
    public string EvolutionOf { get; set; } = "";
    public CardEffect[] TapAbilities { get; set; } = Array.Empty<CardEffect>();
    public string? CrewCivilization { get; set; }
}

public sealed class CardInstanceSnapshot
{
    public string Id { get; set; } = "";
    public string CardId { get; set; } = "";
    public int? OwnerIndex { get; set; }
    public Zone Zone { get; set; }
    public bool IsTapped { get; set; }
    public bool IsSummoningSick { get; set; }
    public bool AttackedThisTurn { get; set; }
    public int TempPower { get; set; }
    public int TempAttackPower { get; set; }
    public Keyword[] TempKeywords { get; set; } = Array.Empty<Keyword>();
    public string[] UnderneathIds { get; set; } = Array.Empty<string>();
}

public sealed class PendingTurnEffectSnapshot
{
    public EffectId Id { get; set; }
    public int OwnerIndex { get; set; }
    public string Race { get; set; } = "";
    public int Value { get; set; }
}

public enum AttackContinuationKind
{
    None,
    PlayerAttack,
    CreatureAttack,
}

public sealed class AttackContinuationSnapshot
{
    public AttackContinuationKind Kind { get; set; }
    public string AttackerId { get; set; } = "";
    public int? BlockerOwnerIndex { get; set; }
    public int? BlockerIndex { get; set; }
    public string? CreatureTargetId { get; set; }
}
