/**
 * Safe rendering of assistant text. react-markdown builds React elements (no innerHTML)
 * and does not render raw HTML; its default URL transform drops javascript: and similar
 * schemes. Images are not rendered to avoid loading remote content from model output.
 */

import { memo } from 'react';
import Markdown from 'react-markdown';

const components = {
  a: ({ node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer nofollow" />,
  img: ({ alt }) => <span>{alt ? `[image: ${alt}]` : ''}</span>,
  pre: ({ node, ...props }) => <pre className="code-block" {...props} />,
};

// Phase 4.8: memoized — the only prop is the text, so earlier messages are not re-parsed
// when unrelated props (e.g. canRetry at the start/end of every turn) change.
export const MessageContent = memo(function MessageContent({ text }) {
  return (
    <div className="markdown">
      <Markdown skipHtml components={components}>{text || ''}</Markdown>
    </div>
  );
});
