using System;
using System.Security.Cryptography;

namespace DuelMasters.Domain;

/// <summary>
/// Small serializable PRNG for server matches. Its four-word state can be
/// checkpointed and restored so a resumed duel continues the same random stream.
/// The legacy Random constructor remains supported for existing callers/tests.
/// </summary>
public sealed class SnapshotRandom : Random
{
    private ulong _s0;
    private ulong _s1;
    private ulong _s2;
    private ulong _s3;

    public SnapshotRandom() : this(CreateSeed())
    {
    }

    public SnapshotRandom(ulong seed) : base(0)
    {
        var state = seed;
        _s0 = SplitMix64(ref state);
        _s1 = SplitMix64(ref state);
        _s2 = SplitMix64(ref state);
        _s3 = SplitMix64(ref state);
    }

    public SnapshotRandom(ulong[] state) : base(0)
    {
        if (state is null || state.Length != 4)
            throw new ArgumentException("SnapshotRandom state must contain four words.", nameof(state));
        _s0 = state[0];
        _s1 = state[1];
        _s2 = state[2];
        _s3 = state[3];
        if ((_s0 | _s1 | _s2 | _s3) == 0)
            throw new ArgumentException("SnapshotRandom state cannot be all zero.", nameof(state));
    }

    public ulong[] CaptureState() => new[] { _s0, _s1, _s2, _s3 };

    public override int Next() => (int)NextBounded(int.MaxValue);

    public override int Next(int maxValue)
    {
        if (maxValue < 0)
            throw new ArgumentOutOfRangeException(nameof(maxValue));
        if (maxValue == 0)
            return 0;
        return (int)(NextBounded((uint)maxValue));
    }

    public override int Next(int minValue, int maxValue)
    {
        if (minValue > maxValue)
            throw new ArgumentOutOfRangeException(nameof(minValue));
        var range = (ulong)((long)maxValue - minValue);
        if (range == 0)
            return minValue;
        return (int)((long)minValue + (long)NextBounded(range));
    }

    public override double NextDouble() => (NextUInt64() >> 11) * (1.0 / (1UL << 53));

    protected override double Sample() => NextDouble();

    private ulong NextBounded(ulong bound)
    {
        var threshold = unchecked(0UL - bound) % bound;
        while (true)
        {
            var value = NextUInt64();
            if (value >= threshold)
                return value % bound;
        }
    }

    private ulong NextUInt64()
    {
        var result = RotateLeft(_s1 * 5, 7) * 9;
        var t = _s1 << 17;

        _s2 ^= _s0;
        _s3 ^= _s1;
        _s1 ^= _s2;
        _s0 ^= _s3;
        _s2 ^= t;
        _s3 = RotateLeft(_s3, 45);
        return result;
    }

    private static ulong RotateLeft(ulong value, int bits) =>
        (value << bits) | (value >> (64 - bits));

    private static ulong SplitMix64(ref ulong state)
    {
        state += 0x9E3779B97F4A7C15UL;
        var z = state;
        z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9UL;
        z = (z ^ (z >> 27)) * 0x94D049BB133111EBUL;
        return z ^ (z >> 31);
    }

    private static ulong CreateSeed()
    {
        Span<byte> bytes = stackalloc byte[sizeof(ulong)];
        RandomNumberGenerator.Fill(bytes);
        return BitConverter.ToUInt64(bytes);
    }
}
