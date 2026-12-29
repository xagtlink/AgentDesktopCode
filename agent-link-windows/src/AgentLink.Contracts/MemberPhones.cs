using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

public sealed record MemberComputer(string Name, string? Platform, string Presence, bool Local);

public static class MemberDeviceRows
{
    public static bool Current(JsonObject row, string? instance) =>
        (string?)row["kind"] == "pc" && ((bool?)row["thisDevice"] == true ||
            !string.IsNullOrWhiteSpace(instance) && ((string?)row["agentInstanceId"] == instance ||
                (string?)row["deviceId"] == "agent:" + instance));

    public static bool Active(JsonObject row) =>
        (string?)row["deviceId"] is { Length: > 0 } id && !string.IsNullOrWhiteSpace(id) &&
        !id.StartsWith("file:", StringComparison.Ordinal) &&
        (string?)row["presence"] != "revoked" && (string?)row["authorization"] != "revoked";

    // Names are editable and several computers can have the same name.
    public static IEnumerable<JsonObject> Visible(IEnumerable<JsonObject> rows, string? instance)
    {
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var instances = new HashSet<string>(StringComparer.Ordinal);
        var localSeen = false;
        foreach (var row in rows.Where(Active).OrderByDescending(d => Current(d, instance)))
        {
            if ((string?)row["kind"] is not ("pc" or "phone") || !ids.Add((string)row["deviceId"]!)) continue;
            if ((string?)row["kind"] == "pc")
            {
                if ((string?)row["agentInstanceId"] is { Length: > 0 } key && !instances.Add(key)) continue;
                if (Current(row, instance))
                {
                    if (localSeen) continue;
                    localSeen = true;
                }
            }
            yield return row;
        }
    }

    public static string Presence(string? state) => state switch
    {
        "online" => "在线", "offline" => "离线", "recently_active" => "最近活跃",
        "last_active" => "曾经活跃", "local_only" => "本地配对", "legacy" => "文件设备", _ => "状态未知"
    };
}

public static class PhoneActivity
{
    // The same registered phone can hold several independent grants. Number
    // only those grants, in the same order on both screens regardless of recency.
    public static Dictionary<string, string> PairingSuffixes(IEnumerable<(string? MemberKey, string? GrantId)> grants)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var group in grants.Where(g => !string.IsNullOrWhiteSpace(g.MemberKey) && !string.IsNullOrWhiteSpace(g.GrantId))
                     .GroupBy(g => g.MemberKey, StringComparer.Ordinal))
        {
            var ids = group.Select(g => g.GrantId!).Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();
            if (ids.Length < 2) continue;
            for (var i = 0; i < ids.Length; i++) result[ids[i]] = $"-{i + 1}";
        }
        return result;
    }

    public static DateTimeOffset? LastSeen(JsonObject device) =>
        device["lastSeenAt"] is JsonValue value && value.TryGetValue<long>(out var ms) &&
        ms is > 0 and < 253402300800000L ? DateTimeOffset.FromUnixTimeMilliseconds(ms) : null;

    public static bool Connected(JsonObject device, bool enabled, DateTimeOffset now) =>
        enabled && (string?)device["state"] == "ACTIVE" && (bool?)device["grantActive"] != false &&
        LastSeen(device) is { } seen && now >= seen && now - seen < TimeSpan.FromMinutes(2);
}

public sealed record MemberPhone(string Key, string DirectoryName, string Platform, string Presence)
{
    public bool DuplicateName { get; init; }
    public string Name => DuplicateName ? DirectoryName + " · " + Key[..6] : DirectoryName;

    public static string KeyFor(string id) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes("link-phone:" + id)));

    public static MemberPhone[] FromRows(IEnumerable<JsonObject> rows)
    {
        var phones = rows.Where(row => (string?)row["kind"] == "phone" && MemberDeviceRows.Active(row))
            .DistinctBy(row => (string)row["deviceId"]!)
            .Select(row => new MemberPhone(KeyFor((string)row["deviceId"]!),
                ((string?)row["name"])?.Trim() is { Length: > 0 } title ? title : "手机",
                ((string?)row["platform"])?.ToLowerInvariant() switch
                {
                    "android" => "Android", "ios" or "iphone" or "ipad" or "ipados" => "iOS", _ => "手机"
                },
                MemberDeviceRows.Presence((string?)row["presence"]))).ToArray();
        var names = phones.CountBy(p => p.DirectoryName, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(x => x.Key, x => x.Value, StringComparer.OrdinalIgnoreCase);
        return phones.Select(p => names[p.DirectoryName] > 1 ? p with { DuplicateName = true } : p).ToArray();
    }
}

public sealed record PhoneCaption(string Title, string Detail)
{
    private const string Separator = " · ";

    private static bool Placeholder(string name) => name is "" or "手机" or "Phone" or "Device"
        or "Android" or "Android phone" or "Control" or "Control Android" or "iPhone" or "iPad" or "原生 iPhone";

    // Current clients send "platform · [device name · ]hardware". A directory
    // alias takes precedence, but legacy directory defaults must not hide a model.
    public static PhoneCaption For(MemberPhone? phone, string? label = null, string? platformHint = null,
        bool showShortId = false)
    {
        var directory = phone?.DirectoryName;
        var platform = phone?.Platform ?? platformHint ?? "手机";
        string? title = null;
        var detail = platform;
        foreach (var value in new[] { directory, label })
        {
            if (value is null || Placeholder(value)) continue;
            var parts = value.Split(Separator, StringSplitOptions.TrimEntries);
            if (parts.Length < 2 || parts[0] is not ("Android" or "iOS") || parts[^1].Length == 0)
            {
                title ??= value;
                continue;
            }
            if (platform is "Android" or "iOS" && parts[0] != platform) continue;
            var model = parts[^1];
            title ??= parts.Length == 2 ? model : string.Join(Separator, parts[1..^1]);
            if (string.IsNullOrWhiteSpace(title)) title = model;
            detail = title == model ? parts[0] : parts[0] + Separator + model;
            break;
        }
        if (title == null)
        {
            title = platform switch
            {
                "Android" => "Android 手机",
                "iOS" => (directory ?? label) switch
                {
                    "iPad" => "iPad", "iPhone" or "原生 iPhone" => "iPhone", _ => "iOS 设备"
                },
                _ => directory ?? label ?? "手机"
            };
            detail = platform == "iOS" ? "iOS · 暂无型号" : "暂无型号";
        }
        if (phone != null && (showShortId || phone.DuplicateName)) detail += Separator + "#" + phone.Key[..6];
        return new(title, detail);
    }
}

public sealed record PhoneChoice(string? Key, string Title, string ShortId = "", string Detail = "",
    string Status = "", string? Presence = null)
{
    public string Name => ShortId.Length == 0 ? Title : $"{Title} · {ShortId}";
    public string? Hint => Key == null ? null : $"{Name} · {Status}\n{Detail}" +
        (Presence == null ? "" : " · " + Presence);

    public static PhoneChoice For(string key, MemberPhone? member, string status,
        string? label = null, string? memberKey = null)
    {
        // The picker reserves a separate column for the short ID, even for unique names.
        var caption = PhoneCaption.For(member is null ? null : member with { DuplicateName = false }, label);
        var id = member?.Key ?? memberKey;
        var code = id is { Length: >= 6 } ? id[..6] : key[^Math.Min(8, key.Length)..];
        return new(key, caption.Title, "#" + code, caption.Detail, status, member?.Presence);
    }
}

public sealed record MemberPhones(string? Owner, MemberPhone[] Items, string? Error = null)
{
    public MemberComputer[] Computers { get; init; } = [];

    public static MemberPhones FromRows(string owner, string instance, IEnumerable<JsonObject> rows, bool computersOnly = false)
    {
        var active = MemberDeviceRows.Visible(rows, instance).ToArray();
        var computers = active.Where(d => (string?)d["kind"] == "pc")
            .Select(d => new MemberComputer(((string?)d["name"])?.Trim() ?? "", (string?)d["platform"],
                MemberDeviceRows.Presence((string?)d["presence"]), MemberDeviceRows.Current(d, instance))).ToArray();
        return new(owner, computersOnly ? [] : MemberPhone.FromRows(active),
            computersOnly ? "当前服务仅提供电脑目录，暂时无法读取会员手机。" : null) { Computers = computers };
    }

    public static async Task<LinkStatus?> StatusAsync(CancellationToken token)
    {
        var reply = await LinkProtocol.CallAsync(new("status"), token);
        return reply.Ok ? reply.Data?.Deserialize<LinkStatus>(LinkProtocol.Json) : null;
    }

    public static async Task<MemberPhones> ReadAsync(LinkStatus? current = null)
    {
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var token = limit.Token;
        try
        {
            current ??= await StatusAsync(token);
            if (current is { MemberSignedIn: false }) return new(null, []);
            if (current?.MemberId is not { Length: > 0 } owner) throw new IOException();
            var rows = new List<JsonObject>();
            var computersOnly = false;
            string? cursor = "0", instance = null;
            do
            {
                var page = await LinkProtocol.CallFilesAsync(new("memberDeviceDirectory", cursor,
                    new JsonObject { ["instance"] = instance }), token);
                if (!page.Ok || page.Data?["items"] is not JsonArray items ||
                    (string?)page.Data["instance"] is not { Length: > 0 } currentInstance ||
                    instance != null && currentInstance != instance) throw new IOException();
                instance = currentInstance;
                computersOnly |= (bool?)page.Data["computersOnly"] == true;
                rows.AddRange(items.OfType<JsonObject>());
                var next = (string?)page.Data["nextCursor"];
                if (next != null && (!int.TryParse(next, out var offset) || offset <= int.Parse(cursor)))
                    throw new IOException();
                cursor = next;
            } while (cursor != null);
            var latest = await StatusAsync(token);
            if (latest?.MemberId != owner || !latest.MemberSignedIn) throw new IOException();
            return FromRows(owner, instance, rows, computersOnly);
        }
        catch (Exception e) when (e is IOException or TimeoutException or OperationCanceledException
            or JsonException or InvalidOperationException)
        {
            return new(null, [], "暂时无法读取会员设备，请刷新重试。");
        }
    }
}
