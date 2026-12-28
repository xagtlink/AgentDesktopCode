using System.IO;

namespace AgentLink;

internal static class LocalDataReset
{
    // Only Link-owned files. Never follow project paths or erase worker data,
    // transferred files, VPN recovery records or other environments.
    private static readonly string[] Files =
    [
        "protected/pac-relay.env", "protected/pac-relay.env.dpapi",
        "gateway/member-session.json", "gateway/windows-cloud-launch.json",
        "gateway/device-gateway-writer.db-journal", "gateway/device-gateway-writer.db",
        "gateway/device-gateway.db-wal", "gateway/device-gateway.db-shm",
        "gateway/device-gateway.db-journal", "gateway/device-gateway.db",
        "gateway/signing/signing-key.json", "gateway/hooks.token", "gateway/pac-device-key.json",
        "ports.json", "agents.json", "acp-discovery.json", "phone-directory-grants.json",
        "phone-directory-grants.json.roots.json", "phone-workspace-folders.json",
        "phone-workspace-pending.json", "phone-workspaces.json", "session-library.json",
        "pipe-errors.log", "identity.dpapi"
    ];

    internal static bool Clear(string root)
    {
        root = Path.GetFullPath(root);
        if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0) throw new IOException();
        var paths = new List<string>();
        foreach (var relative in Files)
        {
            var path = root;
            foreach (var part in relative.Split('/'))
            {
                path = Path.Combine(path, part);
                try
                {
                    if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new IOException();
                }
                catch (FileNotFoundException) { break; }
                catch (DirectoryNotFoundException) { break; }
            }
            if (File.Exists(path)) paths.Add(path);
        }
        var staging = Directory.CreateDirectory(Path.Combine(root, "reset-" + Guid.NewGuid().ToString("N")));
        var moved = new Stack<(string Original, string Staged)>();
        try
        {
            foreach (var path in paths)
            {
                var staged = Path.Combine(staging.FullName, moved.Count.ToString());
                File.Move(path, staged);
                moved.Push((path, staged));
            }
        }
        catch
        {
            foreach (var file in moved) File.Move(file.Staged, file.Original);
            staging.Delete();
            throw;
        }
        try
        {
            foreach (var file in moved) File.Delete(file.Staged);
            staging.Delete();
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return false; }
    }
}
