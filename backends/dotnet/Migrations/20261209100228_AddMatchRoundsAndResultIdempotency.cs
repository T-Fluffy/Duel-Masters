using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace DuelMasters.Server.Migrations
{
    /// <inheritdoc />
    public partial class AddMatchRoundsAndResultIdempotency : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<Guid>(
                name: "MatchRoundId",
                table: "DuelResults",
                type: "uuid",
                nullable: true);

            migrationBuilder.CreateTable(
                name: "MatchRounds",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "uuid", nullable: false),
                    MatchCode = table.Column<string>(type: "character varying(16)", maxLength: 16, nullable: false),
                    RoundNumber = table.Column<int>(type: "integer", nullable: false),
                    HostUserId = table.Column<Guid>(type: "uuid", nullable: true),
                    HostDeckId = table.Column<Guid>(type: "uuid", nullable: true),
                    JoinerUserId = table.Column<Guid>(type: "uuid", nullable: true),
                    JoinerDeckId = table.Column<Guid>(type: "uuid", nullable: true),
                    StartedAtUtc = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                    FinishedAtUtc = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                    WinnerSide = table.Column<string>(type: "text", nullable: true),
                    IsRanked = table.Column<bool>(type: "boolean", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_MatchRounds", x => x.Id);
                    table.ForeignKey(
                        name: "FK_MatchRounds_MatchRecords_MatchCode",
                        column: x => x.MatchCode,
                        principalTable: "MatchRecords",
                        principalColumn: "Code",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "IX_DuelResults_MatchRoundId_UserId",
                table: "DuelResults",
                columns: new[] { "MatchRoundId", "UserId" },
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_MatchRounds_MatchCode_RoundNumber",
                table: "MatchRounds",
                columns: new[] { "MatchCode", "RoundNumber" },
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_MatchRounds_StartedAtUtc",
                table: "MatchRounds",
                column: "StartedAtUtc");

            migrationBuilder.AddForeignKey(
                name: "FK_DuelResults_MatchRounds_MatchRoundId",
                table: "DuelResults",
                column: "MatchRoundId",
                principalTable: "MatchRounds",
                principalColumn: "Id",
                onDelete: ReferentialAction.SetNull);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropForeignKey(
                name: "FK_DuelResults_MatchRounds_MatchRoundId",
                table: "DuelResults");

            migrationBuilder.DropTable(
                name: "MatchRounds");

            migrationBuilder.DropIndex(
                name: "IX_DuelResults_MatchRoundId_UserId",
                table: "DuelResults");

            migrationBuilder.DropColumn(
                name: "MatchRoundId",
                table: "DuelResults");
        }
    }
}
