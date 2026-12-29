using System.IO.Pipes;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

public sealed record LinkRequest(string Operation, string? Id = null, JsonNode? Args = null);
public sealed record LinkReply(bool Ok, string? Error = null, JsonNode? Data = null);
public sealed record PhoneDirectory(string Path, bool System, string? Remark, string[] Exclude, bool Legacy);
public sealed record PhoneDirectoryList(string Device, string Label, PhoneDirectory[] Roots);
public sealed record AwakeState(int Minutes = 30, DateTimeOffset? Until = null);
public sealed record LinkStatus(bool Ready, string Message, string Computer, string? Origin, int DeviceCount,
    int PendingCount, string? PersonalHostId, string? StoreId, int? GatewayPid, bool Enabled,
    string? MemberState = null, string? MemberInfo = null, string? DailyOrigin = null,
    bool PairingApprovalRequired = false, bool AcsSessionCreate = false, bool LocalSchedules = false,
    string? MemberQr = null, bool MemberSignedIn = false, int? PairingSlotsUsed = null,
    bool MemberEmailPending = false, bool? MemberAvailable = null, bool MemberWorking = false,
    string? MemberId = null, DateTimeOffset? MemberResendAt = null, string[]? DirectoryRequests = null, string? MemberServiceOrigin = null, AwakeState? Awake = null);

public static class LinkProtocol
{
    public const int DeviceSlotCap = 10;
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public static bool OccupiesPairingSlot(JsonNode? device) =>
        device?["pairingSlotOccupied"]?.GetValue<bool>() ?? device?["state"]?.GetValue<string>() == "ACTIVE";
    public static string Root { get; } = StateRoot();

    public static string Instance { get; } = InstanceId();
    public static string Pipe => "Steercrew.AgentLink." + Instance;
    public static string FilePipe => Pipe + ".files";
    public static string HostLock => @"Global\Steercrew.AgentLink.Host." + Instance;
    public static string UiLock => @"Local\Steercrew.AgentLink.Tray." + Instance;
    public static string UiPipe => Pipe + ".tray." + System.Diagnostics.Process.GetCurrentProcess().SessionId;

    private static string StateRoot()
    {
        var configured = Environment.GetEnvironmentVariable("AGENT_LINK_WINDOWS_STATE");
        return Path.GetFullPath(string.IsNullOrWhiteSpace(configured)
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Steercrew", "AgentLink")
            : configured);
    }

    private static string InstanceId()
    {
        using var user = WindowsIdentity.GetCurrent();
        var bytes = Encoding.UTF8.GetBytes(user.User!.Value + "\n" + Root.ToUpperInvariant().TrimEnd('\\'));
        return Convert.ToHexString(SHA256.HashData(bytes))[..24];
    }

    public static async Task<LinkReply> CallAsync(LinkRequest request, CancellationToken cancellation = default)
        => await CallPipeAsync(Pipe, request, TimeSpan.FromSeconds(IsExtended(request.Operation) ? 65 : 10),
            cancellation);

    public static bool IsScheduleTransfer(string operation) => operation is "scheduleTransferDirectory" or "transferSchedule";

    private static bool IsExtended(string operation) =>
        IsScheduleTransfer(operation) || operation is "accountUsage" or "relayMeasure"
            or "setSessionApprovalMode" or "setSessionApprovalChannel" or "codexHookStatus" ||
        operation.StartsWith("chatGpt", StringComparison.Ordinal);

    public static async Task<LinkReply> CallFilesAsync(LinkRequest request, CancellationToken cancellation = default)
        => await CallPipeAsync(FilePipe, request, TimeSpan.FromMinutes(30), cancellation);

    private static async Task<LinkReply> CallPipeAsync(string name, LinkRequest request, TimeSpan timeout,
        CancellationToken cancellation)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        deadline.CancelAfter(timeout);
        await using var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut,
            PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
        try { await pipe.ConnectAsync(750, deadline.Token); }
        catch (TimeoutException) when (name == Pipe && HostPresent())
        {
            // The Host accepts one connection at a time. A remote profile read can
            // occupy it longer than the startup probe. Wait only for the remaining
            // request budget, before writing anything that could change state.
            await pipe.ConnectAsync(deadline.Token);
        }
        await WriteAsync(pipe, request, deadline.Token);
        return await ReadAsync<LinkReply>(pipe, deadline.Token);
    }

    private static bool HostPresent()
    {
        if (!Mutex.TryOpenExisting(HostLock, out var host)) return false;
        host.Dispose();
        return true;
    }

    public static async Task WriteAsync<T>(Stream stream, T value, CancellationToken cancellation)
    {
        var body = JsonSerializer.SerializeToUtf8Bytes(value, Json);
        if (body.Length > 131072) throw new InvalidDataException("IPC response limit exceeded.");
        await stream.WriteAsync(BitConverter.GetBytes(body.Length), cancellation);
        await stream.WriteAsync(body, cancellation);
        await stream.FlushAsync(cancellation);
    }

    public static async Task<T> ReadAsync<T>(Stream stream, CancellationToken cancellation)
    {
        var prefix = new byte[sizeof(int)];
        await stream.ReadExactlyAsync(prefix, cancellation);
        var length = BitConverter.ToInt32(prefix);
        if (length is < 1 or > 131072) throw new InvalidDataException("Invalid IPC frame length.");
        var body = new byte[length];
        await stream.ReadExactlyAsync(body, cancellation);
        return JsonSerializer.Deserialize<T>(body, Json) ?? throw new InvalidDataException("Invalid IPC frame.");
    }
}
