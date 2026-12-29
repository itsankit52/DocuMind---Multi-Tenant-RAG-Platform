/** Small shared status components: spinner, alerts, empty state, status badge. */

import { Component } from 'react';
import { documentStatus } from '../utils/format';
import { Icon } from './Icon';

/** A failed download of a lazy route chunk (browser wording varies; Vite / webpack names). */
const CHUNK_ERROR_RE = /dynamically imported module|Importing a module script failed|Loading (CSS )?chunk|Unable to preload CSS|ChunkLoadError/i;
export const isChunkLoadError = (err) => Boolean(err) && (err.name === 'ChunkLoadError' || CHUNK_ERROR_RE.test(String(err.message || '')));

/**
 * Catches a failed lazy-route chunk download (offline, or a deploy replaced the old chunks)
 * and offers a reload. Shows a fixed message only — never the error, its stack or any URL.
 * Audit FE-15: any other error thrown while rendering the page is not called a connection
 * problem; it gets its own fixed message.
 */
export class LazyLoadBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false, chunk: false };
  }

  static getDerivedStateFromError(error) {
    return { failed: true, chunk: isChunkLoadError(error) };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="page" role="alert">
        {this.state.chunk ? (
          <>
            <h1>This page couldn&apos;t be loaded</h1>
            <p className="muted">Check your connection, then reload the page.</p>
          </>
        ) : (
          <>
            <h1>Something went wrong on this page</h1>
            <p className="muted">Reload the page to try again.</p>
          </>
        )}
        <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>Reload</button>
      </div>
    );
  }
}

export function Spinner({ label = 'Loading…', inline = false }) {
  return (
    <div className={inline ? 'spinner-inline' : 'spinner-block'} role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      <span className={inline ? 'visually-hidden' : 'spinner-label'}>{label}</span>
    </div>
  );
}

export function FullPageLoader({ label = 'Loading DocuMind…' }) {
  return (
    <div className="full-page-center">
      <Spinner label={label} />
    </div>
  );
}

/** Shows only the normalized, user-safe message of an ApiError. */
export function Alert({ error, message, tone = 'danger', onRetry, onDismiss }) {
  const text = message || error?.message;
  if (!text) return null;
  return (
    <div className={`alert alert-${tone}`} role={tone === 'danger' ? 'alert' : 'status'}>
      <span>{text}</span>
      <span className="alert-actions">
        {onRetry && <button type="button" className="btn btn-link" onClick={onRetry}>Retry</button>}
        {onDismiss && <button type="button" className="btn btn-icon" onClick={onDismiss} aria-label="Dismiss"><Icon name="x" size={14} /></button>}
      </span>
    </div>
  );
}

export function EmptyState({ title, icon, children }) {
  return (
    <div className="empty-state">
      {icon && <span className="empty-icon"><Icon name={icon} size={18} /></span>}
      <p className="empty-title">{title}</p>
      {children && <div className="empty-body">{children}</div>}
    </div>
  );
}

export function StatusBadge({ status }) {
  const { label, tone } = documentStatus(status);
  return <span className={`badge badge-${tone}`} data-testid="doc-status">{label}</span>;
}

/** Page title, optional description and right-aligned actions. */
export function PageHeader({ title, description, actions }) {
  return (
    <header className="page-header">
      <div className="min-w-0">
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}

/** Placeholder rows while a list loads (announced as one status). */
export function SkeletonRows({ rows = 4, label = 'Loading…' }) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-3 py-2">
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} className="skeleton h-4" style={{ width: `${88 - (i % 3) * 14}%` }} aria-hidden="true" />
      ))}
    </div>
  );
}
