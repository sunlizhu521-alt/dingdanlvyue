export const PARTS_FILTERS = ['department', 'po', 'sourceOwner', 'arrangement', 'readiness', 'reminderBatch'];
const exact = ['scene', 'status', 'ownerId', 'projectId', 'projectName'];
const searchable = ['po', 'code', 'name', 'projectId', 'projectName', 'supplier', 'department', 'owner', 'sku'];
const partsSearchable = [...searchable, 'sourceOwner', 'applicant', 'warehouse', 'purchaseRef'];

// Apply to rows already restricted to the viewer, for both the list and the exported file.
export function matchesFilters(row, query) {
  if (query.duplicate === '1' && !row.duplicate) return false;
  if ((query.projectId || query.projectName) && row.projectPending) return false;
  if (exact.some(key => query[key] && query[key] !== row[key])) return false;
  for (const key of PARTS_FILTERS) {
    const value = query[key];
    if (value && (value === '__empty__' ? !!row[key] : value !== row[key])) return false;
  }
  const q = query.q?.trim().toLowerCase();
  return !q || (row.isPartsOA ? partsSearchable : searchable)
    .some(key => String(row[key] ?? '').toLowerCase().includes(q));
}
