import {
  PlannerChatPane,
  type PlannerChatPaneProps,
} from '../components/PlannerChatPane.js';

/**
 * Full-page route wrapper around `PlannerChatPane` (shared with the Notes vault
 * side panel, PA-191).
 */
export function PlannerChatPage(props: Omit<PlannerChatPaneProps, 'embedded'>): JSX.Element {
  return <PlannerChatPane {...props} embedded={false} />;
}
