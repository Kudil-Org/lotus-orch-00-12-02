// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { useState } from 'react';
import type { UiRemoval } from '../lib/orch-client';

interface RemovalCardProps {
  removal: UiRemoval | null;
  submitting: boolean;
  error: string | null;
  onConfirmLeave: () => Promise<void>;
}

export function RemovalCard({ removal, submitting, error, onConfirmLeave }: RemovalCardProps) {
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
        <button
          type="button"
          className="orch-btn orch-btn-danger"
          onClick={() => setArmed(true)}
          data-testid="removal-arm-btn"
        >
          Remove my office
        </button>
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
            {submitting ? 'Removing…' : 'Yes, remove my machine'}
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
                <span>{s.id}</span> — <strong>{s.status}</strong>
              </li>
            ))}
          </ul>
          {removal.access_removal_address && (
            <div className="orch-action-row">
              <a
                href={removal.access_removal_address}
                target="_blank"
                rel="noopener noreferrer"
                className="orch-btn orch-btn-secondary"
                data-testid="removal-aws-link"
              >
                Open AWS to delete access stack
              </a>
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
