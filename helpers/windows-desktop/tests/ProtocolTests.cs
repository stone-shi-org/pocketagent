using System;
using Xunit;

namespace PocketAgent.DesktopHelper.Tests;

public sealed class ProtocolTests
{
    [Fact]
    public void ToolLists_ContainExpectedReadOnlyAndMutatingSets()
    {
        Assert.Equal(4, DesktopContract.ReadOnlyTools.Length);
        Assert.Equal(7, DesktopContract.MutatingTools.Length);
        Assert.Contains("desktop_screenshot", DesktopContract.ReadOnlyTools);
        Assert.Contains("desktop_ui_tree", DesktopContract.ReadOnlyTools);
        Assert.Contains("desktop_ui_find", DesktopContract.ReadOnlyTools);
        Assert.Contains("desktop_list_windows", DesktopContract.ReadOnlyTools);
        Assert.Contains("desktop_click", DesktopContract.MutatingTools);
        Assert.Contains("desktop_type", DesktopContract.MutatingTools);
        Assert.Contains("desktop_ui_invoke", DesktopContract.MutatingTools);
        Assert.Contains("desktop_focus_window", DesktopContract.MutatingTools);
    }

    [Fact]
    public void WindowId_RoundTripsHexHandle()
    {
        var handle = new IntPtr(0x001204A0);
        string formatted = WindowController.FormatWindowId(handle);
        Assert.Equal("hwnd:0x1204A0", formatted);
        Assert.True(WindowController.TryParseWindowId(formatted, out IntPtr parsed));
        Assert.Equal(handle, parsed);
        Assert.False(WindowController.TryParseWindowId("not-a-handle", out _));
        Assert.False(WindowController.TryParseWindowId("hwnd:0x0", out _));
    }

    [Fact]
    public void ParseKeyChord_ParsesModifiersAndKeys()
    {
        var (mods, key, ext) = InputController.ParseKeyChord("Ctrl+Shift+S");
        Assert.Equal(2, mods.Count);
        Assert.Equal((ushort)0x11, mods[0]);
        Assert.Equal((ushort)0x10, mods[1]);
        Assert.Equal((ushort)'S', key);
        Assert.False(ext);

        var (altMods, f4Key, _) = InputController.ParseKeyChord("Alt+F4");
        Assert.Single(altMods);
        Assert.Equal((ushort)0x12, altMods[0]);
        Assert.Equal((ushort)0x73, f4Key);
    }
}
