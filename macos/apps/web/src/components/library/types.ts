export type Layout = 'list' | 'grid' | 'table';
export type SortKey = 'title' | 'year' | 'status';
export type TableColumn = 'title' | 'author' | 'year' | 'status' | 'shelves';
export type GridDensity = 'comfortable' | 'compact';
export type StatusFilter = '' | 'reading' | 'unread' | 'done';
export type InspectorTab = 'detail' | 'discover' | 'jobs';
export type ViewId = 'all' | 'favorite' | 'trash' | 'shelves' | 'calendar' | 'graph' | 'compare';

export const DEFAULT_TABLE_COLUMNS: TableColumn[] = ['title', 'author', 'year', 'status', 'shelves'];
