/**
 * In-app replacement for window.confirm:
 *   const [confirm, confirmDialog] = useConfirm();
 *   if (!await confirm({ title, message, confirmLabel })) return;
 * Render `confirmDialog` anywhere in the component. Focus starts on Cancel; Escape cancels.
 */

import { useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from './Modal';

export function useConfirm() {
  const [request, setRequest] = useState(null);
  const confirm = useCallback(options => new Promise(resolve => { setRequest({ ...options, resolve }); }), []);
  const answer = (value) => {
    setRequest(null);
    request.resolve(value);
  };
  // In <body>, so a table cell or list item it is used from does not style it
  const dialog = request && createPortal(
    <Modal title={request.title} onClose={() => answer(false)}>
      <p className="wrap-anywhere">{request.message}</p>
      <div className="modal-actions">
        <button type="button" className="btn btn-secondary" onClick={() => answer(false)}>Cancel</button>
        <button type="button" className="btn btn-danger" onClick={() => answer(true)}>{request.confirmLabel}</button>
      </div>
    </Modal>,
    document.body,
  );
  return [confirm, dialog];
}
