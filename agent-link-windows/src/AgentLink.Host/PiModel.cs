using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

// Only the Host opens this user-bound configuration. The desktop receives a
// public projection; a member model key is valid only at the local gateway.
internal sealed record PiModel(string Mode, string Model, string Endpoint, string Key, string? Session = null)
{
    private static string FileName => Path.Combine(LinkProtocol.Root, "sage-pi", "model.dpapi");
    internal static PiModel? Read()
    {
        if (!File.Exists(FileName)) return null;
        try {
            var clear = ProtectedData.Unprotect(File.ReadAllBytes(FileName), null, DataProtectionScope.CurrentUser);
            try { return JsonSerializer.Deserialize<PiModel>(clear) ?? throw new JsonException(); }
            finally { CryptographicOperations.ZeroMemory(clear); }
        } catch (Exception error) when (error is CryptographicException or JsonException) {
            // A copied or damaged configuration needs an explicit new choice.
            return new("unconfigured", "", "", "");
        }
    }
    internal void Save()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(FileName)!);
        var clear = JsonSerializer.SerializeToUtf8Bytes(this);
        try { LinkIdentity.SaveAtomic(FileName, ProtectedData.Protect(clear, null, DataProtectionScope.CurrentUser)); }
        finally { CryptographicOperations.ZeroMemory(clear); }
    }
    internal static PiModel FromEnvironment() => new("environment",
        Environment.GetEnvironmentVariable("MODEL_NAME") ?? "", Environment.GetEnvironmentVariable("MODEL_BASE_URL") ?? "",
        Environment.GetEnvironmentVariable("MODEL_API_KEY") ?? "", Environment.GetEnvironmentVariable("LLM_HEADER_x_opencode_session"));

    internal string? Error()
    {
        if (!Text(Model, 256) || !Uri.TryCreate(Endpoint, UriKind.Absolute, out var uri) ||
            !(uri.Scheme == "https" || uri.Scheme == "http" && (Mode == "environment" || uri.IsLoopback)) ||
            uri.UserInfo.Length != 0 || uri.Query.Length != 0 || uri.Fragment.Length != 0 ||
            !Text(Endpoint, 2048)) return "MODEL_BINDING_UNCONFIGURED";
        if (!Text(Key, 4096)) return "MODEL_AUTH_UNAVAILABLE";
        if (uri.Host == "opencode.ai" && !Text(Session, 4096)) return "MODEL_HEADER_UNCONFIGURED";
        return Session is { Length: > 0 } && !Text(Session, 4096) ? "INVALID_REQUEST" : null;
    }
    private static bool Text(string? value, int limit) => !string.IsNullOrWhiteSpace(value) &&
        value.Length <= limit && !value.Any(char.IsControl);

    internal static PiModel Custom(JsonObject args)
    {
        var model = new PiModel("custom", ((string?)args["model"] ?? "").Trim(),
            ((string?)args["endpoint"] ?? "").Trim().TrimEnd('/'), ((string?)args["key"] ?? "").Trim(),
            ((string?)args["session"])?.Trim());
        if (model.Error() is { } error) throw new IOException(error);
        return model;
    }
}
