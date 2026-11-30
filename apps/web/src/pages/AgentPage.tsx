import {
  AgentPane,
  continueFinishedSession,
  type AgentPaneProps,
} from '../components/AgentPane.js';

export { continueFinishedSession };

/**
 * Full-page route wrapper around `AgentPane` (shared with the Notes vault side
 * panel, PA-191).
 */
export function AgentPage(props: Omit<AgentPaneProps, 'embedded'>): JSX.Element {
  return <AgentPane {...props} embedded={false} />;
}
