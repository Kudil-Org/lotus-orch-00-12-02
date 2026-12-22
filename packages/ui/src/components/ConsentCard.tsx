// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

interface ConsentCardProps {
  stepId: string;
  says: string;
  submitting: boolean;
  note: string | null;
  onDecide: (approved: boolean) => Promise<void>;
}

export function ConsentCard({ stepId, says, submitting, note, onDecide }: ConsentCardProps) {
  return (
    <div className="orch-card" data-testid={`consent-card-${stepId}`}>
      <h2 className="orch-card-title">
        {stepId === 'make-office' ? 'Confirm cloud machine creation' : 'Confirm this step'}
      </h2>
      <p className="orch-card-intro">{says}</p>
      {note && (
        <p className="orch-help" data-testid="consent-note">
          {note}
        </p>
      )}
      <div className="orch-action-row">
        <button
          type="button"
          className="orch-btn orch-btn-primary"
          disabled={submitting}
          onClick={() => void onDecide(true)}
          data-testid="consent-yes"
        >
          Yes, go ahead
        </button>
        <button
          type="button"
          className="orch-btn orch-btn-secondary"
          disabled={submitting}
          onClick={() => void onDecide(false)}
          data-testid="consent-no"
        >
          Not now
        </button>
      </div>
    </div>
  );
}
