export default function WarehousesLoading() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading warehouses"
      className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6 lg:px-8"
    >
      <div className="space-y-2 border-b border-[#E4E0D6] pb-5">
        <div className="h-3 w-36 animate-pulse rounded bg-[#E4E0D6]" />
        <div className="h-7 w-48 animate-pulse rounded bg-[#E4E0D6]" />
        <div className="h-4 w-72 animate-pulse rounded bg-[#ECE8DE]" />
      </div>

      <div className="swaffy-surface h-20 animate-pulse bg-[#F5F2EB]/60 p-4" />
      <div className="swaffy-surface h-64 animate-pulse bg-[#F5F2EB]/60 p-4" />
    </div>
  );
}
