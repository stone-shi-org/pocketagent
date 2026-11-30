import { ChatPreviewPane, type ChatPreviewPaneProps } from '../components/ChatPreviewPane.js';

/**
 * Full-page route wrapper around `ChatPreviewPane` (shared with the Notes vault
 * side panel, PA-191).
 */
export function ChatPreviewPage(props: Omit<ChatPreviewPaneProps, 'embedded'>): JSX.Element {
  return <ChatPreviewPane {...props} embedded={false} />;
}
