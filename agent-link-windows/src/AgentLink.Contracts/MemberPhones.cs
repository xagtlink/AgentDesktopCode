using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentLink;

public sealed record MemberPhone(string Key, string DirectoryName, string Platform, string Presence)
{
    public bool DuplicateName { get; init; }
    public string Name => DuplicateName ? DirectoryName + " · " + Key[..6] : DirectoryName;

    public static string KeyFor(string id) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes("link-phone:" + id)));

    public static MemberPhone[] FromRows(IEnumerable<JsonObject> rows)
    {
        var phones = rows.Where(row => (string?)row["kind"] == "phone" &&
                !string.IsNullOrWhiteSpace((string?)row["deviceId"]))
            .DistinctBy(row => (string)row["deviceId"]!)
            .Select(row => new MemberPhone(KeyFor((string)row["deviceId"]!),
                ((string?)row["name"])?.Trim() is { Length: > 0 } title ? title : "手机",
                ((string?)row["platform"])?.ToLowerInvariant() switch
                {
                    "android" => "Android", "ios" or "iphone" or "ipad" or "ipados" => "iOS", _ => "手机"
                },
                (string?)row["presence"] switch
                {
                    "online" => "在线", "offline" => "离线", "recently_active" => "最近活跃",
                    "last_active" => "曾经活跃", "legacy" => "文件设备", _ => "状态未知"
                })).ToArray();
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
    public static PhoneCaption For(MemberPhone? phone, string? label = null, string? platformHint = null)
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
        if (phone is { DuplicateName: true }) detail += Separator + "#" + phone.Key[..6];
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
            string? cursor = "0", instance = null;
            do
            {
                var page = await LinkProtocol.CallFilesAsync(new("memberDeviceDirectory", cursor,
                    new JsonObject { ["instance"] = instance }), token);
                if (!page.Ok || page.Data?["items"] is not JsonArray items ||
                    (bool?)page.Data["computersOnly"] == true) throw new IOException();
                instance = (string?)page.Data["instance"] ?? throw new IOException();
                rows.AddRange(items.OfType<JsonObject>());
                var next = (string?)page.Data["nextCursor"];
                if (next != null && (!int.TryParse(next, out var offset) || offset <= int.Parse(cursor)))
                    throw new IOException();
                cursor = next;
            } while (cursor != null);
            var latest = await StatusAsync(token);
            if (latest?.MemberId != owner || !latest.MemberSignedIn) throw new IOException();
            return new(owner, MemberPhone.FromRows(rows));
        }
        catch (Exception e) when (e is IOException or TimeoutException or OperationCanceledException
            or JsonException or InvalidOperationException)
        {
            return new(null, [], "暂时无法读取会员手机，请刷新重试。");
        }
    }
}
