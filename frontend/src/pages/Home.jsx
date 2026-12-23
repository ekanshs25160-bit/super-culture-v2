/**
 * Home Page
 * Keeps the center editorial canvas clean and uncluttered above the fixed PlayerBar.
 */
export default function Home() {
  return (
    <div
      className="w-full h-full min-h-0 overflow-y-auto no-scrollbar pb-[calc(7rem+env(safe-area-inset-bottom,0px))] lg:pb-28"
      aria-label="Home"
    />
  );
}
