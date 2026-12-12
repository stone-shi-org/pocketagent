using System;
using System.IO;
using System.Text;

namespace PocketAgent.DesktopHelper;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        // Use UTF-8 without BOM on stdio so NDJSON JSON-RPC framing is clean.
        var utf8NoBom = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
        Console.InputEncoding = utf8NoBom;
        Console.OutputEncoding = utf8NoBom;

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
            Console.Out.WriteLine(System.Text.Json.JsonSerializer.Serialize(health, DesktopContract.JsonOptions));
            Console.Out.Flush();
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
        while ((line = Console.In.ReadLine()) is not null)
        {
            string? response = dispatcher.HandleLine(line);
            if (response is not null)
            {
                Console.Out.WriteLine(response);
                Console.Out.Flush();
            }
        }

        Console.Error.WriteLine("[desktop-helper] exiting");
        return 0;
    }
}
