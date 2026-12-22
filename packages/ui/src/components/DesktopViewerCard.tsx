// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { useLayoutEffect, useRef } from 'react';
import type { UiDesktopToken } from '../lib/orch-client';

interface DesktopViewerCardProps {
  desktop: UiDesktopToken | null;
  visible: boolean;
  loading: boolean;
  focusRequest: number;
  canRemove: boolean;
  onHideDesktop: () => void;
  onReconnect: () => Promise<void>;
  onReport: () => void;
  onRemove: () => void;
}

export function DesktopViewerCard({ desktop, visible, loading, focusRequest, canRemove, onHideDesktop, onReconnect, onReport, onRemove }: DesktopViewerCardProps) {
  const anchor=useRef<HTMLDivElement>(null);
  const lastFocus=useRef(-1);
  // Keep the remote iframe mounted when hidden; only explicit reconnect replaces its URL.
  useLayoutEffect(()=>{
    if(!visible||!desktop||loading||lastFocus.current===focusRequest)return;
    const frame=requestAnimationFrame(()=>{
      const card=anchor.current;
      const viewport=card?.closest<HTMLElement>('.viewport');
      if(card&&viewport){
        lastFocus.current=focusRequest;
        viewport.scrollTop+=card.getBoundingClientRect().top-viewport.getBoundingClientRect().top-12;
        card.focus({preventScroll:true});
      }
    });
    return()=>cancelAnimationFrame(frame);
  },[visible,focusRequest,desktop,loading]);
  const iframeSrc=desktop?`${desktop.desktop_address}/?authToken=${encodeURIComponent(desktop.token)}#${desktop.session}`:null;
  return (
    <div className="orch-card desktop-card" id="cloud-desktop-card" ref={anchor} tabIndex={-1} data-testid="desktop-card" hidden={!visible}>
      <div className="desktop-card-heading">
        <h2 className="orch-card-title">Cloud office</h2>
        <button type="button" className="orch-btn orch-btn-secondary" onClick={onHideDesktop} disabled={loading} data-testid="hide-desktop-btn">Hide desktop</button>
      </div>
      {iframeSrc&&<div className="orch-desktop-frame-wrap">
        <iframe title="Amazon DCV Cloud Office" src={iframeSrc} referrerPolicy="no-referrer" className="orch-desktop-iframe" allow="clipboard-read; clipboard-write" data-testid="desktop-iframe" />
        {visible&&<button type="button" className="link desktop-reconnect" disabled={loading} onClick={()=>void onReconnect()} data-testid="reconnect-desktop-btn">Reconnect desktop</button>}
      </div>}
      {visible&&desktop&&<div className="desktop-card-actions office-actions">
        <button type="button" className="orch-btn orch-btn-secondary" disabled={loading} onClick={onReport} data-testid="view-office-report-btn">View office report</button>
        {canRemove&&<button type="button" className="link danger" disabled={loading} onClick={onRemove} data-testid="show-removal-btn">Leave &amp; remove my office</button>}
      </div>}
    </div>
  );
}
