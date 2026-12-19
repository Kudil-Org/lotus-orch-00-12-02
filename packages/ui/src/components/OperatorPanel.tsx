// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { useState } from 'react';
import type { OrchApiClient, UiCustomerRecord } from '../lib/orch-client';

interface OperatorPanelProps {
  customers: UiCustomerRecord[];
  client: OrchApiClient;
  onRefresh: () => Promise<void>;
}

export function OperatorPanel({ customers, client, onRefresh }: OperatorPanelProps) {
  const [selectedOutput, setSelectedOutput] = useState<string | null>(null);
  const [busyGuid, setBusyGuid] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function runAction(
    customerGuid: string,
    fn: () => Promise<unknown>,
  ): Promise<void> {
    setBusyGuid(customerGuid);
    setErr(null);
    try {
      const res = await fn();
      setSelectedOutput(JSON.stringify(res, null, 2));
      await onRefresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Action failed.');
    } finally {
      setBusyGuid(null);
    }
  }

  return (
    <div className="orch-card" data-testid="operator-panel">
      <div className="orch-header-row">
        <h2 className="orch-card-title">Operator customer overview</h2>
        <button
          type="button"
          className="orch-btn orch-btn-secondary"
          onClick={() => void onRefresh()}
          data-testid="operator-refresh-btn"
        >
          Refresh
        </button>
      </div>
      {err && (
        <div className="orch-error" role="alert">
          {err}
        </div>
      )}
      <table className="orch-table" data-testid="operator-customers-table">
        <thead>
          <tr>
            <th>Customer</th>
            <th>Status</th>
            <th>Step</th>
            <th>Office</th>
            <th>Care & Report</th>
          </tr>
        </thead>
        <tbody>
          {customers.map((c) => (
            <tr key={c.customer_guid}>
              <td>
                <div>{c.name}</div>
                <div className="orch-help">{c.email}</div>
              </td>
              <td>{c.status}</td>
              <td>{c.step ?? '—'}</td>
              <td>
                {c.office.state}
                {c.office.size ? ` (${c.office.size}, ${c.office.region})` : ''}
              </td>
              <td className="orch-action-cell">
                <button
                  type="button"
                  className="orch-btn orch-btn-small"
                  disabled={busyGuid === c.customer_guid}
                  onClick={() => void runAction(c.customer_guid, () => client.getReport(c.customer_guid))}
                >
                  Report
                </button>
                <button
                  type="button"
                  className="orch-btn orch-btn-small"
                  disabled={busyGuid === c.customer_guid || c.office.state !== 'ready'}
                  onClick={() =>
                    void runAction(c.customer_guid, () => client.startJob(c.customer_guid, 'check'))
                  }
                >
                  Check
                </button>
                <button
                  type="button"
                  className="orch-btn orch-btn-small"
                  disabled={busyGuid === c.customer_guid || c.office.state !== 'ready'}
                  onClick={() =>
                    void runAction(c.customer_guid, () => client.startJob(c.customer_guid, 'update'))
                  }
                >
                  Update
                </button>
                <button
                  type="button"
                  className="orch-btn orch-btn-small"
                  disabled={busyGuid === c.customer_guid || c.office.state !== 'ready'}
                  onClick={() =>
                    void runAction(c.customer_guid, () => client.startJob(c.customer_guid, 'restart'))
                  }
                >
                  Restart
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {selectedOutput && (
        <pre className="orch-json-box" data-testid="operator-output">
          {selectedOutput}
        </pre>
      )}
    </div>
  );
}
