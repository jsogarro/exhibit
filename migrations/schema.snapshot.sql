CREATE TABLE alert_event (
  workspace_id        text not null,
  id                  text not null,
  rule_id             text not null,
  item_id             text not null,
  item_version_id     text not null,
  document_version_id text not null,
  kind                text not null check (kind in ('new_item', 'revised_item')),
  dedup_key           text not null,
  score               real,
  created_at          text not null,
  acknowledged_at     text,
  primary key (workspace_id, id),
  unique (workspace_id, rule_id, dedup_key),
  foreign key (workspace_id, rule_id) references alert_rule (workspace_id, id),
  foreign key (workspace_id, item_id) references item (workspace_id, id),
  foreign key (workspace_id, item_version_id) references item_version (workspace_id, id),
  foreign key (workspace_id, document_version_id) references document_version (workspace_id, id)
);

CREATE TABLE alert_rule (
  workspace_id      text not null,
  id                text not null,
  saved_search_id   text not null,
  cadence           text not null check (cadence in ('on_ingest', 'daily', 'weekly')),
  timezone          text not null default 'UTC',
  publish_hwm       integer not null default 0,
  min_score         real not null default 0,
  channels_json     text not null check (json_valid(channels_json)),
  enabled           integer not null default 1,
  last_evaluated_at text,
  created_at        text not null,
  primary key (workspace_id, id),
  foreign key (workspace_id, saved_search_id) references saved_search (workspace_id, id)
);

CREATE TABLE app_user (
  id           text primary key,
  email        text unique collate nocase,
  display_name text not null,
  is_active    integer not null default 1,
  created_at   text not null,
  deleted_at   text
);

CREATE TABLE ask (
  workspace_id        text not null references workspace (id),
  id                  text not null,
  created_by          text not null references app_user (id),
  principal_json      text not null check (json_valid(principal_json)),
  question            text not null,
  state               text not null check (state in ('queued', 'running', 'completed', 'abstained', 'partial', 'failed', 'canceled')),
  route_table_version text,
  coverage_json       text check (coverage_json is null or json_valid(coverage_json)),
  released_json       text check (released_json is null or json_valid(released_json)),
  created_at          text not null,
  finished_at         text,
  primary key (workspace_id, id)
);

CREATE TABLE asset (
  workspace_id        text not null references workspace (id),
  id                  text not null,
  document_version_id text,
  kind                text not null check (kind in ('pdf', 'page', 'crop', 'crop_variant', 'export', 'report')),
  sha256              text not null,
  mime                text not null,
  page_no             integer,
  width               integer,
  height              integer,
  dpi                 integer,
  created_at          text not null,
  primary key (workspace_id, id),
  foreign key (workspace_id, sha256) references blob (workspace_id, sha256),
  foreign key (workspace_id, document_version_id) references document_version (workspace_id, id)
);

CREATE TABLE audit_event (
  workspace_id text not null references workspace (id),
  seq          integer not null,
  id           text not null,
  at           text not null,
  actor_type   text not null check (actor_type in ('user', 'api_key', 'system')),
  actor_id     text,
  action       text not null,
  target_type  text,
  target_id    text,
  outcome      text not null check (outcome in ('ok', 'denied', 'error')),
  request_id   text,
  details_json text not null default '{}' check (json_valid(details_json)),
  primary key (workspace_id, seq)
) without rowid;

CREATE TABLE audit_prune_mark (
  workspace_id text primary key references workspace (id),
  before_seq   integer not null
);

CREATE TABLE blob (
  workspace_id text not null references workspace (id),
  sha256       text not null,
  size_bytes   integer not null,
  mime         text not null,
  storage_key  text not null,
  created_at   text not null,
  primary key (workspace_id, sha256)
);

CREATE TABLE chart (
  workspace_id      text not null,
  item_version_id   text not null,
  chart_type        text not null,
  panel_count       integer not null default 1,
  stacking          text check (stacking in ('none', 'stacked', 'percent')),
  x_kind            text check (x_kind in ('time', 'category', 'numeric')),
  extraction_method text not null check (extraction_method in ('vector_path', 'vlm', 'data_labels', 'mixed', 'none')),
  precision_note    text,
  primary key (workspace_id, item_version_id),
  foreign key (workspace_id, item_version_id) references item_version (workspace_id, id)
);

CREATE TABLE chart_axis (
  workspace_id    text not null,
  item_version_id text not null,
  axis_id         text not null,
  role            text not null check (role in ('x', 'x_secondary', 'y_left', 'y_right')),
  panel           integer not null default 0,
  label           text,
  unit            text,
  scale           text not null check (scale in ('linear', 'log', 'inverted', 'categorical', 'time')),
  min_value       real,
  max_value       real,
  primary key (workspace_id, item_version_id, axis_id),
  foreign key (workspace_id, item_version_id) references chart (workspace_id, item_version_id)
);

CREATE TABLE chart_family (
  workspace_id text not null,
  id           text not null,
  series_id    text,
  title        text not null,
  kind         text not null check (kind in ('chart', 'table')),
  status       text not null default 'active' check (status in ('active', 'merged')),
  merged_into  text,
  created_by   text not null check (created_by in ('auto', 'user')),
  created_at   text not null,
  primary key (workspace_id, id),
  foreign key (workspace_id, series_id) references publication_series (workspace_id, id),
  foreign key (workspace_id, merged_into) references chart_family (workspace_id, id)
);

CREATE TABLE chart_family_member (
  workspace_id text not null,
  family_id    text not null,
  item_id      text not null,
  edition_id   text,
  score        real not null,
  method       text not null,
  status       text not null check (status in ('auto', 'candidate', 'confirmed', 'rejected')),
  decided_by   text references app_user (id),
  decided_at   text,
  primary key (workspace_id, family_id, item_id),
  foreign key (workspace_id, family_id) references chart_family (workspace_id, id),
  foreign key (workspace_id, item_id) references item (workspace_id, id),
  foreign key (workspace_id, edition_id) references edition (workspace_id, id)
);

CREATE TABLE collection (
  workspace_id text not null references workspace (id),
  id           text not null,
  name         text not null,
  description  text,
  owner_id     text not null references app_user (id),
  created_at   text not null,
  updated_at   text not null,
  deleted_at   text, removed_entries_json text not null default '{}' check (json_valid(removed_entries_json)),
  primary key (workspace_id, id)
);

CREATE TABLE collection_member (
  workspace_id           text not null,
  collection_id          text not null,
  id                     text not null,
  member_type            text not null check (member_type in ('item', 'report', 'dashboard', 'family')),
  item_id                text,
  report_id              text,
  dashboard_id           text,
  family_id              text,
  pinned_item_version_id text,
  position               integer not null,
  note                   text,
  added_by               text not null references app_user (id),
  added_at               text not null,
  primary key (workspace_id, collection_id, id),
  check ((item_id is not null) + (report_id is not null) + (dashboard_id is not null) + (family_id is not null) = 1),
  check ((member_type = 'item') = (item_id is not null)),
  foreign key (workspace_id, collection_id) references collection (workspace_id, id),
  foreign key (workspace_id, item_id) references item (workspace_id, id),
  foreign key (workspace_id, report_id) references report (workspace_id, id),
  foreign key (workspace_id, dashboard_id) references dashboard (workspace_id, id),
  foreign key (workspace_id, family_id) references chart_family (workspace_id, id),
  foreign key (workspace_id, pinned_item_version_id) references item_version (workspace_id, id)
);

CREATE TABLE comment (
  workspace_id    text not null references workspace (id),
  id              text not null,
  target_type     text not null check (target_type in ('item', 'dashboard', 'dashboard_tile', 'report', 'collection', 'series_lineage', 'ask')),
  target_id       text not null,
  anchor_json     text check (anchor_json is null or json_valid(anchor_json)),
  item_version_id text,
  parent_id       text,
  author_id       text not null references app_user (id),
  body            text not null,
  created_at      text not null,
  edited_at       text,
  resolved_at     text,
  resolved_by     text references app_user (id),
  deleted_at      text,
  primary key (workspace_id, id),
  foreign key (workspace_id, parent_id) references comment (workspace_id, id),
  foreign key (workspace_id, item_version_id) references item_version (workspace_id, id)
);

CREATE TABLE conversation (
  workspace_id      text not null references workspace (id),
  id                text not null,
  owner_id          text not null references app_user (id),
  title             text,
  scope_fingerprint text not null,
  source_count      integer not null check (source_count >= 1),
  created_at        text not null,
  updated_at        text not null,
  primary key (workspace_id, id)
);

CREATE TABLE conversation_dispatch (
  workspace_id    text not null references workspace (id),
  id              text not null,
  conversation_id text not null,
  turn_id         text not null,
  ask_id          text not null,
  job_id          text not null,
  reservation_id  text not null,
  task            text not null,
  attempt_no      integer not null check (attempt_no >= 1),
  reserved_micros integer not null check (reserved_micros >= 0),
  state           text not null check (state in ('dispatched', 'settled', 'failed', 'canceled', 'quarantined', 'reconciled')),
  started_at      text not null,
  finished_at     text,
  primary key (workspace_id, id),
  unique (workspace_id, reservation_id),
  foreign key (workspace_id, conversation_id) references conversation (workspace_id, id) on delete cascade,
  foreign key (workspace_id, turn_id) references conversation_turn (workspace_id, id) on delete cascade,
  foreign key (workspace_id, ask_id) references ask (workspace_id, id),
  foreign key (workspace_id, job_id) references job (workspace_id, id),
  foreign key (workspace_id, reservation_id) references usage_reservation (workspace_id, id)
);

CREATE TABLE conversation_source (
  workspace_id        text not null references workspace (id),
  conversation_id     text not null,
  document_id         text not null,
  document_version_id text not null,
  version_no          integer not null check (version_no >= 1),
  pdf_digest          text not null,
  manifest_digest     text,
  content_revision    text not null,
  pinned_at           text not null,
  primary key (workspace_id, conversation_id, document_version_id),
  unique (workspace_id, conversation_id, document_id),
  foreign key (workspace_id, conversation_id) references conversation (workspace_id, id) on delete cascade,
  foreign key (workspace_id, document_id) references document (workspace_id, id),
  foreign key (workspace_id, document_version_id) references document_version (workspace_id, id)
);

CREATE TABLE conversation_turn (
  workspace_id            text not null references workspace (id),
  id                      text not null,
  conversation_id         text not null,
  owner_id                text not null references app_user (id),
  seq                     integer not null check (seq >= 1),
  question                text not null,
  state                   text not null check (state in ('queued', 'running', 'completed', 'partial', 'abstained', 'failed', 'canceled')),
  ask_id                  text not null,
  job_id                  text not null,
  retry_of_turn_id        text,
  starting_reservation_id text,
  destination_fingerprint text not null,
  route_table_version     text not null,
  turn_limit_micros       integer check (turn_limit_micros is null or turn_limit_micros >= 0),
  thread_limit_micros     integer check (thread_limit_micros is null or thread_limit_micros >= 0),
  settled_cost_micros     integer not null default 0 check (settled_cost_micros >= 0),
  quarantined_micros      integer not null default 0 check (quarantined_micros >= 0),
  reconciliation_state    text not null default 'none' check (reconciliation_state in ('none', 'quarantined', 'reconciled')),
  error_code              text,
  error_message           text,
  exhibits_json           text not null default '[]' check (json_valid(exhibits_json)),
  created_at              text not null,
  started_at              text,
  finished_at             text,
  primary key (workspace_id, id),
  unique (workspace_id, conversation_id, seq),
  unique (workspace_id, ask_id),
  unique (workspace_id, job_id),
  foreign key (workspace_id, conversation_id) references conversation (workspace_id, id) on delete cascade,
  foreign key (workspace_id, ask_id) references ask (workspace_id, id),
  foreign key (workspace_id, job_id) references job (workspace_id, id),
  foreign key (workspace_id, retry_of_turn_id) references conversation_turn (workspace_id, id),
  foreign key (workspace_id, starting_reservation_id) references usage_reservation (workspace_id, id)
);

CREATE TABLE corpus (
  singleton      integer primary key check (singleton = 1),
  corpus_id      text not null,
  schema_version integer not null,
  created_at     text not null
);

CREATE TABLE corpus_stats (
  workspace_id text primary key references workspace (id),
  documents    integer not null,
  charts       integer not null,
  tables       integer not null,
  updated_at   text not null
);

CREATE TABLE correction (
  workspace_id    text not null,
  id              text not null,
  item_version_id text not null,
  target_type     text not null check (target_type in ('cell', 'observation', 'item_field')),
  target_key      text not null,
  old_value_json  text not null check (json_valid(old_value_json)),
  new_value_json  text not null check (json_valid(new_value_json)),
  reason          text,
  author_id       text not null references app_user (id),
  status          text not null default 'active' check (status in ('active', 'reverted')),
  created_at      text not null,
  primary key (workspace_id, id),
  foreign key (workspace_id, item_version_id) references item_version (workspace_id, id)
);

CREATE TABLE dashboard (
  workspace_id        text not null references workspace (id),
  id                  text not null,
  title               text not null,
  owner_id            text not null references app_user (id),
  current_version_id  text,
  refresh_policy_json text not null default '{"mode":"manual"}' check (json_valid(refresh_policy_json)),
  created_at          text not null,
  deleted_at          text,
  primary key (workspace_id, id)
);

CREATE TABLE dashboard_proposal (
  workspace_id             text not null,
  id                       text not null,
  dashboard_id             text not null,
  from_document_version_id text not null,
  proposal_json            text not null check (json_valid(proposal_json)),
  state                    text not null check (state in ('open', 'accepted', 'dismissed')),
  created_at               text not null,
  decided_by               text references app_user (id),
  primary key (workspace_id, id),
  foreign key (workspace_id, dashboard_id) references dashboard (workspace_id, id),
  foreign key (workspace_id, from_document_version_id) references document_version (workspace_id, id)
);

CREATE TABLE dashboard_tile (
  workspace_id           text not null,
  dashboard_version_id   text not null,
  tile_id                text not null,
  kind                   text not null,
  binding_type           text not null check (binding_type in ('item', 'series_lineage', 'family', 'saved_search', 'text')),
  binding_id             text,
  pinned_item_version_id text,
  x                      integer not null,
  y                      integer not null,
  w                      integer not null,
  h                      integer not null,
  overrides_json         text not null default '{}' check (json_valid(overrides_json)),
  user_edited            integer not null default 0,
  primary key (workspace_id, dashboard_version_id, tile_id),
  foreign key (workspace_id, dashboard_version_id) references dashboard_version (workspace_id, id),
  foreign key (workspace_id, pinned_item_version_id) references item_version (workspace_id, id)
);

CREATE TABLE dashboard_version (
  workspace_id      text not null,
  id                text not null,
  dashboard_id      text not null,
  version_no        integer not null,
  origin            text not null check (origin in ('prompt', 'user_edit', 'auto_refresh', 'revert')),
  parent_version_id text,
  definition_json   text not null check (json_valid(definition_json)),
  created_by        text references app_user (id),
  created_at        text not null,
  primary key (workspace_id, id),
  unique (workspace_id, dashboard_id, version_no),
  foreign key (workspace_id, dashboard_id) references dashboard (workspace_id, id),
  foreign key (workspace_id, parent_version_id) references dashboard_version (workspace_id, id)
);

CREATE TABLE data_table (
  workspace_id      text not null,
  item_version_id   text not null,
  n_rows            integer not null,
  n_cols            integer not null,
  header_rows       integer not null,
  header_cols       integer not null,
  unit_note         text,
  extraction_method text not null check (extraction_method in ('text_layer', 'vlm', 'ocr', 'mixed', 'none')),
  primary key (workspace_id, item_version_id),
  foreign key (workspace_id, item_version_id) references item_version (workspace_id, id)
);

CREATE TABLE document (
  workspace_id         text not null references workspace (id),
  id                   text not null,
  source_id            text not null,
  locator              text not null,
  title                text,
  publisher_id         text,
  series_id            text,
  edition_id           text,
  metadata_source      text not null default 'unset' check (metadata_source in ('unset', 'user', 'rule', 'model')),
  metadata_confidence  real,
  published_version_id text,
  created_by           text references app_user (id),
  created_at           text not null,
  deleted_at           text,
  primary key (workspace_id, id),
  unique (workspace_id, source_id, locator),
  foreign key (workspace_id, source_id) references source (workspace_id, id),
  foreign key (workspace_id, publisher_id) references publisher (workspace_id, id),
  foreign key (workspace_id, series_id) references publication_series (workspace_id, id),
  foreign key (workspace_id, edition_id) references edition (workspace_id, id),
  foreign key (workspace_id, published_version_id) references document_version (workspace_id, id)
);

CREATE TABLE document_version (
  workspace_id          text not null,
  id                    text not null,
  document_id           text not null,
  version_no            integer not null,
  pdf_sha256            text not null,
  manifest_sha256       text,
  size_bytes            integer not null,
  page_count            integer,
  state                 text not null check (state in ('received', 'queued', 'extracting', 'staged', 'published', 'superseded', 'rejected', 'failed')),
  publish_seq           integer,
  publish_blockers_json text check (publish_blockers_json is null or json_valid(publish_blockers_json)),
  warnings_json         text check (warnings_json is null or json_valid(warnings_json)),
  budget_micros         integer,
  extractor_fingerprint text,
  sandbox_level         text check (sandbox_level in ('full', 'limited')),
  s3_etag               text,
  s3_version_id         text,
  created_by            text references app_user (id),
  created_at            text not null,
  staged_at             text,
  published_at          text,
  superseded_at         text,
  primary key (workspace_id, id),
  unique (workspace_id, document_id, version_no),
  unique (workspace_id, document_id, pdf_sha256),
  unique (workspace_id, publish_seq),
  foreign key (workspace_id, document_id) references document (workspace_id, id),
  foreign key (workspace_id, pdf_sha256) references blob (workspace_id, sha256),
  foreign key (workspace_id, manifest_sha256) references blob (workspace_id, sha256)
);

CREATE TABLE edition (
  workspace_id   text not null,
  id             text not null,
  series_id      text not null,
  label          text not null,
  period_date    text,
  published_date text,
  primary key (workspace_id, id),
  unique (workspace_id, series_id, label),
  foreign key (workspace_id, series_id) references publication_series (workspace_id, id)
);

CREATE TABLE export (
  workspace_id text not null references workspace (id),
  id           text not null,
  subject_type text not null,
  subject_id   text not null,
  format       text not null check (format in ('csv', 'tsv', 'png', 'pdf', 'zip')),
  state        text not null default 'ready' check (state in ('ready', 'expired', 'source_deleted')),
  job_id       text,
  asset_id     text,
  created_by   text not null references app_user (id),
  created_at   text not null, source_documents_json text not null default '[]' check (json_valid(source_documents_json)),
  primary key (workspace_id, id),
  foreign key (workspace_id, asset_id) references asset (workspace_id, id)
);

CREATE TABLE extraction_artifact (
  workspace_id          text not null,
  id                    text not null,
  extractor_fingerprint text not null,
  render_sha256         text not null,
  schema_version        integer not null,
  blob_sha256           text not null,
  response_sha256       text,
  status                text not null check (status in ('ok', 'blank', 'partial', 'refused')),
  created_at            text not null,
  primary key (workspace_id, id),
  foreign key (workspace_id, blob_sha256) references blob (workspace_id, sha256),
  foreign key (workspace_id, response_sha256) references blob (workspace_id, sha256)
);

CREATE TABLE idempotency_key (
  workspace_id  text not null references workspace (id),
  principal_id  text not null,
  key           text not null,
  request_hash  blob not null,
  state         text not null check (state in ('running', 'done')),
  status        integer,
  response_json text,
  created_at    text not null,
  expires_at    text not null,
  primary key (workspace_id, principal_id, key)
);

CREATE TABLE inbox_item (
  workspace_id             text not null,
  id                       text not null,
  batch_id                 text,
  source_id                text not null,
  locator                  text not null,
  filename                 text not null,
  size_bytes               integer,
  declared_bytes           integer,
  sha256                   text,
  declared_sha256          text,
  etag                     text,
  s3_version_id            text,
  state                    text not null check (state in ('receiving', 'hashing', 'needs_approval', 'queued', 'ingesting', 'ready', 'duplicate', 'rejected', 'failed', 'canceled', 'expired')),
  reject_reason            text,
  rejection_code           text,
  duplicate_of_document_id text,
  document_id              text,
  document_version_id      text,
  estimate_json            text check (estimate_json is null or json_valid(estimate_json)),
  reserved_bytes           integer not null default 0,
  written_bytes            integer not null default 0,
  reserved_at              text,
  expires_at               text,
  approved_by              text references app_user (id),
  approved_at              text,
  created_at               text not null,
  updated_at               text not null,
  primary key (workspace_id, id),
  foreign key (workspace_id, source_id) references source (workspace_id, id),
  foreign key (workspace_id, batch_id) references upload_batch (workspace_id, id),
  foreign key (workspace_id, duplicate_of_document_id) references document (workspace_id, id),
  foreign key (workspace_id, document_id) references document (workspace_id, id),
  foreign key (workspace_id, document_version_id) references document_version (workspace_id, id)
);

CREATE TABLE index_generation (
  workspace_id      text not null references workspace (id),
  index_name        text not null,
  generation        integer not null,
  namespace         text not null,
  state             text not null check (state in ('building', 'active', 'retired')),
  model_fingerprint text not null,
  dims              integer not null,
  created_at        text not null,
  primary key (workspace_id, index_name, generation)
);

CREATE TABLE index_state (
  workspace_id        text not null,
  document_version_id text not null,
  index_name          text not null,
  generation          integer not null,
  keyword_state       text not null check (keyword_state in ('pending', 'ready', 'failed')),
  vector_state        text not null check (vector_state in ('pending', 'ready', 'failed', 'disabled')),
  image_state         text not null check (image_state in ('pending', 'ready', 'failed', 'disabled')),
  indexed_docs        integer not null default 0,
  last_error          text,
  updated_at          text not null,
  primary key (workspace_id, document_version_id, index_name, generation),
  foreign key (workspace_id, document_version_id) references document_version (workspace_id, id)
);

CREATE TABLE item (
  workspace_id          text not null,
  id                    text not null,
  document_id           text not null,
  kind                  text not null check (kind in ('chart', 'table')),
  created_at            text not null,
  retired_at            text,
  retired_in_version_id text,
  primary key (workspace_id, id),
  foreign key (workspace_id, document_id) references document (workspace_id, id),
  foreign key (workspace_id, retired_in_version_id) references document_version (workspace_id, id)
);

CREATE TABLE item_match (
  workspace_id        text not null,
  id                  text not null,
  document_version_id text not null,
  new_item_version_id text not null,
  candidate_item_id   text,
  score               real,
  features_json       text not null check (json_valid(features_json)),
  decision            text not null check (decision in ('matched', 'new', 'ambiguous', 'confirmed', 'rejected')),
  decided_by          text references app_user (id),
  created_at          text not null,
  primary key (workspace_id, id),
  foreign key (workspace_id, document_version_id) references document_version (workspace_id, id),
  foreign key (workspace_id, new_item_version_id) references item_version (workspace_id, id),
  foreign key (workspace_id, candidate_item_id) references item (workspace_id, id)
);

CREATE TABLE item_version (
  workspace_id          text not null,
  id                    text not null,
  item_id               text not null,
  document_version_id   text not null,
  page_no               integer not null,
  ordinal               integer not null,
  kind                  text not null check (kind in ('chart', 'table')),
  title                 text not null,
  title_printed         integer not null,
  caption               text,
  figure_label          text,
  parent_figure_title   text,
  panel_label           text,
  summary               text not null,
  bbox_x                real,
  bbox_y                real,
  bbox_w                real,
  bbox_h                real,
  crop_sha256           text,
  crop_is_page_fallback integer not null default 0,
  search_text           text not null,
  flags_json            text not null default '{}' check (json_valid(flags_json)),
  continues_from_id     text,
  extraction_method     text not null,
  extraction_status     text check (extraction_status is null or extraction_status in ('complete', 'partial', 'figures_only')),
  confidence            text check (confidence is null or confidence in ('high', 'medium', 'low')),
  provenance_badge      text check (provenance_badge is null or provenance_badge in ('all_labelled', 'mixed', 'all_interpolated', 'unresolved')),
  injection_suspect     integer not null default 0,
  acl_scope             text not null default 'workspace',
  status                text not null check (status in ('staged', 'live', 'superseded')),
  created_at            text not null,
  primary key (workspace_id, id),
  unique (workspace_id, document_version_id, page_no, ordinal),
  foreign key (workspace_id, item_id) references item (workspace_id, id),
  foreign key (workspace_id, document_version_id, page_no) references page (workspace_id, document_version_id, page_no),
  foreign key (workspace_id, crop_sha256) references blob (workspace_id, sha256),
  foreign key (workspace_id, continues_from_id) references item_version (workspace_id, id)
);

CREATE TABLE job (
  workspace_id        text not null references workspace (id),
  id                  text not null,
  type                text not null,
  state               text not null check (state in ('queued', 'leased', 'succeeded', 'failed', 'dead', 'canceled')),
  priority            integer not null default 0,
  run_after           text not null,
  attempts            integer not null default 0,
  max_attempts        integer not null default 5,
  idempotency_key     text not null,
  payload_json        text not null check (json_valid(payload_json)),
  result_json         text check (result_json is null or json_valid(result_json)),
  error_json          text check (error_json is null or json_valid(error_json)),
  lease_owner         text,
  lease_expires_at    text,
  heartbeat_at        text,
  cancel_requested_at text,
  parent_job_id       text,
  budget_micros       integer,
  spent_micros        integer not null default 0,
  actor_json          text check (actor_json is null or json_valid(actor_json)),
  progress_json       text check (progress_json is null or json_valid(progress_json)),
  created_at          text not null,
  updated_at          text not null,
  finished_at         text,
  primary key (workspace_id, id),
  unique (workspace_id, type, idempotency_key),
  foreign key (workspace_id, parent_job_id) references job (workspace_id, id)
);

CREATE TABLE job_event (
  workspace_id text not null,
  job_id       text not null,
  seq          integer not null,
  at           text not null,
  stage        text not null,
  detail_json  text not null check (json_valid(detail_json)),
  primary key (workspace_id, job_id, seq),
  foreign key (workspace_id, job_id) references job (workspace_id, id)
) without rowid;

CREATE TABLE lease (
  name         text primary key,
  workspace_id text,
  owner_id     text not null,
  epoch        integer not null,
  expires_at   text not null,
  heartbeat_at text not null
);

CREATE TABLE legacy_map (
  workspace_id     text not null,
  legacy_db_id     text not null,
  legacy_record_id integer not null,
  item_id          text not null,
  item_version_id  text not null,
  primary key (workspace_id, legacy_db_id, legacy_record_id),
  foreign key (workspace_id, item_id) references item (workspace_id, id),
  foreign key (workspace_id, item_version_id) references item_version (workspace_id, id)
);

CREATE TABLE membership (
  workspace_id text not null references workspace (id),
  user_id      text not null references app_user (id),
  role         text not null check (role in ('owner', 'admin', 'editor', 'viewer')),
  created_at   text not null,
  primary key (workspace_id, user_id)
);

CREATE TABLE mention (
  workspace_id text not null,
  comment_id   text not null,
  user_id      text not null references app_user (id),
  primary key (workspace_id, comment_id, user_id),
  foreign key (workspace_id, comment_id) references comment (workspace_id, id)
);

CREATE TABLE notification (
  workspace_id   text not null references workspace (id),
  id             text not null,
  user_id        text not null references app_user (id),
  alert_event_id text,
  kind           text not null,
  payload_json   text not null check (json_valid(payload_json)),
  created_at     text not null,
  read_at        text,
  primary key (workspace_id, id),
  foreign key (workspace_id, alert_event_id) references alert_event (workspace_id, id)
);

CREATE TABLE observation (
  workspace_id text not null,
  series_id    text not null,
  x_ord        integer not null,
  x_label      text not null,
  x_time       text,
  x_num        real,
  y_num        real,
  y_text       text,
  y_low        real,
  y_high       real,
  status       text not null check (status in ('labelled', 'interpolated', 'unresolved')),
  error_abs    real,
  error_basis  text check (error_basis is null or error_basis in ('pixel_resolution', 'calibration_residual', 'model_estimate')),
  text_layer   text check (text_layer is null or text_layer in ('match', 'mismatch', 'no_text_layer')),
  call_id      text,
  method       text,
  src_x        real,
  src_y        real,
  primary key (workspace_id, series_id, x_ord),
  foreign key (workspace_id, series_id) references series (workspace_id, id)
) without rowid;

CREATE TABLE page (
  workspace_id        text not null,
  document_version_id text not null,
  page_no             integer not null,
  width_pt            real,
  height_pt           real,
  rotation            integer not null default 0,
  has_text            integer not null default 0,
  text_sha256         text,
  image_sha256        text,
  render_sha256       text,
  status              text not null check (status in ('pending', 'ok', 'blank', 'partial', 'refused', 'failed', 'skipped')),
  failure_reason      text,
  items_dropped       integer not null default 0,
  warnings_json       text check (warnings_json is null or json_valid(warnings_json)),
  artifact_id         text,
  primary key (workspace_id, document_version_id, page_no),
  foreign key (workspace_id, document_version_id) references document_version (workspace_id, id),
  foreign key (workspace_id, artifact_id) references extraction_artifact (workspace_id, id),
  foreign key (workspace_id, image_sha256) references blob (workspace_id, sha256),
  foreign key (workspace_id, text_sha256) references blob (workspace_id, sha256)
);

CREATE TABLE publication_series (
  workspace_id      text not null,
  id                text not null,
  publisher_id      text not null,
  name              text not null,
  slug              text not null,
  cadence           text not null default 'irregular' check (cadence in ('monthly', 'quarterly', 'semiannual', 'annual', 'irregular')),
  detect_rules_json text not null default '[]' check (json_valid(detect_rules_json)),
  primary key (workspace_id, id),
  unique (workspace_id, slug),
  foreign key (workspace_id, publisher_id) references publisher (workspace_id, id)
);

CREATE TABLE publisher (
  workspace_id text not null references workspace (id),
  id           text not null,
  name         text not null,
  slug         text not null,
  primary key (workspace_id, id),
  unique (workspace_id, slug)
);

CREATE TABLE report (
  workspace_id       text not null references workspace (id),
  id                 text not null,
  title              text not null,
  owner_id           text not null references app_user (id),
  current_version_id text,
  created_at         text not null,
  deleted_at         text,
  primary key (workspace_id, id)
);

CREATE TABLE report_source (
  workspace_id      text not null,
  report_version_id text not null,
  item_version_id   text not null,
  primary key (workspace_id, report_version_id, item_version_id),
  foreign key (workspace_id, report_version_id) references report_version (workspace_id, id),
  foreign key (workspace_id, item_version_id) references item_version (workspace_id, id)
);

CREATE TABLE report_version (
  workspace_id text not null,
  id           text not null,
  report_id    text not null,
  version_no   integer not null,
  spec_json    text not null check (json_valid(spec_json)),
  pdf_sha256   text,
  state        text not null default 'ready' check (state in ('ready', 'source_deleted')),
  created_by   text references app_user (id),
  created_at   text not null,
  primary key (workspace_id, id),
  unique (workspace_id, report_id, version_no),
  foreign key (workspace_id, report_id) references report (workspace_id, id),
  foreign key (workspace_id, pdf_sha256) references blob (workspace_id, sha256)
);

CREATE TABLE saved_search (
  workspace_id   text not null references workspace (id),
  id             text not null,
  owner_id       text not null references app_user (id),
  name           text not null,
  query_json     text not null check (json_valid(query_json)),
  last_viewed_at text,
  created_at     text not null,
  deleted_at     text,
  primary key (workspace_id, id)
);

CREATE TABLE schedule (
  workspace_id text not null references workspace (id),
  id           text not null,
  kind         text not null,
  subject_id   text,
  spec         text not null,
  timezone     text not null default 'UTC',
  next_run_at  text,
  last_run_at  text,
  last_status  text,
  enabled      integer not null default 1,
  primary key (workspace_id, id)
);

CREATE TABLE schema_migrations (
        version     text primary key,
        name        text not null,
        checksum    text not null,
        applied_at  text not null,
        app_version text not null
      );

CREATE TABLE series (
  workspace_id    text not null,
  id              text not null,
  item_version_id text not null,
  ordinal         integer not null,
  name            text not null,
  legend_label    text,
  axis_id         text not null,
  panel           integer not null default 0,
  mark            text not null check (mark in ('line', 'bar', 'area', 'scatter', 'band')),
  stack_group     text,
  unit            text,
  primary key (workspace_id, id),
  unique (workspace_id, item_version_id, ordinal),
  foreign key (workspace_id, item_version_id, axis_id) references chart_axis (workspace_id, item_version_id, axis_id)
);

CREATE TABLE series_change (
  workspace_id        text not null,
  id                  text not null,
  lineage_id          text not null,
  from_edition_id     text,
  to_edition_id       text not null,
  document_version_id text not null,
  x_key               text not null,
  change_type         text not null check (change_type in ('appended', 'revised', 'dropped', 'rebased', 'unit_changed', 'axis_changed')),
  old_value           real,
  new_value           real,
  abs_delta           real,
  rel_delta           real,
  detected_at         text not null,
  primary key (workspace_id, id),
  foreign key (workspace_id, lineage_id) references series_lineage (workspace_id, id),
  foreign key (workspace_id, from_edition_id) references edition (workspace_id, id),
  foreign key (workspace_id, to_edition_id) references edition (workspace_id, id),
  foreign key (workspace_id, document_version_id) references document_version (workspace_id, id)
);

CREATE TABLE series_lineage (
  workspace_id text not null,
  id           text not null,
  family_id    text not null,
  label        text not null,
  unit         text,
  frequency    text,
  primary key (workspace_id, id),
  foreign key (workspace_id, family_id) references chart_family (workspace_id, id)
);

CREATE TABLE series_lineage_member (
  workspace_id text not null,
  lineage_id   text not null,
  series_id    text not null,
  edition_id   text not null,
  score        real not null,
  status       text not null check (status in ('auto', 'confirmed', 'candidate', 'rejected')),
  primary key (workspace_id, lineage_id, series_id),
  foreign key (workspace_id, lineage_id) references series_lineage (workspace_id, id),
  foreign key (workspace_id, series_id) references series (workspace_id, id),
  foreign key (workspace_id, edition_id) references edition (workspace_id, id)
);

CREATE TABLE source (
  workspace_id text not null references workspace (id),
  id           text not null,
  kind         text not null check (kind in ('upload', 'local_folder', 's3_prefix')),
  name         text not null,
  config_json  text not null check (json_valid(config_json)),
  state        text not null default 'active' check (state in ('active', 'paused', 'error')),
  last_sync_at text,
  last_error   text,
  created_by   text references app_user (id),
  created_at   text not null,
  primary key (workspace_id, id)
);

CREATE TABLE table_cell (
  workspace_id          text not null,
  item_version_id       text not null,
  r                     integer not null,
  c                     integer not null,
  rowspan               integer not null default 1,
  colspan               integer not null default 1,
  is_header             integer not null,
  is_total              integer not null default 0 check (is_total in (0, 1)),
  is_estimate_in_source integer not null default 0 check (is_estimate_in_source in (0, 1)),
  text                  text not null,
  num                   real,
  sign                  text check (sign is null or sign in ('pos', 'neg', 'zero', 'na')),
  unit                  text,
  scale                 real,
  negative              integer check (negative in (0, 1)),
  period_label          text,
  footnotes_json        text check (footnotes_json is null or json_valid(footnotes_json)),
  row_path_json         text not null check (json_valid(row_path_json)),
  col_path_json         text not null check (json_valid(col_path_json)),
  row_header_ids_json   text check (row_header_ids_json is null or json_valid(row_header_ids_json)),
  col_header_ids_json   text check (col_header_ids_json is null or json_valid(col_header_ids_json)),
  text_layer            text check (text_layer is null or text_layer in ('match', 'mismatch', 'no_text_layer')),
  call_id               text,
  bbox_x                real,
  bbox_y                real,
  bbox_w                real,
  bbox_h                real,
  status                text not null check (status in ('labelled', 'interpolated', 'unresolved', 'reported', 'reconstructed', 'estimated')),
  source                text not null check (source in ('text_layer', 'vision', 'ocr', 'manual')),
  primary key (workspace_id, item_version_id, r, c),
  foreign key (workspace_id, item_version_id) references data_table (workspace_id, item_version_id)
) without rowid;

CREATE TABLE tombstone (
  workspace_id         text not null references workspace (id),
  id                   text not null,
  entity_type          text not null,
  entity_id            text not null,
  locator              text,
  sha256               text,
  compaction           text check (compaction is null or compaction in ('pending', 'done', 'purge_residue_pending', 'deferred:leases_busy', 'deferred:disk_full')),
  compaction_deferrals integer not null default 0,
  deleted_at           text not null,
  deleted_by           text,
  reason               text,
  primary key (workspace_id, id)
);

CREATE TABLE tombstone_blob (
  workspace_id text not null,
  tombstone_id text not null,
  sha256       text not null,
  primary key (workspace_id, tombstone_id, sha256),
  foreign key (workspace_id, tombstone_id) references tombstone (workspace_id, id)
);

CREATE TABLE upload_batch (
  workspace_id text not null,
  id           text not null,
  source_id    text not null,
  state        text not null check (state in ('open', 'closed', 'canceled')),
  created_by   text references app_user (id),
  created_at   text not null,
  primary key (workspace_id, id),
  foreign key (workspace_id, source_id) references source (workspace_id, id)
);

CREATE TABLE usage_ledger (
  workspace_id       text not null references workspace (id),
  id                 text not null,
  user_id            text,
  api_key_id         text,
  job_id             text,
  ask_id             text,
  request_id         text not null,
  task               text not null,
  source             text not null check (source in ('web', 'api', 'mcp', 'job')),
  rule_table_version text not null,
  rule_id            text not null,
  model_requested    text not null,
  model_actual       text,
  provider_actual    text,
  fallback_reason    text,
  input_tokens       integer,
  output_tokens      integer,
  images             integer,
  audio_ms           integer,
  latency_ms         integer,
  cache_hit          integer not null,
  cache_key          text,
  prompt_sha         text,
  schema_sha         text,
  cost_micros        integer not null,
  cost_source        text not null check (cost_source in ('provider', 'estimated')),
  status             text not null check (status in ('ok', 'error', 'refused', 'canceled')),
  created_at         text not null,
  primary key (workspace_id, id)
);

CREATE TABLE usage_limit (
  workspace_id text not null references workspace (id),
  scope        text not null check (scope in ('workspace', 'user', 'api_key')),
  scope_id     text not null,
  period       text not null check (period in ('day', 'month')),
  limit_micros integer not null,
  mode         text not null check (mode in ('block', 'warn')),
  primary key (workspace_id, scope, scope_id, period)
);

CREATE TABLE usage_quarantine (
  workspace_id    text not null references workspace (id),
  reservation_id  text not null,
  conversation_id text,
  job_id          text,
  user_id         text references app_user (id),
  api_key_id      text,
  micros          integer not null check (micros >= 0),
  state           text not null check (state in ('quarantined', 'reconciled')),
  created_at      text not null,
  reconciled_at   text,
  primary key (workspace_id, reservation_id),
  foreign key (workspace_id, reservation_id) references usage_reservation (workspace_id, id),
  foreign key (workspace_id, job_id) references job (workspace_id, id)
);

CREATE TABLE usage_reservation (
  workspace_id text not null references workspace (id),
  id           text not null,
  job_id       text,
  user_id      text references app_user (id),
  api_key_id   text,
  task         text not null,
  micros       integer not null,
  state        text not null check (state in ('held', 'settled', 'released')),
  created_at   text not null,
  expires_at   text not null,
  primary key (workspace_id, id),
  foreign key (workspace_id, job_id) references job (workspace_id, id)
);

CREATE TABLE user_state (
  workspace_id  text not null references workspace (id),
  user_id       text not null references app_user (id),
  last_visit_at text,
  primary key (workspace_id, user_id)
);

CREATE TABLE user_view (
  workspace_id text not null,
  user_id      text not null references app_user (id),
  item_id      text not null,
  viewed_at    text not null,
  primary key (workspace_id, user_id, item_id),
  foreign key (workspace_id, item_id) references item (workspace_id, id)
);

CREATE TABLE workspace (
  id            text primary key,
  slug          text not null unique,
  name          text not null,
  settings_json text not null default '{}' check (json_valid(settings_json)),
  created_at    text not null,
  deleted_at    text
);

CREATE VIEW stitched_observation as
select m.workspace_id, m.lineage_id, coalesce(o.x_time, o.x_label) as x_key, o.x_label, o.x_time,
       e.id as edition_id, e.period_date as edition_period, o.series_id,
       o.y_num, o.status, o.error_abs, o.error_basis,
       row_number() over (
         partition by m.workspace_id, m.lineage_id, coalesce(o.x_time, o.x_label)
         order by e.period_date desc, e.id desc
       ) as vintage_rank
from series_lineage_member m
join series s on s.workspace_id = m.workspace_id and s.id = m.series_id
join item_version iv on iv.workspace_id = s.workspace_id and iv.id = s.item_version_id and iv.status = 'live'
join observation o on o.workspace_id = s.workspace_id and o.series_id = s.id
join edition e on e.workspace_id = m.workspace_id and e.id = m.edition_id
where m.status in ('auto', 'confirmed') and o.status <> 'unresolved';

CREATE UNIQUE INDEX app_user_one_local on app_user ((1)) where deleted_at is null;

CREATE INDEX ask_by_creator on ask (workspace_id, created_by, created_at);

CREATE INDEX asset_blob on asset (workspace_id, sha256);

CREATE INDEX asset_version on asset (workspace_id, document_version_id, kind, page_no);

CREATE INDEX audit_event_ws_time on audit_event (workspace_id, at);

CREATE UNIQUE INDEX chart_family_member_one_active on chart_family_member (workspace_id, item_id) where status in ('auto', 'confirmed');

CREATE UNIQUE INDEX collection_member_dashboard on collection_member (workspace_id, collection_id, dashboard_id) where dashboard_id is not null;

CREATE UNIQUE INDEX collection_member_family on collection_member (workspace_id, collection_id, family_id) where family_id is not null;

CREATE UNIQUE INDEX collection_member_item on collection_member (workspace_id, collection_id, item_id) where item_id is not null;

CREATE UNIQUE INDEX collection_member_report on collection_member (workspace_id, collection_id, report_id) where report_id is not null;

CREATE INDEX comment_by_target on comment (workspace_id, target_type, target_id, created_at);

CREATE INDEX conversation_by_owner on conversation (workspace_id, owner_id, updated_at desc, id desc);

CREATE INDEX conversation_dispatch_by_job on conversation_dispatch (workspace_id, job_id, state);

CREATE INDEX conversation_dispatch_by_turn on conversation_dispatch (workspace_id, turn_id, state);

CREATE INDEX conversation_source_by_doc on conversation_source (workspace_id, document_id);

CREATE INDEX conversation_source_by_ver on conversation_source (workspace_id, document_version_id);

CREATE INDEX conversation_turn_by_conv on conversation_turn (workspace_id, conversation_id, seq asc);

CREATE INDEX conversation_turn_by_owner on conversation_turn (workspace_id, owner_id, created_at desc);

CREATE UNIQUE INDEX conversation_turn_one_active
  on conversation_turn (workspace_id, conversation_id)
  where state in ('queued', 'running');

CREATE INDEX correction_target on correction (workspace_id, item_version_id, target_type, target_key) where status = 'active';

CREATE INDEX dashboard_tile_by_binding on dashboard_tile (workspace_id, binding_type, binding_id);

CREATE UNIQUE INDEX document_version_one_published on document_version (workspace_id, document_id) where state = 'published';

CREATE INDEX extraction_artifact_reuse on extraction_artifact (workspace_id, extractor_fingerprint, render_sha256, status);

CREATE INDEX idempotency_key_expiry on idempotency_key (expires_at);

CREATE INDEX inbox_item_by_source on inbox_item (workspace_id, source_id, locator);

CREATE UNIQUE INDEX index_generation_one_active on index_generation (workspace_id, index_name) where state = 'active';

CREATE INDEX item_version_by_docver on item_version (workspace_id, document_version_id, status);

CREATE UNIQUE INDEX item_version_one_live on item_version (workspace_id, item_id) where status = 'live';

CREATE INDEX job_claim on job (priority desc, run_after, id) where state = 'queued';

CREATE INDEX job_lease_expiry on job (lease_expires_at) where state = 'leased';

CREATE INDEX notification_user on notification (workspace_id, user_id, read_at, created_at desc);

CREATE INDEX schedule_due on schedule (enabled, next_run_at);

CREATE INDEX series_change_by_lineage on series_change (workspace_id, lineage_id, to_edition_id);

CREATE INDEX usage_ledger_user_time on usage_ledger (workspace_id, user_id, created_at);

CREATE INDEX usage_ledger_ws_time on usage_ledger (workspace_id, created_at);

CREATE INDEX usage_quarantine_by_conv on usage_quarantine (workspace_id, conversation_id, state);

CREATE INDEX usage_quarantine_by_job on usage_quarantine (workspace_id, job_id, state);

CREATE INDEX usage_quarantine_open on usage_quarantine (workspace_id, state, created_at);

CREATE INDEX usage_reservation_open on usage_reservation (workspace_id, state, expires_at);

CREATE TRIGGER audit_event_no_delete before delete on audit_event
  when old.seq > coalesce((select before_seq from audit_prune_mark where workspace_id = old.workspace_id), 0)
begin
  select raise(abort, 'audit_event delete above prune mark');
end;

CREATE TRIGGER audit_event_no_update before update on audit_event
begin
  select raise(abort, 'audit_event is append-only');
end;

CREATE TRIGGER audit_prune_mark_no_decrease before update on audit_prune_mark
  when new.before_seq < old.before_seq
begin
  select raise(abort, 'audit_prune_mark cannot decrease');
end;

CREATE TRIGGER audit_prune_mark_no_delete before delete on audit_prune_mark
begin
  select raise(abort, 'audit_prune_mark cannot be deleted');
end;

CREATE TRIGGER collection_item_slot after delete on collection_member
when old.member_type = 'item'
begin
  update collection set removed_entries_json = json_set(removed_entries_json, '$.' || old.id, old.position)
    where workspace_id = old.workspace_id and id = old.collection_id;
end;
