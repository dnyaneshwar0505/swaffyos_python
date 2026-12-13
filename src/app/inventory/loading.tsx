export default function InventoryDashboardLoading() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading inventory overview"
      className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6 lg:px-8"
    >
      <div className="space-y-2 border-b border-[#E4E0D6] pb-5">
        <div className="h-3 w-32 animate-pulse rounded bg-[#E4E0D6]" />
        <div className="h-7 w-56 animate-pulse rounded bg-[#E4E0D6]" />
        <div className="h-4 w-80 animate-pulse rounded bg-[#ECE8DE]" />
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }).map((_, index) => (
          <div key={index} className="swaffy-surface space-y-3 p-5">
            <div className="h-3 w-28 animate-pulse rounded bg-[#E4E0D6]" />
            <div className="h-7 w-24 animate-pulse rounded bg-[#ECE8DE]" />
            <div className="h-3 w-40 animate-pulse rounded bg-[#F5F2EB]" />
          </div>
        ))}
      </div>

      <div className="swaffy-surface space-y-3 p-5">
        <div className="h-4 w-48 animate-pulse rounded bg-[#E4E0D6]" />
        <div className="h-56 w-full animate-pulse rounded bg-[#F5F2EB]" />
      </div>
    </div>
  );
}
