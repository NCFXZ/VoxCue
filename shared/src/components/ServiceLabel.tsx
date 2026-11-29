import type { ReactNode } from 'react';

/** Icon, name and status of a settings service row without disclosure behaviour. */
export function ServiceLabel({ icon, name, status }: { icon: ReactNode; name: string; status: string }) {
  return (
    <div className="ai-service-label api-service-disclosure">
      {icon}
      <span>
        <strong>{name}</strong>
        <span className="settings-hint">{status}</span>
      </span>
    </div>
  );
}
