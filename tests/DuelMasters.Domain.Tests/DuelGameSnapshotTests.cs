using System;
using System.Text.Json;
using System.Linq;
using DuelMasters.Domain;
using Xunit;

namespace DuelMasters.Domain.Tests;

public sealed class DuelGameSnapshotTests
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
    };

    [Fact]
    public void Snapshot_RoundTripsTurnStateAndContinuesRandomSequence()
    {
        var p1 = CardFactory.PlayerWithDeck("P1", 40);
        var p2 = CardFactory.PlayerWithDeck("P2", 40);
        var game = new DuelGame(p1, p2, new SnapshotRandom(123456));
        game.StartGame();
        game.StartTurn();
        game.Draw();

        var restored = RoundTrip(game);

        Assert.Equal(game.TurnNumber, restored.TurnNumber);
        Assert.Equal(game.Phase, restored.Phase);
        Assert.Equal(game.ActivePlayer.Name, restored.ActivePlayer.Name);
        Assert.Equal(game.Player1.Deck.Select(c => c.Id), restored.Player1.Deck.Select(c => c.Id));
        Assert.Equal(game.Player1.Hand.Select(c => c.Card.Id), restored.Player1.Hand.Select(c => c.Card.Id));

        Assert.Equal(game.CaptureSnapshot().RandomState, restored.CaptureSnapshot().RandomState);
    }

    [Fact]
    public void Snapshot_RestoresPendingAttackDecisionAndResumesAttack()
    {
        var h = GameHarness.AtMainPhase();
        h.ResetBoard();
        var attackerCard = CardFactory.Creature(
            1, 2000, Civilization.Water, "Migalo",
            CardFactory.Eff(EffectId.AttackTrigger_MayLookAtShields, value: 1));
        h.PutCreature(h.P1, attackerCard);
        h.SetShields(h.P2,
            CardFactory.Creature(1, 1000, Civilization.Light, "Shield1"),
            CardFactory.Creature(1, 1000, Civilization.Light, "Shield2"));

        h.Game.AttackPlayer(0);
        var restored = RoundTrip(h.Game);

        Assert.True(restored.AttackDecisionWindowActive);
        Assert.Equal(DuelGame.AttackDecisionKind.LookAtShields, restored.PendingAttackDecision);
        restored.DeclineAttackDecision();

        Assert.False(restored.AttackDecisionWindowActive);
        Assert.Single(restored.Player2.Shields);
        Assert.True(restored.Player1.BattleZone[0].IsTapped);
        Assert.True(restored.Player1.BattleZone[0].AttackedThisTurn);
        Assert.Equal(2, h.P2.ShieldCount); // The original game remains at the pending decision.
    }

    [Fact]
    public void Snapshot_RestoresPendingShieldTriggerInstancesAndOwner()
    {
        var h = GameHarness.AtMainPhase();
        h.ResetBoard();
        h.PutCreature(h.P1, CardFactory.Creature(1, 5000, Civilization.Fire, "Raider"));
        var trigger = CardFactory.Creature(7, 3000, Civilization.Fire, "Dragon", Keyword.ShieldTrigger);
        h.SetShields(h.P2, trigger);
        h.Game.AttackPlayer(0);

        var restored = RoundTrip(h.Game);

        Assert.True(restored.ShieldTriggerWindowActive);
        Assert.Same(restored.Player2, restored.ShieldTriggerOwner);
        Assert.Equal(trigger.Id, Assert.Single(restored.PendingShieldTriggers).Card.Id);
        restored.PlayShieldTrigger(0);
        Assert.False(restored.ShieldTriggerWindowActive);
        Assert.Contains(restored.Player2.BattleZone, c => c.Card.Id == trigger.Id);
    }

    [Fact]
    public void Snapshot_RestoresScryWindowAndExactDeckReferences()
    {
        var h = GameHarness.AtMainPhase();
        h.ResetBoard();
        var scryer = CardFactory.TapCreature(
            1, 1000, Civilization.Water, "Scryer",
            CardFactory.Eff(EffectId.Tap_ScryTopCards, value: 3));
        h.PutCreature(h.P1, scryer);
        h.Game.ActivateTapAbilityScry(0, h.P1);
        var expectedOrder = h.P1.Deck.Take(3).Reverse().ToArray();

        var restored = RoundTrip(h.Game);
        var ordered = restored.ScryCards.Reverse().ToArray();
        restored.SubmitScryOrder(ordered);

        Assert.False(restored.IsScryWindowActive);
        Assert.Equal(expectedOrder.Select(card => card.Id),
            restored.Player1.Deck.Take(3).Select(card => card.Id));
        Assert.True(restored.Player1.BattleZone[0].IsTapped);
    }

    [Fact]
    public void Snapshot_RestoresCreatureAttackContinuation()
    {
        var h = GameHarness.AtMainPhase();
        h.ResetBoard();
        var attacker = CardFactory.Creature(
            1, 5000, Civilization.Darkness, "Gachack",
            CardFactory.Eff(EffectId.AttackTrigger_MayDestroyPowerAtMost, value: 3000));
        h.PutCreature(h.P1, attacker);
        var target = h.PutCreature(h.P2, CardFactory.Creature(1, 2000, name: "Target"), tapped: true);
        h.Game.AttackCreature(0, 0);

        var restored = RoundTrip(h.Game);
        Assert.True(restored.AttackDecisionWindowActive);
        restored.AcceptAttackDestroy(restored.Player2, 0);

        Assert.Contains(restored.Player1.BattleZone, card => card.Card.Id == attacker.Id);
        Assert.Contains(restored.Player2.Graveyard, card => card.Card.Id == target.Card.Id);
    }

    [Fact]
    public void Snapshot_RestoresRandomStreamForSearchAndShuffle()
    {
        var h = GameHarness.AtMainPhase();
        h.ResetBoard();
        h.PutCreature(h.P1, CardFactory.Creature(
            1, 2000, Civilization.Water, "Searcher",
            CardFactory.Eff(EffectId.AttackTrigger_MaySearchToHand)));
        h.SetShields(h.P2, CardFactory.Creature(1, 1000, name: "Shield"));
        h.P1.Deck.Clear();
        h.P1.Deck.AddRange(new[]
        {
            CardFactory.Spell(1, Civilization.Water, "First"),
            CardFactory.Creature(8, 8000, name: "Strongest"),
            CardFactory.Spell(2, Civilization.Fire, "Third"),
            CardFactory.Creature(3, 3000, name: "Fourth"),
        });
        h.Game.AttackPlayer(0);
        var restored = RoundTrip(h.Game);

        h.Game.AcceptAttackSearchToHand();
        restored.AcceptAttackSearchToHand();

        Assert.Equal(h.P1.Deck.Select(card => card.Id), restored.Player1.Deck.Select(card => card.Id));
        Assert.Equal(h.P1.Hand.Select(card => card.Card.Id), restored.Player1.Hand.Select(card => card.Card.Id));
        Assert.Equal(h.P2.ShieldCount, restored.Player2.ShieldCount);
    }

    private static DuelGame RoundTrip(DuelGame game)
    {
        var json = JsonSerializer.Serialize(game.CaptureSnapshot(), JsonOptions);
        var snapshot = JsonSerializer.Deserialize<DuelGameSnapshot>(json, JsonOptions)!;
        return DuelGame.RestoreSnapshot(snapshot);
    }

}
