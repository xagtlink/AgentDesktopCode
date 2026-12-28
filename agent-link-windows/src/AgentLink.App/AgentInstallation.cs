using Microsoft.Win32;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace AgentLink;

// Read package metadata only. Opening the access page must never run a discovered
// executable or npm shim, or treat a session/configuration file as an installation.
internal sealed record AgentInstallation(string Executable, string? Version, bool Desktop = false)
{
    private static readonly string Local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    private static readonly string Programs = Path.Combine(Local, "Programs");
    private static readonly string ProgramFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);

    internal static AgentInstallation? Find(string engine, string? configured)
    {
        try
        {
            if (engine == "claude-desktop")
                return Package("Claude", "Claude.exe") ?? FindDesktop("Claude", "Claude.exe") ??
                    FromFile(Path.Combine(Local, "Claude", "Claude.exe"), desktop: true);
            if (engine == "codex-desktop")
                return Package("OpenAI.Codex", "ChatGPT.exe", "Codex.exe") ?? FindDesktop("Codex", "Codex.exe");
            if (engine == "grok")
                return FindDesktop("Grok Build", "Grok Build.exe") ?? FindDesktop("Cursor", "Cursor.exe", grok: true);
            if (engine == "devin") return FindDesktop("Devin", "Devin.exe");

            var npm = engine switch
            {
                "claude" => "@anthropic-ai/claude-code",
                "codex" => "@openai/codex",
                "opencode" => "opencode-ai",
                "gemini" or "acp-gemini" => "@google/gemini-cli",
                _ => null,
            };
            if (FromFile(configured, npm) is { } selected) return selected;
            // grok-build.cmd launches the desktop app, not the standalone Grok CLI.
            var bin = engine switch
            {
                "acp-grok-cli" => "grok",
                "acp-cursor" => "cursor-agent",
                "acp-gemini" => "gemini",
                _ => npm is not null ? engine : null,
            };
            if (bin is null) return null;
            var search = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';',
                StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
            var user = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            var roaming = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            foreach (var dir in search.Append(Path.Combine(user, ".local", "bin")).Append(Path.Combine(roaming, "npm")))
                foreach (var suffix in new[] { ".exe", ".cmd", ".bat" })
                    if (FromFile(Path.Combine(dir.Trim('"'), bin + suffix), npm) is { } found) return found;

            // OpenCode Desktop shares the local session store, but is not a CLI executable.
            if (engine == "opencode")
                return FromFile(Path.Combine(Programs, "@opencode-aidesktop", "resources", "opencode-cli.exe")) ??
                    FindDesktop("@opencode-aidesktop", "OpenCode.exe");
        }
        catch (Exception error) when (Unavailable(error)) { }
        return null;
    }

    private static AgentInstallation? FindDesktop(string folder, string exe, bool grok = false)
    {
        foreach (var dir in new[] { Programs, ProgramFiles })
        {
            var root = Path.Combine(dir, folder);
            if (grok && !File.Exists(Path.Combine(root, "resources", "app", "bin", "grok-build.cmd"))) continue;
            if (FromFile(Path.Combine(root, exe), desktop: true) is { } app) return app;
        }
        return null;
    }

    private static AgentInstallation? Package(string name, params string[] executables)
    {
        // A packaged launcher's product version may be Chromium's version.
        try
        {
            using var packages = Registry.CurrentUser.OpenSubKey(
                @"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages");
            if (packages is null) return null;
            foreach (var key in packages.GetSubKeyNames().Where(k => k.StartsWith(name + "_", StringComparison.OrdinalIgnoreCase))
                .OrderByDescending(k => System.Version.TryParse(k.Split('_')[1], out var v) ? v : null))
            {
                if (!System.Version.TryParse(key.Split('_')[1], out var version)) continue;
                using var package = packages.OpenSubKey(key);
                if (package?.GetValue("PackageRootFolder") is not string root) continue;
                foreach (var exe in executables)
                {
                    var path = Path.Combine(root, "app", exe);
                    if (LocalFile(path)) return new(path, version.Revision == 0 ? version.ToString(3) : version.ToString(), true);
                }
            }
        }
        catch (Exception error) when (Unavailable(error)) { }
        return null;
    }

    private static bool Unavailable(Exception e) => e is IOException or UnauthorizedAccessException or
        System.Security.SecurityException or Win32Exception or JsonException or ArgumentException or NotSupportedException;

    private static bool LocalFile(string path) =>
        Path.IsPathFullyQualified(path) && char.IsAsciiLetter(path[0]) && path[1] == ':' && File.Exists(path);

    internal static AgentInstallation? FromFile(string? path, string? npm = null, bool desktop = false)
    {
        if (string.IsNullOrWhiteSpace(path) || !LocalFile(path)) return null;
        string? value = null;
        try
        {
            if (path.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                value = FileVersionInfo.GetVersionInfo(path).ProductVersion;
            else if (npm is not null)
            {
                var manifest = Path.Combine(Path.GetDirectoryName(path)!, "node_modules", npm, "package.json");
                if (new FileInfo(manifest) is { Exists: true, Length: <= 1048576 })
                {
                    using var doc = JsonDocument.Parse(File.ReadAllText(manifest));
                    var root = doc.RootElement;
                    if (root.ValueKind == JsonValueKind.Object && root.TryGetProperty("name", out var name) &&
                        name.ValueKind == JsonValueKind.String && name.GetString() == npm &&
                        root.TryGetProperty("version", out var v) && v.ValueKind == JsonValueKind.String)
                        value = v.GetString();
                }
            }
        }
        catch (Exception error) when (Unavailable(error)) { }
        var valid = value is { Length: <= 64 } && Regex.IsMatch(value, @"\Av?\d+(\.\d+){1,3}([+-][a-zA-Z0-9.+-]+)?\z");
        return new(path, valid ? value : null, desktop);
    }
}
