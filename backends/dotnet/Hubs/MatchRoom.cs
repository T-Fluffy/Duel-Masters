using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using DuelMasters.Domain;
using DuelMasters.Domain.Ai;
using DuelMasters.Domain.Networking;
using DuelMasters.Server.Services;

namespace DuelMasters.Server.Hubs;

/// <summary>
/// A live networked match. Holds the authoritative <see cref="DuelGame"/> (the rules
/// run only here) plus the routing of each DuelSide to a SignalR connection id and
/// display name. A single match gate lock serializes game mutations so concurrent
/// hub calls from either side cannot interleave.
/// </summary>
public sealed class MatchRoom
{
    public MatchRoom(string code, string hostConnectionId, string hostName, Guid? hostDeckId, Func<Guid, List<Card>?>? deckLoader)
    {
        Code = code;
        SideConnections[DuelSide.Player1] = hostConnectionId;
        SideNames[DuelSide.Player1] = hostName;
        _hostDeckId = hostDeckId;
        _deckLoader = deckLoader;
    }

    public string Code { get; }

    /// <summary>DuelSide ("Player1"/"Player2") -> SignalR connection id.</summary>
    public readonly Dictionary<string, string> SideConnections = new();

    public readonly Dictionary<string, string> SideNames = new();

    private readonly object _gate = new();
    private DuelGame? _game;
    private int? _pendingAttackerIndex;
    private int _pendingBlocksAvailable;
    private readonly Guid? _hostDeckId;
    private Guid? _joinerDeckId;
    private readonly Func<Guid, List<Card>?>? _deckLoader;
    private bool _duelResultsRecordedForRound;
    private long _snapshotRevision;
    private MatchRoomSnapshot? _lastDurableSnapshot;
    private bool _persistenceFaulted;
    private readonly HashSet<string> _processedActionKeys = new(StringComparer.Ordinal);
    private readonly Dictionary<string, CardState> _actionResults = new(StringComparer.Ordinal);

    internal SemaphoreSlim SnapshotPersistenceGate { get; } = new(1, 1);

    public bool Started => _game is not null;
    public bool RestoredFromSnapshot { get; private set; }
    public bool HasSecondPlayer => SideConnections.ContainsKey(DuelSide.Player2);
    public bool IsGameOver => _game is not null && _game.IsGameOver;
    public bool IsPersistenceFaulted
    {
        get { lock (_gate) return _persistenceFaulted; }
    }

    public const string PersistenceFaultMessage =
        "The match is paused because its latest action could not be saved. Retry after database recovery.";

    /// <summary>Server-origin write guard: each finished round records its two
    /// <see cref="DuelResult" /> rows exactly once, then is re-armed at rematch.</summary>
    public bool DuelResultsRecordedForRound
    {
        get { lock (_gate) return _duelResultsRecordedForRound; }
    }

    public Guid CurrentRoundId { get; private set; } = Guid.NewGuid();

    public int CurrentRoundNumber { get; private set; } = 1;

    public Guid? HostDeckId => _hostDeckId;

    public Guid? JoinerDeckId => _joinerDeckId;

    /// <summary>Capture the game and room-only decision state under the room gate.</summary>
    public MatchRoomSnapshot? CapturePersistentSnapshot()
    {
        lock (_gate)
        {
            if (_game is null)
                return null;
            return new MatchRoomSnapshot
            {
                Revision = ++_snapshotRevision,
                Game = _game.CaptureSnapshot(),
                PendingAttackerIndex = _pendingAttackerIndex,
                PendingBlocksAvailable = _pendingBlocksAvailable,
                CurrentRoundId = CurrentRoundId,
                CurrentRoundNumber = CurrentRoundNumber,
                DuelResultsRecordedForRound = _duelResultsRecordedForRound,
                IsBotMatch = IsBotSide(DuelSide.Player2),
                RematchRequested = new Dictionary<string, bool>(_rematchRequested),
                ProcessedActionKeys = _processedActionKeys.ToArray(),
                ActionResults = new Dictionary<string, CardState>(_actionResults, StringComparer.Ordinal),
            };
        }
    }

    /// <summary>Rehydrate a disconnected room from durable metadata and a validated snapshot.</summary>
    public static MatchRoom Restore(
        string code,
        string hostName,
        Guid? hostUserId,
        Guid? hostDeckId,
        string joinerName,
        Guid? joinerUserId,
        Guid? joinerDeckId,
        MatchRoomSnapshot snapshot,
        Func<Guid, List<Card>?>? deckLoader = null)
    {
        ArgumentNullException.ThrowIfNull(snapshot);
        if (snapshot.Version != MatchRoomSnapshot.CurrentVersion)
            throw new InvalidOperationException($"Unsupported match-room snapshot version {snapshot.Version}.");
        if (snapshot.CurrentRoundId == Guid.Empty || snapshot.CurrentRoundNumber < 1)
            throw new InvalidOperationException("Match-room snapshot has invalid round metadata.");

        var room = new MatchRoom(code, "", hostName, hostDeckId, deckLoader)
        {
            _joinerDeckId = joinerDeckId,
            CurrentRoundId = snapshot.CurrentRoundId,
            CurrentRoundNumber = snapshot.CurrentRoundNumber,
            _duelResultsRecordedForRound = snapshot.DuelResultsRecordedForRound,
            _snapshotRevision = snapshot.Revision,
            _game = DuelGame.RestoreSnapshot(snapshot.Game),
            _pendingAttackerIndex = snapshot.PendingAttackerIndex,
            _pendingBlocksAvailable = snapshot.PendingBlocksAvailable,
            RestoredFromSnapshot = true,
            _lastDurableSnapshot = snapshot,
        };
        room.SideNames[DuelSide.Player2] = joinerName;
        room.SideConnections[DuelSide.Player2] = snapshot.IsBotMatch
            ? MatchBot.ConnectionPrefix + code
            : "";
        room._sideUserIds[DuelSide.Player1] = hostUserId;
        room._sideUserIds[DuelSide.Player2] = joinerUserId;
        foreach (var request in snapshot.RematchRequested)
            room._rematchRequested[request.Key] = request.Value;
        room._processedActionKeys.UnionWith(snapshot.ProcessedActionKeys);
        foreach (var result in snapshot.ActionResults)
            room._actionResults[result.Key] = result.Value;
        if (snapshot.IsBotMatch)
            room.Bot = new MatchBot(room, room._game!.Player2, DuelSide.Player2);
        return room;
    }

    /// <summary>Set the local fast-path after the durable database transaction
    /// commits. The database round claim is the cross-call/process authority.</summary>
    public void MarkDuelResultsRecorded()
    {
        lock (_gate)
        {
            _duelResultsRecordedForRound = true;
        }
    }

    /// <summary>Remember a snapshot only after its database write has committed.</summary>
    public void MarkSnapshotPersisted(MatchRoomSnapshot snapshot)
    {
        ArgumentNullException.ThrowIfNull(snapshot);
        lock (_gate)
        {
            if (_lastDurableSnapshot is null || snapshot.Revision >= _lastDurableSnapshot.Revision)
                _lastDurableSnapshot = snapshot;
            _snapshotRevision = Math.Max(_snapshotRevision, snapshot.Revision);
            _persistenceFaulted = false;
        }
    }

    /// <summary>Expose the last checkpoint known to have committed to the database.</summary>
    public MatchRoomSnapshot? LastDurableSnapshot
    {
        get { lock (_gate) return _lastDurableSnapshot; }
    }

    /// <summary>Install a checkpoint that the caller has verified is durable.</summary>
    public void RestoreFromPersistedSnapshot(MatchRoomSnapshot snapshot)
    {
        ArgumentNullException.ThrowIfNull(snapshot);
        if (snapshot.Version != MatchRoomSnapshot.CurrentVersion)
            throw new InvalidOperationException($"Unsupported match-room snapshot version {snapshot.Version}.");
        if (snapshot.CurrentRoundId == Guid.Empty || snapshot.CurrentRoundNumber < 1)
            throw new InvalidOperationException("Match-room snapshot has invalid round metadata.");
        lock (_gate)
        {
            ApplySnapshotState(snapshot);
            _lastDurableSnapshot = snapshot;
            _persistenceFaulted = false;
        }
    }

    /// <summary>
    /// Restore the last committed game state after a snapshot write fails, then
    /// fail closed so later actions cannot build on an uncommitted state.
    /// </summary>
    public void RollbackUnpersistedChanges()
    {
        lock (_gate)
        {
            if (_lastDurableSnapshot is { } snapshot)
                ApplySnapshotState(snapshot);
            _persistenceFaulted = true;
        }
    }

    private void ApplySnapshotState(MatchRoomSnapshot snapshot)
    {
        _game = DuelGame.RestoreSnapshot(snapshot.Game);
        _pendingAttackerIndex = snapshot.PendingAttackerIndex;
        _pendingBlocksAvailable = snapshot.PendingBlocksAvailable;
        CurrentRoundId = snapshot.CurrentRoundId;
        CurrentRoundNumber = snapshot.CurrentRoundNumber;
        _duelResultsRecordedForRound = snapshot.DuelResultsRecordedForRound;
        _snapshotRevision = snapshot.Revision;
        _rematchRequested.Clear();
        foreach (var request in snapshot.RematchRequested)
            _rematchRequested[request.Key] = request.Value;
        _processedActionKeys.Clear();
        _processedActionKeys.UnionWith(snapshot.ProcessedActionKeys);
        _actionResults.Clear();
        foreach (var result in snapshot.ActionResults)
            _actionResults[result.Key] = result.Value;
        Bot = snapshot.IsBotMatch
            ? new MatchBot(this, _game.Player2, DuelSide.Player2)
            : null;
    }

    private readonly Dictionary<string, Guid?> _sideUserIds = new();

    /// <summary>Bind a seat to the authenticated user that claimed it, if any.
    /// Guest seats stay null and keep the connection-based rules.</summary>
    public void SetSideUser(string side, Guid? userId)
    {
        lock (_gate)
        {
            _sideUserIds[side] = userId;
        }
    }

    /// <summary>The authenticated owner of a seat, or null for guests and bots.</summary>
    public Guid? SideUser(string side)
    {
        lock (_gate)
        {
            return _sideUserIds.TryGetValue(side, out var id) ? id : null;
        }
    }

    /// <summary>The server-side AI pilot for a vs-AI match, if any.</summary>
    public MatchBot? Bot { get; private set; }

    /// <summary>True when the given side is seated by a server-side bot, not a real connection.</summary>
    public bool IsBotSide(string side) =>
        SideConnections.TryGetValue(side, out var connection) &&
        connection.StartsWith(MatchBot.ConnectionPrefix, StringComparison.Ordinal);

    public string? WinnerSide => _game is null || _game.Winner is null
        ? null
        : DuelSide.FromIndex(_game.Winner == _game.Player1 ? 0 : 1);

    public string? ConnectionSide(string connectionId)
    {
        foreach (var kv in SideConnections)
        {
            if (string.Equals(kv.Value, connectionId, StringComparison.Ordinal))
                return kv.Key;
        }
        return null;
    }

    /// <summary>The side whose turn it currently is, or null after the match ends.</summary>
    public string? ActiveSide()
    {
        DuelGame? game;
        lock (_gate)
        {
            game = _game;
        }
        if (game is null || game.IsGameOver)
            return null;
        return DuelSide.FromIndex(game.ActivePlayer == game.Player1 ? 0 : 1);
    }

    /// <summary>The side that must answer a pending blocking decision, or null.</summary>
    public string? BlockDecisionSide()
    {
        DuelGame? game;
        lock (_gate)
        {
            game = _game;
        }
        if (game is null || game.IsGameOver)
            return null;
        return DuelSide.FromIndex(game.Opponent == game.Player1 ? 0 : 1);
    }

    /// <summary>Register the second participant; returns false if already full.</summary>
    public bool TryAddSecond(string connectionId, string name, Guid? joinerDeckId = null)
    {
        lock (_gate)
        {
            if (HasSecondPlayer)
                return false;
            SideConnections[DuelSide.Player2] = connectionId;
            SideNames[DuelSide.Player2] = name;
            _joinerDeckId = joinerDeckId;
            return true;
        }
    }

    /// <summary>
    /// Seat a server-side AI bot as the second player (vs-AI match). The bot gets a
    /// random deck (its joiner deck is never supplied) and is driven by
    /// <see cref="MatchBot"/> once the game starts. Returns false if already full.
    /// </summary>
    public bool TryAddBot(string name)
    {
        lock (_gate)
        {
            if (HasSecondPlayer)
                return false;
            SideConnections[DuelSide.Player2] = MatchBot.ConnectionPrefix + Code;
            SideNames[DuelSide.Player2] = string.IsNullOrWhiteSpace(name) ? "AI (Standard)" : name;
            _joinerDeckId = null;
            return true;
        }
    }

    /// <summary>
    /// Start the authoritative engine. Each side uses its selected saved deck when
    /// one was passed (and still loads/validates), otherwise a random deck is built.
    /// </summary>
    public void StartGame()
    {
        lock (_gate)
        {
            StartGameCore();
        }
    }

    private void StartGameCore()
    {
        var rng = new SnapshotRandom();
        var p1 = new Player(SideNames[DuelSide.Player1], BuildDeck(_hostDeckId, rng));
        var p2 = new Player(SideNames[DuelSide.Player2], BuildDeck(_joinerDeckId, rng));
        var game = new DuelGame(p1, p2, rng);
        game.StartGame(shuffle: true);
        _game = game;
        _pendingAttackerIndex = null;
        _pendingBlocksAvailable = 0;
        _rematchRequested.Clear();
        _processedActionKeys.Clear();
        _actionResults.Clear();
        _duelResultsRecordedForRound = false;
        Bot = IsBotSide(DuelSide.Player2) ? new MatchBot(this, p2, DuelSide.Player2) : null;
    }

    private readonly Dictionary<string, bool> _rematchRequested = new();

    /// <summary>
    /// A seated human asks for a rematch of the finished match. The same two seats
    /// (and their decks) start a fresh <see cref="DuelGame"/> as soon as both sides
    /// have asked. A server-side bot always accepts, so a vs-AI rematch restarts on
    /// the human's single request.
    /// </summary>
    public (bool Restarted, string? Error) RequestRematch(string side)
    {
        lock (_gate)
        {
            if (_persistenceFaulted)
                return (false, PersistenceFaultMessage);
            if (_game is null)
                return (false, "The match has not started yet.");
            if (!_game.IsGameOver)
                return (false, "The match has not ended yet.");
            if (!HasSecondPlayer)
                return (false, "The match never got a second player.");
            if (IsBotSide(side))
                return (false, "The AI does not request rematches.");

            _rematchRequested[side] = true;

            var other = side == DuelSide.Player1 ? DuelSide.Player2 : DuelSide.Player1;
            if (IsBotSide(other) || _rematchRequested.TryGetValue(other, out var ready) && ready)
            {
                CurrentRoundNumber++;
                CurrentRoundId = Guid.NewGuid();
                StartGameCore();
                return (true, null);
            }
            return (false, null); // waiting for the other side
        }
    }

    /// <summary>Re-point a seat's SignalR transport after the occupant reconnects.</summary>
    public void Reseat(string side, string connectionId)
    {
        lock (_gate)
        {
            SideConnections[side] = connectionId;
        }
    }

    private List<Card> BuildDeck(Guid? deckId, Random rng)
    {
        if (deckId is { } id && _deckLoader is not null && _deckLoader(id) is { Count: 40 } saved)
            return saved;
        return MatchCardCatalog.BuildRandomDeck(rng);
    }

    /// <summary>
    /// Run a caller-supplied game mutation under the match gate. Returns true on
    /// success, or false (with the message) when the action was illegal.
    /// </summary>
    public bool Execute(Action<DuelGame> action, out string? error)
        => Execute(null, null, action, out error);

    /// <summary>
    /// Apply a player action once per side and round. The receipt is included in
    /// the next durable room snapshot, so a client retry after a lost response
    /// resumes the current state without applying the mutation twice.
    /// </summary>
    public bool Execute(
        string? side,
        string? actionId,
        Action<DuelGame> action,
        out string? error,
        Func<CardState?>? resultFactory = null)
    {
        lock (_gate)
        {
            if (_persistenceFaulted)
            {
                error = PersistenceFaultMessage;
                return false;
            }
            if (_game is null)
            {
                error = "The match has not started yet.";
                return false;
            }
            if (!TryGetActionKey(side, actionId, out var actionKey, out error))
                return false;
            if (actionKey is not null && _processedActionKeys.Contains(actionKey))
            {
                error = null;
                return true;
            }
            try
            {
                action(_game);
                if (actionKey is not null)
                {
                    _processedActionKeys.Add(actionKey);
                    if (resultFactory?.Invoke() is { } result)
                        _actionResults[actionKey] = result;
                }
                error = null;
                return true;
            }
            catch (RuleViolationException ex)
            {
                error = ex.Message;
                return false;
            }
        }
    }

    private static bool TryGetActionKey(string? side, string? actionId, out string? actionKey, out string? error)
    {
        actionKey = null;
        error = null;
        if (string.IsNullOrWhiteSpace(actionId))
            return true; // Compatibility for older clients that do not send an action ID.
        if (actionId.Length > 64 || side is not (DuelSide.Player1 or DuelSide.Player2))
        {
            error = "The action identifier or player side is invalid.";
            return false;
        }
        actionKey = side + ":" + actionId;
        return true;
    }

    /// <summary>Check the durable/current round receipt before applying turn or window checks.</summary>
    public bool WasActionProcessed(string side, string? actionId)
    {
        if (!TryGetActionKey(side, actionId, out var actionKey, out _)
            || actionKey is null)
            return false;
        lock (_gate)
            return _processedActionKeys.Contains(actionKey);
    }

    public bool TryGetActionResult(string side, string? actionId, out CardState? result)
    {
        result = null;
        if (!TryGetActionKey(side, actionId, out var actionKey, out _)
            || actionKey is null)
            return false;
        lock (_gate)
            return _actionResults.TryGetValue(actionKey, out result);
    }

    /// <summary>
    /// The given side resigns: the engine records the opponent as winner.
    /// Returns false when there is no live game or it already ended.
    /// </summary>
    public bool SurrenderSide(string side)
        => SurrenderSide(side, null, out _);

    public bool SurrenderSide(string side, string? actionId, out string? error)
    {
        lock (_gate)
        {
            if (_persistenceFaulted)
            {
                error = PersistenceFaultMessage;
                return false;
            }
            if (!TryGetActionKey(side, actionId, out var actionKey, out error))
                return false;
            if (actionKey is not null && _processedActionKeys.Contains(actionKey))
            {
                error = null;
                return true;
            }
            if (_game is null || _game.IsGameOver)
            {
                error = "The match has already ended.";
                return false;
            }
            var player = side == DuelSide.Player1 ? _game.Player1 : _game.Player2;
            _game.Surrender(player);
            if (actionKey is not null)
                _processedActionKeys.Add(actionKey);
            error = null;
            return true;
        }
    }

    /// <summary>
    /// True while an attack is declared on a player and the defender may choose a
    /// Blocker creature or pass. The attack itself is not resolved until then.
    /// </summary>
    public bool HasPendingBlock
    {
        get
        {
            lock (_gate)
            {
                return _pendingAttackerIndex is not null;
            }
        }
    }

    /// <summary>Index of the attacker awaiting a blocking decision, or null when none.</summary>
    public int? PendingAttackerIndex
    {
        get
        {
            lock (_gate)
            {
                return _pendingAttackerIndex;
            }
        }
    }

    /// <summary>
    /// Declare a direct player attack. When the defender has at least one legal
    /// Blocker, the attack pauses for <see cref="BlockAttack"/>/<see cref="PassBlock"/>
    /// instead of resolving immediately. Returns true when the action was accepted.
    /// </summary>
    public (bool Ok, int BlocksAvailable, string? Error) DeclarePlayerAttack(int attackerIndex)
        => DeclarePlayerAttack(null, null, attackerIndex);

    public (bool Ok, int BlocksAvailable, string? Error) DeclarePlayerAttack(
        string? side,
        string? actionId,
        int attackerIndex)
    {
        lock (_gate)
        {
            if (_persistenceFaulted)
                return (false, 0, PersistenceFaultMessage);
            if (_game is null)
                return (false, 0, "The match has not started yet.");
            if (!TryGetActionKey(side, actionId, out var actionKey, out var actionIdError))
                return (false, 0, actionIdError);
            if (actionKey is not null && _processedActionKeys.Contains(actionKey))
                return (true, _pendingBlocksAvailable, null);
            if (_game.IsGameOver)
                return (false, 0, "The match has already ended.");
            if (_pendingAttackerIndex is not null)
                return (false, 0, "An attack is already awaiting a blocking decision.");
            if (HasPendingShieldTriggers(_game))
                return (false, 0, "Resolve the pending Shield Trigger cards first.");

            try
            {
                _game.ValidatePlayerAttack(attackerIndex);
            }
            catch (RuleViolationException ex)
            {
                return (false, 0, ex.Message);
            }

            var blocks = _game.ReadyBlockerChoices(attackerIndex);
            if (blocks > 0)
            {
                _pendingAttackerIndex = attackerIndex;
                _pendingBlocksAvailable = blocks;
                if (actionKey is not null)
                    _processedActionKeys.Add(actionKey);
                return (true, blocks, null);
            }

            _game.AttackPlayer(attackerIndex);
            if (actionKey is not null)
                _processedActionKeys.Add(actionKey);
            return (true, 0, null);
        }
    }

    /// <summary>Resolve a pending player attack by blocking it with the defender's creature.</summary>
    public (bool Ok, string? Error) BlockPendingAttack(int blockerIndex)
        => BlockPendingAttack(null, null, blockerIndex);

    public (bool Ok, string? Error) BlockPendingAttack(string? side, string? actionId, int blockerIndex)
    {
        lock (_gate)
        {
            if (_persistenceFaulted)
                return (false, PersistenceFaultMessage);
            if (_game is null)
                return (false, "The match has not started yet.");
            if (!TryGetActionKey(side, actionId, out var actionKey, out var actionIdError))
                return (false, actionIdError);
            if (actionKey is not null && _processedActionKeys.Contains(actionKey))
                return (true, null);
            if (_game.IsGameOver)
                return (false, "The match has already ended.");
            if (_pendingAttackerIndex is not int attackerIndex)
                return (false, "There is no attack awaiting a blocker.");
            if (HasPendingShieldTriggers(_game))
                return (false, "Resolve the pending Shield Trigger cards first.");

            try
            {
                _game.AttackPlayer(attackerIndex, _game.Opponent, blockerIndex);
            }
            catch (RuleViolationException ex)
            {
                return (false, ex.Message);
            }

            _pendingAttackerIndex = null;
            _pendingBlocksAvailable = 0;
            if (actionKey is not null)
                _processedActionKeys.Add(actionKey);
            return (true, null);
        }
    }

    /// <summary>Pass on blocking a pending player attack, resolving it unblocked.</summary>
    public (bool Ok, string? Error) PassPendingAttack()
        => PassPendingAttack(null, null);

    public (bool Ok, string? Error) PassPendingAttack(string? side, string? actionId)
    {
        lock (_gate)
        {
            if (_persistenceFaulted)
                return (false, PersistenceFaultMessage);
            if (_game is null)
                return (false, "The match has not started yet.");
            if (!TryGetActionKey(side, actionId, out var actionKey, out var actionIdError))
                return (false, actionIdError);
            if (actionKey is not null && _processedActionKeys.Contains(actionKey))
                return (true, null);
            if (_game.IsGameOver)
                return (false, "The match has already ended.");
            if (_pendingAttackerIndex is not int attackerIndex)
                return (false, "There is no attack awaiting a blocker.");
            if (HasPendingShieldTriggers(_game))
                return (false, "Resolve the pending Shield Trigger cards first.");

            try
            {
                _game.AttackPlayer(attackerIndex);
            }
            catch (RuleViolationException ex)
            {
                return (false, ex.Message);
            }

            _pendingAttackerIndex = null;
            _pendingBlocksAvailable = 0;
            if (actionKey is not null)
                _processedActionKeys.Add(actionKey);
            return (true, null);
        }
    }

    private static bool HasPendingShieldTriggers(DuelGame game) => game.ShieldTriggerWindowActive;

    // ------------------------------------------------------------ targeting helpers

    /// <summary>Maps a DuelSide string to the authoritative player in this match.</summary>
    public Player? PlayerForSide(string? side)
    {
        DuelGame? game;
        lock (_gate)
        {
            game = _game;
        }
        if (game is null)
            return null;
        return side == DuelSide.Player1 ? game.Player1 : game.Player2;
    }

    /// <summary>The player whose pending Shield Trigger cards may be played right now.</summary>
    public Player? ShieldTriggerOwnerOf(Player? simpleGuardUnused = null)
    {
        DuelGame? game;
        lock (_gate)
        {
            game = _game;
        }
        return game?.ShieldTriggerOwner;
    }

    /// <summary>True when the given side's player may currently play their Shield Trigger cards.</summary>
    public bool IsShieldTriggerOwnerSide(string side)
    {
        var owner = ShieldTriggerOwnerOf();
        if (owner is null)
            return false;
        DuelGame? game;
        lock (_gate)
        {
            game = _game;
        }
        if (game is null)
            return false;
        return side == DuelSide.Player1 ? ReferenceEquals(owner, game.Player1) : ReferenceEquals(owner, game.Player2);
    }

    /// <summary>Build a viewer-relative state snapshot for the given side.</summary>
    public DuelGameState StateFor(string side)
    {
        DuelGame? game;
        int? pendingAttacker;
        int blocksAvailable;
        lock (_gate)
        {
            game = _game;
            pendingAttacker = _pendingAttackerIndex;
            blocksAvailable = _pendingBlocksAvailable;
        }
        DuelGameState state;
        if (game is null)
        {
            state = new DuelGameState { MatchCode = Code, YourSide = side };
        }
        else
        {
            state = DuelGameState.From(game, Code, side);
            if (pendingAttacker is int attackerIndex)
            {
                // The active player's attacking creature is awaiting a block decision.
                state.AttackPending = true;
                state.AttackPendingAttackerIndex = attackerIndex;
                state.BlocksAvailable = blocksAvailable;
            }
        }
        return state;
    }
}
