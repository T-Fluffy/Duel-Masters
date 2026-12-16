using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using DuelMasters.Domain;
using DuelMasters.Domain.Networking;
using DuelMasters.Server.Hubs;
using Xunit;

namespace DuelMasters.Server.Tests;

public sealed class MatchRoomSnapshotTests
{
    [Fact]
    public void RestoredRoomRetainsSeatOwnershipRoundAndLiveGameState()
    {
        var hostDeckId = Guid.NewGuid();
        var joinerDeckId = Guid.NewGuid();
        var deck = Enumerable.Range(0, 40)
            .Select(i => new Card($"unit-{i}", $"Unit {i}", Civilization.Fire,
                CardType.Creature, 1, 2000, "Test"))
            .ToList();
        List<Card>? LoadDeck(Guid id) =>
            id == hostDeckId || id == joinerDeckId ? deck.Select(card => card.Clone()).ToList() : null;

        var room = new MatchRoom("ABC234", "host-connection", "Host", hostDeckId, LoadDeck);
        var hostUserId = Guid.NewGuid();
        var joinerUserId = Guid.NewGuid();
        room.SetSideUser(DuelSide.Player1, hostUserId);
        Assert.True(room.TryAddSecond("joiner-connection", "Joiner", joinerDeckId));
        room.SetSideUser(DuelSide.Player2, joinerUserId);
        room.StartGame();

        Assert.True(room.Execute(game =>
        {
            game.StartTurn();
            game.Draw();
            game.PlayManaToManaZone(0);
            game.SummonCreature(0);
        }, out var error), error);

        var roomSnapshot = room.CapturePersistentSnapshot()!;
        var json = JsonSerializer.Serialize(roomSnapshot);
        var decoded = JsonSerializer.Deserialize<MatchRoomSnapshot>(json)!;
        var restored = MatchRoom.Restore(
            room.Code,
            "Host",
            hostUserId,
            hostDeckId,
            "Joiner",
            joinerUserId,
            joinerDeckId,
            decoded,
            LoadDeck);

        Assert.True(restored.RestoredFromSnapshot);
        Assert.Equal(room.CurrentRoundId, restored.CurrentRoundId);
        Assert.Equal(room.CurrentRoundNumber, restored.CurrentRoundNumber);
        Assert.Equal(hostUserId, restored.SideUser(DuelSide.Player1));
        Assert.Equal(joinerUserId, restored.SideUser(DuelSide.Player2));
        var state = restored.StateFor(DuelSide.Player1);
        Assert.Single(state.Players[0].BattleZone);
        Assert.Equal("Main", state.Phase);
        Assert.Equal(roomSnapshot.Revision, decoded.Revision);
    }

    [Fact]
    public void RestoredRoomRetainsPendingBlockerWindow()
    {
        var hostDeckId = Guid.NewGuid();
        var joinerDeckId = Guid.NewGuid();
        var blockerCard = new Card("fast-blocker", "Fast Blocker", Civilization.Fire,
            CardType.Creature, 1, 2000, "Test", new[] { Keyword.SpeedAttacker, Keyword.Blocker });
        var deck = Enumerable.Range(0, 40).Select(_ => blockerCard.Clone()).ToList();
        List<Card>? LoadDeck(Guid id) =>
            id == hostDeckId || id == joinerDeckId ? deck.Select(card => card.Clone()).ToList() : null;

        var room = new MatchRoom("DEF567", "host-connection", "Host", hostDeckId, LoadDeck);
        Assert.True(room.TryAddSecond("joiner-connection", "Joiner", joinerDeckId));
        room.StartGame();
        PlayTurn(room); // Player1 develops a ready attacker.
        PlayTurn(room); // Player2 develops an untapped blocker.
        Assert.True(room.Execute(game =>
        {
            game.StartTurn();
            game.Draw();
        }, out var error), error);
        var (ok, blocks, attackError) = room.DeclarePlayerAttack(0);
        Assert.True(ok, attackError);
        Assert.Equal(1, blocks);

        var captured = room.CapturePersistentSnapshot()!;
        var restored = MatchRoom.Restore(
            room.Code, "Host", Guid.NewGuid(), hostDeckId, "Joiner", Guid.NewGuid(), joinerDeckId,
            JsonSerializer.Deserialize<MatchRoomSnapshot>(JsonSerializer.Serialize(captured))!,
            LoadDeck);

        Assert.True(restored.HasPendingBlock);
        Assert.Equal(0, restored.PendingAttackerIndex);
        Assert.True(restored.StateFor(DuelSide.Player1).AttackPending);
        Assert.Equal(1, restored.StateFor(DuelSide.Player2).BlocksAvailable);
    }

    [Fact]
    public void FailedSnapshotWriteRollsBackStateAndBlocksFurtherMutations()
    {
        var hostDeckId = Guid.NewGuid();
        var joinerDeckId = Guid.NewGuid();
        var deck = Enumerable.Range(0, 40)
            .Select(i => new Card($"rollback-{i}", $"Rollback {i}", Civilization.Fire,
                CardType.Creature, 1, 2000, "Test"))
            .ToList();
        List<Card>? LoadDeck(Guid id) =>
            id == hostDeckId || id == joinerDeckId ? deck.Select(card => card.Clone()).ToList() : null;

        var room = new MatchRoom("ROLLBK", "host-connection", "Host", hostDeckId, LoadDeck);
        Assert.True(room.TryAddSecond("joiner-connection", "Joiner", joinerDeckId));
        room.StartGame();
        var committed = room.CapturePersistentSnapshot()!;
        room.MarkSnapshotPersisted(committed);

        Assert.True(room.Execute(game =>
        {
            game.StartTurn();
            game.Draw();
        }, out var error), error);
        Assert.Equal("Main", room.StateFor(DuelSide.Player1).Phase);

        // This is the same rollback/fail-closed path the hub uses when the
        // durable snapshot update throws.
        room.RollbackUnpersistedChanges();

        var restored = room.StateFor(DuelSide.Player1);
        Assert.True(room.IsPersistenceFaulted);
        Assert.Equal("Untap", restored.Phase);
        Assert.Equal(5, restored.Players[0].HandCount);
        Assert.False(room.Execute(game => game.StartTurn(), out var blockedError));
        Assert.Contains("could not be saved", blockedError);

        // Simulate the hub verifying that the database is reachable and still
        // contains the committed checkpoint, then prove actions can resume.
        room.RestoreFromPersistedSnapshot(committed);
        Assert.False(room.IsPersistenceFaulted);
        Assert.True(room.Execute(game => game.StartTurn(), out var recoveredError), recoveredError);
        Assert.Equal("Draw", room.StateFor(DuelSide.Player1).Phase);
    }

    [Fact]
    public void RetriedActionIdIsIgnoredAfterPersistAndRestore()
    {
        var hostDeckId = Guid.NewGuid();
        var joinerDeckId = Guid.NewGuid();
        var deck = Enumerable.Range(0, 40)
            .Select(i => new Card($"action-{i}", $"Action {i}", Civilization.Fire,
                CardType.Creature, 1, 2000, "Test"))
            .ToList();
        List<Card>? LoadDeck(Guid id) =>
            id == hostDeckId || id == joinerDeckId ? deck.Select(card => card.Clone()).ToList() : null;

        var room = new MatchRoom("ACT123", "host-connection", "Host", hostDeckId, LoadDeck);
        Assert.True(room.TryAddSecond("joiner-connection", "Joiner", joinerDeckId));
        room.StartGame();
        var initial = room.CapturePersistentSnapshot()!;
        room.MarkSnapshotPersisted(initial);

        const string actionId = "stable-client-action-01";
        var peekResult = new CardState { CardId = "private-shield", Name = "Private Shield" };
        Assert.True(room.Execute(DuelSide.Player1, actionId, game => game.StartTurn(),
            out var firstError, () => peekResult), firstError);
        Assert.True(room.Execute(DuelSide.Player1, actionId, game => game.Draw(), out var retryError), retryError);
        Assert.Equal("Draw", room.StateFor(DuelSide.Player1).Phase);

        var snapshot = room.CapturePersistentSnapshot()!;
        var restored = MatchRoom.Restore(
            room.Code,
            "Host",
            Guid.NewGuid(),
            hostDeckId,
            "Joiner",
            Guid.NewGuid(),
            joinerDeckId,
            JsonSerializer.Deserialize<MatchRoomSnapshot>(JsonSerializer.Serialize(snapshot))!,
            LoadDeck);
        Assert.True(restored.Execute(DuelSide.Player1, actionId, game => game.Draw(), out var restoredRetryError),
            restoredRetryError);
        Assert.Equal("Draw", restored.StateFor(DuelSide.Player1).Phase);
        Assert.True(restored.TryGetActionResult(DuelSide.Player1, actionId, out var savedPeek));
        Assert.Equal("private-shield", savedPeek?.CardId);
        Assert.False(restored.TryGetActionResult(DuelSide.Player2, actionId, out _));
    }

    private static void PlayTurn(MatchRoom room)
    {
        Assert.True(room.Execute(game =>
        {
            game.StartTurn();
            game.Draw();
            game.PlayManaToManaZone(0);
            game.SummonCreature(0);
            game.EndMainPhase();
            game.EndTurn();
        }, out var error), error);
    }
}
