using System;
using System.Collections.Generic;
using DuelMasters.Domain;
using DuelMasters.Domain.Networking;

namespace DuelMasters.Server.Hubs;

/// <summary>Versioned durable state for restoring a live room around its game snapshot.</summary>
public sealed class MatchRoomSnapshot
{
    public const int CurrentVersion = 1;

    public int Version { get; set; } = CurrentVersion;
    public long Revision { get; set; }
    public DuelGameSnapshot Game { get; set; } = new();
    public int? PendingAttackerIndex { get; set; }
    public int PendingBlocksAvailable { get; set; }
    public Guid CurrentRoundId { get; set; }
    public int CurrentRoundNumber { get; set; }
    public bool DuelResultsRecordedForRound { get; set; }
    public bool IsBotMatch { get; set; }
    public Dictionary<string, bool> RematchRequested { get; set; } = new();
    public string[] ProcessedActionKeys { get; set; } = Array.Empty<string>();
    public Dictionary<string, CardState> ActionResults { get; set; } = new(StringComparer.Ordinal);
}
