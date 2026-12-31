using System.Runtime.CompilerServices;
using AgentLink;

if (args is ["worker-payload", var folder, var count])
{
    WorkerPayloadCheck.RunAsync(Path.GetFullPath(folder), int.Parse(count)).GetAwaiter().GetResult();
    return;
}

if (args is ["terminal-payload", var payload, var script])
{
    var launch = LinkHost.ProcessInfo(Path.Combine(payload, "runtime", "gateway-node.exe"), Path.GetTempPath());
    LinkHost.ConfigureLocalGateway(launch);
    launch.Environment["DEVICE_GATEWAY_WINDOWS_LINK"] = "1";
    launch.ArgumentList.Add("--import");
    launch.ArgumentList.Add(new Uri(Path.Combine(payload, "runtime", "await-parent.mjs")).AbsoluteUri);
    launch.ArgumentList.Add(script);
    launch.ArgumentList.Add(Path.Combine(payload, "components", "gateway", "device-gateway.mjs"));
    using var gateway = new OwnedProcess(launch);
    var process = gateway.Process;
    var output = process.StandardOutput.ReadToEndAsync();
    var errors = process.StandardError.ReadToEndAsync();
    if (!process.WaitForExit(90000)) throw new TimeoutException("Terminal smoke timed out.");
    Console.Write(output.GetAwaiter().GetResult());
    Console.Error.Write(errors.GetAwaiter().GetResult());
    Environment.ExitCode = process.ExitCode;
    return;
}

if (args is ["screen-video-live"])
{
    ScreenVideoCheck.LiveAsync().GetAwaiter().GetResult();
    return;
}

if (args is ["screen-video"])
{
    ScreenVideoCheck.Run();
    return;
}

var mode = args.Single();
if (mode.StartsWith("contract-", StringComparison.Ordinal))
{
    ContractChecks.Run(mode);
    return;
}
var daily = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Steercrew", "AgentLink");
var isolated = Path.Combine(Path.GetTempPath(), "Agent Link smoke", Guid.NewGuid().ToString("N"));
Environment.SetEnvironmentVariable("AGENT_LINK_WINDOWS_STATE", mode switch
{
    "absent" => null,
    "empty" => "",
    "whitespace" => " \t ",
    "explicit" => isolated,
    _ => throw new ArgumentException("Unknown smoke case."),
});
CheckRoot(mode == "explicit" ? isolated : daily);
Console.WriteLine($"PASS: {mode} state override resolves without a startup exception.");

// Root is static. Each case runs in its own process and initializes it after setting the environment.
[MethodImpl(MethodImplOptions.NoInlining)]
static void CheckRoot(string expected)
{
    if (!string.Equals(LinkProtocol.Root, Path.GetFullPath(expected), StringComparison.OrdinalIgnoreCase))
        throw new InvalidOperationException("Unexpected state root.");
    if (!LinkProtocol.Pipe.StartsWith("Steercrew.AgentLink.", StringComparison.Ordinal))
        throw new InvalidOperationException("Instance initialization failed.");
}
