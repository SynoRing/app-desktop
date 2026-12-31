/** Line icons on a 24-point grid, shared with the phone app (synoring-ios, lib/ui/icons.dart). */
const GLYPHS = {
  home: 'M4 11.2 12 4.5l8 6.7M6.3 9.6v9.2h11.4V9.6',
  ring: 'M9.7 3.6h4.6l2.7 1.2a8.6 8.6 0 1 1-10 0zM17.4 12.2a5.4 5.4 0 1 1-10.8 0 5.4 5.4 0 0 1 10.8 0z',
  connect: 'M20.5 12a8.5 8.5 0 1 1-17 0 8.5 8.5 0 0 1 17 0zM12 8.4v7.2M8.4 12h7.2',
  settings: 'M4 8h8.9M17.5 8H20M4 16h2.5M11.1 16H20M17.5 8a2.3 2.3 0 1 1-4.6 0 2.3 2.3 0 0 1 4.6 0zM11.1 16a2.3 2.3 0 1 1-4.6 0 2.3 2.3 0 0 1 4.6 0z',
  live: 'M3.5 12h3.6l2.4-6.5 4.6 13 2.6-6.5h3.8',
  record: 'M20.5 12a8.5 8.5 0 1 1-17 0 8.5 8.5 0 0 1 17 0zM14.6 12a2.6 2.6 0 1 1-5.2 0 2.6 2.6 0 0 1 5.2 0z',
  code: 'm8.5 7.5-5 4.5 5 4.5M15.5 7.5l5 4.5-5 4.5',
  back: 'M14.5 5.5 8 12l6.5 6.5',
  forward: 'm9.5 5.5 6.5 6.5-6.5 6.5',
  down: 'm6 9.5 6 6 6-6',
  arrow: 'M4 12h15.5M14 6.5l5.5 5.5-5.5 5.5',
  plus: 'M12 5v14M5 12h14',
  tick: 'm5.5 12.5 4.3 4.3 8.7-9.6',
  close: 'm6.5 6.5 11 11M17.5 6.5l-11 11',
};

export type Glyph = keyof typeof GLYPHS;

export function Icon({ name, className }: { name: Glyph; className?: string }) {
  return (
    <svg className={className ? `icon ${className}` : 'icon'} viewBox="0 0 24 24" aria-hidden="true">
      <path d={GLYPHS[name]} />
    </svg>
  );
}
