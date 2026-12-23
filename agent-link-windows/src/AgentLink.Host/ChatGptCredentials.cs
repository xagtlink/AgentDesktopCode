using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

internal sealed record ChatGptProfile(string Origin, string Token, string[] Tools, string ReaderId, string ExpiresAt);

internal sealed class ChatGptCredentials
{
    // Legacy installations only. Never create new profiles here by default.
    internal const string DefaultFile = @"D:\project\env\env.properties";
    private const string Prefix = "XAGT_CHATGPT_";
    private const int MaxBytes = 4 * 1024 * 1024;

    private static string UserFile => Path.Combine(LinkProtocol.Root, "env.properties");
    private static string? ConfiguredFile => Environment.GetEnvironmentVariable("LINK_PROFILE_FILE");

    internal static string NoticeFile()
    {
        var configured = Environment.GetEnvironmentVariable("DEVICE_GATEWAY_NOTICE_PROPERTIES_FILE");
        if (!string.IsNullOrWhiteSpace(configured)) return configured;
        // A new ChatGPT profile must not hide an existing notice configuration.
        return File.Exists(DefaultFile) ? DefaultFile : UserFile;
    }

    internal static string ForProfile(string id) => ResolveFile(id, ConfiguredFile, UserFile, DefaultFile);

    internal static string ResolveFile(string? id, string? configured, string current, string legacy)
    {
        if (!string.IsNullOrWhiteSpace(configured))
        {
            if (!Path.IsPathFullyQualified(configured)) throw new IOException("凭据文件路径无效。");
            return Path.GetFullPath(configured);
        }
        if (id is null || !File.Exists(legacy)) return current;
        var owner = WindowsIdentity.GetCurrent().User ?? throw new IOException("无法确认当前 Windows 账户。");
        var prefix = Encoding.ASCII.GetBytes(Prefix + id + "=");
        bool HasProfile(string path)
        {
            if (!File.Exists(path)) return false;
            if (IsReparse(Path.GetDirectoryName(path)!)) throw new IOException("凭据文件路径不安全。");
            return Matches(ReadStrict(path, owner), prefix).Count > 0;
        }
        return !HasProfile(current) && HasProfile(legacy) ? legacy : current;
    }

    internal static void Change(string id, ChatGptProfile? value, string? file = null)
    {
        if (!System.Text.RegularExpressions.Regex.IsMatch(id, "^[A-F0-9]{32}$"))
            throw new IOException("授权标识无效。");
        file ??= ResolveFile(value is null ? id : null, ConfiguredFile, UserFile, DefaultFile);
        if (value is null && !File.Exists(file)) return;
        if (!Path.IsPathFullyQualified(file)) throw new IOException("凭据文件路径无效。");
        var full = Path.GetFullPath(file);
        var directory = Path.GetDirectoryName(full) ?? throw new IOException("凭据文件目录无效。");
        Directory.CreateDirectory(directory);
        if (IsReparse(directory) || IsReparse(full)) throw new IOException("凭据文件路径不安全。");
        var expectedOwner = WindowsIdentity.GetCurrent().User
            ?? throw new IOException("无法确认当前 Windows 账户。");
        var prefix = Encoding.ASCII.GetBytes(Prefix + id + "=");
        var line = value is null ? null : BuildLine(prefix, Validate(value));
        using var hold = AcquireLock(full);

        var exists = File.Exists(full);
        if (Directory.Exists(full)) throw new IOException("凭据路径不是普通文件。");
        var original = exists ? ReadStrict(full, expectedOwner) : [];
        var spans = Matches(original, prefix);
        byte[] next;
        if (line is null)
        {
            if (spans.Count == 0) return;
            if (spans.Count != 1) throw new IOException("中央凭据文件授权记录不唯一。");
            var (start, end) = spans[0];
            next = new byte[original.Length - (end - start)];
            original.AsSpan(0, start).CopyTo(next);
            original.AsSpan(end).CopyTo(next.AsSpan(start));
        }
        else
        {
            if (spans.Count != 0) throw new IOException("中央凭据文件已存在此授权记录。");
            var separator = original.Length > 0 && original[^1] != (byte)'\n' ? [(byte)'\n'] : Array.Empty<byte>();
            next = new byte[original.Length + separator.Length + line.Length];
            original.CopyTo(next, 0);
            separator.CopyTo(next, original.Length);
            line.CopyTo(next, original.Length + separator.Length);
        }
        if (next.Length > MaxBytes) throw new IOException("中央凭据文件过大。");
        Replace(full, next, expectedOwner);
    }

    private static byte[] BuildLine(byte[] prefix, ChatGptProfile profile)
    {
        var json = JsonSerializer.SerializeToUtf8Bytes(profile, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        var encoded = Convert.ToBase64String(json);
        var line = new byte[prefix.Length + encoded.Length + 1];
        prefix.CopyTo(line, 0);
        Encoding.ASCII.GetBytes(encoded).CopyTo(line, prefix.Length);
        line[^1] = (byte)'\n';
        return line;
    }

    private static ChatGptProfile Validate(ChatGptProfile profile)
    {
        var allowed = new HashSet<string>(StringComparer.Ordinal)
        {
            "xagt_list_targets", "xagt_list_sessions", "xagt_get_activity",
            "xagt_read_history", "xagt_search_history",
            "xagt_list_materials", "xagt_read_material",
        };
        if (!System.Text.RegularExpressions.Regex.IsMatch(profile.Origin ?? "", @"^http://127\.0\.0\.1:[1-9][0-9]{0,4}$") ||
            !System.Text.RegularExpressions.Regex.IsMatch(profile.Token ?? "", @"^xgr-[A-Za-z0-9_-]{32}$") ||
            !System.Text.RegularExpressions.Regex.IsMatch(profile.ReaderId ?? "", @"^xgrd-[a-f0-9-]{36}$") ||
            !DateTimeOffset.TryParse(profile.ExpiresAt, out var expiry) || expiry <= DateTimeOffset.UtcNow ||
            profile.Tools is null ||
            !new[] { "xagt_list_targets", "xagt_list_sessions", "xagt_get_activity" }.All(profile.Tools.Contains) ||
            !profile.Tools.All(allowed.Contains))
            throw new IOException("ChatGPT 授权资料无效。");
        return profile with { Tools = profile.Tools.Distinct(StringComparer.Ordinal).ToArray() };
    }

    private static byte[] ReadStrict(string file, SecurityIdentifier expectedOwner)
    {
        VerifyOwner(file, expectedOwner);
        var info = new FileInfo(file);
        if ((info.Attributes & FileAttributes.ReparsePoint) != 0 || info.Length > MaxBytes)
            throw new IOException("中央凭据文件不安全。");
        var bytes = File.ReadAllBytes(file);
        if (bytes.Length > MaxBytes) throw new IOException("中央凭据文件过大。");
        return bytes;
    }

    private static void Replace(string file, byte[] body, SecurityIdentifier expectedOwner)
    {
        var staged = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var stream = new FileStream(staged, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                4096, FileOptions.WriteThrough))
            {
                stream.Write(body);
                stream.Flush(flushToDisk: true);
            }
            Protect(staged, expectedOwner);
            if (!MoveFileEx(staged, file, MoveFileFlags.ReplaceExisting | MoveFileFlags.WriteThrough))
                throw new IOException("无法替换中央凭据文件。", new Win32Exception(Marshal.GetLastWin32Error()));
            VerifyOwner(file, expectedOwner);
        }
        finally { try { File.Delete(staged); } catch (IOException) { } }
    }

    private static List<(int Start, int End)> Matches(byte[] data, byte[] prefix)
    {
        var spans = new List<(int, int)>();
        for (var offset = 0; offset < data.Length;)
        {
            var start = offset;
            var end = Array.IndexOf(data, (byte)'\n', start);
            var contentEnd = end < 0 ? data.Length : end;
            if (contentEnd - start >= prefix.Length && data.AsSpan(start, prefix.Length).SequenceEqual(prefix))
                spans.Add((start, end < 0 ? data.Length : end + 1));
            if (end < 0) break;
            offset = end + 1;
        }
        return spans;
    }

    private static bool IsReparse(string path)
    {
        if (!Path.Exists(path)) return false;
        return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
    }

    private static FileStream AcquireLock(string file)
    {
        var root = LinkProtocol.Root;
        Directory.CreateDirectory(root);
        var hash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
            Encoding.UTF8.GetBytes(file.ToUpperInvariant()))).ToLowerInvariant()[..16];
        var lockFile = Path.Combine(root, "chatgpt-env-" + hash + ".lock");
        var until = DateTime.UtcNow.AddSeconds(5);
        while (true)
        {
            try
            {
                return new FileStream(lockFile, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException) when (DateTime.UtcNow < until)
            {
                Thread.Sleep(50);
            }
            catch (IOException error)
            {
                throw new IOException("中央凭据文件正在被其他操作修改，请稍后重试。", error);
            }
        }
    }

    private static void Protect(string file, SecurityIdentifier owner)
    {
        var sddl = $"O:{owner.Value}D:P(A;;FA;;;{owner.Value})(A;;FA;;;SY)(A;;FA;;;BA)";
        if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out var descriptor, IntPtr.Zero))
            throw new IOException("无法建立凭据文件安全描述符。", new Win32Exception(Marshal.GetLastWin32Error()));
        try
        {
            if (!SetFileSecurity(file, OwnerSecurityInformation | DaclSecurityInformation | ProtectedDaclSecurityInformation, descriptor))
                throw new IOException("无法设置凭据文件安全权限。", new Win32Exception(Marshal.GetLastWin32Error()));
        }
        finally { LocalFree(descriptor); }
    }

    private static void VerifyOwner(string file, SecurityIdentifier expectedOwner)
    {
        var result = GetNamedSecurityInfo(file, 1, OwnerSecurityInformation, out var owner, out _, out _, out _, out var descriptor);
        if (result != 0) throw new IOException("无法读取凭据文件属主。", new Win32Exception(result));
        try
        {
            var actual = owner == IntPtr.Zero ? null : new SecurityIdentifier(owner);
            if (actual != expectedOwner) throw new IOException("中央凭据文件属主不是当前用户。");
        }
        finally { if (descriptor != IntPtr.Zero) LocalFree(descriptor); }
    }

    private const int OwnerSecurityInformation = 0x00000001;
    private const int DaclSecurityInformation = 0x00000004;
    private const int ProtectedDaclSecurityInformation = unchecked((int)0x80000000);
    private const int MoveFlagsReplace = 0x1;
    private const int MoveFlagsWriteThrough = 0x8;

    [Flags]
    private enum MoveFileFlags
    {
        ReplaceExisting = MoveFlagsReplace,
        WriteThrough = MoveFlagsWriteThrough,
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(
        string sddl, int revision, out IntPtr descriptor, IntPtr size);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool SetFileSecurity(string file, int information, IntPtr descriptor);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetNamedSecurityInfo(
        string name, int objectType, int information, out IntPtr owner, out IntPtr group,
        out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool MoveFileEx(string source, string target, MoveFileFlags flags);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);
}
