export default function MovementsLoading() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading stock movements"
      className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6 lg:px-8"
    >
      <div className="space-y-2 border-b border-[#E4E0D6] pb-5">
        <div className="h-3 w-36 animate-pulse rounded bg-[#E4E0D6]" />
        <div className="h-7 w-52 animate-pulse rounded bg-[#E4E0D6]" />
        <div className="h-4 w-80 animate-pulse rounded bg-[#ECE8DE]" />
      </div>

      <div className="swaffy-surface h-28 animate-pulse bg-[#F5F2EB]/60 p-4" />
      <div className="swaffy-surface h-72 animate-pulse bg-[#F5F2EB]/60 p-4" />
    </div>
  );
}
