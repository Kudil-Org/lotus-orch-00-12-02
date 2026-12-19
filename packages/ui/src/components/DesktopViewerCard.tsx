// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import type { UiDesktopToken } from '../lib/orch-client';

interface DesktopViewerCardProps {
  desktop: UiDesktopToken | null;
  loading: boolean;
  error: string | null;
  onOpenDesktop: () => Promise<void>;
}

export function DesktopViewerCard({
  desktop,
  loading,
  error,
  onOpenDesktop,
}: DesktopViewerCardProps) {
  const iframeSrc = desktop
    ? `${desktop.desktop_address}/?authToken=${encodeURIComponent(desktop.token)}#${desktop.session}`
    : null;

  return (
    <div className="orch-card" data-testid="desktop-card">
      <h2 className="orch-card-title">Your cloud desktop</h2>
      {!desktop && (
        <button
          type="button"
          className="orch-btn orch-btn-primary"
          disabled={loading}
          onClick={() => void onOpenDesktop()}
          data-testid="open-desktop-btn"
        >
          {loading ? 'Opening desktop…' : 'Open my office'}
        </button>
      )}
      {error && (
        <div className="orch-error" role="alert" data-testid="desktop-error">
          {error}
        </div>
      )}
      {iframeSrc && (
        <div className="orch-desktop-frame-wrap">
          <div className="orch-help">
            Session valid until {desktop?.expires_at}.
          </div>
          <iframe
            title="Amazon DCV Cloud Office"
            src={iframeSrc}
            className="orch-desktop-iframe"
            allow="clipboard-read; clipboard-write"
            data-testid="desktop-iframe"
          />
        </div>
      )}
    </div>
  );
}
