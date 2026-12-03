import {
  PlannerChatPane,
  type PlannerChatPaneProps,
} from '../components/PlannerChatPane.js';

/**
 * Full-page route wrapper around `PlannerChatPane` (shared with the Notes vault
 * side panel, PA-191, and the `/embed/` extension side panel, PA-214).
 */
export function PlannerChatPage({
  embedded = false,
  ...props
}: PlannerChatPaneProps): JSX.Element {
  return <PlannerChatPane {...props} embedded={embedded} />;
}
