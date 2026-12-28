using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using DuelMasters.Domain.Networking;
using Microsoft.AspNetCore.SignalR.Client;
using SocketIOClient;
using SocketIo = SocketIOClient.SocketIO;

namespace DuelMasters.Networking;

/// <summary>
/// Static client transport for the networked duel. Uses SignalR for the default
/// .NET backend or Socket.IO for the separately selectable NestJS backend.
/// Incoming pushes are queued for UI consumption on the main thread via the
/// <c>TryDequeue*</c> methods.
/// </summary>
public static class NetworkClient
{
    public const string DefaultServerUrl = "http://127.0.0.1:8080/duel";
    public const string DefaultNestJsServerUrl = "http://127.0.0.1:3000/duel";

    private static HubConnection? _connection;
    private static SocketIo? _socketIo;
    private static readonly ConcurrentQueue<DuelGameState> StateQueue = new();
    private static readonly ConcurrentQueue<string> ErrorQueue = new();
    private static readonly ConcurrentQueue<string> WinnerQueue = new();
    private static readonly ConcurrentQueue<MatchInfo> JoinedQueue = new();
    private static readonly ConcurrentQueue<CardState> PeekQueue = new();
    private static readonly ConcurrentQueue<string> RejoinErrorQueue = new();
    private static int _rejoinGate;

    public static bool IsConnected { get; private set; }
    public static bool UseNestJsTransport { get; set; }

    /// <summary>The match code for the live connection, if any.</summary>
    public static string? MatchCode { get; private set; }

    /// <summary>The side this client was assigned ("Player1"/"Player2"), if any.</summary>
    public static string? YourSide { get; private set; }

    /// <summary>The most recent viewer-relative state, for convenience.</summary>
    public static DuelGameState? CurrentState { get; private set; }

    /// <summary>True once a winner has been announced for the current match.</summary>
    public static bool MatchEnded { get; private set; }

    // ------------------------------------------------------------- lifecycle

    public static async Task ConnectAsync(string url, string token = "")
    {
        if (UseNestJsTransport)
        {
            if (_socketIo is { Connected: true })
                return;
            if (_connection is not null)
                await DisconnectAsync();

            var namespaceUrl = EnsureNestNamespaceUrl(url);
            var options = new SocketIOOptions
            {
                Reconnection = true,
                ReconnectionAttempts = 10,
                Auth = string.IsNullOrEmpty(token)
                    ? null
                    : new Dictionary<string, string> { ["token"] = token },
            };
            var socket = new SocketIo(namespaceUrl, options);
            socket.On("ReceiveGameState", response =>
            {
                var state = response.GetValue<DuelGameState>();
                if (state is null)
                    return;
                CurrentState = state;
                StateQueue.Enqueue(state);
                if (state.IsGameOver)
                    MatchEnded = true;
                else if (state.TurnNumber == 1)
                    MatchEnded = false;
            });
            socket.On("ReceiveActionError", response =>
            {
                var error = response.GetValue<string>() ?? "The match action failed.";
                if (Volatile.Read(ref _rejoinGate) != 0)
                    RejoinErrorQueue.Enqueue(error);
                else
                    ErrorQueue.Enqueue(error);
            });
            socket.On("AnnounceWinner", response =>
            {
                MatchEnded = true;
                WinnerQueue.Enqueue(response.GetValue<string>() ?? "");
            });
            socket.On("MatchJoined", response =>
            {
                var info = response.GetValue<MatchInfo>();
                if (info is null)
                    return;
                MatchCode = info.MatchCode;
                YourSide = info.YourSide;
                JoinedQueue.Enqueue(info);
            });
            socket.OnConnected += (_, _) => IsConnected = true;
            socket.OnDisconnected += (_, _) => IsConnected = false;
            socket.OnError += (_, error) => ErrorQueue.Enqueue($"Socket.IO error: {error}");
            socket.OnReconnected += (_, _) =>
            {
                IsConnected = true;
                if (!string.IsNullOrEmpty(MatchCode) && !string.IsNullOrEmpty(YourSide))
                    RejoinNestMatch(MatchCode, YourSide);
            };

            _socketIo = socket;
            await socket.ConnectAsync();
            IsConnected = socket.Connected;
            return;
        }

        if (_connection is { State: HubConnectionState.Connected })
            return;
        if (_socketIo is not null)
            await DisconnectAsync();

        var connection = new HubConnectionBuilder()
            .WithUrl(string.IsNullOrWhiteSpace(url) ? DefaultServerUrl : url, options =>
            {
                // Authenticated seats bind to the JWT owner server-side (ranked
                // writes); guests simply connect without a token as before.
                if (!string.IsNullOrEmpty(token))
                    options.AccessTokenProvider = () => Task.FromResult<string?>(token);
            })
            .WithAutomaticReconnect()
            .Build();

        connection.On<DuelGameState>(DuelContract.Client.ReceiveGameState, state =>
        {
            CurrentState = state;
            StateQueue.Enqueue(state);
            // A fresh game (rematch restart) clears the previous winner's ending.
            if (!state.IsGameOver && state.TurnNumber == 1)
                MatchEnded = false;
        });
        connection.On<string>(DuelContract.Client.ReceiveActionError, error =>
        {
            if (Volatile.Read(ref _rejoinGate) != 0)
                RejoinErrorQueue.Enqueue(error);
            else
                ErrorQueue.Enqueue(error);
        });
        connection.On<string>(DuelContract.Client.AnnounceWinner, winner =>
        {
            MatchEnded = true;
            WinnerQueue.Enqueue(winner);
        });
        connection.On<MatchInfo>(DuelContract.Client.MatchJoined, info =>
        {
            MatchCode = info.MatchCode;
            YourSide = info.YourSide;
            JoinedQueue.Enqueue(info);
        });
        connection.Reconnected += _ =>
        {
            // SignalR resumes the same logical connection (new transport id). The
            // server still holds our seat, so reclaim it so pushes resume routing.
            if (!string.IsNullOrEmpty(MatchCode) && !string.IsNullOrEmpty(YourSide))
                RejoinMatch(MatchCode, YourSide);
            return Task.CompletedTask;
        };

        connection.Closed += _ =>
        {
            IsConnected = false;
            return Task.CompletedTask;
        };

        _connection = connection;
        await connection.StartAsync();
        IsConnected = true;
    }

    public static async Task DisconnectAsync()
    {
        if (_socketIo is not null)
        {
            var socket = _socketIo;
            _socketIo = null;
            await socket.DisconnectAsync();
            socket.Dispose();
        }
        if (_connection is { State: HubConnectionState.Connected })
            await _connection.StopAsync();
        _connection = null;
        IsConnected = false;
        MatchCode = null;
        YourSide = null;
        MatchEnded = false;
        CurrentState = null;
        Interlocked.Exchange(ref _rejoinGate, 0);
    }

    // ------------------------------------------------------------- actions

    public static void HostMatch(string name, Guid? deckId = null, bool vsAi = false) =>
        FireAndForget(async () =>
        {
            if (_socketIo is { } socket)
            {
                await socket.EmitAsync("HostMatch", new Dictionary<string, object?>
                {
                    ["yourName"] = name,
                    ["deckId"] = deckId?.ToString(),
                    ["vsAi"] = vsAi,
                });
                return;
            }
            var info = await _connection!.InvokeAsync<MatchInfo>(DuelContract.Hub.HostMatch, name, deckId, vsAi);
            MatchCode = info.MatchCode;
            YourSide = info.YourSide;
            Interlocked.Exchange(ref _rejoinGate, 0);
            JoinedQueue.Enqueue(info);
        });

    public static void JoinMatch(string code, string name, Guid? deckId = null) =>
        FireAndForget(async () =>
        {
            if (_socketIo is { } socket)
            {
                await socket.EmitAsync("JoinMatch", new Dictionary<string, object?>
                {
                    ["matchCode"] = code,
                    ["yourName"] = name,
                    ["deckId"] = deckId?.ToString(),
                });
                return;
            }
            var info = await _connection!.InvokeAsync<MatchInfo>(DuelContract.Hub.JoinMatch, code, name, deckId);
            MatchCode = info.MatchCode;
            YourSide = info.YourSide;
            Interlocked.Exchange(ref _rejoinGate, 0);
            JoinedQueue.Enqueue(info);
        });

    /// <summary>Return to a match the transport dropped, reclaiming the old seat.</summary>
    public static void RejoinMatch(string code, string side)
    {
        if (_socketIo is not null)
        {
            RejoinNestMatch(code, side);
            return;
        }
        if (Interlocked.CompareExchange(ref _rejoinGate, 1, 0) != 0)
            return;

        var connection = _connection;
        if (connection is null)
        {
            Interlocked.Exchange(ref _rejoinGate, 0);
            return;
        }

        FireAndForget(async () =>
        {
            Exception? lastException = null;
            string? lastActionError = null;
            try
            {
                // A transport can reconnect before the restarted hub/database is
                // ready. Retry briefly while the logical connection stays alive.
                for (var attempt = 0; attempt < 6; attempt++)
                {
                    if (!ReferenceEquals(_connection, connection)
                        || connection.State != HubConnectionState.Connected)
                        break;

                    try
                    {
                        var info = await connection.InvokeAsync<MatchInfo?>(
                            DuelContract.Hub.RejoinMatch, code, side);
                        lastActionError = DrainRejoinErrors() ?? lastActionError;
                        if (info is not null)
                        {
                            if (ReferenceEquals(_connection, connection)
                                && string.Equals(MatchCode, code, StringComparison.Ordinal)
                                && string.Equals(YourSide, side, StringComparison.Ordinal))
                            {
                                MatchCode = info.MatchCode;
                                YourSide = info.YourSide;
                                JoinedQueue.Enqueue(info);
                            }
                            return;
                        }
                        if (!ShouldRetryRejoin(lastActionError))
                            break;
                    }
                    catch (Exception ex)
                    {
                        lastException = ex;
                        lastActionError = DrainRejoinErrors() ?? lastActionError;
                    }

                    if (attempt < 5
                        && ReferenceEquals(_connection, connection)
                        && connection.State == HubConnectionState.Connected)
                    {
                        await Task.Delay(TimeSpan.FromMilliseconds(500 * (1 << attempt)));
                    }
                }

                lastActionError = DrainRejoinErrors() ?? lastActionError;
                if (!ReferenceEquals(_connection, connection))
                    return;
                ErrorQueue.Enqueue(lastActionError
                    ?? (lastException is null
                        ? "Unable to rejoin the match. Check the match code and try again."
                        : $"Network error while rejoining: {lastException.Message}"));
            }
            finally
            {
                DrainRejoinErrors();
                Interlocked.Exchange(ref _rejoinGate, 0);
            }
        });
    }

    private static string? DrainRejoinErrors()
    {
        string? last = null;
        while (RejoinErrorQueue.TryDequeue(out var error))
            last = error;
        return last;
    }

    private static bool ShouldRetryRejoin(string? actionError) =>
        string.IsNullOrWhiteSpace(actionError)
        || actionError.Contains("checkpoint cannot be verified", StringComparison.OrdinalIgnoreCase)
        || actionError.Contains("still occupied", StringComparison.OrdinalIgnoreCase);

    /// <summary>Request a rematch of the finished match. True when this request
    /// actually restarted (vs-AI, or both human sides asked); false when still
    /// waiting on the opponent.</summary>
    public static Task<bool> RequestRematchAsync() =>
        _socketIo is { } socket
            ? EmitSocketAckAsync<bool>(socket, "RequestRematch")
            : _connection!.InvokeAsync<bool>(DuelContract.Hub.RequestRematch);

    public static void StartTurn() => Invoke(DuelContract.Hub.StartTurn);
    public static void Draw() => Invoke(DuelContract.Hub.Draw);
    public static void PlayMana(int handIndex) => Invoke(DuelContract.Hub.PlayMana, handIndex);
    public static void SummonCreature(int handIndex) => Invoke(DuelContract.Hub.SummonCreature, handIndex);
    public static void SummonCreatureTargeted(int handIndex, string targetOwnerSide, int targetIndex) =>
        Invoke(DuelContract.Hub.SummonCreatureTargeted, handIndex, targetOwnerSide, targetIndex);
    public static void CastSpell(int handIndex) => Invoke(DuelContract.Hub.CastSpell, handIndex);
    public static void CastSpellTargeted(int handIndex, string targetOwnerSide, int targetIndex) =>
        Invoke(DuelContract.Hub.CastSpellTargeted, handIndex, targetOwnerSide, targetIndex);
    public static void AttackPlayer(int attackerIndex) => Invoke(DuelContract.Hub.AttackPlayer, attackerIndex);
    public static void AttackCreature(int attackerIndex, int targetIndex) =>
        Invoke(DuelContract.Hub.AttackCreature, attackerIndex, targetIndex);
    public static void BlockAttack(int blockerIndex) => Invoke(DuelContract.Hub.BlockAttack, blockerIndex);
    public static void PassBlock() => Invoke(DuelContract.Hub.PassBlock);
    public static void EvolveCreature(int handIndex, int baseIndex) =>
        Invoke(DuelContract.Hub.EvolveCreature, handIndex, baseIndex);
    public static void EvolveCreatureTargeted(int handIndex, int baseIndex, string targetOwnerSide, int targetIndex) =>
        Invoke(DuelContract.Hub.EvolveCreatureTargeted, handIndex, baseIndex, targetOwnerSide, targetIndex);
    public static void PlayShieldTrigger(int handIndex) => Invoke(DuelContract.Hub.PlayShieldTrigger, handIndex);
    public static void PlayShieldTriggerTargeted(int handIndex, string targetOwnerSide, int targetIndex) =>
        Invoke(DuelContract.Hub.PlayShieldTriggerTargeted, handIndex, targetOwnerSide, targetIndex);
    public static void DeclineShieldTriggers() => Invoke(DuelContract.Hub.DeclineShieldTriggers);
    public static void ActivateTapAbility(int creatureIndex) =>
        Invoke(DuelContract.Hub.ActivateTapAbility, creatureIndex);
    public static void ActivateTapAbilityTargeted(int creatureIndex, string targetSide, int targetIndex) =>
        Invoke(DuelContract.Hub.ActivateTapAbilityTargeted, creatureIndex, targetSide, targetIndex);

    public static void ActivateTapAbilityRace(int creatureIndex, string race) =>
        Invoke(DuelContract.Hub.ActivateTapAbilityRace, creatureIndex, race);
    public static void EndMainPhase() => Invoke(DuelContract.Hub.EndMainPhase);
    public static void EndTurn() => Invoke(DuelContract.Hub.EndTurn);

    public static void Surrender() => Invoke(DuelContract.Hub.Surrender);

    /// <summary>
    /// Tap ability "choose a shield and look at it": the server taps the creature,
    /// validates the shield, and returns the inspected card to the caller only.
    /// </summary>
    public static void ActivateTapAbilityShield(int creatureIndex, int shieldIndex)
    {
        var actionId = Guid.NewGuid().ToString("N");
        FireAndForget(async () =>
        {
            if (_socketIo is { } socket)
            {
                var result = await InvokeSocketActionWithRetryCoreAsync(
                    socket,
                    DuelContract.Hub.ActivateTapAbilityShield,
                    new object?[] { creatureIndex, shieldIndex },
                    actionId);
                if (result is { } response
                    && response.TryGetProperty("privateResult", out var privateResult)
                    && privateResult.TryGetProperty("card", out var card))
                {
                    var state = JsonSerializer.Deserialize<CardState>(
                        card.GetRawText(),
                        new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
                    if (state is not null)
                        PeekQueue.Enqueue(state);
                }
                return;
            }
            var peeked = await InvokeActionWithRetryAsync<CardState?>(
                DuelContract.Hub.ActivateTapAbilityShield,
                new object?[] { creatureIndex, shieldIndex },
                actionId);
            if (peeked is not null)
                PeekQueue.Enqueue(peeked);
        });
    }

    /// <summary>Tap ability "look at the top N cards of your deck": opens the scry window.</summary>
    public static void ActivateTapAbilityScry(int creatureIndex) =>
        Invoke(DuelContract.Hub.ActivateTapAbilityScry, creatureIndex);

    /// <summary>Put the looked-at deck cards back in the given order (top-to-bottom).</summary>
    public static void SubmitScryOrder(List<string> orderedScryIds) =>
        Invoke(DuelContract.Hub.SubmitScryOrder, orderedScryIds);

    // --------------------------------------------------------- attack-decision

    /// <summary>Attack-decision: accept "may look at N shields" by naming shield indices (0-based in the defender's zone).</summary>
    public static void AttackDecisionAccept(int[] shieldIndices) =>
        Invoke(DuelContract.Hub.AttackDecisionAccept, shieldIndices);

    /// <summary>Attack-decision: accept "may destroy a creature" by naming the target's side + battle-zone index.</summary>
    public static void AttackDecisionAcceptTargeted(string targetSide, int targetIndex) =>
        Invoke(DuelContract.Hub.AttackDecisionAcceptTargeted, targetSide, targetIndex);

    /// <summary>Attack-decision: decline the pending "you may ..." choice.</summary>
    public static void AttackDecisionDecline() =>
        Invoke(DuelContract.Hub.AttackDecisionDecline);

    // -------------------------------------------------------------- crew

    /// <summary>Activate a Crew ability (no target/race), paying with the creature at <paramref name="payerIndex"/>.</summary>
    public static void ActivateCrewAbility(int abilityIndex, int payerIndex) =>
        Invoke(DuelContract.Hub.ActivateCrewAbility, abilityIndex, payerIndex);

    /// <summary>Activate a Crew ability targeting a creature, paying with <paramref name="payerIndex"/>.</summary>
    public static void ActivateCrewAbilityTargeted(int abilityIndex, int payerIndex, string targetSide, int targetIndex) =>
        Invoke(DuelContract.Hub.ActivateCrewAbilityTargeted, abilityIndex, payerIndex, targetSide, targetIndex);

    /// <summary>Activate a Crew ability naming a race, paying with <paramref name="payerIndex"/>.</summary>
    public static void ActivateCrewAbilityRace(int abilityIndex, int payerIndex, string race) =>
        Invoke(DuelContract.Hub.ActivateCrewAbilityRace, abilityIndex, payerIndex, race);

    // ------------------------------------------------------------- polling

    public static bool TryDequeueState(out DuelGameState state) => StateQueue.TryDequeue(out state!);
    public static bool TryDequeueError(out string error) => ErrorQueue.TryDequeue(out error!);
    public static bool TryDequeueWinner(out string winner) => WinnerQueue.TryDequeue(out winner!);
    public static bool TryDequeueJoined(out MatchInfo info) => JoinedQueue.TryDequeue(out info!);
    public static bool TryDequeuePeeked(out CardState state) => PeekQueue.TryDequeue(out state!);

    // ------------------------------------------------------------- helpers

    private static void Invoke(string method, params object?[] args)
    {
        var actionId = Guid.NewGuid().ToString("N");
        FireAndForget(() => _socketIo is { } socket
            ? InvokeSocketActionWithRetryAsync(socket, method, args, actionId)
            : InvokeActionWithRetryAsync(method, args, actionId));
    }

    private static Task InvokeSocketActionWithRetryAsync(
        SocketIo socket,
        string method,
        object?[] args,
        string actionId) =>
        InvokeSocketActionWithRetryCoreAsync(socket, method, args, actionId);

    private static async Task<JsonElement?> InvokeSocketActionWithRetryCoreAsync(
        SocketIo socket,
        string method,
        object?[] args,
        string actionId)
    {
        Exception? lastException = null;
        for (var attempt = 0; attempt < 3; attempt++)
        {
            if (attempt > 0)
                await WaitForSocketConnectionAsync(socket);
            try
            {
                return await EmitSocketActionAsync(socket, method, args, actionId);
            }
            catch (Exception ex)
            {
                lastException = ex;
            }
        }
        throw new InvalidOperationException(
            $"Action '{method}' did not complete after retrying with the same action ID.",
            lastException);
    }

    private static Task<JsonElement?> EmitSocketActionAsync(
        SocketIo socket,
        string method,
        object?[] args,
        string actionId)
    {
        var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["type"] = method,
            ["actionId"] = actionId,
        };
        var fields = SocketActionFields(method);
        if (fields.Length != args.Length)
            throw new InvalidOperationException($"Unexpected argument count for NestJS action '{method}'.");
        for (var index = 0; index < fields.Length; index++)
            payload[fields[index]] = args[index];
        return EmitSocketAckAsync<JsonElement?>(socket, "Action", payload);
    }

    private static string[] SocketActionFields(string method) => method switch
    {
        DuelContract.Hub.PlayMana => ["handIndex"],
        DuelContract.Hub.SummonCreature => ["handIndex"],
        DuelContract.Hub.SummonCreatureTargeted => ["handIndex", "targetSide", "targetIndex"],
        DuelContract.Hub.CastSpell => ["handIndex"],
        DuelContract.Hub.CastSpellTargeted => ["handIndex", "targetSide", "targetIndex"],
        DuelContract.Hub.AttackPlayer => ["attackerIndex"],
        DuelContract.Hub.AttackCreature => ["attackerIndex", "targetIndex"],
        DuelContract.Hub.BlockAttack => ["blockerIndex"],
        DuelContract.Hub.EvolveCreature => ["handIndex", "baseIndex"],
        DuelContract.Hub.EvolveCreatureTargeted => ["handIndex", "baseIndex", "targetSide", "targetIndex"],
        DuelContract.Hub.PlayShieldTrigger => ["handIndex"],
        DuelContract.Hub.PlayShieldTriggerTargeted => ["handIndex", "targetSide", "targetIndex"],
        DuelContract.Hub.ActivateTapAbility => ["creatureIndex"],
        DuelContract.Hub.ActivateTapAbilityTargeted => ["creatureIndex", "targetSide", "targetIndex"],
        DuelContract.Hub.ActivateTapAbilityRace => ["creatureIndex", "race"],
        DuelContract.Hub.ActivateTapAbilityShield => ["creatureIndex", "shieldIndex"],
        DuelContract.Hub.ActivateTapAbilityScry => ["creatureIndex"],
        DuelContract.Hub.SubmitScryOrder => ["orderedScryIds"],
        DuelContract.Hub.ActivateCrewAbility => ["abilityIndex", "payerIndex"],
        DuelContract.Hub.ActivateCrewAbilityTargeted => ["abilityIndex", "payerIndex", "targetSide", "targetIndex"],
        DuelContract.Hub.ActivateCrewAbilityRace => ["abilityIndex", "payerIndex", "race"],
        DuelContract.Hub.AttackDecisionAccept => ["shieldIndices"],
        DuelContract.Hub.AttackDecisionAcceptTargeted => ["targetSide", "targetIndex"],
        DuelContract.Hub.StartTurn or DuelContract.Hub.Draw or DuelContract.Hub.PassBlock
            or DuelContract.Hub.DeclineShieldTriggers or DuelContract.Hub.AttackDecisionDecline
            or DuelContract.Hub.EndMainPhase or DuelContract.Hub.EndTurn or DuelContract.Hub.Surrender => [],
        _ => throw new InvalidOperationException($"No NestJS action mapping exists for '{method}'."),
    };

    private static async Task<T> EmitSocketAckAsync<T>(
        SocketIo socket,
        string eventName,
        params object?[] payload)
    {
        var completion = new TaskCompletionSource<T>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        await socket.EmitAsync(eventName, response =>
        {
            try
            {
                completion.TrySetResult(response.GetValue<T>());
            }
            catch (Exception ex)
            {
                completion.TrySetException(ex);
            }
        }, payload);
        return await completion.Task.WaitAsync(TimeSpan.FromSeconds(30));
    }

    private static async Task WaitForSocketConnectionAsync(SocketIo socket)
    {
        var deadline = DateTime.UtcNow.AddSeconds(30);
        while (DateTime.UtcNow < deadline)
        {
            if (!ReferenceEquals(_socketIo, socket))
                throw new InvalidOperationException("The duel connection changed while retrying an action.");
            if (socket.Connected && Volatile.Read(ref _rejoinGate) == 0)
                return;
            await Task.Delay(100);
        }
        throw new TimeoutException("The Socket.IO connection did not recover in time to retry the action.");
    }

    private static void RejoinNestMatch(string code, string side)
    {
        if (Interlocked.CompareExchange(ref _rejoinGate, 1, 0) != 0)
            return;
        var socket = _socketIo;
        if (socket is null)
        {
            Interlocked.Exchange(ref _rejoinGate, 0);
            return;
        }
        FireAndForget(async () =>
        {
            Exception? lastException = null;
            string? lastActionError = null;
            try
            {
                for (var attempt = 0; attempt < 6; attempt++)
                {
                    if (!ReferenceEquals(_socketIo, socket) || !socket.Connected)
                        break;
                    try
                    {
                        var info = await EmitSocketAckAsync<MatchInfo?>(socket, "RejoinMatch",
                            new Dictionary<string, object?>
                            {
                                ["matchCode"] = code,
                                ["yourSide"] = side,
                            });
                        lastActionError = DrainRejoinErrors() ?? lastActionError;
                        if (info is not null)
                        {
                            if (ReferenceEquals(_socketIo, socket)
                                && string.Equals(MatchCode, code, StringComparison.Ordinal)
                                && string.Equals(YourSide, side, StringComparison.Ordinal))
                            {
                                MatchCode = info.MatchCode;
                                YourSide = info.YourSide;
                            }
                            return;
                        }
                        if (!ShouldRetryRejoin(lastActionError))
                            break;
                    }
                    catch (Exception ex)
                    {
                        lastException = ex;
                        lastActionError = DrainRejoinErrors() ?? lastActionError;
                    }
                    if (attempt < 5 && ReferenceEquals(_socketIo, socket) && socket.Connected)
                        await Task.Delay(TimeSpan.FromMilliseconds(500 * (1 << attempt)));
                }

                lastActionError = DrainRejoinErrors() ?? lastActionError;
                if (ReferenceEquals(_socketIo, socket))
                {
                    ErrorQueue.Enqueue(lastActionError
                        ?? (lastException is null
                            ? "Unable to rejoin the match. Check the match code and try again."
                            : $"Network error while rejoining: {lastException.Message}"));
                }
            }
            finally
            {
                DrainRejoinErrors();
                Interlocked.Exchange(ref _rejoinGate, 0);
            }
        });
    }

    private static string EnsureNestNamespaceUrl(string url)
    {
        var value = string.IsNullOrWhiteSpace(url) ? DefaultNestJsServerUrl : url.Trim();
        var uri = new Uri(value, UriKind.Absolute);
        if (uri.AbsolutePath.TrimEnd('/').Equals("/duel", StringComparison.OrdinalIgnoreCase))
            return uri.ToString().TrimEnd('/');
        var builder = new UriBuilder(uri)
        {
            Path = $"{uri.AbsolutePath.TrimEnd('/')}/duel",
        };
        return builder.Uri.ToString().TrimEnd('/');
    }

    private static Task InvokeActionWithRetryAsync(string method, object?[] args, string actionId) =>
        InvokeActionWithRetryCoreAsync<object?>(method, args, actionId, async (connection, name, invocationArgs) =>
        {
            await connection.InvokeCoreAsync(name, invocationArgs);
            return null;
        });

    private static Task<TResult> InvokeActionWithRetryAsync<TResult>(
        string method, object?[] args, string actionId) =>
        InvokeActionWithRetryCoreAsync(method, args, actionId,
            (connection, name, invocationArgs) => connection.InvokeCoreAsync<TResult>(name, invocationArgs));

    private static async Task<TResult> InvokeActionWithRetryCoreAsync<TResult>(
        string method,
        object?[] args,
        string actionId,
        Func<HubConnection, string, object?[], Task<TResult>> invoke)
    {
        var connection = _connection ?? throw new InvalidOperationException("The duel connection is unavailable.");
        var invocationArgs = new object?[args.Length + 1];
        Array.Copy(args, invocationArgs, args.Length);
        invocationArgs[^1] = actionId;

        Exception? lastException = null;
        for (var attempt = 0; attempt < 3; attempt++)
        {
            if (attempt > 0)
                await WaitForActionConnectionAsync(connection);
            try
            {
                return await invoke(connection, method, invocationArgs);
            }
            catch (Exception ex)
            {
                lastException = ex;
            }
        }

        throw new InvalidOperationException(
            $"Action '{method}' did not complete after retrying with the same action ID.",
            lastException);
    }

    private static async Task WaitForActionConnectionAsync(HubConnection connection)
    {
        var deadline = DateTime.UtcNow.AddSeconds(30);
        while (DateTime.UtcNow < deadline)
        {
            if (!ReferenceEquals(_connection, connection))
                throw new InvalidOperationException("The duel connection changed while retrying an action.");
            if (connection.State == HubConnectionState.Connected
                && Volatile.Read(ref _rejoinGate) == 0)
                return;
            await Task.Delay(100);
        }
        throw new TimeoutException("The duel connection did not recover in time to retry the action.");
    }

    private static async void FireAndForget(Func<Task> op)
    {
        try
        {
            await op();
        }
        catch (Exception ex)
        {
            ErrorQueue.Enqueue($"Network error: {ex.Message}");
        }
    }
}
