using System.Net;
using System.Net.Http.Headers;
using System.Text.Json.Nodes;

namespace AgentLink;

internal static class MemberDeviceDirectory
{
    private static readonly HttpClient Client = new(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false })
        { Timeout = TimeSpan.FromSeconds(10) };

    internal static async Task<LinkReply> ReadAsync(string origin, LinkRequest request, CancellationToken cancellation)
    {
        var session = MemberCredentials.FileSession();
        if (session is null) return new(false, "会员连接暂不可用，请刷新重试。");
        var identity = session.Value.Scope.Split('\n');
        if (identity.Length != 3 || request.Args?["instance"]?.GetValue<string>() is { } previous && previous != identity[2])
            return new(false, "会员账号已切换，请刷新设备列表。");
        if (!int.TryParse(request.Id ?? "0", out var cursor) || cursor < 0) return new(false, "设备分页无效。");
        using var response = await GetAsync($"devices?cursor={cursor}");
        JsonObject? page;
        if (response.StatusCode == HttpStatusCode.NotFound && cursor == 0)
        {
            // Servers predating the full device directory still expose account computers.
            using var legacy = await GetAsync("cluster");
            if (!legacy.IsSuccessStatusCode) return new(false, "暂时无法读取会员设备。");
            var cluster = await ReadObjectAsync(legacy);
            if (cluster?["computers"] is not JsonArray computers) return new(false, "会员电脑目录不可用。");
            page = new JsonObject { ["computersOnly"] = true, ["memberDevicesUrl"] = origin.TrimEnd('/') + "/member/devices", ["items"] = new JsonArray(computers.OfType<JsonObject>().Select(pc =>
                (JsonNode)new JsonObject { ["deviceId"] = pc["instanceId"]?.DeepClone(), ["name"] = pc["displayName"]?.DeepClone(),
                    ["kind"] = "pc", ["presence"] = pc["status"]?.DeepClone(),
                    ["thisDevice"] = pc["instanceId"]?.GetValue<string>() == identity[2] }).ToArray()) };
        }
        else
        {
            if (!response.IsSuccessStatusCode) return new(false, "暂时无法读取会员设备。");
            page = await ReadObjectAsync(response);
        }
        if (page?["items"] is not JsonArray || session.Value.Scope != MemberCredentials.FileSession()?.Scope)
            return new(false, "会员设备目录已变化，请刷新重试。");
        page["instance"] = identity[2];
        return new(true, Data: page);

        async Task<HttpResponseMessage> GetAsync(string path)
        {
            using var message = new HttpRequestMessage(HttpMethod.Get, origin.TrimEnd('/') + "/api/daily/v1/member/link/v2/" + path);
            message.Headers.Authorization = new AuthenticationHeaderValue("Bearer", session.Value.Bearer);
            return await Client.SendAsync(message, cancellation);
        }

        async Task<JsonObject?> ReadObjectAsync(HttpResponseMessage reply) =>
            JsonNode.Parse(await reply.Content.ReadAsStringAsync(cancellation)) as JsonObject;
    }
}

