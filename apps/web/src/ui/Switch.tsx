/** An on/off control. `busy` shows that the new state is on its way and not confirmed yet. */
export function Switch({ label, on, busy, disabled, onToggle }: { label: string; on: boolean; busy: boolean; disabled: boolean; onToggle: () => void }) {
  return (
    <button className="switch" role="switch" aria-checked={on} aria-busy={busy} aria-label={label} disabled={disabled} onClick={onToggle}>
      <span />
    </button>
  );
}
