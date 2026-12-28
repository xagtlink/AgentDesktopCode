using AgentLink;

internal static class AgentInstallationCheck
{
    internal static void Run()
    {
        var root = Directory.CreateTempSubdirectory("agent-installation-");
        try
        {
            var command = Path.Combine(root.FullName, "codex.cmd");
            var package = Directory.CreateDirectory(Path.Combine(root.FullName, "node_modules", "@openai", "codex"));
            var manifest = Path.Combine(package.FullName, "package.json");
            var marker = Path.Combine(root.FullName, "executed");
            File.WriteAllText(command, $"@echo unexpected > \"{marker}\"");
            File.WriteAllText(manifest, """{"name":"@openai/codex","version":"1.2.3-beta.1"}""");
            if (AgentInstallation.Find("codex", command) is not { Version: "1.2.3-beta.1", Desktop: false } found ||
                found.Executable != command || File.Exists(marker))
                throw new InvalidOperationException("Expected metadata from the registered shim without running it.");
            foreach (var invalid in new[] { "{", "[]", """{"name":"other","version":"1.0.0"}""",
                """{"name":"@openai/codex","version":"invalid"}""" })
            {
                File.WriteAllText(manifest, invalid);
                if (AgentInstallation.Find("codex", command) is not { Version: null })
                    throw new InvalidOperationException("Unverified package version was displayed.");
            }
            if (AgentInstallation.FromFile(Path.Combine(root.FullName, "missing.exe")) != null ||
                AgentInstallation.FromFile("relative.cmd") != null ||
                AgentInstallation.Find("acp-grok-cli", null) != null)
                throw new InvalidOperationException("Missing CLI was reported as installed.");
        }
        finally { root.Delete(recursive: true); }
    }
}
