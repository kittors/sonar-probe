import type { ReactNode } from 'react';

/** 图表外面那层：标题在左，图例在右。只有一条线时不必给图例 */
export function ChartCard({
  title,
  legend = [],
  children,
}: {
  title: string;
  legend?: Array<[string, string]>;
  children: ReactNode;
}) {
  return (
    <div className="ds-chart-card">
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          marginBottom: 8,
          flexWrap: 'wrap',
        }}
      >
        <span className="ds-card-title" style={{ fontSize: 14 }}>
          {title}
        </span>
        <span className="ds-legend">
          {legend.map(([label, color]) => (
            <span key={label}>
              <i style={{ background: color }} />
              {label}
            </span>
          ))}
        </span>
      </div>
      {children}
    </div>
  );
}
