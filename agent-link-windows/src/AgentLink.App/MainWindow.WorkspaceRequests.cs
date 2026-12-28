using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;

namespace AgentLink;

internal static class DirectoryAccessRequests
{
    private static string[] devices = [];

    internal static string[] Devices => devices;

    internal static bool Contains(string device) =>
        devices.Contains(device, StringComparer.Ordinal);

    internal static void Set(IEnumerable<string> next)
    {
        var values = next.Where(value => !string.IsNullOrWhiteSpace(value))
            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();
        if (values.SequenceEqual(devices, StringComparer.Ordinal)) return;
        devices = values;
        Changed?.Invoke();
    }

    internal static void Remove(string device)
    {
        if (!Contains(device)) return;
        devices = devices.Where(value => value != device).ToArray();
        Changed?.Invoke();
    }

    internal static event Action? Changed;
}

public partial class MainWindow
{
    internal static async Task<bool> AcknowledgeDirectoryAsync(string device)
    {
        try
        {
            var reply = await LinkProtocol.CallAsync(new("acknowledgePhoneDirectory", device,
                new JsonObject { ["device"] = device }));
            if (!reply.Ok) return false;
            DirectoryAccessRequests.Remove(device);
            return true;
        }
        catch (Exception error) when (IsUnavailable(error)) { return false; }
    }
}
