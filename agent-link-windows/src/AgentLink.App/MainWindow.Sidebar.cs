using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;

namespace AgentLink;

public partial class MainWindow
{
    private sealed record LibraryPreferences(string[] Pins, string[] Opened, string[] Favorites);
    private LibraryPreferences library = new([], [], []);
    private string? workspaceFilter;
    private bool recent = true;
    private string LibraryPreferencesPath => Path.Combine(LinkProtocol.Root, "session-library.json");

    private static string Identity(NativeSession session) => session.Engine + "|" + session.Id;
    private static bool SameWorkspace(string? a, string? b) => string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
    private NativeWorkspace? WorkspaceOf(NativeSession session) => catalog.Current.Workspaces
        .FirstOrDefault(space => space.Key == session.WorkspaceKey);

    private void LoadLibraryPreferences()
    {
        try
        {
            if (!File.Exists(LibraryPreferencesPath)) return;
            var saved = JsonSerializer.Deserialize<LibraryPreferences>(File.ReadAllText(LibraryPreferencesPath));
            if (saved is not null) library = new(saved.Pins ?? [], saved.Opened ?? [], saved.Favorites ?? []);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
    }

    private void SaveLibraryPreferences(LibraryPreferences next)
    {
        var temporary = LibraryPreferencesPath + ".tmp";
        try
        {
            Directory.CreateDirectory(LinkProtocol.Root);
            File.WriteAllText(temporary, JsonSerializer.Serialize(next));
            File.Move(temporary, LibraryPreferencesPath, overwrite: true);
            library = next;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        { ShowError("暂时无法保存会话侧栏设置。"); }
    }

    private void RememberOpened(NativeSession session)
    {
        var id = Identity(session);
        if (library.Opened.FirstOrDefault() == id) return;
        SaveLibraryPreferences(library with { Opened = library.Opened.Where(other => other != id).Prepend(id).Take(32).ToArray() });
        if (current.Length == 0 && engine is null && workspaceFilter is null && recent && string.IsNullOrWhiteSpace(SearchText.Text))
            RenderSessions();
    }

    private void ApplyLibraryFilter(string? source, string? workspace, string? focusFilter = null)
    {
        engine = source;
        workspaceFilter = workspace is null or IndependentWorkspace or PinnedWorkspace ||
            catalog.Current.WorkspacesFor(source).Any(space => SameWorkspace(space.Directory, workspace))
            ? workspace : null;
        RenderLibrarySidebar();
        RenderSessions(focusFilter);
    }

    private void RenderLibrarySidebar()
    {
        Navigation.Children.Clear();
        var recentButton = NavButton(Ui.RecentSessions, null, engine is null && workspaceFilter is null, () =>
        {
            SearchText.Clear();
            recent = true;
            ApplyLibraryFilter(null, null);
        });
        Navigation.Children.Add(recentButton);

        var sources = Engines().Select(source => (Source: source, Running: NativeSessions.IsRunning(source, managed))).ToArray();
        var header = new DockPanel { Margin = new(9, 15, 9, 7) };
        var count = Text($"{sources.Count(item => item.Running)} 个运行中", 11.5, "LinkSecondary");
        DockPanel.SetDock(count, Dock.Right);
        header.Children.Add(count);
        header.Children.Add(Text("本机 Agent", 12, "LinkSecondary"));
        Navigation.Children.Add(header);

        foreach (var (source, running) in sources)
        {
            Navigation.Children.Add(NavButton(NativeSessions.Name(source), source, engine == source && workspaceFilter is null,
                () => ApplyLibraryFilter(source, null), running));
        }
    }

    private void SetFavorite(string path, bool enabled)
    {
        var paths = library.Favorites.Where(other => !SameWorkspace(path, other));
        SaveLibraryPreferences(library with { Favorites = (enabled ? paths.Append(path) : paths).ToArray() });
    }
}
