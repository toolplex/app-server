// @toolplex/app-server — Fastify plugin for serving ToolPlex App Pages

export { registerAppPages } from "./plugin.js";
export { createAnalytics } from "./analytics/lookups.js";
export { postgresCursorResults } from "./analytics/postgresResults.js";
export type { PgLikePool, PgLikeClient, PgLikeField } from "./analytics/postgresResults.js";
export { appRecords } from "./apps/records/resource.js";
export type { AppRecordsOptions } from "./apps/records/kinds.js";
export type { AnalyticsConfig, AnalyticsDialect, AnalyticsTable, AnalyticsColumn, CompleteThrough, AnalyticsResultsConfig, ResultBatch, ResultColumn, ResultStream } from "./analytics/lookups.js";

// In-memory column filter helper for handlers that work with JS arrays
// (dev/demo data sources). DB-backed handlers should translate
// req.columnFilters into their query layer's WHERE clause instead.
export { applyColumnFilters } from "./utils/columnFilters.js";

// Several values for one filter key (a dropdown with `multiple: true`):
// one canonical string per key on the wire; handlers read the list with
// filterList and may turn it into SQL with sqlIn.
export {
  encodeFilterValues,
  decodeFilterValues,
  filterList,
  normalizeFilterValue,
  normalizeFilterBag,
  multiValueKeys,
  sqlIn,
  FilterValueError,
  FILTER_VALUE_LIMITS,
} from "./filterValues.js";
export type { FilterValueErrorCode, MultiValueKeys, SqlInDialect } from "./filterValues.js";

export type {
  AppDefinition,
  AppKind,
  AppClient,
  DeviceCapability,
  DocumentEncodingApp,
  DocumentEncodingConfig,
  EncodingAbility,
  EncodingChange,
  EncodingDocumentSnapshot,
  EncodingHandle,
  EncodingCheck,
  EncodingDocumentType,
  EncodingField,
  EncodingFieldType,
  EncodingIntake,
  EncodingRecord,
  EncodingTable,
  SerializableApp,
  AppSection,
  AppTextSection,
  EncodingPlace,
} from "./apps/types.js";

export type {
  ColumnFilter,
  // Plugin config
  AppServerConfig,
  ResourceDefinition,

  // Page definition
  PageDefinition,
  Section,
  CardRowSection,
  CardColumnSection,
  TableSection,
  TableFormatDefaults,
  TextSection,
  Column,
  Filter,
  FilterPreset,
  Action,
  ActionCondition,
  ActionInput,
  UploadedFile,
  DecisionFeedSection,
  DecisionCard,

  // Column formatting
  ColumnFormat,
  SimpleFormat,
  RichFormat,
  StatusFormat,
  DeltaFormat,
  LinkFormat,
  ImageFormat,
  ProgressFormat,
  CurrencyFormat,

  // Handler contracts
  FetchRequest,
  FetchResponse,
  ActionRequest,
  ActionResponse,
  StandardActionResponse,
  FileActionResponse,
  ContextRequest,
  ContextResponse,
  PageContextRequest,
  PaginatedResponse,

  // Row shape conventions
  CardData,
  DetailBlock,
  DetailHeader,
  DetailField,
  DetailList,
  DetailTable,
  DetailRowAction,
  DetailImage,

  // Handler function types
  FetchHandler,
  ActionHandler,
  ContextHandler,
  PageContextHandler,

  // Shared primitives
  SortSpec,
  Selection,
  UserIdentity,
} from "./types.js";

// Smart file-attachment feature (opt-in via AppServerConfig.files)
export type {
  FilesConfig,
  FileManifest,
  FileTableManifest,
  FileColumn,
  FileQueryResult,
} from "./files/types.js";
