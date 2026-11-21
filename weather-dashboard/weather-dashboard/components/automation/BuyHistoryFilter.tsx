import type { FilterRule, HistoryScope } from "../../lib/automation/fillTypes";

interface BuyHistoryFilterProps {
  rules: FilterRule[];
  scope: HistoryScope;
  unchecked: ReadonlySet<string>;
  onScope: (next: HistoryScope) => void;
  onToggleRule: (id: string) => void;
}

const chip = (active: boolean) =>
  `rounded-md border px-2.5 py-1 text-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#38a3f5] ${
    active ? "border-[#38a3f5]/40 bg-[#38a3f5]/15 text-[#38a3f5]" : "border-white/10 text-[#8e9bb8] hover:text-white"
  }`;

export function BuyHistoryFilter({ rules, scope, unchecked, onScope, onToggleRule }: BuyHistoryFilterProps) {
  const enabled = rules.filter((r) => r.enabled);
  return (
    <div className="mb-4 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-[#6f7c99]">Show</span>
        <button type="button" aria-pressed={scope === "all"} onClick={() => onScope("all")} className={chip(scope === "all")}>
          All buys
        </button>
        <button
          type="button"
          aria-pressed={scope === "enabled"}
          onClick={() => onScope("enabled")}
          className={chip(scope === "enabled")}
        >
          Enabled rows only
        </button>
      </div>
      {scope === "enabled" ? (
        enabled.length === 0 ? (
          <p className="text-xs text-[#8e9bb8]">No saved rows are switched on.</p>
        ) : (
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            {enabled.map((r) => (
              <label key={r.id} title={r.label} className="flex max-w-full cursor-pointer items-center gap-2 text-xs text-[#a9b6d0] sm:max-w-[320px]">
                <input
                  type="checkbox"
                  checked={!unchecked.has(r.id)}
                  onChange={() => onToggleRule(r.id)}
                  className="h-4 w-4 shrink-0 rounded accent-[#22c98a]"
                />
                <span className="truncate">{r.label}</span>
              </label>
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}
