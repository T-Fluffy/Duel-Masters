using System;
using System.Security.Cryptography;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Npgsql;
using DuelMasters.Server.Data;
using DuelMasters.Server.Models;
using DuelMasters.Server.Services;

namespace DuelMasters.Server.Controllers;

public record RegisterRequest(string Username, string Email, string Password, string? Nickname);
public record LoginRequest(string Username, string Password);
public record AuthResponse(Guid Id, string Username, string Token);

[ApiController]
[Route("api/[controller]")]
[EnableRateLimiting("auth")]
public class AuthController : ControllerBase
{
    private readonly AppDbContext _db;
    private readonly ITokenService _tokens;
    private readonly ILogger<AuthController> _logger;

    public AuthController(AppDbContext db, ITokenService tokens, ILogger<AuthController> logger)
    {
        _db = db;
        _tokens = tokens;
        _logger = logger;
    }

    [HttpPost("register")]
    public async Task<IActionResult> Register([FromBody] RegisterRequest req)
    {
        if (string.IsNullOrWhiteSpace(req.Username) || string.IsNullOrWhiteSpace(req.Password))
            return BadRequest(new { error = "Username and password are required." });
        var nickname = (req.Nickname ?? "").Trim();
        if (nickname.Length == 0)
            return BadRequest(new { error = "Nickname is required." });
        if (nickname.Length > 64)
            return BadRequest(new { error = "Nickname must be at most 64 characters." });

        var exists = await _db.Users.AnyAsync(u => u.Username == req.Username);
        if (exists)
            return Conflict(new { error = "Username already taken." });
        if (!string.IsNullOrWhiteSpace(req.Email))
        {
            var emailTaken = await _db.Users.AnyAsync(u => u.Email == req.Email);
            if (emailTaken)
                return Conflict(new { error = "That email is already registered." });
        }
        var nickTaken = await _db.PlayerProfiles.AnyAsync(p => p.Nickname == nickname);
        if (nickTaken)
            return Conflict(new { error = "That nickname is already taken." });

        var user = new User
        {
            Username = req.Username,
            Email = req.Email ?? "",
            PasswordHash = HashPassword(req.Password),
        };
        _db.Users.Add(user);
        _db.PlayerProfiles.Add(new PlayerProfile { UserId = user.Id, Nickname = nickname });
        try
        {
            await _db.SaveChangesAsync();
        }
        catch (DbUpdateException ex) when (IsUniqueViolation(ex))
        {
            // Pre-checks improve the common response; the unique indexes are
            // authoritative under concurrent registrations.
            return Conflict(new { error = "Username, email, or nickname is already taken." });
        }

        _logger.LogInformation("Registered user {Username}", user.Username);
        return Ok(new AuthResponse(user.Id, user.Username, _tokens.Create(user.Username, user.Id)));
    }

    [HttpPost("login")]
    public async Task<IActionResult> Login([FromBody] LoginRequest req)
    {
        var user = await _db.Users.SingleOrDefaultAsync(u => u.Username == req.Username);
        if (user is null || !VerifyPassword(req.Password, user.PasswordHash))
            return Unauthorized(new { error = "Invalid username or password." });

        return Ok(new AuthResponse(user.Id, user.Username, _tokens.Create(user.Username, user.Id)));
    }

    private static string HashPassword(string password)
    {
        byte[] salt = RandomNumberGenerator.GetBytes(16);
        byte[] hash = Rfc2898DeriveBytes.Pbkdf2(
            password, salt, 100_000, HashAlgorithmName.SHA256, 32);
        return $"{Convert.ToBase64String(salt)}.{Convert.ToBase64String(hash)}";
    }

    private static bool IsUniqueViolation(DbUpdateException ex) =>
        ex.InnerException is PostgresException { SqlState: PostgresErrorCodes.UniqueViolation };

    private static bool VerifyPassword(string password, string stored)
    {
        var parts = stored.Split('.');
        if (parts.Length != 2)
            return false;
        byte[] salt = Convert.FromBase64String(parts[0]);
        byte[] expected = Convert.FromBase64String(parts[1]);
        byte[] actual = Rfc2898DeriveBytes.Pbkdf2(
            password, salt, 100_000, HashAlgorithmName.SHA256, 32);
        return CryptographicOperations.FixedTimeEquals(actual, expected);
    }
}
