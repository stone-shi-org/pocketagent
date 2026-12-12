using PocketAgent.DesktopHelper;
using Xunit;

namespace PocketAgent.DesktopHelper.Tests;

public class TypePlanTests
{
    [Fact]
    public void SingleLineWithoutSubmitIsOneSegmentWithoutEnter()
    {
        var segs = TypePlan.Split("hello", submit: false);
        Assert.Single(segs);
        Assert.Equal(new TypePlan.Segment("hello", false), segs[0]);
    }

    [Fact]
    public void SubmitAddsEnterAfterLastSegment()
    {
        var segs = TypePlan.Split("hello", submit: true);
        Assert.Equal(new TypePlan.Segment("hello", true), Assert.Single(segs));
    }

    [Fact]
    public void NewlinesBecomeEnterPressesAndCarriageReturnsAreDropped()
    {
        var segs = TypePlan.Split("a\r\n\r\nb", submit: false);
        Assert.Equal(
            new[] { new TypePlan.Segment("a", true), new TypePlan.Segment("", true), new TypePlan.Segment("b", false) },
            segs);
    }

    [Fact]
    public void TrailingNewlineIsOneEnterAndSubmitDoesNotAddASecond()
    {
        Assert.Equal(new[] { new TypePlan.Segment("x", true) }, TypePlan.Split("x\n", submit: false));
        Assert.Equal(
            new[] { new TypePlan.Segment("x", true), new TypePlan.Segment("", true) },
            TypePlan.Split("x\n", submit: true));
    }

    [Fact]
    public void CharCountExcludesNewlines()
    {
        Assert.Equal(6, TypePlan.CharCount(TypePlan.Split("abc\ndef", submit: true)));
    }

    [Theory]
    [InlineData(null, TypePlan.Method.Auto)]
    [InlineData("auto", TypePlan.Method.Auto)]
    [InlineData(" KEYS ", TypePlan.Method.Keys)]
    public void ParsesMethod(string? raw, TypePlan.Method expected)
    {
        Assert.Equal(expected, TypePlan.ParseMethod(raw));
    }

    [Fact]
    public void RejectsUnknownMethod()
    {
        var ex = Assert.Throws<DesktopHelperException>(() => TypePlan.ParseMethod("paste-slowly"));
        Assert.Equal(DesktopErrorCodes.InvalidInput, ex.Code);
    }
}
