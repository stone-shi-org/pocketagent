import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClampedText, McpRegistryDialog } from './McpRegistriesSection.js';

describe('ClampedText', () => {
  it('renders a short description in full with no toggle', () => {
    const html = renderToStaticMarkup(<ClampedText className="mcp-registry-description" text="Jira and Confluence." />);
    expect(html).toContain('Jira and Confluence.');
    expect(html).not.toContain('mcp-registry-clamped');
    expect(html).not.toContain('Show more');
  });

  it('clamps long server instructions to two lines behind a Show more toggle', () => {
    const long = 'IQB is an interview-practice question bank. '.repeat(40);
    const html = renderToStaticMarkup(<ClampedText className="mcp-registry-description" text={long} />);
    expect(html).toContain('class="mcp-registry-clamped"');
    expect(html).toContain('Show more');
    expect(html).toContain('aria-expanded="false"');
  });

  it('clamps multi-line text even when short', () => {
    const html = renderToStaticMarkup(<ClampedText className="x" text={'line one\nline two'} />);
    expect(html).toContain('Show more');
  });
});

describe('McpRegistryDialog', () => {
  it('renders the form as a modal dialog with its title', () => {
    const html = renderToStaticMarkup(
      <McpRegistryDialog title="Edit InterviewQuestionBank" busy={false} onClose={() => {}}>
        <input id="mcp-name" />
      </McpRegistryDialog>,
    );
    expect(html).toContain('class="dialog-backdrop"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('Edit InterviewQuestionBank');
    expect(html).toContain('id="mcp-name"');
  });
});
