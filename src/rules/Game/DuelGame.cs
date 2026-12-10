using System;
using System.Collections.Generic;
using System.Linq;

namespace DuelMasters.Domain;

/// <summary>A targeted spell / on-play choice: the owning player and a battle-zone index.</summary>
public readonly record struct SpellTarget(Player Owner, int Index);

/// <summary>
/// Turn-by-turn rules engine for a two-player Duel Masters game.
///
/// Pure and engine-independent: the Godot client, backend, AI and tests all share
/// this logic. It enforces the phase flow - Untap, Draw, Main (mana -> summon ->
/// attacks), End - with shield breaking and the shield-trigger interrupt window,
/// plus the card keyword / effect catalogue rules implemented by each card.
/// </summary>
public sealed class DuelGame
{
    private int _activeIndex;
    private bool _manaChargedThisTurn;
    private bool _hasAttackedThisTurn;
    private bool _castSpellThisTurn;
    private readonly List<CardInstance> _pendingShieldTriggers = new();
    private Player? _shieldTriggerOwner;

    /// <summary>
    /// Owner + top-of-deck cards while a "look at the top N cards, put them back in
    /// any order" tap ability is awaiting the player's reorder decision. The deck is
    /// not touched until <see cref="SubmitScryOrder"/> is called.
    /// </summary>
    private Player? _scryOwner;
    private readonly List<Card> _scryCards = new();

    /// <summary>
    /// The "you may ..." choice offered by an attacking creature's attack trigger
    /// (DM-08 Migalo / Vikorakys / Gachack / Slaphappy). While the window is open no
    /// further action is allowed until the attacker answers or declines; the attack's
    /// remaining steps are suspended in <see cref="_attackContinuation"/> and resume
    /// automatically once the choice is made.
    /// </summary>
    private AttackDecisionKind _attackDecisionKind;
    private CardInstance? _attackDecisionSource;
    private int _attackDecisionValue;
    private readonly List<CardInstance> _attackDecisionTargets = new();

    /// <summary>Explicit continuation state for an attack interrupted by a may-choice.</summary>
    private AttackContinuationKind _attackContinuationKind;
    private CardInstance? _attackContinuationAttacker;
    private Player? _attackContinuationBlockerOwner;
    private int? _attackContinuationBlockerIndex;
    private CardInstance? _attackContinuationCreatureTarget;

    /// <summary>
    /// Effects granted by a tap ability that persist until the end of the current
    /// turn ("at the end of this turn ...", "whenever ... this turn, ..."). Resolved
    /// during the end step and cleared when the turn ends.
    /// </summary>
    private readonly List<PendingTurnEffect> _pendingTurnEffects = new();

    /// <summary>
    /// Creatures that "whenever it battles this turn, destroy it after the battle"
    /// (Battleship Mutant's rider). A survivor of a battle it takes part in is
    /// destroyed once the battle is resolved; the marking lives for the turn only.
    /// </summary>
    private readonly HashSet<CardInstance> _pendingDestroyAfterBattle = new();

    /// <summary>Races whose creatures must attack this turn if able (Gigio's Hammer).</summary>
    private readonly HashSet<string> _pendingMustAttackRaces = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// Creatures summoned "at the end of the turn, destroy it" (Kachua), destroyed
    /// when the end step resolves and cleared with the other temporary state.
    /// </summary>
    private readonly HashSet<CardInstance> _pendingDestroyAtEot = new();

    private sealed record PendingTurnEffect(EffectId Id, Player Owner, string Race, int Value = 0);

    /// <summary>Which "you may" attack-trigger choice is awaiting an answer.</summary>
    public enum AttackDecisionKind
    {
        None,
        LookAtShields,
        SearchToHand,
        DestroyCreature,
        DestroyPowerAtMost,
    }

    public DuelGame(Player player1, Player player2, Random? rng = null)
    {
        Player1 = player1 ?? throw new ArgumentNullException(nameof(player1));
        Player2 = player2 ?? throw new ArgumentNullException(nameof(player2));
        Rng = rng ?? new SnapshotRandom();
    }

    public Player Player1 { get; }
    public Player Player2 { get; }
    private Random Rng { get; }

    public GamePhase Phase { get; private set; } = GamePhase.Untap;
    public int TurnNumber { get; private set; } = 1;

    /// <summary>True if the active player has already charged a mana card this turn.</summary>
    public bool ManaChargedThisTurn => _manaChargedThisTurn;

    /// <summary>True if the active player has already attacked this turn (attack lock).</summary>
    public bool HasAttackedThisTurn => _hasAttackedThisTurn;

    /// <summary>The player whose turn it currently is.</summary>
    public Player ActivePlayer => _activeIndex == 0 ? Player1 : Player2;

    /// <summary>The opponent of the active player.</summary>
    public Player Opponent => _activeIndex == 0 ? Player2 : Player1;

    /// <summary>Set once the game is actually won (0 shields, or deck out).</summary>
    public Player? Winner { get; private set; }

    public bool IsGameOver => Winner is not null;

    /// <summary>
    /// The given player resigns: the game ends immediately with the opponent
    /// as winner. Pending windows no longer matter - every action and state
    /// query short-circuits on <see cref="IsGameOver"/>. A stranger (neither
    /// seat) or an already-finished game changes nothing.
    /// </summary>
    public void Surrender(Player player)
    {
        if (IsGameOver)
            return;
        if (ReferenceEquals(player, Player1))
            Winner = Player2;
        else if (ReferenceEquals(player, Player2))
            Winner = Player1;
    }

    /// <summary>
    /// True while a broken shield with the Shield Trigger keyword waits to be played
    /// for free (or declined) by <see cref="ShieldTriggerOwner"/>. No other action may
    /// take place until the window is resolved.
    /// </summary>
    public bool ShieldTriggerWindowActive => _pendingShieldTriggers.Count > 0;

    /// <summary>The player allowed to play the pending shield triggers (the defender).</summary>
    public Player? ShieldTriggerOwner => _shieldTriggerOwner;

    /// <summary>True while a "put the looked-at deck cards back in order" decision is pending.</summary>
    public bool IsScryWindowActive => _scryOwner is not null;

    /// <summary>Owner of the pending deck-order decision, while a scry window is open.</summary>
    public Player? ScryOwner => _scryOwner;

    /// <summary>The top-of-deck cards currently being ordered, while a scry window is open.</summary>
    public IReadOnlyList<Card> ScryCards => _scryCards;

    /// <summary>The broken Shield Trigger cards awaiting a free-play decision, in break order.</summary>
    public IReadOnlyList<CardInstance> PendingShieldTriggers => _pendingShieldTriggers;

    /// <summary>Capture every rules-relevant mutable value in a versioned snapshot.</summary>
    public DuelGameSnapshot CaptureSnapshot()
    {
        if (Rng is not SnapshotRandom snapshotRandom)
            throw new InvalidOperationException("This game uses a non-snapshot-capable random source.");

        var cardIds = new Dictionary<Card, string>(ReferenceEqualityComparer.Instance);
        var instanceIds = new Dictionary<CardInstance, string>(ReferenceEqualityComparer.Instance);
        var cards = new List<CardSnapshot>();
        var instances = new List<CardInstanceSnapshot>();

        string AddCard(Card card)
        {
            if (cardIds.TryGetValue(card, out var existing))
                return existing;
            var id = $"c{cards.Count}";
            cardIds.Add(card, id);
            cards.Add(new CardSnapshot
            {
                Key = id,
                Id = card.Id,
                Name = card.Name,
                Civilization = card.Civilization,
                CardType = card.CardType,
                ManaCost = card.ManaCost,
                Power = card.Power,
                Race = card.Race,
                Keywords = card.Keywords.ToArray(),
                Effects = card.Effects.ToArray(),
                EvolutionOf = card.EvolutionOf,
                TapAbilities = card.TapAbilities.ToArray(),
                CrewCivilization = card.CrewCivilization,
            });
            return id;
        }

        string AddInstance(CardInstance instance)
        {
            if (instanceIds.TryGetValue(instance, out var existing))
                return existing;
            var id = $"i{instances.Count}";
            instanceIds.Add(instance, id);
            var cardId = AddCard(instance.Card);
            var state = new CardInstanceSnapshot
            {
                Id = id,
                CardId = cardId,
                OwnerIndex = instance.Owner is null ? null : PlayerIndex(instance.Owner),
                Zone = instance.Zone,
                IsTapped = instance.IsTapped,
                IsSummoningSick = instance.IsSummoningSick,
                AttackedThisTurn = instance.AttackedThisTurn,
                TempPower = instance.TempPower,
                TempAttackPower = instance.TempAttackPower,
                TempKeywords = instance.TempKeywords.ToArray(),
            };
            instances.Add(state);
            state.UnderneathIds = instance.Underneath.Select(AddInstance).ToArray();
            return id;
        }

        PlayerSnapshot CapturePlayer(Player player) => new()
        {
            Name = player.Name,
            DeckCardIds = player.Deck.Select(AddCard).ToArray(),
            ShieldCardIds = player.Shields.Select(AddCard).ToArray(),
            HandInstanceIds = player.Hand.Select(AddInstance).ToArray(),
            ManaInstanceIds = player.ManaZone.Select(AddInstance).ToArray(),
            BattleInstanceIds = player.BattleZone.Select(AddInstance).ToArray(),
            GraveyardInstanceIds = player.Graveyard.Select(AddInstance).ToArray(),
            HasLost = player.HasLost,
        };

        var playerSnapshots = new[] { CapturePlayer(Player1), CapturePlayer(Player2) };
        foreach (var trigger in _pendingShieldTriggers)
            AddInstance(trigger);
        foreach (var card in _scryCards)
            AddCard(card);
        if (_attackDecisionSource is not null)
            AddInstance(_attackDecisionSource);
        foreach (var target in _attackDecisionTargets)
            AddInstance(target);
        foreach (var instance in _pendingDestroyAfterBattle)
            AddInstance(instance);
        foreach (var instance in _pendingDestroyAtEot)
            AddInstance(instance);

        return new DuelGameSnapshot
        {
            Players = playerSnapshots,
            Cards = cards.ToArray(),
            Instances = instances.ToArray(),
            ActiveIndex = _activeIndex,
            Phase = Phase,
            TurnNumber = TurnNumber,
            ManaChargedThisTurn = _manaChargedThisTurn,
            HasAttackedThisTurn = _hasAttackedThisTurn,
            CastSpellThisTurn = _castSpellThisTurn,
            WinnerIndex = Winner is null ? null : PlayerIndex(Winner),
            RandomState = snapshotRandom.CaptureState(),
            PendingShieldTriggerIds = _pendingShieldTriggers.Select(id => instanceIds[id]).ToArray(),
            ShieldTriggerOwnerIndex = _shieldTriggerOwner is null ? null : PlayerIndex(_shieldTriggerOwner),
            ScryOwnerIndex = _scryOwner is null ? null : PlayerIndex(_scryOwner),
            ScryCardIds = _scryCards.Select(card => cardIds[card]).ToArray(),
            AttackDecisionKind = _attackDecisionKind,
            AttackDecisionSourceId = _attackDecisionSource is null ? null : instanceIds[_attackDecisionSource],
            AttackDecisionValue = _attackDecisionValue,
            AttackDecisionTargetIds = _attackDecisionTargets.Select(target => instanceIds[target]).ToArray(),
            PendingDestroyAfterBattleIds = _pendingDestroyAfterBattle.Select(instance => instanceIds[instance]).ToArray(),
            PendingDestroyAtEndOfTurnIds = _pendingDestroyAtEot.Select(instance => instanceIds[instance]).ToArray(),
            PendingMustAttackRaces = _pendingMustAttackRaces.ToArray(),
            PendingTurnEffects = _pendingTurnEffects.Select(effect => new PendingTurnEffectSnapshot
            {
                Id = effect.Id,
                OwnerIndex = PlayerIndex(effect.Owner),
                Race = effect.Race,
                Value = effect.Value,
            }).ToArray(),
            AttackContinuation = _attackContinuationKind == AttackContinuationKind.None
                ? null
                : new AttackContinuationSnapshot
                {
                    Kind = _attackContinuationKind,
                    AttackerId = instanceIds[_attackContinuationAttacker!],
                    BlockerOwnerIndex = _attackContinuationBlockerOwner is null
                        ? null
                        : PlayerIndex(_attackContinuationBlockerOwner),
                    BlockerIndex = _attackContinuationBlockerIndex,
                    CreatureTargetId = _attackContinuationCreatureTarget is null
                        ? null
                        : instanceIds[_attackContinuationCreatureTarget],
                },
        };
    }

    /// <summary>Restore a game snapshot, rejecting unknown versions and invalid references.</summary>
    public static DuelGame RestoreSnapshot(DuelGameSnapshot snapshot)
    {
        ArgumentNullException.ThrowIfNull(snapshot);
        if (snapshot.Version != DuelGameSnapshot.CurrentVersion)
            throw new InvalidOperationException($"Unsupported duel snapshot version {snapshot.Version}.");
        if (snapshot.Players is not { Length: 2 })
            throw new InvalidOperationException("A duel snapshot must contain exactly two players.");

        var cards = snapshot.Cards.ToDictionary(c => c.Key, c => new Card(
            c.Id, c.Name, c.Civilization, c.CardType, c.ManaCost, c.Power, c.Race,
            c.Keywords, c.Effects, c.EvolutionOf, c.TapAbilities, c.CrewCivilization),
            StringComparer.Ordinal);
        Card GetCard(string id) => cards.TryGetValue(id, out var card)
            ? card
            : throw new InvalidOperationException($"Snapshot references missing card '{id}'.");

        var players = snapshot.Players.Select(p => new Player(p.Name, p.DeckCardIds.Select(GetCard))).ToArray();
        var player1 = players[0];
        var player2 = players[1];
        var restored = new DuelGame(player1, player2, new SnapshotRandom(snapshot.RandomState));
        var instances = new Dictionary<string, CardInstance>(StringComparer.Ordinal);

        foreach (var state in snapshot.Instances)
        {
            var owner = state.OwnerIndex switch
            {
                null => null,
                0 => player1,
                1 => player2,
                _ => throw new InvalidOperationException("Snapshot contains an invalid instance owner."),
            };
            var instance = new CardInstance(GetCard(state.CardId), owner)
            {
                Zone = state.Zone,
                IsTapped = state.IsTapped,
                IsSummoningSick = state.IsSummoningSick,
                AttackedThisTurn = state.AttackedThisTurn,
                TempPower = state.TempPower,
                TempAttackPower = state.TempAttackPower,
                TempKeywords = new HashSet<Keyword>(state.TempKeywords),
            };
            instances.Add(state.Id, instance);
        }

        CardInstance GetInstance(string id) => instances.TryGetValue(id, out var instance)
            ? instance
            : throw new InvalidOperationException($"Snapshot references missing card instance '{id}'.");
        foreach (var state in snapshot.Instances)
            GetInstance(state.Id).Underneath.AddRange(state.UnderneathIds.Select(GetInstance));

        static void AddInstances(List<CardInstance> target, string[] ids, Func<string, CardInstance> resolve) =>
            target.AddRange(ids.Select(resolve));
        for (var index = 0; index < players.Length; index++)
        {
            var state = snapshot.Players[index];
            var player = players[index];
            player.Deck.Clear();
            player.Deck.AddRange(state.DeckCardIds.Select(GetCard));
            player.Shields.AddRange(state.ShieldCardIds.Select(GetCard));
            AddInstances(player.Hand, state.HandInstanceIds, GetInstance);
            AddInstances(player.ManaZone, state.ManaInstanceIds, GetInstance);
            AddInstances(player.BattleZone, state.BattleInstanceIds, GetInstance);
            AddInstances(player.Graveyard, state.GraveyardInstanceIds, GetInstance);
            player.HasLost = state.HasLost;
        }

        Player GetPlayer(int index) => index switch
        {
            0 => player1,
            1 => player2,
            _ => throw new InvalidOperationException("Snapshot contains an invalid player index."),
        };
        restored._activeIndex = snapshot.ActiveIndex is 0 or 1
            ? snapshot.ActiveIndex
            : throw new InvalidOperationException("Snapshot contains an invalid active player.");
        restored.Phase = snapshot.Phase;
        restored.TurnNumber = snapshot.TurnNumber;
        restored._manaChargedThisTurn = snapshot.ManaChargedThisTurn;
        restored._hasAttackedThisTurn = snapshot.HasAttackedThisTurn;
        restored._castSpellThisTurn = snapshot.CastSpellThisTurn;
        restored.Winner = snapshot.WinnerIndex is int winnerIndex ? GetPlayer(winnerIndex) : null;
        restored._pendingShieldTriggers.AddRange(snapshot.PendingShieldTriggerIds.Select(GetInstance));
        restored._shieldTriggerOwner = snapshot.ShieldTriggerOwnerIndex is int shieldOwner ? GetPlayer(shieldOwner) : null;
        restored._scryOwner = snapshot.ScryOwnerIndex is int scryOwner ? GetPlayer(scryOwner) : null;
        restored._scryCards.AddRange(snapshot.ScryCardIds.Select(GetCard));
        restored._attackDecisionKind = snapshot.AttackDecisionKind;
        restored._attackDecisionSource = snapshot.AttackDecisionSourceId is null
            ? null
            : GetInstance(snapshot.AttackDecisionSourceId);
        restored._attackDecisionValue = snapshot.AttackDecisionValue;
        restored._attackDecisionTargets.AddRange(snapshot.AttackDecisionTargetIds.Select(GetInstance));
        foreach (var id in snapshot.PendingDestroyAfterBattleIds)
            restored._pendingDestroyAfterBattle.Add(GetInstance(id));
        foreach (var id in snapshot.PendingDestroyAtEndOfTurnIds)
            restored._pendingDestroyAtEot.Add(GetInstance(id));
        restored._pendingMustAttackRaces.UnionWith(snapshot.PendingMustAttackRaces);
        foreach (var effect in snapshot.PendingTurnEffects)
            restored._pendingTurnEffects.Add(new PendingTurnEffect(effect.Id, GetPlayer(effect.OwnerIndex), effect.Race, effect.Value));
        if (snapshot.AttackContinuation is { } continuation)
        {
            restored._attackContinuationKind = continuation.Kind;
            restored._attackContinuationAttacker = GetInstance(continuation.AttackerId);
            restored._attackContinuationBlockerOwner = continuation.BlockerOwnerIndex is int blockerOwner
                ? GetPlayer(blockerOwner)
                : null;
            restored._attackContinuationBlockerIndex = continuation.BlockerIndex;
            restored._attackContinuationCreatureTarget = continuation.CreatureTargetId is null
                ? null
                : GetInstance(continuation.CreatureTargetId);
        }
        ValidateSnapshotReferences(snapshot, instances.Keys.ToHashSet(StringComparer.Ordinal));
        return restored;
    }

    private int PlayerIndex(Player player)
    {
        if (ReferenceEquals(player, Player1))
            return 0;
        if (ReferenceEquals(player, Player2))
            return 1;
        throw new InvalidOperationException("Game state references a player outside this duel.");
    }

    private static void ValidateSnapshotReferences(
        DuelGameSnapshot snapshot,
        IReadOnlySet<string> instances)
    {
        foreach (var state in snapshot.Instances)
            foreach (var childId in state.UnderneathIds)
                if (!instances.Contains(childId))
                    throw new InvalidOperationException($"Snapshot references missing underlying instance '{childId}'.");
        if (snapshot.AttackContinuation is { } continuation
            && (continuation.Kind == AttackContinuationKind.None || !instances.Contains(continuation.AttackerId)
                || continuation.CreatureTargetId is not null && !instances.Contains(continuation.CreatureTargetId)))
            throw new InvalidOperationException("Snapshot contains an invalid suspended attack continuation.");
    }

    // ------------------------------------------------------------------ setup

    /// <summary>
    /// Shuffle decks, place 5 face-down shields, draw the opening hand.
    /// With <paramref name="shuffle"/> set to <c>false</c> the decks keep their
    /// caller-supplied order (index 0 remains the top), which makes turn-by-turn
    /// sequences deterministic and easy to assert in tests.
    /// </summary>
    /// <exception cref="RuleViolationException">A deck has fewer than 10 cards.</exception>
    public void StartGame(bool shuffle = true)
    {
        foreach (var p in new[] { Player1, Player2 })
        {
            if (p.Deck.Count < 10)
                throw new RuleViolationException(
                    $"'{p.Name}' needs at least 10 cards to start (5 shields + 5 opening hand), but only has {p.Deck.Count}.");

            if (shuffle)
            {
                var shuffled = p.Deck.OrderBy(_ => Rng.Next()).ToList();
                p.Deck.Clear();
                p.Deck.AddRange(shuffled);
            }

            // The top 5 cards of the deck become the face-down shields.
            for (var i = 0; i < 5 && p.Deck.Count > 0; i++)
            {
                p.Shields.Add(p.Deck[0]);
                p.Deck.RemoveAt(0);
            }

            DrawToHand(p, 5);
        }

        _activeIndex = 0;
        TurnNumber = 1;
        Phase = GamePhase.Untap;
        Winner = null;
    }

    // ------------------------------------------------------------------ phases

    /// <summary>Begin the active player's turn: untap, reset per-turn flags, enter Draw.</summary>
    public void StartTurn()
    {
        EnsureNotOver();
        var active = ActivePlayer;

        foreach (var c in active.ManaZone) c.IsTapped = false;
        foreach (var c in active.BattleZone) c.IsTapped = false;
        // Creatures become ready at the start of their owner's turn.
        foreach (var c in active.BattleZone) c.IsSummoningSick = false;
        foreach (var c in active.BattleZone) c.TempPower = 0;
        foreach (var c in active.BattleZone) c.AttackedThisTurn = false;
        _manaChargedThisTurn = false;
        _hasAttackedThisTurn = false;
        _castSpellThisTurn = false;

        Phase = GamePhase.Draw;
    }

    /// <summary>The active player draws one card, then proceeds to the Main phase.</summary>
    public void Draw(int amount = 1)
    {
        EnsureTurnPhase(GamePhase.Draw);
        DrawToHand(ActivePlayer, amount);
        CheckDeckOut(ActivePlayer);
        Phase = GamePhase.Main;
    }

    /// <summary>
    /// End the Main phase, moving to the End phase before the turn ends. Refuses to
    /// end while a ready creature that "attacks each turn" still has a legal attack.
    /// </summary>
    public void EndMainPhase()
    {
        EnsureTurnPhase(GamePhase.Main);
        EnsureScryWindowClosed();
        var mustAttack = MustAttackList();
        if (mustAttack.Count > 0)
            throw new RuleViolationException(
                $"'{string.Join(", ", mustAttack.Select(m => m.Card.Name))}' must attack before you can end the turn (attacks each turn if able).");
        Phase = GamePhase.End;
    }

    /// <summary>End the active player's turn and advance to the opponent.</summary>
    public void EndTurn()
    {
        EnsureTurnPhase(GamePhase.End);

        // Survivor: at the end of each turn, a creature with Survivor that is its
        // owner's only creature in the battle zone is destroyed.
        foreach (var p in new[] { Player1, Player2 })
        {
            if (p.BattleZone.Count == 1)
            {
                var only = p.BattleZone[0];
                if (only.Card.HasKeyword(Keyword.Survivor))
                    DestroyCreature(only);
            }
        }

        // Tap-ability "at the end of this turn" effects resolve here.
        ResolvePendingTurnEffects();

        // "Until end of turn" effects (tap-ability grants, temporary power boosts,
        // etc.) expire here.
        foreach (var p in new[] { Player1, Player2 })
        {
            foreach (var c in p.BattleZone)
            {
                c.ClearEndOfTurnKeywords();
                c.TempPower = 0;
                c.TempAttackPower = 0;
            }
        }
        _pendingTurnEffects.Clear();
        _pendingDestroyAfterBattle.Clear();
        _pendingMustAttackRaces.Clear();
        _pendingDestroyAtEot.Clear();

        _activeIndex = 1 - _activeIndex;
        TurnNumber++;
        Phase = GamePhase.Untap;
    }

    // ------------------------------------------------------- tap abilities

    /// <summary>
    /// True if the battle-zone creature at <paramref name="index"/> may use one of
    /// its Tap Abilities right now. A Tap Ability can only be used on its owner's
    /// turn, during the Main phase, before any creature has attacked, while the
    /// creature is untapped and not summoning-sick, and never during a Shield Trigger
    /// window or after the game is over. Some abilities additionally need a legal
    /// target to exist before they can be activated.
    /// </summary>
    public bool CanUseTapAbility(Player player, int index)
    {
        if (IsGameOver || Phase != GamePhase.Main || ShieldTriggerWindowActive || IsScryWindowActive)
            return false;
        if (!ReferenceEquals(player, ActivePlayer) || _hasAttackedThisTurn)
            return false;
        if (index < 0 || index >= player.BattleZone.Count)
            return false;
        var c = player.BattleZone[index];
        if (!c.Card.HasTapAbility || c.IsTapped || c.IsSummoningSick)
            return false;
        foreach (var eff in c.Card.TapAbilities)
        {
            if (eff.Id == EffectId.Tap_NotModelled)
                continue;
            if (eff.Id == EffectId.Tap_ChooseShieldLook && player.ShieldCount == 0)
                continue;
            if (eff.Id == EffectId.Tap_ScryTopCards && player.Deck.Count < Math.Max(1, eff.Value))
                continue;
            if (eff.Target == EffectTargetScope.None || TapTargetPool(player, eff).Count > 0)
                return true;
        }
        return false;
    }

    /// <summary>Activate one of the active player's tap-ability creatures with no target.</summary>
    public void ActivateTapAbility(int creatureIndex) => ActivateTapAbility(creatureIndex, null);

    /// <summary>Activate one of the active player's tap-ability creatures, naming its targets and race.</summary>
    public void ActivateTapAbility(int creatureIndex, IReadOnlyList<SpellTarget>? targets, string? race = null)
    {
        EnsureMain();
        EnsureTriggerWindowClosed();
        EnsureScryWindowClosed();
        if (_hasAttackedThisTurn)
            throw new RuleViolationException("You cannot use a tap ability after a creature has attacked.");
        if (creatureIndex < 0 || creatureIndex >= ActivePlayer.BattleZone.Count)
            throw new RuleViolationException("The creature index is out of range of the battle zone.");
        var creature = ActivePlayer.BattleZone[creatureIndex];
        if (!creature.Card.HasTapAbility)
            throw new RuleViolationException($"'{creature.Card.Name}' has no tap ability.");
        if (creature.IsTapped)
            throw new RuleViolationException($"'{creature.Card.Name}' is already tapped.");
        if (creature.IsSummoningSick)
            throw new RuleViolationException($"'{creature.Card.Name}' has summoning sickness and cannot use its tap ability.");
        if (creature.Card.TapAbilities.All(e => e.Id == EffectId.Tap_NotModelled))
            throw new RuleViolationException($"'{creature.Card.Name}' has a tap ability that is not modelled yet.");

        // Decision-based abilities cannot resolve through this generic path; refuse
        // before the tap is paid so a client that chose the wrong activation does
        // not burn the creature's tap. They have dedicated activation methods.
        foreach (var e in creature.Card.TapAbilities)
        {
            if (e.Id == EffectId.Tap_ChooseShieldLook)
                throw new RuleViolationException($"'{creature.Card.Name}' needs a shield choice for its tap ability.");
            if (e.Id == EffectId.Tap_ScryTopCards)
                throw new RuleViolationException($"'{creature.Card.Name}' needs a deck-order decision for its tap ability.");
        }

        // An ability that says "choose a race" needs the caller to name one of the
        // races currently present in either battle zone (the engine-computed pool).
        if (creature.Card.TapAbilities.Any(e => IsRaceChoosingEffect(e.Id)))
        {
            var choices = LegalRaceChoices(ActivePlayer);
            if (string.IsNullOrWhiteSpace(race) || !choices.Contains(race, StringComparer.OrdinalIgnoreCase))
                throw new RuleViolationException($"'{creature.Card.Name}' needs a race in the battle zone for its tap ability.");
        }

        // Tapping the creature pays the activation cost. Because it is now tapped it
        // can no longer attack this turn, but the other creatures may still attack,
        // so this deliberately does NOT flip the "has attacked" lock.
        creature.Tap();
        ResolveTapAbilities(creature, targets, race);
    }

    /// <summary>Activate one of <paramref name="actor"/>'s tap-ability creatures (used by the AI and tests).</summary>
    public void ActivateTapAbility(int creatureIndex, Player actor, IReadOnlyList<SpellTarget>? targets, string? race = null)
    {
        if (!ReferenceEquals(actor, ActivePlayer))
            throw new RuleViolationException("You may only use your own creatures' tap abilities.");
        ActivateTapAbility(creatureIndex, targets, race);
    }

    /// <summary>
    /// Activate a "choose one of your shields and look at it" Tap Ability on the
    /// active player's creature, naming the shield the owner inspected (an index
    /// into <see cref="Player.Shields"/>). Tapping the creature is the entire
    /// resolution - the looked-at shield stays exactly where it was.
    /// </summary>
    public void ActivateTapAbilityShield(int creatureIndex, int shieldIndex)
        => ActivateTapAbilityShield(creatureIndex, ActivePlayer, shieldIndex);

    /// <summary>Activate one of <paramref name="actor"/>'s shield-look tap-ability creatures (used by the AI and tests).</summary>
    public void ActivateTapAbilityShield(int creatureIndex, Player actor, int shieldIndex)
    {
        EnsureMain();
        EnsureTriggerWindowClosed();
        EnsureScryWindowClosed();
        if (_hasAttackedThisTurn)
            throw new RuleViolationException("You cannot use a tap ability after a creature has attacked.");
        if (!ReferenceEquals(actor, ActivePlayer))
            throw new RuleViolationException("You may only use your own creatures' tap abilities.");
        var creature = RequireTapCreature(actor, creatureIndex);
        RequireTapEffect(creature, EffectId.Tap_ChooseShieldLook);
        RequireOwnShield(actor, shieldIndex);
        creature.Tap();
    }

    /// <summary>
    /// Activate a "look at the top N cards of your deck, then put them back in any
    /// order" Tap Ability on the active player's creature. Tapping pays the cost,
    /// then the scry window opens: <see cref="ScryCards"/> exposes the top N and no
    /// further action is allowed until <see cref="SubmitScryOrder"/> replaces them.
    /// </summary>
    public void ActivateTapAbilityScry(int creatureIndex)
        => ActivateTapAbilityScry(creatureIndex, ActivePlayer);

    /// <summary>Activate one of <paramref name="actor"/>'s scry tap-ability creatures (used by the AI and tests).</summary>
    public void ActivateTapAbilityScry(int creatureIndex, Player actor)
    {
        EnsureMain();
        EnsureTriggerWindowClosed();
        EnsureScryWindowClosed();
        if (_hasAttackedThisTurn)
            throw new RuleViolationException("You cannot use a tap ability after a creature has attacked.");
        if (!ReferenceEquals(actor, ActivePlayer))
            throw new RuleViolationException("You may only use your own creatures' tap abilities.");
        var creature = RequireTapCreature(actor, creatureIndex);
        var eff = RequireTapEffect(creature, EffectId.Tap_ScryTopCards);
        var count = Math.Max(1, eff.Value);
        if (actor.Deck.Count < count)
            throw new RuleViolationException("Your deck does not have enough cards to look at.");
        creature.Tap();
        OpenScryWindow(actor, count);
    }

    // --------------------------------------------------------- Crew abilities

    /// <summary>
    /// True if the active player may activate the "Crew" ability on the battle-zone
    /// creature at <paramref name="abilityIndex"/> by tapping the creature at
    /// <paramref name="payerIndex"/> DC (DM-06). Crew widens the payer set: the
    /// ability holder itself may always pay, and so may any own creature of the
    /// ability's civilization - the tapped creature sacrifices its attack. The
    /// ordinary tap-ability timing rules (Main phase, before any attack, no pending
    /// decision window, ready payer) apply, and a targeted ability needs a legal
    /// target to exist. A tapped holder can still be "used" - a crew creature pays.
    /// </summary>
    public bool CanUseCrewAbility(int abilityIndex, int payerIndex)
        => CanUseCrewAbility(ActivePlayer, abilityIndex, payerIndex);

    /// <summary>Player-scoped <see cref="CanUseCrewAbility(int,int)"/> used by the AI and tests.</summary>
    public bool CanUseCrewAbility(Player player, int abilityIndex, int payerIndex)
    {
        if (IsGameOver || Phase != GamePhase.Main || ShieldTriggerWindowActive || IsScryWindowActive)
            return false;
        if (!ReferenceEquals(player, ActivePlayer) || _hasAttackedThisTurn)
            return false;
        if (abilityIndex < 0 || abilityIndex >= player.BattleZone.Count)
            return false;
        var ability = player.BattleZone[abilityIndex];
        if (!ability.Card.HasCrew)
            return false;
        if (payerIndex < 0 || payerIndex >= player.BattleZone.Count)
            return false;
        var payer = player.BattleZone[payerIndex];
        if (payer.IsTapped || payer.IsSummoningSick)
            return false;
        if (!ReferenceEquals(payer, ability)
            && !CivMatches(payer.Card.Civilization, ability.Card.CrewCivilization!))
            return false;
        foreach (var eff in ability.Card.TapAbilities)
        {
            if (eff.Id == EffectId.Tap_NotModelled)
                continue;
            if (eff.Id == EffectId.Tap_ChooseShieldLook && player.ShieldCount == 0)
                continue;
            if (eff.Id == EffectId.Tap_ScryTopCards && player.Deck.Count < Math.Max(1, eff.Value))
                continue;
            if (eff.Target == EffectTargetScope.None || TapTargetPool(player, eff).Count > 0)
                return true;
        }
        return false;
    }

    /// <summary>Activate a Crew ability on the active player's creature, paying with <paramref name="payerIndex"/>.</summary>
    public void ActivateCrewAbility(int abilityIndex, int payerIndex)
        => ActivateCrewAbility(abilityIndex, payerIndex, null);

    /// <summary>Activate a Crew ability naming the tapped payer's targets and race.</summary>
    public void ActivateCrewAbility(int abilityIndex, int payerIndex, IReadOnlyList<SpellTarget>? targets, string? race = null)
        => ActivateCrewAbility(abilityIndex, payerIndex, ActivePlayer, targets, race);

    /// <summary>Activate one of <paramref name="actor"/>'s Crew abilities, paying with <paramref name="payerIndex"/> (used by the AI and tests).</summary>
    public void ActivateCrewAbility(int abilityIndex, int payerIndex, Player actor, IReadOnlyList<SpellTarget>? targets, string? race = null)
    {
        EnsureMain();
        EnsureTriggerWindowClosed();
        EnsureScryWindowClosed();
        if (_hasAttackedThisTurn)
            throw new RuleViolationException("You cannot use a Crew ability after a creature has attacked.");
        if (!ReferenceEquals(actor, ActivePlayer))
            throw new RuleViolationException("You may only use your own creatures' abilities.");
        var ability = RequireCrewAbility(actor, abilityIndex);
        var payer = RequireCrewPayer(actor, ability, payerIndex);
        if (ability.Card.TapAbilities.All(e => e.Id == EffectId.Tap_NotModelled))
            throw new RuleViolationException($"'{ability.Card.Name}' has a tap ability that is not modelled yet.");

        // Decision-based abilities cannot resolve through this generic path; refuse
        // before the payer's tap is spent. They have dedicated decision plumbing.
        foreach (var e in ability.Card.TapAbilities)
        {
            if (e.Id == EffectId.Tap_ChooseShieldLook)
                throw new RuleViolationException($"'{ability.Card.Name}' needs a shield choice for its Crew ability.");
            if (e.Id == EffectId.Tap_ScryTopCards)
                throw new RuleViolationException($"'{ability.Card.Name}' needs a deck-order decision for its Crew ability.");
        }

        // An ability that says "choose a race" needs the caller to name one of the
        // races currently present in either battle zone.
        if (ability.Card.TapAbilities.Any(e => IsRaceChoosingEffect(e.Id)))
        {
            var choices = LegalRaceChoices(actor);
            if (string.IsNullOrWhiteSpace(race) || !choices.Contains(race, StringComparer.OrdinalIgnoreCase))
                throw new RuleViolationException($"'{ability.Card.Name}' needs a race in the battle zone for its Crew ability.");
        }

        payer.Tap();
        ResolveTapAbilities(ability, targets, race);
    }

    /// <summary>Require that the battle-zone creature at <paramref name="abilityIndex"/> carries a Crew clause.</summary>
    private static CardInstance RequireCrewAbility(Player actor, int abilityIndex)
    {
        if (abilityIndex < 0 || abilityIndex >= actor.BattleZone.Count)
            throw new RuleViolationException("The creature index is out of range of the battle zone.");
        var ability = actor.BattleZone[abilityIndex];
        if (!ability.Card.HasCrew)
            throw new RuleViolationException($"'{ability.Card.Name}' has no Crew ability.");
        return ability;
    }

    /// <summary>
    /// Require that the battle-zone creature at <paramref name="payerIndex"/> may pay
    /// for <paramref name="ability"/>'s Crew clause: it is untapped, not summoning
    /// sick, and either the ability holder itself or a creature of the ability's
    /// civilization (the holder needs no particular civilization of its own).
    /// </summary>
    private static CardInstance RequireCrewPayer(Player actor, CardInstance ability, int payerIndex)
    {
        if (payerIndex < 0 || payerIndex >= actor.BattleZone.Count)
            throw new RuleViolationException("The payer index is out of range of the battle zone.");
        var payer = actor.BattleZone[payerIndex];
        if (payer.IsTapped)
            throw new RuleViolationException($"'{payer.Card.Name}' is already tapped.");
        if (payer.IsSummoningSick)
            throw new RuleViolationException($"'{payer.Card.Name}' has summoning sickness and cannot tap for a Crew ability.");
        if (!ReferenceEquals(payer, ability)
            && !CivMatches(payer.Card.Civilization, ability.Card.CrewCivilization!))
            throw new RuleViolationException($"'{payer.Card.Name}' is not a {ability.Card.CrewCivilization} creature and cannot tap for '{ability.Card.Name}'.");
        return payer;
    }

    /// <summary>
    /// Put the looked-at deck cards back in the given order (the top of the deck is
    /// rewritten so the first card is drawn next). The order must be an exact
    /// permutation of the top cards the player inspected.
    /// </summary>
    public void SubmitScryOrder(IReadOnlyList<Card> order)
    {
        if (!IsScryWindowActive)
            throw new RuleViolationException("There is no pending deck-order decision.");
        if (order is null || order.Count != _scryCards.Count
            || order.Distinct().Count() != _scryCards.Count
            || order.Any(c => !_scryCards.Contains(c)))
            throw new RuleViolationException("The returned deck order does not match the cards that were looked at.");
        for (var i = 0; i < order.Count; i++)
            _scryOwner!.Deck[i] = order[i];
        _scryOwner = null;
        _scryCards.Clear();
    }

    private void OpenScryWindow(Player owner, int count)
    {
        _scryOwner = owner;
        _scryCards.Clear();
        for (var i = 0; i < count && i < owner.Deck.Count; i++)
            _scryCards.Add(owner.Deck[i]);
    }

    private void ClearScryWindow()
    {
        _scryOwner = null;
        _scryCards.Clear();
    }

    // -------------------------------------------------- attack "may" decisions

    /// <summary>True while an attacking creature's "you may ..." trigger awaits an answer.</summary>
    public bool AttackDecisionWindowActive => _attackDecisionKind != AttackDecisionKind.None;

    /// <summary>The attacking creature whose trigger opened the pending may-choice window.</summary>
    public CardInstance? AttackDecisionSource => _attackDecisionSource;

    /// <summary>What the pending may-choice wants (shield look count, deck search, destroy pool, power-at-most cap).</summary>
    public AttackDecisionKind PendingAttackDecision => _attackDecisionKind;

    /// <summary>Number of shields a pending shield-look choice wants examined.</summary>
    public int AttackDecisionShieldCount => Math.Max(1, _attackDecisionValue);

    /// <summary>The value datum of the pending choice (e.g. a "power {N} or less" destroy cap).</summary>
    public int AttackDecisionValue => _attackDecisionValue;

    /// <summary>The legal creatures a pending destroy may-choice may pick from (both zones for "destroy a creature").</summary>
    public IReadOnlyList<CardInstance> AttackDecisionTargets => _attackDecisionTargets;

    /// <summary>Accept "may look at the opponent's shields" - the attacker inspects the named shields and puts them back.</summary>
    public void AcceptAttackLookAtShields(IReadOnlyList<int> shieldIndices)
    {
        EnsureAttackDecisionActive();
        if (_attackDecisionKind != AttackDecisionKind.LookAtShields)
            throw new RuleViolationException("The pending 'may' choice is not a shield look.");
        if (shieldIndices is null || shieldIndices.Distinct().Count() != shieldIndices.Count
            || shieldIndices.Count != Math.Max(1, _attackDecisionValue))
            throw new RuleViolationException($"You must name exactly {Math.Max(1, _attackDecisionValue)} distinct shields to look at.");
        var source = RequireAttackDecisionOwner();
        var defender = OpponentOf(source.Owner!);
        foreach (var idx in shieldIndices)
        {
            if (idx < 0 || idx >= defender.Shields.Count)
                throw new RuleViolationException("That shield is not in the defender's shield zone.");
        }
        CloseAttackDecisionWindow();
    }

    /// <summary>Accept "may search your deck" - the strongest card in the deck is taken, then it is shuffled.</summary>
    public void AcceptAttackSearchToHand()
    {
        EnsureAttackDecisionActive();
        if (_attackDecisionKind != AttackDecisionKind.SearchToHand)
            throw new RuleViolationException("The pending 'may' choice is not a deck search.");
        var owner = RequireAttackDecisionOwner().Owner!;
        CloseAttackDecisionWindow();
        SearchAndPut(owner, _ => true, summon: false);
    }

    /// <summary>Accept a pending "may destroy a creature" choice, naming the creature to destroy.</summary>
    public void AcceptAttackDestroy(Player owner, int index)
    {
        EnsureAttackDecisionActive();
        if (_attackDecisionKind is not (AttackDecisionKind.DestroyCreature or AttackDecisionKind.DestroyPowerAtMost))
            throw new RuleViolationException("The pending 'may' choice is not a destroy choice.");
        var target = ResolveAttackDecisionTarget(owner, index);
        CloseAttackDecisionWindow();
        DestroyCreature(target);
    }

    /// <summary>Decline the pending "you may ..." attack choice; the attack resumes with no effect.</summary>
    public void DeclineAttackDecision()
    {
        EnsureAttackDecisionActive();
        CloseAttackDecisionWindow();
    }

    private void EnsureAttackDecisionActive()
    {
        if (!AttackDecisionWindowActive)
            throw new RuleViolationException("There is no pending 'may' choice.");
    }

    private CardInstance RequireAttackDecisionOwner()
    {
        var source = _attackDecisionSource;
        if (source is null || source.Owner is null)
            throw new RuleViolationException("The attack decision has no owner.");
        return source;
    }

    private CardInstance ResolveAttackDecisionTarget(Player owner, int index)
    {
        if (owner is null || index < 0 || index >= owner.BattleZone.Count)
            throw new RuleViolationException("The target is out of range of the battle zone.");
        var target = owner.BattleZone[index];
        if (!_attackDecisionTargets.Contains(target))
            throw new RuleViolationException("That creature is not a legal target for this choice.");
        return target;
    }

    private void OpenAttackDecision(AttackDecisionKind kind, CardInstance source, int value = 0)
    {
        _attackDecisionKind = kind;
        _attackDecisionSource = source;
        _attackDecisionValue = value;
        _attackDecisionTargets.Clear();
        switch (kind)
        {
            case AttackDecisionKind.DestroyCreature:
                _attackDecisionTargets.AddRange(Player1.BattleZone);
                _attackDecisionTargets.AddRange(Player2.BattleZone);
                break;
            case AttackDecisionKind.DestroyPowerAtMost:
                _attackDecisionTargets.AddRange(OpponentOf(source.Owner!).BattleZone
                    .Where(c => CurrentPower(c) <= value));
                break;
        }
    }

    private void CloseAttackDecisionWindow()
    {
        _attackDecisionKind = AttackDecisionKind.None;
        _attackDecisionSource = null;
        _attackDecisionValue = 0;
        _attackDecisionTargets.Clear();
        ResumePausedAttack();
    }

    private void ResumePausedAttack()
    {
        var kind = _attackContinuationKind;
        var attacker = _attackContinuationAttacker;
        var blockerOwner = _attackContinuationBlockerOwner;
        var blockerIndex = _attackContinuationBlockerIndex;
        var target = _attackContinuationCreatureTarget;

        _attackContinuationKind = AttackContinuationKind.None;
        _attackContinuationAttacker = null;
        _attackContinuationBlockerOwner = null;
        _attackContinuationBlockerIndex = null;
        _attackContinuationCreatureTarget = null;

        switch (kind)
        {
            case AttackContinuationKind.PlayerAttack when attacker is not null:
                ResolvePlayerAttackAgainst(attacker, blockerOwner, blockerIndex);
                break;
            case AttackContinuationKind.CreatureAttack when attacker is not null && target is not null:
                if (target.Zone == Zone.BattleZone)
                    Battle(attacker, target);
                break;
        }
    }

    /// <summary>Common tap-creature validations shared by the decision-based activations.</summary>
    private static CardInstance RequireTapCreature(Player actor, int creatureIndex)
    {
        if (creatureIndex < 0 || creatureIndex >= actor.BattleZone.Count)
            throw new RuleViolationException("The creature index is out of range of the battle zone.");
        var creature = actor.BattleZone[creatureIndex];
        if (!creature.Card.HasTapAbility)
            throw new RuleViolationException($"'{creature.Card.Name}' has no tap ability.");
        if (creature.IsTapped)
            throw new RuleViolationException($"'{creature.Card.Name}' is already tapped.");
        if (creature.IsSummoningSick)
            throw new RuleViolationException($"'{creature.Card.Name}' has summoning sickness and cannot use its tap ability.");
        return creature;
    }

    private static CardEffect RequireTapEffect(CardInstance creature, EffectId id)
    {
        var eff = creature.Card.TapAbilities.FirstOrDefault(e => e.Id == id);
        if (eff is null)
            throw new RuleViolationException($"'{creature.Card.Name}' has no '{id}' tap ability.");
        return eff;
    }

    private void RequireOwnShield(Player actor, int shieldIndex)
    {
        if (shieldIndex < 0 || shieldIndex >= actor.Shields.Count)
            throw new RuleViolationException("That shield is not in the player's shield zone.");
    }

    /// <summary>
    /// Resolve every Tap Ability on the creature in the order printed. Effects that
    /// need a target consume the caller-supplied targets in order; each must name a
    /// legal card in the zone the effect targets.
    /// </summary>
    private void ResolveTapAbilities(CardInstance creature, IReadOnlyList<SpellTarget>? targets, string? race)
    {
        var cursor = 0;
        foreach (var eff in creature.Card.TapAbilities)
        {
            if (eff.Target == EffectTargetScope.None)
            {
                if (eff.Id == EffectId.Tap_ChooseShieldLook)
                    throw new RuleViolationException($"'{creature.Card.Name}' needs a shield choice for its tap ability.");
                if (eff.Id == EffectId.Tap_ScryTopCards)
                    throw new RuleViolationException($"'{creature.Card.Name}' needs a deck-order decision for its tap ability.");
                ResolveTapEffect(ActivePlayer, eff, race);
                continue;
            }

            if (targets is null || cursor >= targets.Count)
                throw new RuleViolationException($"'{creature.Card.Name}' needs a target for its tap ability.");
            var t = targets[cursor++];
            var target = ResolveTapTarget(eff, t.Owner, t.Index);
            ResolveTapTargetedEffect(eff, target);
        }
    }

    private void ResolveTapEffect(Player actor, CardEffect eff, string? race)
    {
        switch (eff.Id)
        {
            case EffectId.Tap_Draw:
                DrawToHand(actor, Math.Max(0, eff.Value));
                break;

            case EffectId.Tap_ChargeMana:
                ChargeTopOfDeck(actor);
                break;

            case EffectId.Tap_DiscardRandom:
                DiscardRandom(OpponentOf(actor), Math.Max(0, eff.Value));
                break;

            case EffectId.Tap_GrantUnblockableCivEot:
                foreach (var c in actor.BattleZone.Where(c => CivMatches(c.Card.Civilization, eff.Data)))
                    c.GainKeywordUntilEndOfTurn(Keyword.Unblockable);
                break;

            case EffectId.Tap_GrantCanAttackUntappedCivEot:
                foreach (var c in actor.BattleZone.Where(c => CivMatches(c.Card.Civilization, eff.Data)))
                    c.GainKeywordUntilEndOfTurn(Keyword.CanAttackUntappedCreatures);
                break;

            // Gandar, Seeker of Explosions: untap all of the owner's {civ} creatures
            // at the end of this turn.
            case EffectId.Tap_UntapOwnCivEot:
                _pendingTurnEffects.Add(new PendingTurnEffect(EffectId.Tap_UntapOwnCivEot, actor, eff.Data));
                break;

            // Tra Rion, Penumbra Guardian: at the end of this turn, untap all
            // creatures of the chosen race in the battle zone.
            case EffectId.Tap_ChooseRaceUntapEot:
                _pendingTurnEffects.Add(new PendingTurnEffect(EffectId.Tap_ChooseRaceUntapEot, actor, race!));
                break;

            // Venom Worm: each creature of the chosen race gets Slayer until the
            // end of the turn (the normal end-of-turn keyword expiry cleans up).
            case EffectId.Tap_ChooseRaceGrantSlayerEot:
                foreach (var p in new[] { actor, OpponentOf(actor) })
                    foreach (var c in p.BattleZone.Where(c => RaceEquals(c.Card.Race, race)))
                        c.GainKeywordUntilEndOfTurn(Keyword.Slayer);
                break;

            // Hokira: whenever one of the owner's creatures of the chosen race would
            // be destroyed this turn, return it to hand instead (checked on destroy).
            case EffectId.Tap_ChooseRaceToHandEot:
                _pendingTurnEffects.Add(new PendingTurnEffect(EffectId.Tap_ChooseRaceToHandEot, actor, race!));
                break;

            // Bliss Totem: move up to {Value} cards from your graveyard into your
            // mana zone ("up to" is simplified to "all present up to the cap").
            case EffectId.Tap_GraveToMana:
                MoveGraveToMana(actor, Math.Max(0, eff.Value));
                break;

            // Tangle Fist: move up to {Value} cards from your hand into your mana
            // zone (simplified the same way as Bliss Totem).
            case EffectId.Tap_HandToMana:
                MoveHandToMana(actor, Math.Max(0, eff.Value));
                break;

            // Sky Crusher: each player puts a card from his mana zone into his
            // graveyard. The card is chosen deterministically (the top of the zone).
            case EffectId.Tap_ManaToGrave:
                MoveManaToGrave(Player1);
                MoveManaToGrave(Player2);
                break;

            // Battleship Mutant: each of the owner's {Data} creatures gets +{Value} power
            // and Double Breaker until the end of the turn, and is destroyed after
            // any battle it fights this turn.
            case EffectId.Tap_GrantOwnCivPowerDoubleBreakerDestroyEot:
                foreach (var c in actor.BattleZone.Where(c => CivMatches(c.Card.Civilization, eff.Data)))
                {
                    c.TempPower += Math.Max(0, eff.Value);
                    c.GainKeywordUntilEndOfTurn(Keyword.DoubleBreaker);
                    _pendingDestroyAfterBattle.Add(c);
                }
                break;

            // Gigio's Hammer: each creature of the chosen race attacks this turn if
            // able and gains "Power Attacker +{Value}" until the end of the turn
            // (the attack-power bonus only counts while attacking).
            case EffectId.Tap_ChooseRaceMustAttackPowerAttackerEot:
                foreach (var p in new[] { actor, OpponentOf(actor) })
                    foreach (var c in p.BattleZone.Where(c => RaceEquals(c.Card.Race, race)))
                        c.TempAttackPower += Math.Max(0, eff.Value);
                foreach (var c in actor.BattleZone.Where(c => RaceEquals(c.Card.Race, race)))
                    _pendingMustAttackRaces.Add(c.Card.Race);
                break;

            // Silvermoon Trailblazer: creatures of the chosen race can't be blocked
            // by creatures that have power {Value} or less this turn.
            case EffectId.Tap_ChooseRaceUnblockableByPowerEot:
                _pendingTurnEffects.Add(new PendingTurnEffect(EffectId.Tap_ChooseRaceUnblockableByPowerEot, actor, race!, Math.Max(0, eff.Value)));
                break;

            // Tank Mutant: your opponent chooses one of his creatures in the battle
            // zone and destroys it. The game has no opponent-input channel at this
            // point, so the choice is resolved deterministically as an opponent would
            // play: it sacrifices its lowest-power body (ties: first on the zone list).
            case EffectId.Tap_OpponentDestroysOwnCreature:
                {
                    var victim = OpponentOf(actor).BattleZone
                        .OrderBy(c => CurrentPower(c))
                        .FirstOrDefault();
                    if (victim is not null)
                        DestroyCreature(victim);
                }
                break;

            // Spinning Totem: this turn, whenever any of the owner's {Data} creatures
            // attacks the opponent and becomes blocked, it breaks one of his shields.
            case EffectId.Tap_BlockBreaksShieldEot:
                _pendingTurnEffects.Add(new PendingTurnEffect(EffectId.Tap_BlockBreaksShieldEot, actor, eff.Data));
                break;

            // Charmilia: search the deck for a creature, put it into hand (shown to
            // the opponent - open information), then shuffle. "You may take" resolves
            // to the strongest creature found.
            case EffectId.Tap_DeckSearchCreatureToHand:
                SearchAndPut(actor, c => c.IsCreature, summon: false);
                break;

            // Kachua: search for a creature with {Data} in its race, put it into the
            // battle zone with "speed attacker" (so it may swing immediately),
            // destroyed at the end of the turn, then shuffle.
            case EffectId.Tap_DeckSearchDragonSummonEotDestroy:
                SearchAndPut(actor,
                    c => c.IsCreature && c.Race.Contains(eff.Data, StringComparison.OrdinalIgnoreCase),
                    summon: true);
                break;
        }
    }

    /// <summary>
    /// Search <paramref name="actor"/>'s deck for the strongest card matching
    /// <paramref name="match"/> and move it to the hand, then shuffle. When
    /// <paramref name="summon"/> is set the card is instead put into the battle zone
    /// with "speed attacker" and a destroy at the end of the turn (Kachua).
    /// </summary>
    private void SearchAndPut(Player actor, Func<Card, bool> match, bool summon)
    {
        var card = actor.Deck.Where(match).OrderByDescending(c => c.Power).FirstOrDefault();
        if (card is not null)
        {
            actor.Deck.Remove(card);
            if (summon)
            {
                var instance = new CardInstance(card, actor) { Zone = Zone.BattleZone, IsSummoningSick = false };
                instance.GainKeywordUntilEndOfTurn(Keyword.SpeedAttacker);
                actor.BattleZone.Add(instance);
                _pendingDestroyAtEot.Add(instance);
            }
            else
            {
                actor.Hand.Add(new CardInstance(card, actor) { Zone = Zone.Hand });
            }
        }
        ShuffleDeck(actor);
    }

    private void ShuffleDeck(Player p)
    {
        var shuffled = p.Deck.OrderBy(_ => Rng.Next()).ToList();
        p.Deck.Clear();
        p.Deck.AddRange(shuffled);
    }

    private void ResolveTapTargetedEffect(CardEffect eff, CardInstance target)
    {
        switch (eff.Id)
        {
            case EffectId.Tap_ReturnToHand:
                ReturnToHand(target);
                break;

            case EffectId.Tap_TapOpponentCreature:
                target.Tap();
                break;

            case EffectId.Tap_ReturnSpellFromManaToHand:
            case EffectId.Tap_ReturnCreatureFromManaToHand:
            case EffectId.Tap_ReturnManaCardToHand:
            case EffectId.Tap_ReturnGraveCreatureToHand:
                ReturnToHand(target);
                break;

            case EffectId.Tap_DestroyPowerAtMost:
            case EffectId.Tap_DestroyBlocker:
                DestroyCreature(target);
                break;

            case EffectId.Tap_BoostPowerEot:
                target.TempPower += eff.Value;
                break;

            case EffectId.Tap_GrantUnblockableEot:
                target.GainKeywordUntilEndOfTurn(Keyword.Unblockable);
                break;

            case EffectId.Tap_GrantSlayerEot:
                target.GainKeywordUntilEndOfTurn(Keyword.Slayer);
                break;

            case EffectId.Tap_GrantSpeedAttackerEot:
                target.GainKeywordUntilEndOfTurn(Keyword.SpeedAttacker);
                break;

            case EffectId.Tap_GrantDoubleBreakerEot:
                target.GainKeywordUntilEndOfTurn(Keyword.DoubleBreaker);
                break;

            // Rondobil: add one of your creatures from the battle zone to your
            // shields face down. The elevated body is covered and becomes a shield.
            case EffectId.Tap_AddOwnCreatureToShields:
                target.Owner!.BattleZone.Remove(target);
                target.Zone = Zone.Shields;
                target.Owner!.Shields.Add(target.Card);
                break;
        }
    }

    /// <summary>
    /// Resolve every tap-ability effect deferred to the end of the current turn
    /// (Gandar untaps Light, Tra Rion untaps the chosen race). Runs during the end
    /// step, before temporary keywords and power boosts expire.
    /// </summary>
    private void ResolvePendingTurnEffects()
    {
        foreach (var pending in _pendingTurnEffects)
        {
            switch (pending.Id)
            {
                case EffectId.Tap_UntapOwnCivEot:
                    foreach (var c in pending.Owner.BattleZone.Where(c => CivMatches(c.Card.Civilization, pending.Race)))
                        c.Untap();
                    break;

                case EffectId.Tap_ChooseRaceUntapEot:
                    foreach (var p in new[] { pending.Owner, OpponentOf(pending.Owner) })
                        foreach (var c in p.BattleZone.Where(c => RaceEquals(c.Card.Race, pending.Race)))
                            c.Untap();
                    break;
            }
        }

        // "At the end of the turn, destroy it" (Kachua's summoned body).
        foreach (var c in _pendingDestroyAtEot)
        {
            if (c.Zone == Zone.BattleZone)
                DestroyCreature(c);
        }
    }

    /// <summary>The separate zone list the effect's target is chosen from.</summary>
    private static List<CardInstance> TapTargetZone(Player owner, EffectTargetScope scope) => scope switch
    {
        EffectTargetScope.OwnManaZone or EffectTargetScope.OpponentManaZone => owner.ManaZone,
        EffectTargetScope.OwnGraveyard => owner.Graveyard,
        _ => owner.BattleZone,
    };

    private CardInstance ResolveTapTarget(CardEffect eff, Player targetOwner, int targetIndex)
    {
        if (targetIndex < 0 || targetIndex >= TapTargetZone(targetOwner, eff.Target).Count)
            throw new RuleViolationException("The tap-ability target index is out of range.");
        var target = TapTargetZone(targetOwner, eff.Target)[targetIndex];

        switch (eff.Target)
        {
            case EffectTargetScope.OwnCreature:
            case EffectTargetScope.OwnManaZone:
            case EffectTargetScope.OwnGraveyard:
                if (!ReferenceEquals(targetOwner, ActivePlayer))
                    throw new RuleViolationException("You may only target one of your own cards.");
                break;
            case EffectTargetScope.OpponentCreature:
            case EffectTargetScope.OpponentManaZone:
                if (ReferenceEquals(targetOwner, ActivePlayer))
                    throw new RuleViolationException("You must target one of your opponent's cards.");
                break;
            case EffectTargetScope.AnyCreature:
                if (!ReferenceEquals(targetOwner, ActivePlayer) && !ReferenceEquals(targetOwner, Opponent))
                    throw new RuleViolationException("That target is not in this game.");
                break;
        }

        if (!IsLegalTapTarget(eff, target))
            throw new RuleViolationException($"'{target.Card.Name}' cannot be targeted by this tap ability.");
        return target;
    }

    /// <summary>True when <paramref name="target"/> is in the effect's legal target pool.</summary>
    public bool IsLegalTapTarget(CardEffect eff, CardInstance target)
        => TapTargetPool(ActivePlayer, eff).Contains(target);

    /// <summary>
    /// The cards a tap-ability effect may choose from: the effect's zone (battle
    /// zone, mana zone, or graveyard) restricted to the owner the effect names,
    /// filtered by any power / type / keyword / civilization requirement.
    /// </summary>
    public IReadOnlyList<CardInstance> TapTargetPool(Player player, CardEffect eff)
    {
        IEnumerable<CardInstance> pool = eff.Target switch
        {
            EffectTargetScope.OwnCreature => player.BattleZone,
            EffectTargetScope.OpponentCreature => OpponentOf(player).BattleZone,
            EffectTargetScope.AnyCreature => player.BattleZone.Concat(OpponentOf(player).BattleZone),
            EffectTargetScope.OwnManaZone => player.ManaZone,
            EffectTargetScope.OpponentManaZone => OpponentOf(player).ManaZone,
            EffectTargetScope.OwnGraveyard => player.Graveyard,
            _ => Array.Empty<CardInstance>(),
        };

        switch (eff.Id)
        {
            case EffectId.Tap_DestroyPowerAtMost:
                return pool.Where(t => CurrentPower(t) <= eff.Value).ToList();
            case EffectId.Tap_DestroyBlocker:
                return pool.Where(t => t.Card.HasKeyword(Keyword.Blocker)).ToList();
            case EffectId.Tap_ReturnSpellFromManaToHand:
                return pool.Where(t => t.Card.CardType == CardType.Spell).ToList();
            case EffectId.Tap_ReturnCreatureFromManaToHand:
                return pool.Where(t => t.Card.IsCreature).ToList();
            case EffectId.Tap_ReturnGraveCreatureToHand:
                return pool.Where(t => t.Card.IsCreature && CivMatches(t.Card.Civilization, eff.Data)).ToList();
            case EffectId.Tap_GrantDoubleBreakerEot:
                return pool.Where(t => CivMatches(t.Card.Civilization, eff.Data)).ToList();
            case EffectId.Tap_TapOpponentCreature:
                return pool.Where(t => !t.IsTapped).ToList();
            default:
                return pool.ToList();
        }
    }

    // -------------------------------------------------- main phase actions

    /// <summary>
    /// Deposit one hand card into the mana zone. Charged mana is available
    /// immediately (Duel Masters rule: only multicolored cards enter the mana zone
    /// tapped), so the freshly charged card can pay for a summon or spell in this
    /// same main phase - including the very first mana charge of the game. A player
    /// may charge at most one card per turn by default; extra charges only come from
    /// card effects (Mana Acceleration) during a later phase.
    /// </summary>
    public void PlayManaToManaZone(int handIndex)
    {
        EnsureTurnPhase(GamePhase.Main);
        EnsureTriggerWindowClosed();
        EnsureScryWindowClosed();
        if (_manaChargedThisTurn)
            throw new RuleViolationException("You may only charge one mana card per turn.");
        RequireHandCard(ActivePlayer, handIndex);
        var card = TakeFromHand(ActivePlayer.Hand, handIndex);
        card.Zone = Zone.ManaZone;
        ActivePlayer.ManaZone.Add(card);
        _manaChargedThisTurn = true;
    }

    /// <summary>True if the player can tap enough untapped mana to play the card.</summary>
    public bool CanAfford(Player player, Card card)
    {
        return player.ManaZone.Count(m => !m.IsTapped) >= CardManaCost(player, card);
    }

    /// <summary>
    /// True if <see cref="PayManaFor"/> will succeed for this card: enough untapped
    /// mana AND at least one untapped mana of the card's own civilization.
    /// </summary>
    public bool CanPlay(Player player, Card card)
    {
        var available = player.ManaZone.Where(m => !m.IsTapped).ToList();
        if (available.Count < CardManaCost(player, card))
            return false;
        return available.Any(m => m.Card.Civilization == card.Civilization);
    }

    /// <summary>
    /// True when a creature is actually summonable: it is a creature, affordable,
    /// and (for "summon only if you cast a spell this turn" cards) a spell was cast.
    /// </summary>
    public bool CanSummon(Player player, Card card)
    {
        if (card.CardType == CardType.Spell)
            return false;
        if (card.IsEvolution)
            return false; // evolution creatures cannot be summoned directly
        if (!CanPlay(player, card))
            return false;
        return !card.HasKeyword(Keyword.SummonRequiresSpellCast) || _castSpellThisTurn;
    }

    /// <summary>
    /// Summon a creature from the active player's hand into the battle zone, paying
    /// mana. It is summoning-sick (can't attack) unless it has Speed Attacker.
    /// On-play targeted effects resolve only when a target is supplied (the card's
    /// "when you put this creature into the battle zone, ..." abilities).
    /// </summary>
    public CardInstance SummonCreature(int handIndex)
    {
        return SummonCreatureInternal(ActivePlayer, handIndex, null);
    }

    /// <summary>Summon a creature whose on-play ability targets a battle-zone creature.</summary>
    public CardInstance SummonCreature(int handIndex, Player targetOwner, int targetIndex)
    {
        return SummonCreatureInternal(ActivePlayer, handIndex, new SpellTarget(targetOwner, targetIndex));
    }

    private CardInstance SummonCreatureInternal(Player actor, int handIndex, SpellTarget? onPlayTarget)
    {
        EnsureTurnPhase(GamePhase.Main);
        EnsureTriggerWindowClosed();
        EnsureScryWindowClosed();
        if (_hasAttackedThisTurn)
            throw new RuleViolationException("You cannot summon a creature after a creature has attacked.");
        RequireHandCard(actor, handIndex);
        var card = actor.Hand[handIndex];
        if (!card.Card.IsCreature)
            throw new RuleViolationException($"'{card.Card.Name}' is not a creature.");
        if (card.Card.IsEvolution)
            throw new RuleViolationException(
                $"'{card.Card.Name}' is an Evolution creature and must be placed on a {card.Card.EvolutionOf} creature instead of being summoned.");
        if (card.Card.HasKeyword(Keyword.SummonRequiresSpellCast) && !_castSpellThisTurn)
            throw new RuleViolationException($"You can summon '{card.Card.Name}' only if you have cast a spell this turn.");
        if (onPlayTarget is { } t && !IsLegalOnPlayTarget(card.Card, actor, t.Owner, t.Index))
            throw new RuleViolationException($"'{card.Card.Name}' cannot target that creature.");

        PayManaFor(actor, card.Card);
        var instance = actor.Hand[handIndex];
        instance.Zone = Zone.BattleZone;
        instance.IsSummoningSick = !EntersUntapped(actor, card.Card);
        actor.Hand.RemoveAt(handIndex);
        actor.BattleZone.Add(instance);
        ResolveBattleZoneEntry(instance, onPlayTarget?.Owner, onPlayTarget?.Index);
        return instance;
    }

    // -------------------------------------------------- evolution

    /// <summary>
    /// True when <paramref name="candidate"/> is a legal base for
    /// <paramref name="evolution"/>: a creature whose race matches the evolution
    /// card's required race.
    /// </summary>
    public static bool IsEvolutionBase(Card evolution, Card candidate)
        => candidate.IsCreature && RaceMatches(candidate.Race, evolution.EvolutionOf);

    /// <summary>True if the player controls at least one creature that the evolution card can be placed on.</summary>
    public bool HasEvolutionBase(Player player, Card evolution)
        => player.BattleZone.Any(c => IsEvolutionBase(evolution, c.Card));

    /// <summary>
    /// Finds a battle-zone creature owned by <paramref name="player"/> that
    /// <paramref name="evolution"/> may be evolved onto (its race must match the
    /// evolution card's required race).
    /// </summary>
    public bool TryGetEvolutionBase(Player player, Card evolution, out int index)
    {
        for (var i = 0; i < player.BattleZone.Count; i++)
        {
            if (IsEvolutionBase(evolution, player.BattleZone[i].Card))
            {
                index = i;
                return true;
            }
        }
        index = -1;
        return false;
    }

    /// <summary>
    /// True when the evolution creature can actually be evolved this turn: it is an
    /// evolution, the player controls a matching-race creature, it costs no mana,
    /// and no creature has attacked yet.
    /// </summary>
    public bool CanEvolve(Player player, Card card)
        => card.IsEvolution && !_hasAttackedThisTurn && HasEvolutionBase(player, card);

    /// <summary>Evolve an evolution creature from the hand onto one of the active player's battle-zone creatures.</summary>
    public CardInstance EvolveCreature(int handIndex, int baseIndex)
        => EvolveCreatureInternal(ActivePlayer, handIndex, baseIndex, null);

    /// <summary>Evolve onto a base creature, resolving the evolution's on-play targeted effect against one creature.</summary>
    public CardInstance EvolveCreature(int handIndex, int baseIndex, Player targetOwner, int targetIndex)
        => EvolveCreatureInternal(ActivePlayer, handIndex, baseIndex, new SpellTarget(targetOwner, targetIndex));

    private CardInstance EvolveCreatureInternal(Player actor, int handIndex, int baseIndex, SpellTarget? onPlayTarget)
    {
        EnsureTurnPhase(GamePhase.Main);
        EnsureTriggerWindowClosed();
        EnsureScryWindowClosed();
        if (_hasAttackedThisTurn)
            throw new RuleViolationException("You cannot place an evolution creature after a creature has attacked.");
        RequireHandCard(actor, handIndex);
        var card = actor.Hand[handIndex];
        if (!card.Card.IsEvolution)
            throw new RuleViolationException("Only an Evolution creature can be evolved.");
        if (baseIndex < 0 || baseIndex >= actor.BattleZone.Count)
            throw new RuleViolationException("There is no creature to evolve onto.");
        var baseCard = actor.BattleZone[baseIndex];
        if (!IsEvolutionBase(card.Card, baseCard.Card))
            throw new RuleViolationException($"'{card.Card.Name}' can only be placed on a {card.Card.EvolutionOf} creature.");
        if (onPlayTarget is { } t && !IsLegalOnPlayTarget(card.Card, actor, t.Owner, t.Index))
            throw new RuleViolationException($"'{card.Card.Name}' cannot target that creature.");

        var instance = actor.Hand[handIndex];
        instance.IsSummoningSick = !EntersUntapped(actor, card.Card);
        actor.Hand.RemoveAt(handIndex);

        // The whole stack beneath the base slides under the new top (supports
        // evolution-on-evolution stacks), and the stack re-enters where the base was.
        instance.Underneath.Add(baseCard);
        instance.Underneath.AddRange(baseCard.Underneath);
        baseCard.Underneath.Clear();
        baseCard.Zone = Zone.Underneath;

        actor.BattleZone.RemoveAt(baseIndex);
        actor.BattleZone.Insert(baseIndex, instance);
        instance.Zone = Zone.BattleZone;
        ResolveBattleZoneEntry(instance, onPlayTarget?.Owner, onPlayTarget?.Index);
        return instance;
    }

    /// <summary>
    /// Cast a spell from the active player's hand (paid and then sent to the
    /// graveyard - or to the mana zone when the spell has the Charger keyword),
    /// resolving its effects. Effects that need a creature target fizzle when the
    /// caller supplies none (the spell still resolves).
    /// </summary>
    public CardInstance CastSpell(int handIndex)
    {
        return CastSpellInternal(ActivePlayer, handIndex, null);
    }

    /// <summary>Cast a targeted spell resolving its first targeting effect against one creature.</summary>
    public CardInstance CastSpell(int handIndex, Player targetOwner, int targetIndex)
    {
        return CastSpellInternal(ActivePlayer, handIndex, new[] { new SpellTarget(targetOwner, targetIndex) });
    }

    /// <summary>Cast a targeted spell, resolving each targeting effect against the supplied targets.</summary>
    public CardInstance CastSpell(int handIndex, IReadOnlyList<SpellTarget> targets)
    {
        return CastSpellInternal(ActivePlayer, handIndex, targets);
    }

    private CardInstance CastSpellInternal(Player actor, int handIndex, IReadOnlyList<SpellTarget>? targets)
    {
        EnsureTurnPhase(GamePhase.Main);
        EnsureTriggerWindowClosed();
        EnsureScryWindowClosed();
        if (_hasAttackedThisTurn)
            throw new RuleViolationException("You cannot cast a spell after a creature has attacked.");
        if (!ReferenceEquals(actor, ActivePlayer))
            throw new RuleViolationException("Only the active player may cast a spell.");
        RequireHandCard(actor, handIndex);
        var card = actor.Hand[handIndex];
        if (card.Card.CardType != CardType.Spell)
            throw new RuleViolationException($"'{card.Card.Name}' is not a spell.");
        EnsureLegalTargets(actor, card.Card, targets);

        PayManaFor(actor, card.Card);
        var instance = TakeFromHand(actor.Hand, handIndex);
        if (card.Card.HasKeyword(Keyword.Charger))
        {
            instance.Zone = Zone.ManaZone;
            actor.ManaZone.Add(instance);
        }
        else
        {
            instance.Zone = Zone.Graveyard;
            actor.Graveyard.Add(instance);
        }
        _castSpellThisTurn = true;
        ResolveSpellEffects(actor, instance, targets);
        return instance;
    }

    // ------------------------------------------------------------ combat

    /// <summary>
    /// The active player's creature at <paramref name="attackerIndex"/> attacks the
    /// defending player directly, breaking shields (or winning if no shields remain).
    ///
    /// If <paramref name="blockerOwner"/> and <paramref name="blockerIndex"/> are
    /// provided, the defender chooses an untapped creature with the Blocker keyword
    /// to intercept the attack; a battle happens instead of shields breaking. The
    /// attack is on the player, so a blocker may also be a summoning-sick creature.
    /// </summary>
    public void AttackPlayer(int attackerIndex, Player? blockerOwner = null, int? blockerIndex = null)
    {
        ValidatePlayerAttack(attackerIndex);
        var active = ActivePlayer;
        var attacker = active.BattleZone[attackerIndex];

        attacker.IsTapped = true;
        attacker.AttackedThisTurn = true;
        _hasAttackedThisTurn = true;

        ResolveAttackTriggers(attacker);

        // A "you may ..." attack trigger paused the attack. Remember exactly where
        // it stopped and let <see cref="CloseAttackDecisionWindow"/> resume it once
        // the attacker answers or declines.
        if (AttackDecisionWindowActive)
        {
            _attackContinuationKind = AttackContinuationKind.PlayerAttack;
            _attackContinuationAttacker = attacker;
            _attackContinuationBlockerOwner = blockerOwner;
            _attackContinuationBlockerIndex = blockerIndex;
            return;
        }

        ResolvePlayerAttackAgainst(attacker, blockerOwner, blockerIndex);
    }

    /// <summary>
    /// The part of a player attack that runs after the attack triggers: deal with a
    /// blocker, win on an empty shield zone, or break shields (resolving the
    /// shield-trigger window and any unblocked triggers).
    /// </summary>
    private void ResolvePlayerAttackAgainst(CardInstance attacker, Player? blockerOwner, int? blockerIndex)
    {
        var active = attacker.Owner!;
        var defender = OpponentOf(active);

        if (blockerOwner is not null && blockerIndex is int bIdx)
        {
            if (!ReferenceEquals(blockerOwner, defender))
                throw new RuleViolationException("Only the defending player may block this attack.");
            var blocker = RequireReadyBlocker(defender, bIdx, attacker);
            blocker.IsTapped = true;
            Battle(attacker, blocker);

            // Spinning Totem: whenever a nature creature attacks the opponent and
            // becomes blocked this turn, it breaks one more shield as well.
            foreach (var pending in _pendingTurnEffects)
            {
                if (pending.Id == EffectId.Tap_BlockBreaksShieldEot
                    && ReferenceEquals(pending.Owner, active)
                    && CivMatches(attacker.Card.Civilization, pending.Race)
                    && defender.ShieldCount > 0)
                {
                    BreakShields(defender, 1);
                    break;
                }
            }

            ResolveBlockedTriggers(attacker, defender);
            return;
        }

        if (defender.ShieldCount == 0)
        {
            ClearScryWindow();
            Winner = active;
            return;
        }

        BreakShields(defender, BreakerCount(attacker));
        ResolveUnblockedTriggers(attacker);
    }

    /// <summary>
    /// The active player's creature at <paramref name="attackerIndex"/> attacks a
    /// specific creature in the defender's battle zone directly. Under normal rules
    /// only a tapped enemy creature may be attacked this way (creatures with the
    /// "can attack untapped creatures" keyword may attack any). Higher power wins;
    /// equal power destroys both.
    /// </summary>
    public void AttackCreature(int attackerIndex, int targetIndex)
    {
        EnsureMain();
        EnsureTriggerWindowClosed();
        EnsureScryWindowClosed();
        var active = ActivePlayer;
        var defender = Opponent;
        var attacker = RequireReadyAttacker(active, attackerIndex);
        if (attacker.HasKeywordNow(Keyword.CannotAttackCreatures))
            throw new RuleViolationException($"'{attacker.Card.Name}' can't attack creatures.");

        if (targetIndex < 0 || targetIndex >= defender.BattleZone.Count)
            throw new RuleViolationException("The target index is out of range of the defender's battle zone.");
        var target = defender.BattleZone[targetIndex];
        if (!target.Card.IsCreature)
            throw new RuleViolationException($"'{target.Card.Name}' is not a creature and cannot be attacked.");
        if (target.HasKeywordNow(Keyword.CannotBeAttacked))
            throw new RuleViolationException($"'{target.Card.Name}' can't be attacked.");
        if (!target.IsTapped && !attacker.HasKeywordNow(Keyword.CanAttackUntappedCreatures))
            throw new RuleViolationException("Under normal rules you may only attack a tapped creature.");

        attacker.IsTapped = true;
        attacker.AttackedThisTurn = true;
        _hasAttackedThisTurn = true;

        ResolveAttackTriggers(attacker);

        // A "you may ..." attack trigger paused the attack; the battle resumes once
        // the attacker answers or declines. The answer may have destroyed the target
        // (Slaphappy on a small defender), in which case the battle simply fizzles.
        if (AttackDecisionWindowActive)
        {
            _attackContinuationKind = AttackContinuationKind.CreatureAttack;
            _attackContinuationAttacker = attacker;
            _attackContinuationCreatureTarget = target;
            return;
        }

        Battle(attacker, target);
    }

    /// <summary>
    /// Resolve a battle between two creatures: the higher power survives and the
    /// loser is sent to its owner's graveyard; equal power destroys both. The
    /// attacking creature is tapped, and a blocker used to intercept is tapped.
    ///
    /// A defender with the Slayer keyword destroys the attacker even when it loses
    /// the battle (both die). While attacking, Power Attacker and similar
    /// attack-time modifiers add to the attacker's power.
    /// </summary>
    private void Battle(CardInstance attacker, CardInstance defender)
    {
        var aPower = CurrentPower(attacker) + AttackPowerBoost(attacker);
        var dPower = CurrentPower(defender);

        if (aPower > dPower)
            DestroyCreature(defender);
        else if (dPower > aPower)
            DestroyCreature(attacker);
        else
        {
            DestroyCreature(defender);
            DestroyCreature(attacker);
        }

        // Slayer: a creature that has Slayer destroys the other creature in the
        // battle even when it loses the power battle (both sides can kill each other).
        if (defender.HasKeywordNow(Keyword.Slayer))
            DestroyCreature(attacker);
        if (attacker.HasKeywordNow(Keyword.Slayer))
            DestroyCreature(defender);

        // "Whenever any of those creatures battles this turn, destroy it after the
        // battle" (Battleship Mutant): a marked survivor is destroyed once the
        // battle is fully resolved.
        if (_pendingDestroyAfterBattle.Contains(attacker) && attacker.Zone == Zone.BattleZone)
            DestroyCreature(attacker);
        if (_pendingDestroyAfterBattle.Contains(defender) && defender.Zone == Zone.BattleZone)
            DestroyCreature(defender);
    }

    /// <summary>Resolve a creature's "whenever this creature attacks" triggers (fires for player and creature attacks).</summary>
    private void ResolveAttackTriggers(CardInstance attacker)
    {
        foreach (var e in attacker.Card.Effects)
        {
            switch (e.Id)
            {
                case EffectId.AttackTrigger_OpponentDiscardsHand:
                    DiscardEntireHand(Opponent);
                    break;
                case EffectId.AttackTrigger_MayLookAtShields
                    when !AttackDecisionWindowActive
                         && attacker.Owner is not null
                         && OpponentOf(attacker.Owner).ShieldCount > 0:
                    OpenAttackDecision(AttackDecisionKind.LookAtShields, attacker, Math.Max(1, e.Value));
                    break;
                case EffectId.AttackTrigger_MaySearchToHand when !AttackDecisionWindowActive:
                    OpenAttackDecision(AttackDecisionKind.SearchToHand, attacker);
                    break;
                case EffectId.AttackTrigger_MayDestroyPowerAtMost
                    when !AttackDecisionWindowActive
                         && attacker.Owner is not null
                         && OpponentOf(attacker.Owner).BattleZone.Any(c => CurrentPower(c) <= e.Value):
                    OpenAttackDecision(AttackDecisionKind.DestroyPowerAtMost, attacker, e.Value);
                    break;

                case EffectId.AttackTrigger_Draw when attacker.Owner is not null:
                    DrawToHand(attacker.Owner, Math.Max(1, e.Value));
                    break;

                case EffectId.AttackTrigger_DiscardOpponentRandom when attacker.Owner is not null:
                    DiscardRandom(OpponentOf(attacker.Owner), Math.Max(1, e.Value));
                    break;

                case EffectId.AttackTrigger_ReturnFromGraveyard when attacker.Owner is not null:
                    MoveGraveToHand(attacker.Owner, Math.Max(1, e.Value), e.Data);
                    break;

                case EffectId.AttackTrigger_ChargeMana when attacker.Owner is not null:
                    ChargeTopOfDeck(attacker.Owner);
                    break;

                case EffectId.AttackTrigger_TapCreature when attacker.Owner is not null:
                    TapOpponentCreatureByCiv(attacker.Owner, e.Data);
                    break;
            }
        }
    }

    /// <summary>Resolve "attacking the opponent and not blocked" triggers (fires after an unblocked direct attack).</summary>
    private void ResolveUnblockedTriggers(CardInstance attacker)
    {
        foreach (var e in attacker.Card.Effects)
        {
            switch (e.Id)
            {
                case EffectId.AttackTrigger_UntapAllOwnExceptSelf:
                    foreach (var c in attacker.Owner!.BattleZone)
                    {
                        if (!ReferenceEquals(c, attacker))
                            c.Untap();
                    }
                    break;
                case EffectId.AttackTrigger_UnblockedMayDestroy
                    when !AttackDecisionWindowActive
                         && attacker.Owner is not null
                         && (Player1.BattleZone.Count + Player2.BattleZone.Count) > 0:
                    OpenAttackDecision(AttackDecisionKind.DestroyCreature, attacker);
                    break;
            }
        }
    }

    /// <summary>Resolve "attacking the opponent and becomes blocked" triggers (fires after the battle).</summary>
    private void ResolveBlockedTriggers(CardInstance attacker, Player defender)
    {
        foreach (var e in attacker.Card.Effects)
        {
            switch (e.Id)
            {
                case EffectId.BlockedTrigger_BreakOneShield when defender.ShieldCount > 0:
                    BreakShields(defender, 1);
                    break;
            }
        }
    }

    /// <summary>Move every card in the player's hand to the graveyard (order-preserving).</summary>
    private void DiscardEntireHand(Player p)
    {
        for (var i = p.Hand.Count - 1; i >= 0; i--)
        {
            var card = p.Hand[i];
            p.Hand.RemoveAt(i);
            card.Zone = Zone.Graveyard;
            if (card.Owner is null)
                card.Owner = p;
            p.Graveyard.Add(card);
        }
    }

    /// <summary>True when the player controls a creature granting every creature they control Speed Attacker.</summary>
    private bool SpeedAttackerAuraActive(Player owner)
        => owner.BattleZone.Any(c => c.Card.Effects.Any(e => e.Id == EffectId.StaticTurbo_SpeedAttackerAll));

    /// <summary>True when the summon may enter without summoning sickness (Speed Attacker itself or an active Turbo Rush aura).</summary>
    private bool EntersUntapped(Player owner, Card card)
        => card.HasKeyword(Keyword.SpeedAttacker) || SpeedAttackerAuraActive(owner);

    /// <summary>True when the opponent may block this attacking creature.</summary>
    public static bool CanBeBlocked(Card attacker)
    {
        return !attacker.HasKeyword(Keyword.Unblockable) && !attacker.HasKeyword(Keyword.Stealth);
    }

    /// <summary>True when the opponent may block this creature (including temporary keywords).</summary>
    public static bool CanBeBlocked(CardInstance attacker)
    {
        return !attacker.HasKeywordNow(Keyword.Unblockable) && !attacker.HasKeywordNow(Keyword.Stealth);
    }

    /// <summary>
    /// Validate that the active player's creature at <paramref name="attackerIndex"/>
    /// may attack the defending player right now, without mutating the game. Throws a
    /// <see cref="RuleViolationException"/> when the attack is not legal.
    /// </summary>
    public void ValidatePlayerAttack(int attackerIndex)
    {
        EnsureMain();
        EnsureTriggerWindowClosed();
        EnsureScryWindowClosed();
        var active = ActivePlayer;
        var attacker = RequireReadyAttacker(active, attackerIndex);
        RequireCanAttackPlayers(attacker);
    }

/// <summary>
/// The battle-zone indices of the opponent's ready Blocker creatures that may
/// legally intercept the active player's attack at <paramref name="attackerIndex"/>.
/// Respects unblockable attackers and temporary power-gated blocking restrictions.
/// Empty when the attacker itself cannot be blocked.
/// </summary>
public IReadOnlyList<int> ReadyBlockerIndices(int attackerIndex)
{
    EnsureMain();
    EnsureTriggerWindowClosed();
    EnsureScryWindowClosed();
    var active = ActivePlayer;
    var attacker = RequireReadyAttacker(active, attackerIndex);
    RequireCanAttackPlayers(attacker);
    if (!CanBeBlocked(attacker))
        return Array.Empty<int>();

    var result = new List<int>();
    for (var i = 0; i < Opponent.BattleZone.Count; i++)
    {
        var candidate = Opponent.BattleZone[i];
        if (candidate.Card.IsCreature
            && candidate.Card.HasKeyword(Keyword.Blocker)
            && !candidate.IsTapped
            && CanBeBlockedByPower(attacker, candidate))
            result.Add(i);
    }
    return result;
}

/// <summary>
/// The number of untapped enemy creatures with the Blocker keyword that could
/// currently intercept the active player's attack at <paramref name="attackerIndex"/>,
/// or 0 when the attacker itself cannot be blocked.
/// </summary>
public int ReadyBlockerChoices(int attackerIndex)
    => ReadyBlockerIndices(attackerIndex).Count;

    private static void RequireCanAttackPlayers(CardInstance attacker)
    {
        if (attacker.HasKeywordNow(Keyword.CannotAttackPlayers))
            throw new RuleViolationException($"'{attacker.Card.Name}' can't attack players.");
    }

    // ------------------------------------------------------------ shields

    /// <summary>Remove the defender's top <paramref name="count"/> shields (returns them).</summary>
    private List<Card> BreakShields(Player defender, int count)
    {
        var broken = new List<Card>();
        for (var i = 0; i < count && defender.Shields.Count > 0; i++)
        {
            var shield = defender.Shields[0];
            defender.Shields.RemoveAt(0);
            broken.Add(shield);
        }
        OpenShieldTriggerWindow(defender, broken);
        return broken;
    }

    /// <summary>
    /// How many shields one hit from this creature breaks (printed plus temporary
    /// keywords). DM-06 Crew Breaker rides on top: an extra shield for every other
    /// creature the attacker's controller has of the rider's race.
    /// </summary>
    private int BreakerCount(CardInstance attacker)
    {
        var count = attacker.HasKeywordNow(Keyword.TripleBreaker) ? 3 :
            attacker.HasKeywordNow(Keyword.DoubleBreaker) ? 2 : 1;
        foreach (var eff in attacker.Card.Effects)
        {
            if (eff.Id == EffectId.Breaker_PerOtherRace)
                count += CountCrewBreakerOthers(attacker, eff);
        }
        return count;
    }

    /// <summary>Other creatures the attacker's controller has that feed one Crew Breaker rider.</summary>
    private static int CountCrewBreakerOthers(CardInstance attacker, CardEffect eff)
    {
        var owner = attacker.Owner;
        if (owner is null)
            return 0;
        var count = 0;
        foreach (var other in owner.BattleZone)
        {
            if (ReferenceEquals(other, attacker))
                continue;
            if (string.IsNullOrWhiteSpace(eff.Data))
            {
                if (RaceMatches(other.Card.Race, attacker.Card.Race))
                    count++;
            }
            else if (RaceMatches(other.Card.Race, eff.Data))
            {
                count++;
            }
        }
        return count;
    }

    /// <summary>
    /// Every broken shield is added to the defender's hand. Shields carrying the
    /// Shield Trigger keyword additionally open the free-play interrupt window:
    /// their owner may play them immediately at no cost (see
    /// <see cref="PlayShieldTrigger(int)"/>) or let them stay in hand.
    /// </summary>
    private void OpenShieldTriggerWindow(Player defender, List<Card> broken)
    {
        foreach (var shield in broken)
        {
            var instance = new CardInstance(shield, defender) { Zone = Zone.Hand };
            defender.Hand.Add(instance);
            if (shield.HasKeyword(Keyword.ShieldTrigger))
                _pendingShieldTriggers.Add(instance);
        }
        _shieldTriggerOwner = _pendingShieldTriggers.Count > 0 ? defender : null;
    }

    /// <summary>
    /// Play one pending Shield Trigger card for free as its owner. If it is a
    /// creature it enters the battle zone (summoning-sick unless it has Speed
    /// Attacker); a spell resolves its effects (targeted effects fizzle with no
    /// target - use <see cref="PlayShieldTrigger(int, Player, int)"/> to name one).
    /// </summary>
    public CardInstance PlayShieldTrigger(int handIndex)
    {
        return PlayShieldTriggerInternal(handIndex, null);
    }

    /// <summary>Play a pending Shield Trigger spell targeting a specific creature.</summary>
    public CardInstance PlayShieldTrigger(int handIndex, Player targetOwner, int targetIndex)
    {
        return PlayShieldTriggerInternal(handIndex, new[] { new SpellTarget(targetOwner, targetIndex) });
    }

    /// <summary>Play a pending Shield Trigger spell targeting several creatures.</summary>
    public CardInstance PlayShieldTrigger(int handIndex, IReadOnlyList<SpellTarget> targets)
    {
        return PlayShieldTriggerInternal(handIndex, targets);
    }

    private CardInstance PlayShieldTriggerInternal(int handIndex, IReadOnlyList<SpellTarget>? targets)
    {
        if (!ShieldTriggerWindowActive)
            throw new RuleViolationException("There are no Shield Trigger cards waiting to be played.");
        var owner = _shieldTriggerOwner!;
        if (handIndex < 0 || handIndex >= owner.Hand.Count)
            throw new RuleViolationException("The hand index is out of range.");
        var instance = owner.Hand[handIndex];
        if (!_pendingShieldTriggers.Contains(instance))
            throw new RuleViolationException("Only a broken Shield Trigger card may be played for free.");
        EnsureLegalTargets(owner, instance.Card, targets);

        _pendingShieldTriggers.Remove(instance);
        if (_pendingShieldTriggers.Count == 0)
            _shieldTriggerOwner = null;

        if (instance.Card.IsEvolution)
            throw new RuleViolationException(
                $"'{instance.Card.Name}' is an Evolution creature and cannot be summoned from a shield trigger - it may only be evolved onto a matching creature.");

        if (instance.Card.IsCreature)
        {
            owner.Hand.Remove(instance);
            instance.Zone = Zone.BattleZone;
            instance.IsTapped = false;
            instance.IsSummoningSick = !EntersUntapped(owner, instance.Card);
            owner.BattleZone.Add(instance);
            var t = targets?.FirstOrDefault();
            ResolveBattleZoneEntry(instance, t?.Owner, t?.Index);
            return instance;
        }

        owner.Hand.Remove(instance);
        if (instance.Card.HasKeyword(Keyword.Charger))
        {
            instance.Zone = Zone.ManaZone;
            owner.ManaZone.Add(instance);
        }
        else
        {
            instance.Zone = Zone.Graveyard;
            owner.Graveyard.Add(instance);
        }
        ResolveSpellEffects(owner, instance, targets);
        return instance;
    }

    /// <summary>Leave the remaining pending Shield Trigger cards in hand and close the window.</summary>
    public void DeclineShieldTriggers()
    {
        _pendingShieldTriggers.Clear();
        _shieldTriggerOwner = null;
    }

    // ------------------------------------------------------------ helpers

    private CardInstance RequireReadyAttacker(Player active, int index)
    {
        if (index < 0 || index >= active.BattleZone.Count)
            throw new RuleViolationException("The attacker index is out of range of the battle zone.");
        var attacker = active.BattleZone[index];
        if (!attacker.Card.IsCreature)
            throw new RuleViolationException($"'{attacker.Card.Name}' is not a creature and cannot attack.");
        if (attacker.IsTapped)
            throw new RuleViolationException($"'{attacker.Card.Name}' is tapped.");
        if (attacker.IsSummoningSick)
            throw new RuleViolationException($"'{attacker.Card.Name}' has summoning sickness and cannot attack yet.");
        if (attacker.HasKeywordNow(Keyword.CannotAttackOutnumbered) && Opponent.BattleZone.Count > active.BattleZone.Count)
            throw new RuleViolationException($"'{attacker.Card.Name}' can't attack while the opponent has more creatures.");
        return attacker;
    }

    private CardInstance RequireReadyBlocker(Player defender, int index, CardInstance attacker)
    {
        if (index < 0 || index >= defender.BattleZone.Count)
            throw new RuleViolationException("The blocker index is out of range of the defender's battle zone.");
        var blocker = defender.BattleZone[index];
        if (!blocker.Card.IsCreature)
            throw new RuleViolationException($"'{blocker.Card.Name}' is not a creature and cannot block.");
        if (!blocker.HasKeywordNow(Keyword.Blocker))
            throw new RuleViolationException($"'{blocker.Card.Name}' does not have the Blocker keyword and cannot block.");
        if (blocker.IsTapped)
            throw new RuleViolationException($"'{blocker.Card.Name}' is tapped and cannot block.");
        if (!CanBeBlocked(attacker))
            throw new RuleViolationException($"'{attacker.Card.Name}' cannot be blocked.");
        if (!CanBeBlockedByPower(attacker, blocker))
            throw new RuleViolationException(
                $"'{attacker.Card.Name}' cannot be blocked by creatures with power {BlockPowerRestriction(attacker)} or less.");
        // A blocker assigned summoning sickness may still block (it only stops attacks).
        return blocker;
    }

    /// <summary>
    /// True when <paramref name="blocker"/> is a legal blocker for this attacker,
    /// including temporary power-gated blocking restrictions (Silvermoon Trailblazer).
    /// </summary>
    private bool CanBeBlockedByPower(CardInstance attacker, CardInstance blocker)
    {
        var cap = BlockPowerRestriction(attacker);
        return cap is null || CurrentPower(blocker) > cap.Value;
    }

    /// <summary>The power cap below which the attacker may not be blocked, or null.</summary>
    private int? BlockPowerRestriction(CardInstance attacker)
    {
        foreach (var pending in _pendingTurnEffects)
        {
            if (pending.Id == EffectId.Tap_ChooseRaceUnblockableByPowerEot
                && RaceEquals(attacker.Card.Race, pending.Race))
                return pending.Value;
        }
        return null;
    }

    private void PayManaFor(Player player, Card card)
    {
        var cost = CardManaCost(player, card);
        var available = player.ManaZone.Where(m => !m.IsTapped).ToList();
        if (available.Count < cost)
            throw new RuleViolationException(
                $"'{card.Name}' costs {cost} mana but you only have {available.Count} untapped mana.");

        // A card can only be played when at least one tapped card of the same
        // civilization is available (the "at least 1 matching civilization" rule).
        var matching = available.Where(m => m.Card.Civilization == card.Civilization).ToList();
        if (matching.Count == 0)
            throw new RuleViolationException(
                $"'{card.Name}' requires at least 1 {card.Civilization} mana, but you have no untapped {card.Civilization} mana.");

        // Spend the required number of mana, preferring cards of the card's own
        // civilization. Note: this is a structural simplification of Duel Masters'
        // multi-civilization "mana number" rule - a single-civilization card only
        // needs one matching mana, and we do not model dual/multi-colored mana yet.
        var other = available.Where(m => m.Card.Civilization != card.Civilization).ToList();
        var spent = new List<CardInstance>();
        var fromMatch = Math.Min(matching.Count, cost);
        spent.AddRange(matching.Take(fromMatch));
        spent.AddRange(other.Take(cost - fromMatch));

        if (spent.Count < cost)
            throw new RuleViolationException("Not enough mana to play this card.");

        foreach (var m in spent)
            m.IsTapped = true;
    }

    /// <summary>
    /// The effective mana cost of <paramref name="card"/> for <paramref name="player"/>,
    /// after all in-play cost modifiers (never below 1).
    /// </summary>
    public int CardManaCost(Player player, Card card)
    {
        var cost = card.ManaCost;
        var isSpell = card.CardType == CardType.Spell;

        // Own-zone cost reducers ("Your creatures/spells cost N less to summon/cast").
        foreach (var inst in player.BattleZone)
        {
            foreach (var e in inst.Card.Effects)
            {
                if (isSpell)
                {
                    if (e.Id == EffectId.CostDecrease_Cast_All)
                        cost -= e.Value;
                }
                else
                {
                    if (e.Id == EffectId.CostDecrease_Summon_All)
                        cost -= e.Value;
                    if (e.Id == EffectId.CostDecrease_Summon_ByRace && RaceMatches(card.Race, e.Data))
                        cost -= e.Value;
                }
            }
        }

        // Global cost increases ("Each {civ} creature/spell costs N more").
        foreach (var source in new[] { Player1.BattleZone, Player2.BattleZone })
        {
            foreach (var inst in source)
            {
                foreach (var e in inst.Card.Effects)
                {
                    if (isSpell && e.Id == EffectId.CostIncrease_Cast_ByCiv && CivMatches(card.Civilization, e.Data))
                        cost += e.Value;
                    if (!isSpell && e.Id == EffectId.CostIncrease_Summon_ByCiv && CivMatches(card.Civilization, e.Data))
                        cost += e.Value;
                }
            }
        }

        return Math.Max(1, cost);
    }

    private void DestroyCreature(CardInstance c)
    {
        var owner = c.Owner;
        if (owner is null || !owner.BattleZone.Contains(c))
            return; // already destroyed this resolution (e.g. a Slayer double-kill)

        owner.BattleZone.Remove(c);
        c.AttackedThisTurn = false;
        c.IsTapped = false;
        c.IsSummoningSick = false;
        c.TempPower = 0;

        // Cards under an evolution are always destroyed along with it (they never
        // trigger destroyed abilities, and replacement effects on the top do not
        // protect them - they simply go to the graveyard).
        foreach (var under in c.Underneath)
        {
            if (under.Owner is { } uo && under.Zone == Zone.Underneath)
            {
                under.Zone = Zone.Graveyard;
                uo.Graveyard.Add(under);
            }
        }
        c.Underneath.Clear();

        // Hokira's persistent race effect: "Whenever one of your creatures of that
        // race would be destroyed this turn, return it to your hand instead."
        if (_pendingTurnEffects.Any(e =>
                e.Id == EffectId.Tap_ChooseRaceToHandEot
                && ReferenceEquals(e.Owner, owner)
                && RaceEquals(c.Card.Race, e.Race)))
        {
            c.Zone = Zone.Hand;
            owner.Hand.Add(c);
            return;
        }

        // "If this creature would be destroyed, put it into your hand/mana instead."
        if (c.Card.EffectOf(EffectId.OnDestroyed_ToHand) is not null)
        {
            c.Zone = Zone.Hand;
            owner.Hand.Add(c);
            return;
        }
        if (c.Card.EffectOf(EffectId.OnDestroyed_ToMana) is not null)
        {
            c.Zone = Zone.ManaZone;
            owner.ManaZone.Add(c);
            return;
        }

        c.Zone = Zone.Graveyard;
        owner.Graveyard.Add(c);
        ResolveDestroyedTriggers(c);
    }

    private void ResolveDestroyedTriggers(CardInstance c)
    {
        var owner = c.Owner;
        if (owner is null)
            return;

        foreach (var effect in c.Card.Effects)
        {
            switch (effect.Id)
            {
                case EffectId.OnDestroyed_Draw:
                    DrawToHand(owner, effect.Value);
                    break;

                case EffectId.OnDestroyed_OpponentDiscardRandom:
                    DiscardRandom(OpponentOf(owner), Math.Max(1, effect.Value));
                    break;

                case EffectId.OnDestroyed_DiscardHand:
                    DiscardEntireHand(owner);
                    DiscardEntireHand(OpponentOf(owner));
                    break;

                case EffectId.OnDestroyed_DestroyMana:
                    for (var i = 0; i < Math.Max(1, effect.Value); i++)
                    {
                        MoveManaToGrave(owner);
                        MoveManaToGrave(OpponentOf(owner));
                    }
                    break;

                case EffectId.OnDestroyed_DestroyAllPowerAtMost:
                    DestroyAllCreaturesPowerAtMost(effect.Value);
                    break;

                case EffectId.OnDestroyed_ReturnFromGraveyard:
                    MoveGraveToHand(owner, Math.Max(1, effect.Value), effect.Data);
                    break;

                case EffectId.OnDestroyed_ShieldToHand:
                    TakeShieldToHand(owner);
                    break;

                case EffectId.OnDestroyed_ShieldToGrave:
                    TakeShieldToGrave(owner);
                    break;
            }
        }
    }

    /// <summary>Destroy every creature in the battle zone whose current power is {Value} or less.</summary>
    private void DestroyAllCreaturesPowerAtMost(int power)
    {
        var victims = Player1.BattleZone.Where(c => CurrentPower(c) <= power)
            .Concat(Player2.BattleZone.Where(c => CurrentPower(c) <= power))
            .ToList();
        foreach (var c in victims)
            DestroyCreature(c);
    }

    /// <summary>Your opponent picks a creature and destroys it (deterministic weakest pick).</summary>
    private void OpponentSacrificesCreature(Player p)
    {
        if (p.BattleZone.Count == 0)
            return;
        var victim = p.BattleZone.OrderBy(c => CurrentPower(c)).First();
        DestroyCreature(victim);
    }

    /// <summary>Tap the opponent's weakest creature matching the {Data} civilization list (e.g. "darkness or fire").</summary>
    private void TapOpponentCreatureByCiv(Player attackerOwner, string data)
    {
        var opp = OpponentOf(attackerOwner);
        if (opp.BattleZone.Count == 0)
            return;
        CardInstance? best = null;
        foreach (var c in opp.BattleZone)
        {
            if (!string.IsNullOrWhiteSpace(data) && !CivListMatches(data, c.Card.Civilization))
                continue;
            if (best is null || CurrentPower(c) < CurrentPower(best))
                best = c;
        }
        best?.Tap();
    }

    private static bool CivListMatches(string data, Civilization civ)
    {
        if (string.IsNullOrWhiteSpace(data))
            return true;
        foreach (var token in data.Split(new[] { " or ", "," }, StringSplitOptions.RemoveEmptyEntries))
        {
            if (Enum.TryParse<Civilization>(token.Trim(), true, out var parsed) && parsed == civ)
                return true;
        }
        return false;
    }

    /// <summary>Move up to <paramref name="count"/> ({Data}-filtered) cards from the player's
    /// graveyard into their hand, taking the most recently added cards; count 0 moves them all.</summary>
    private void MoveGraveToHand(Player p, int count, string? data = null)
    {
        var taken = 0;
        var target = count > 0 ? count : int.MaxValue;
        for (var i = p.Graveyard.Count - 1; i >= 0 && taken < target; i--)
        {
            var card = p.Graveyard[i];
            if (!IsMatch(card.Card, data))
                continue;
            p.Graveyard.RemoveAt(i);
            card.Zone = Zone.Hand;
            card.IsTapped = false;
            p.Hand.Add(card);
            taken++;
        }
    }

    /// <summary>Move the top {Value} cards from the player's mana zone into their hand.</summary>
    private void MoveManaToHand(Player p, int count)
    {
        for (var i = 0; i < count && p.ManaZone.Count > 0; i++)
        {
            var card = p.ManaZone[0];
            p.ManaZone.RemoveAt(0);
            card.Zone = Zone.Hand;
            p.Hand.Add(card);
        }
    }

    /// <summary>Take the oldest face-down shield into the owner's hand.</summary>
    private void TakeShieldToHand(Player p)
    {
        if (p.Shields.Count == 0)
            return;
        var shield = p.Shields[0];
        p.Shields.RemoveAt(0);
        p.Hand.Add(new CardInstance(shield, p) { Zone = Zone.Hand });
    }

    /// <summary>Take the oldest face-down shield into the owner's graveyard.</summary>
    private void TakeShieldToGrave(Player p)
    {
        if (p.Shields.Count == 0)
            return;
        var shield = p.Shields[0];
        p.Shields.RemoveAt(0);
        p.Graveyard.Add(new CardInstance(shield, p) { Zone = Zone.Graveyard });
    }

    /// <summary>Search the deck: take the first ({Data}-filtered) card into hand or mana, then shuffle.</summary>
    private void SearchDeckTo(Player p, string? data, bool toMana)
    {
        var card = p.Deck.FirstOrDefault(c => IsMatch(c, data));
        if (card is not null)
        {
            p.Deck.Remove(card);
            if (toMana)
                p.ManaZone.Add(new CardInstance(card, p) { Zone = Zone.ManaZone });
            else
                p.Hand.Add(new CardInstance(card, p) { Zone = Zone.Hand });
        }
        ShuffleDeck(p);
    }

    /// <summary>True when <paramref name="card"/> matches a {Data} filter: empty matches
    /// everything; otherwise the card type, race or name must contain the filter text.</summary>
    private static bool IsMatch(Card card, string? data)
    {
        if (string.IsNullOrWhiteSpace(data))
            return true;
        var d = data.Trim();
        if (d.EndsWith(" creature", StringComparison.OrdinalIgnoreCase)
            && Enum.TryParse<Civilization>(d[..^" creature".Length], true, out var civ))
            return card.IsCreature && card.Civilization == civ;
        var typeName = card.CardType.ToString();
        if (typeName.Contains(d, StringComparison.OrdinalIgnoreCase)
            || d.Contains(typeName, StringComparison.OrdinalIgnoreCase))
            return true;
        if (card.Name.Contains(d, StringComparison.OrdinalIgnoreCase))
            return true;
        return !string.IsNullOrWhiteSpace(card.Race)
            && (card.Race.Contains(d, StringComparison.OrdinalIgnoreCase)
                || d.Contains(card.Race, StringComparison.OrdinalIgnoreCase));
    }

    private void ResolveBattleZoneEntry(CardInstance instance, Player? targetOwner, int? targetIndex)
    {
        var owner = instance.Owner!;
        foreach (var effect in instance.Card.Effects)
        {
            switch (effect.Id)
            {
                case EffectId.OnPlay_Draw:
                    DrawToHand(owner, effect.Value);
                    break;

                case EffectId.OnPlay_ChargeMana:
                    ChargeTopOfDeck(owner);
                    break;

                case EffectId.OnPlay_UntapAllOwnCreatures:
                    foreach (var c in owner.BattleZone)
                        c.Untap();
                    break;

                case EffectId.OnPlay_TapCreature:
                case EffectId.OnPlay_ReturnToHand:
                case EffectId.OnPlay_DestroyPowerAtMost:
                case EffectId.OnPlay_UntapOwnCreature:
                case EffectId.OnPlay_DestroyOwnCreature:
                case EffectId.OnPlay_DestroyAny:
                {
                    var target = ResolveCreatureTriggerTarget(effect, owner, targetOwner, targetIndex);
                    if (target is null)
                        continue;
                    ApplyTargetedEffect(effect, target);
                    break;
                }

                case EffectId.OnPlay_ReturnFromGraveyard:
                    MoveGraveToHand(owner, Math.Max(1, effect.Value), effect.Data);
                    break;

                case EffectId.OnPlay_ReturnFromMana:
                    MoveManaToHand(owner, Math.Max(1, effect.Value));
                    break;

                case EffectId.OnPlay_SearchDeck:
                    SearchDeckTo(owner, effect.Data, toMana: false);
                    break;

                case EffectId.OnPlay_DiscardOpponentRandom:
                    DiscardRandom(OpponentOf(owner), Math.Max(1, effect.Value));
                    break;

                case EffectId.OnPlay_OpponentSacrifice:
                    OpponentSacrificesCreature(OpponentOf(owner));
                    break;

                case EffectId.OnPlay_FromGraveyardToMana:
                    MoveGraveToMana(owner, Math.Max(1, effect.Value), effect.Data);
                    break;

                case EffectId.OnPlay_ManaToGrave:
                    MoveManaToGrave(owner);
                    break;

                case EffectId.OnPlay_LookAtHand:
                case EffectId.OnPlay_LookAtShields:
                    // Informational; no game-state effect.
                    break;
            }
        }

        // Turbo Rush aura: every creature the controller controls has Speed
        // Attacker, which immediately clears summoning sickness for everything
        // already in the battle zone whenever the aura creature enters.
        if (SpeedAttackerAuraActive(owner))
        {
            foreach (var c in owner.BattleZone)
                c.IsSummoningSick = false;
        }
    }

    /// <summary>True when a creature's on-play powers target a battle-zone creature.</summary>
    public static bool HasOnPlayTargetChoice(Card creature) => creature.Effects.Any(IsOnPlayTargetedEffect);

    private static bool IsOnPlayTargetedEffect(CardEffect e) => e.Id is
        EffectId.OnPlay_TapCreature or
        EffectId.OnPlay_ReturnToHand or
        EffectId.OnPlay_DestroyPowerAtMost or
        EffectId.OnPlay_UntapOwnCreature or
        EffectId.OnPlay_DestroyOwnCreature or
        EffectId.OnPlay_DestroyAny;

    /// <summary>
    /// True when the battle-zone creature at <paramref name="targetIndex"/> is a
    /// legal target for <paramref name="creature"/>'s first targeted on-play ability,
    /// played by <paramref name="actor"/>.
    /// </summary>
    public bool IsLegalOnPlayTarget(Card creature, Player actor, Player targetOwner, int targetIndex)
    {
        var effect = creature.Effects.FirstOrDefault(IsOnPlayTargetedEffect);
        if (effect is null || effect.Target == EffectTargetScope.None)
            return false;
        if (targetIndex < 0 || targetIndex >= targetOwner.BattleZone.Count)
            return false;
        var target = targetOwner.BattleZone[targetIndex];
        if (!target.Card.IsCreature)
            return false;
        if (effect.Id == EffectId.OnPlay_DestroyPowerAtMost && CurrentPower(target) > effect.Value)
            return false;
        if (effect.Id == EffectId.OnPlay_DestroyOwnCreature && effect.Value > 0 && CurrentPower(target) > effect.Value)
            return false;
        return effect.Target switch
        {
            EffectTargetScope.OwnCreature => ReferenceEquals(targetOwner, actor),
            EffectTargetScope.OpponentCreature => ReferenceEquals(targetOwner, OpponentOf(actor)),
            _ => true,
        };
    }

    private CardInstance? ResolveCreatureTriggerTarget(CardEffect effect, Player actor, Player? targetOwner, int? targetIndex)
    {
        if (targetOwner is null || targetIndex is not int index)
            return null; // no target supplied -> the on-play ability resolves without effect
        if (index < 0 || index >= targetOwner.BattleZone.Count)
            throw new RuleViolationException("The target index is out of range of the battle zone.");
        var target = targetOwner.BattleZone[index];
        if (!target.Card.IsCreature)
            throw new RuleViolationException($"'{target.Card.Name}' is not a creature and cannot be targeted.");
        switch (effect.Target)
        {
            case EffectTargetScope.OwnCreature:
                if (!ReferenceEquals(targetOwner, actor))
                    throw new RuleViolationException("You may only target one of your own creatures.");
                break;
            case EffectTargetScope.OpponentCreature:
                if (ReferenceEquals(targetOwner, actor))
                    throw new RuleViolationException("You may only target one of your opponent's creatures.");
                break;
        }
        if (effect.Id == EffectId.OnPlay_DestroyPowerAtMost && CurrentPower(target) > effect.Value)
            throw new RuleViolationException(
                $"'{target.Card.Name}' has power greater than {effect.Value} and cannot be destroyed.");
        if (effect.Id == EffectId.OnPlay_DestroyOwnCreature && effect.Value > 0 && CurrentPower(target) > effect.Value)
            throw new RuleViolationException(
                $"'{target.Card.Name}' has power greater than {effect.Value} and cannot be destroyed.");
        return target;
    }

    /// <summary>
    /// Run a spell's effects for <paramref name="actor"/> (the player playing the
    /// spell - the active player normally, the trigger owner inside a trigger
    /// window). Targeting effects resolve against the supplied target list, in
    /// order; with no target supplied they fizzle harmlessly.
    /// </summary>
    private void ResolveSpellEffects(Player actor, CardInstance spell, IReadOnlyList<SpellTarget>? targets)
    {
        var cursor = 0;
        SpellTarget? Next()
        {
            if (targets is null || cursor >= targets.Count)
                return null;
            return targets[cursor++];
        }

        foreach (var effect in spell.Card.Effects)
        {
            switch (effect.Id)
            {
                case EffectId.Spell_Draw:
                    DrawToHand(actor, effect.Value);
                    break;

                case EffectId.Spell_DestroyAllCreatures:
                    DestroyAllCreatures();
                    break;

                case EffectId.Spell_ChargeMana:
                    ChargeTopOfDeck(actor);
                    break;

                case EffectId.Spell_DiscardRandom:
                    DiscardRandom(OpponentOf(actor), Math.Max(0, effect.Value));
                    break;

                case EffectId.Spell_ReturnUpToToHand:
                {
                    for (var k = 0; k < Math.Max(1, effect.Value); k++)
                    {
                        var t = Next();
                        if (t is null)
                            break;
                        var target = ResolveSpellTarget(effect, actor, t.Value.Owner, t.Value.Index);
                        if (target is null)
                            continue;
                        ReturnToHand(target);
                    }
                    break;
                }

                case EffectId.Spell_DestroyPowerAtMost:
                case EffectId.Spell_ReturnToHand:
                case EffectId.Spell_TapCreature:
                case EffectId.Spell_UntapOwnCreature:
                case EffectId.Spell_BoostPower:
                case EffectId.Spell_DestroyAny:
                {
                    var t = Next();
                    if (t is null)
                        break;
                    var target = ResolveSpellTarget(effect, actor, t.Value.Owner, t.Value.Index);
                    if (target is null)
                        break;
                    ApplyTargetedEffect(effect, target);
                    break;
                }

                case EffectId.Spell_OpponentSacrifice:
                    OpponentSacrificesCreature(OpponentOf(actor));
                    break;

                case EffectId.Spell_SearchToHand:
                    SearchDeckTo(actor, effect.Data, toMana: false);
                    break;

                case EffectId.Spell_SearchToMana:
                    SearchDeckTo(actor, effect.Data, toMana: true);
                    break;

                case EffectId.Spell_ReturnFromGraveyard:
                    MoveGraveToHand(actor, Math.Max(1, effect.Value), effect.Data);
                    break;
            }
        }
    }

    private CardInstance? ResolveSpellTarget(CardEffect effect, Player actor, Player targetOwner, int targetIndex)
    {
        if (!effect.NeedsTarget)
            return null;
        if (targetIndex < 0 || targetIndex >= targetOwner.BattleZone.Count)
            throw new RuleViolationException("The target index is out of range of the battle zone.");
        var target = targetOwner.BattleZone[targetIndex];
        if (!target.Card.IsCreature)
            throw new RuleViolationException($"'{target.Card.Name}' is not a creature and cannot be targeted.");

        switch (effect.Target)
        {
            case EffectTargetScope.OwnCreature:
                if (!ReferenceEquals(targetOwner, actor))
                    throw new RuleViolationException("You may only target one of your own creatures.");
                break;
            case EffectTargetScope.OpponentCreature:
                if (ReferenceEquals(targetOwner, actor))
                    throw new RuleViolationException("You may only target one of your opponent's creatures.");
                break;
        }

        if (effect.Id == EffectId.Spell_DestroyPowerAtMost && CurrentPower(target) > effect.Value)
            throw new RuleViolationException(
                $"'{target.Card.Name}' has power greater than {effect.Value} and cannot be destroyed.");
        return target;
    }

    /// <summary>True when this creature is a legal target for the card's first targeting effect (normal cast).</summary>
    public bool IsLegalSpellTarget(Card spell, Player targetOwner, int targetIndex)
        => IsLegalSpellTarget(spell, ActivePlayer, targetOwner, targetIndex);

    /// <summary>
    /// True when this creature is a legal target for the card's first targeting
    /// effect, relative to <paramref name="actor"/> (the player playing the card).
    /// </summary>
    public bool IsLegalSpellTarget(Card spell, Player actor, Player targetOwner, int targetIndex)
    {
        var effect = spell.Effects.FirstOrDefault(e => e.NeedsTarget);
        if (effect is null)
            return false;
        if (targetIndex < 0 || targetIndex >= targetOwner.BattleZone.Count)
            return false;
        var target = targetOwner.BattleZone[targetIndex];
        if (!target.Card.IsCreature)
            return false;
        if (effect.Id is EffectId.Spell_DestroyPowerAtMost or EffectId.OnPlay_DestroyPowerAtMost && CurrentPower(target) > effect.Value)
            return false;
        return effect.Target switch
        {
            EffectTargetScope.OwnCreature => ReferenceEquals(targetOwner, actor),
            EffectTargetScope.OpponentCreature => ReferenceEquals(targetOwner, OpponentOf(actor)),
            _ => true,
        };
    }

    private void EnsureLegalTargets(Player actor, Card card, IReadOnlyList<SpellTarget>? targets)
    {
        if (targets is null)
            return;
        foreach (var t in targets)
        {
            if (!IsLegalSpellTarget(card, actor, t.Owner, t.Index))
                throw new RuleViolationException($"'{card.Name}' cannot target that creature.");
        }
    }

    private Player OpponentOf(Player p) => ReferenceEquals(p, Player1) ? Player2 : Player1;

    private void ApplyTargetedEffect(CardEffect effect, CardInstance target)
    {
        switch (effect.Id)
        {
            case EffectId.Spell_DestroyPowerAtMost:
            case EffectId.Spell_DestroyAny:
            case EffectId.OnPlay_DestroyPowerAtMost:
            case EffectId.OnPlay_DestroyAny:
            case EffectId.OnPlay_DestroyOwnCreature:
                DestroyCreature(target);
                break;

            case EffectId.Spell_ReturnToHand:
            case EffectId.OnPlay_ReturnToHand:
                ReturnToHand(target);
                break;

            case EffectId.Spell_TapCreature:
            case EffectId.OnPlay_TapCreature:
                target.Tap();
                break;

            case EffectId.Spell_UntapOwnCreature:
            case EffectId.OnPlay_UntapOwnCreature:
                target.Untap();
                break;

            case EffectId.Spell_BoostPower:
                target.TempPower += effect.Value;
                break;
        }
    }

    private void ReturnToHand(CardInstance target)
    {
        var owner = target.Owner!;
        switch (target.Zone)
        {
            case Zone.BattleZone:
                owner.BattleZone.Remove(target);
                // Whatever was under the creature stays behind in the graveyard when the
                // top of an evolution stack is returned to hand.
                foreach (var under in target.Underneath)
                {
                    if (under.Owner is { } uo && under.Zone == Zone.Underneath)
                    {
                        under.Zone = Zone.Graveyard;
                        uo.Graveyard.Add(under);
                    }
                }
                target.Underneath.Clear();
                break;
            case Zone.ManaZone:
                owner.ManaZone.Remove(target);
                break;
            case Zone.Graveyard:
                owner.Graveyard.Remove(target);
                break;
        }
        target.Zone = Zone.Hand;
        target.IsTapped = false;
        target.IsSummoningSick = false;
        target.AttackedThisTurn = false;
        owner.Hand.Add(target);
    }

    private void DestroyAllCreatures()
    {
        var all = Player1.BattleZone.Concat(Player2.BattleZone).ToList();
        foreach (var c in all)
            DestroyCreature(c);
    }

    private void ChargeTopOfDeck(Player p)
    {
        if (p.Deck.Count == 0)
            return;
        var card = p.Deck[0];
        p.Deck.RemoveAt(0);
        p.ManaZone.Add(new CardInstance(card, p) { Zone = Zone.ManaZone });
    }

    /// <summary>Move up to <paramref name="count"/> cards from the player's graveyard
    /// into their mana zone (Bliss Totem), taking the most recently added cards.</summary>
    private void MoveGraveToMana(Player p, int count, string? data = null)
    {
        var taken = 0;
        for (var i = p.Graveyard.Count - 1; i >= 0 && taken < count; i--)
        {
            var card = p.Graveyard[i];
            if (!IsMatch(card.Card, data))
                continue;
            p.Graveyard.RemoveAt(i);
            card.Zone = Zone.ManaZone;
            p.ManaZone.Add(card);
            taken++;
        }
    }

    /// <summary>Move up to <paramref name="count"/> cards from the player's hand into
    /// their mana zone (Tangle Fist), taking cards from the top of the hand.</summary>
    private void MoveHandToMana(Player p, int count)
    {
        for (var i = 0; i < count && p.Hand.Count > 0; i++)
        {
            var card = p.Hand[0];
            p.Hand.RemoveAt(0);
            card.Zone = Zone.ManaZone;
            p.ManaZone.Add(card);
        }
    }

    /// <summary>Each player puts one card from their mana zone into their graveyard
    /// (Sky Crusher); the top of the zone is sacrificed.</summary>
    private void MoveManaToGrave(Player p)
    {
        if (p.ManaZone.Count == 0)
            return;
        var card = p.ManaZone[0];
        p.ManaZone.RemoveAt(0);
        card.Zone = Zone.Graveyard;
        p.Graveyard.Add(card);
    }

    private void DiscardRandom(Player p, int count)
    {
        for (var i = 0; i < count && p.Hand.Count > 0; i++)
        {
            var index = Rng.Next(p.Hand.Count);
            var card = p.Hand[index];
            p.Hand.RemoveAt(index);
            card.Zone = Zone.Graveyard;
            p.Graveyard.Add(card);
        }
    }

    /// <summary>The static (non-attack-time) power of a creature, including auras and continuous abilities.</summary>
    private int CurrentPower(CardInstance c)
    {
        var power = c.Card.Power;

        // Auras: every other creature's "each other {race} gets +{N}" ability.
        foreach (var zone in new[] { Player1.BattleZone, Player2.BattleZone })
        {
            foreach (var other in zone)
            {
                if (ReferenceEquals(other, c))
                    continue;
                foreach (var e in other.Card.Effects)
                {
                    if (e.Id == EffectId.StaticPower_AuraRace && RaceMatches(c.Card.Race, e.Data))
                        power += e.Value;
                }
            }
        }

        // Self static continuous effects.
        foreach (var eff in c.Card.Effects)
        {
            switch (eff.Id)
            {
                case EffectId.StaticPower_AlwaysPerOtherCreature:
                    power += CountOtherOwnCreatures(c, eff) * eff.Value;
                    break;
                case EffectId.StaticPower_AlwaysWhileHaveRace:
                    if (HasOwnCreatureOfRace(c, eff.Data))
                        power += eff.Value;
                    break;
                case EffectId.StaticPower_AlwaysBoost:
                    power += eff.Value;
                    break;
            }
        }

        return power + c.TempPower;
    }

    /// <summary>Extra power granted only while attacking (Power Attacker and attack-time effects).</summary>
    private int AttackPowerBoost(CardInstance instance)
    {
        var sum = instance.TempAttackPower;
        foreach (var e in instance.Card.Effects)
        {
            switch (e.Id)
            {
                case EffectId.PowerAttacker_AttackBoost:
                    sum += e.Value;
                    break;

                case EffectId.StaticPower_AttackPerGraveyardCiv:
                {
                    if (instance.Owner is not { } owner
                        || !Enum.TryParse<Civilization>(e.Data, true, out var civ))
                        break;
                    var count = owner.Graveyard.Count(g => g.Card.Civilization == civ);
                    sum += count * e.Value;
                    break;
                }

                case EffectId.StaticPower_AttackPerOtherCreature:
                    sum += CountOtherOwnCreatures(instance, e) * e.Value;
                    break;

                case EffectId.StaticPower_AttackWhileHaveRace:
                    if (HasOwnCreatureOfRace(instance, e.Data))
                        sum += e.Value;
                    break;
            }
        }
        return sum;
    }

    /// <summary>Other creatures in the attacker's battle zone, optionally filtered by race.</summary>
    private static int CountOtherOwnCreatures(CardInstance c, CardEffect effect)
    {
        var owner = c.Owner;
        if (owner is null)
            return 0;
        var count = 0;
        foreach (var other in owner.BattleZone)
        {
            if (ReferenceEquals(other, c))
                continue;
            if (string.IsNullOrWhiteSpace(effect.Data) || RaceMatches(other.Card.Race, effect.Data))
                count++;
        }
        return count;
    }

    /// <summary>True when the creature's owner has a creature with the given race in the battle zone.</summary>
    private static bool HasOwnCreatureOfRace(CardInstance c, string data)
    {
        var owner = c.Owner;
        if (owner is null || string.IsNullOrWhiteSpace(data))
            return false;
        return owner.BattleZone.Any(x => RaceMatches(x.Card.Race, data));
    }

    private static bool RaceMatches(string race, string data)
    {
        if (string.IsNullOrWhiteSpace(data))
            return true;
        if (string.IsNullOrWhiteSpace(race))
            return false;
        return race.Contains(data, StringComparison.OrdinalIgnoreCase);
    }

    private static bool CivMatches(Civilization civ, string data)
    {
        return string.IsNullOrWhiteSpace(data)
            || (Enum.TryParse<Civilization>(data, true, out var parsed) && parsed == civ);
    }

    private static bool RaceEquals(string race, string? data) =>
        string.Equals(race, data, StringComparison.OrdinalIgnoreCase);

    private static bool IsRaceChoosingEffect(EffectId id) => id is
        EffectId.Tap_ChooseRaceUntapEot or
        EffectId.Tap_ChooseRaceGrantSlayerEot or
        EffectId.Tap_ChooseRaceToHandEot or
        EffectId.Tap_ChooseRaceMustAttackPowerAttackerEot or
        EffectId.Tap_ChooseRaceUnblockableByPowerEot;

    /// <summary>
    /// The distinct creature races currently present in either battle zone - the
    /// legal choices for a tap ability that says "choose a race". Non-empty while
    /// the active player controls at least one creature (its own race is always a
    /// member of the pool).
    /// </summary>
    public IReadOnlyList<string> LegalRaceChoices(Player actor)
    {
        return Player1.BattleZone.Concat(Player2.BattleZone)
            .Select(c => c.Card.Race)
            .Where(r => !string.IsNullOrWhiteSpace(r))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(r => r, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    /// <summary>
    /// The ready, untriggered creatures of the active player that have "attacks each
    /// turn" and still have a legal attack this turn. The active player must attack
    /// with all of them before ending the Main phase.
    /// </summary>
    public List<CardInstance> MustAttackList()
    {
        var result = new List<CardInstance>();
        var active = ActivePlayer;
        var defender = Opponent;
        foreach (var c in active.BattleZone)
        {
            if (!c.Card.HasKeyword(Keyword.AttacksEachTurn)
                && !_pendingMustAttackRaces.Contains(c.Card.Race))
                continue;
            if (c.IsTapped || c.IsSummoningSick || c.AttackedThisTurn)
                continue;
            // "Can't attack while the opponent has more creatures" blocks every
            // attack form, so it also cancels the must-attack obligation.
            var outnumbered = defender.BattleZone.Count > active.BattleZone.Count;
            if (outnumbered && c.HasKeywordNow(Keyword.CannotAttackOutnumbered))
                continue;
            // With no shields left a direct attack wins the game, so it is always a
            // legal (in fact the winning) way to satisfy the must-attack obligation.
            var canAttackPlayer = !c.HasKeywordNow(Keyword.CannotAttackPlayers);
            var canAttackCreature = !c.HasKeywordNow(Keyword.CannotAttackCreatures)
                && defender.BattleZone.Any(t =>
                    t.Card.IsCreature
                    && !t.HasKeywordNow(Keyword.CannotBeAttacked)
                    && (t.IsTapped || c.HasKeywordNow(Keyword.CanAttackUntappedCreatures)));
            if (canAttackPlayer || canAttackCreature)
                result.Add(c);
        }
        return result;
    }

    private void DrawToHand(Player p, int amount)
    {
        for (var i = 0; i < amount && p.Deck.Count > 0; i++)
        {
            var card = p.Deck[0];
            p.Deck.RemoveAt(0);
            p.Hand.Add(new CardInstance(card, p) { Zone = Zone.Hand });
        }
    }

    private void CheckDeckOut(Player p)
    {
        if (p.Deck.Count == 0 && Winner is null)
        {
            ClearScryWindow();
            Winner = p == Player1 ? Player2 : Player1;
        }
    }

    private static void RequireHandCard(Player player, int index)
    {
        if (index < 0 || index >= player.Hand.Count)
            throw new RuleViolationException("The hand index is out of range.");
    }

    private static CardInstance TakeFromHand(List<CardInstance> hand, int index)
    {
        var c = hand[index];
        hand.RemoveAt(index);
        return c;
    }

    private void EnsureMain() => EnsureTurnPhase(GamePhase.Main);

    private void EnsureTriggerWindowClosed()
    {
        if (ShieldTriggerWindowActive)
            throw new RuleViolationException("Resolve the pending Shield Trigger cards (or decline them) before taking another action.");
    }

    private void EnsureScryWindowClosed()
    {
        if (AttackDecisionWindowActive)
            throw new RuleViolationException("Answer the pending 'may' choice before taking another action.");
        if (IsScryWindowActive)
            throw new RuleViolationException("Choose the deck order for the tap ability before taking another action.");
    }

    private void EnsureTurnPhase(GamePhase required)
    {
        if (Phase != required)
            throw new RuleViolationException($"This action is only allowed during {required}. Current phase: {phaseName(Phase)}.");
        if (IsGameOver)
            throw new RuleViolationException("The game is already over.");
    }

    private static string phaseName(GamePhase phase) => phase.ToString();

    private void EnsureNotOver()
    {
        if (IsGameOver)
            throw new RuleViolationException("The game is already over.");
    }
}
