// Small line icons, drawn here so no icon package is needed.
const PATHS = {
  tenders: 'M4 4h16v16H4z M4 9h16 M9 9v11',
  keywords: 'M3 12V4h8l10 10-8 8z M7.5 8.5h.01',
  sites: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M3 12h18 M12 3c3 3 3 15 0 18 M12 3c-3 3-3 15 0 18',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  people: 'M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8z M4 21c0-4 4-6 8-6s8 2 8 6',
  signOut: 'M14 4H5v16h9 M10 12h11 M17 8l4 4-4 4',
  moon: 'M20 15A8.5 8.5 0 0 1 9 4a8.500 8.500 0 1 0 11 11z',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.500 1.500 M17.500 17.500 19 19 M19 5l-1.500 1.500 M6.500 17.500 5 19',
  collapse: 'M15 6l-6 6 6 6',
  expand: 'M9 6l6 6-6 6',
  down: 'M6 9l6 6 6-6',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M16 16l5 5',
  back: 'M19 12H5 M11 6l-6 6 6 6',
  reset: 'M9 7 4 12l5 5 M4 12h10a6 6 0 0 1 6 6',
  bell: 'M6 16V10a6 6 0 0 1 12 0v6l2 2H4z M10 21h4',
  chart: 'M4 4v16h16 M9 16v-5 M14 16V8 M19 16v-3',
  decision: 'M5 3v18 M5 4h13l-3 4 3 4H5',
  external: 'M14 4h6v6 M20 4L10 14 M20 14v6H4V4h6',
  refresh: 'M3 12a9 9 0 0 1 15-6.7L21 8 M21 3v5h-5 M21 12a9 9 0 0 1-15 6.7L3 16 M3 21v-5h5',
  star: 'M12 3.5l2.6 5.3 5.9.9-4.2 4.1 1 5.8-5.3-2.8-5.3 2.8 1-5.8L3.5 9.7l5.9-.9z',
  download: 'M12 3v10 M8 11l4 4 4-4 M5 19h14',
  filter: 'M4 6h16 M7 12h10 M10 18h4',
};

export function Icon({ name }: { name: keyof typeof PATHS }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}
