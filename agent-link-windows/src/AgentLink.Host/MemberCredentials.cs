using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

/// PAC relay credential store for the connector child process.
///
/// The connector (daily_relay.pac_launcher) keeps its `PAC_RELAY_*` settings
/// in a properties file pointed to by `PAC_RELAY_ENV_FILE`. While the
/// connector runs the file stays materialized so the process can rotate
/// tokens; when the host stops the connector the latest contents are sealed
/// with DPAPI and the plaintext file is removed, so member secrets are only
/// readable by this Windows user while a connector session exists.
internal static class MemberCredentials
{
    private static string DirectoryPath => Path.Combine(LinkProtocol.Root, "protected");
    internal static string EnvFilePath => Path.Combine(DirectoryPath, "pac-relay.env");
    private static string ProtectedPath => EnvFilePath + ".dpapi";
    private static readonly MemberLogoutFiles Logout = new(EnvFilePath,
        Path.Combine(LinkProtocol.Root, "gateway", "windows-cloud-launch.json"));

    internal static bool LogoutPending => Logout.Pending;
    internal static void BeginLogout() => Logout.Begin();
    internal static void CompleteLogout() => Logout.Complete();

    internal static void EnsureMaterialized()
    {
        if (LogoutPending || File.Exists(EnvFilePath) || !File.Exists(ProtectedPath)) return;
        var sealedBytes = ProtectedData.Unprotect(File.ReadAllBytes(ProtectedPath), null,
            DataProtectionScope.CurrentUser);
        try
        {
            Directory.CreateDirectory(DirectoryPath);
            LinkIdentity.SaveAtomic(EnvFilePath, sealedBytes);
        }
        finally { CryptographicOperations.ZeroMemory(sealedBytes); }
    }

    /// Seal the working env file for at-rest storage. Called when the
    /// connector stops so rotated refresh tokens are not lost.
    internal static void Collect()
    {
        if (LogoutPending || !File.Exists(EnvFilePath)) return;
        var plain = File.ReadAllBytes(EnvFilePath);
        try
        {
            Directory.CreateDirectory(DirectoryPath);
            LinkIdentity.SaveAtomic(ProtectedPath,
                ProtectedData.Protect(plain, null, DataProtectionScope.CurrentUser));
        }
        finally { CryptographicOperations.ZeroMemory(plain); }
        File.Delete(EnvFilePath);
    }

    /// The gateway's in-process member session — bearer rotates under the
    /// gateway's own keepalive, so file/task workers always read the
    /// current family. The legacy env file is the pre-cutover fallback.
    private static string SessionJsonPath => Path.Combine(LinkProtocol.Root, "gateway", "member-session.json");

    internal static (string Bearer, string Scope)? FileSession(bool requireCloudProfile = false)
    {
        if (LogoutPending) return null;
        try
        {
            if (File.Exists(SessionJsonPath)
                && JsonNode.Parse(File.ReadAllText(SessionJsonPath, Encoding.UTF8)) is JsonObject session
                && session["bearer"]?.GetValue<string>() is { Length: > 0 } bearer
                && session["memberId"]?.GetValue<string>() is { Length: > 0 } memberId
                && session["workspaceId"]?.GetValue<string>() is { Length: > 0 } workspaceId
                && session["instanceId"]?.GetValue<string>() is { Length: > 0 } instanceId
                && session["expiresAt"]?.GetValue<long>() is long expiresAt
                && expiresAt > DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                && !LogoutPending)
            {
                return (bearer, string.Join('\n', memberId, workspaceId, instanceId));
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
        if (LogoutPending || !File.Exists(EnvFilePath)) return null;
        var names = new[] { "AGENT_ACCESS_TOKEN", "MEMBER_ID", "WORKSPACE_ID", "AGENT_INSTANCE_ID" };
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var line in File.ReadLines(EnvFilePath, Encoding.UTF8))
        {
            var split = line.IndexOf('=');
            if (split <= "PAC_RELAY_".Length || !line.StartsWith("PAC_RELAY_", StringComparison.Ordinal)) continue;
            var name = line["PAC_RELAY_".Length..split];
            if (names.Contains(name) || name == "CLIENT_ID") values[name] = line[(split + 1)..].Trim();
        }
        if (LogoutPending || !names.All(name => values.TryGetValue(name, out var value) && value.Length > 0)) return null;
        if (requireCloudProfile && values.GetValueOrDefault("CLIENT_ID") != "agent-link") return null;
        return (values[names[0]], string.Join('\n', names.Skip(1).Select(name => values[name])));
    }
}
