using System;

namespace DuelMasters.Server.Models;

/// <summary>One playable round inside a match room. A room code can be reused
/// for rematches; each round has its own durable ID so result writes can be
/// idempotent and historical outcomes stay distinct.</summary>
public class MatchRound
{
    public Guid Id { get; set; }
    public string MatchCode { get; set; } = "";
    public MatchRecord? Match { get; set; }
    public int RoundNumber { get; set; }

    public Guid? HostUserId { get; set; }
    public Guid? HostDeckId { get; set; }
    public Guid? JoinerUserId { get; set; }
    public Guid? JoinerDeckId { get; set; }

    public DateTime StartedAtUtc { get; set; } = DateTime.UtcNow;
    public DateTime? FinishedAtUtc { get; set; }
    public string? WinnerSide { get; set; }
    public bool IsRanked { get; set; }
}
