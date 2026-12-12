using System;
using System.IO;
using System.Text;

namespace PocketAgent.DesktopHelper;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        // Use explicit UTF-8 (no BOM) streams over standard I/O rather than setting
        // Console.InputEncoding/OutputEncoding, which can throw when launched headless without a console.
        var utf8NoBom = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
        using var stdin = new StreamReader(Console.OpenStandardInput(), utf8NoBom, detectEncodingFromByteOrderMarks: false);
        using var stdout = new StreamWriter(Console.OpenStandardOutput(), utf8NoBom) { AutoFlush = true };

        var state = new DesktopStateChecker();
        state.InitializeAtStartup();

        if (!state.IsDpiAwarePerMonitorV2)
        {
            Console.Error.WriteLine("[desktop-helper] startup dpi_unaware=true");
        }

        // Optional one-shot health probe mode (`--health`) for diagnostics.
        if (args.Length > 0 && string.Equals(args[0], "--health", StringComparison.Ordinal))
        {
            DesktopHealthDto health = state.GetHealth();
            stdout.WriteLine(System.Text.Json.JsonSerializer.Serialize(health, DesktopContract.JsonOptions));
            return health.Ok ? 0 : 1;
        }

        var capture = new ScreenCapture(state);
        var windows = new WindowController(state);
        var input = new InputController(state);
        var uia = new UiAutomationController(state);
        var dispatcher = new McpToolDispatcher(
            state,
            capture,
            windows,
            input,
            uia,
            msg => Console.Error.WriteLine(msg));

        Console.Error.WriteLine($"[desktop-helper] started dpiAware={state.IsDpiAwarePerMonitorV2}");

        string? line;
        while ((line = stdin.ReadLine()) is not null)
        {
            string? response = dispatcher.HandleLine(line);
            if (response is not null)
            {
                stdout.WriteLine(response);
            }
        }

        Console.Error.WriteLine("[desktop-helper] exiting");
        return 0;
    }
}
