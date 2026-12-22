// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { useState } from 'react';
import type { UiRemoval } from '../lib/orch-client';

interface RemovalCardProps {
  demo?: boolean;
  removal: UiRemoval | null;
  submitting: boolean;
  error: string | null;
  onConfirmLeave: () => Promise<void>;
  onCancel?: () => void;
}

export function RemovalCard({ demo, removal, submitting, error, onConfirmLeave, onCancel }: RemovalCardProps) {
  const [armed, setArmed] = useState(false);

  return (
    <div className="orch-card orch-card-danger" data-testid="removal-card">
      <h2 className="orch-card-title">Leave and remove your office</h2>
      <p className="orch-card-intro">
        Removing your office deletes your cloud machine and its web address.{' '}
        <strong>
          Any nightly backups already taken stay in your AWS account until you delete them there.
        </strong>
      </p>

      {!removal && !armed && (
        <div className="orch-action-row">
        <button
          type="button"
          className="orch-btn orch-btn-danger"
          onClick={() => setArmed(true)}
          disabled={submitting}
          data-testid="removal-arm-btn"
        >
          Remove my office
        </button>
        {onCancel&&<button type="button" className="orch-btn orch-btn-secondary" disabled={submitting} onClick={onCancel}>Cancel removal</button>}
        </div>
      )}

      {!removal && armed && (
        <div className="orch-action-row">
          <button
            type="button"
            className="orch-btn orch-btn-danger"
            disabled={submitting}
            onClick={() => void onConfirmLeave()}
            data-testid="removal-confirm-btn"
          >
            {submitting ? 'Removing.' : 'Yes, remove my machine'}
          </button>
          <button
            type="button"
            className="orch-btn orch-btn-secondary"
            disabled={submitting}
            onClick={() => setArmed(false)}
          >
            Cancel
          </button>
        </div>
      )}

      {removal && (
        <div data-testid="removal-status">
          <p>
            Status: <strong>{removal.status}</strong>
          </p>
          <ul className="orch-step-list">
            {removal.steps.map((s) => (
              <li key={s.id}>
                <span>{s.id}</span> - <strong>{s.status}</strong>
              </li>
            ))}
          </ul>
          {removal.steps.some(s=>s.id==='remove-machine' && s.status==='failed') &&
            <p className="orch-error" role="alert">AWS has not confirmed removal. Restore the original access role if it was removed early, or check the stack events in AWS. Then check removal progress again. Do not remove access until the machine is gone.</p>}
          {removal.status === 'leaving' && !removal.access_removal_address && (
            <button className="orch-btn" disabled={submitting} onClick={() => void onConfirmLeave()}>
              Check removal progress
            </button>
          )}
          {removal.access_removal_address && (
            <div className="orch-action-row">
              {!demo && (
                <a
                  href={removal.access_removal_address}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="orch-btn orch-btn-secondary"
                  data-testid="removal-aws-link"
                >
                  Open AWS to delete access stack
                </a>
              )}
              <button
                type="button"
                className="orch-btn orch-btn-primary"
                disabled={submitting}
                onClick={() => void onConfirmLeave()}
                data-testid="removal-recheck-btn"
              >
                Check access removed & finish
              </button>
            </div>
          )}
        </div>
      )}

      {error && (
        <div className="orch-error" role="alert" data-testid="removal-error">
          {error}
        </div>
      )}
    </div>
  );
}
