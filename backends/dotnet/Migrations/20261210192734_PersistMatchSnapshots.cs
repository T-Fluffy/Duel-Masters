using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace DuelMasters.Server.Migrations
{
    /// <inheritdoc />
    public partial class PersistMatchSnapshots : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "SnapshotJson",
                table: "MatchRecords",
                type: "text",
                nullable: true);

            migrationBuilder.AddColumn<long>(
                name: "SnapshotRevision",
                table: "MatchRecords",
                type: "bigint",
                nullable: false,
                defaultValue: 0L);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "SnapshotJson",
                table: "MatchRecords");

            migrationBuilder.DropColumn(
                name: "SnapshotRevision",
                table: "MatchRecords");
        }
    }
}
