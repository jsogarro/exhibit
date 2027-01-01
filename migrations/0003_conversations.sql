-- Scoped multi-turn conversations pinned to explicit published PDF editions (C2).
create table conversation (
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
create index conversation_by_owner on conversation (workspace_id, owner_id, updated_at desc, id desc);

create table conversation_source (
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
create index conversation_source_by_doc on conversation_source (workspace_id, document_id);
create index conversation_source_by_ver on conversation_source (workspace_id, document_version_id);

create table conversation_turn (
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
create unique index conversation_turn_one_active
  on conversation_turn (workspace_id, conversation_id)
  where state in ('queued', 'running');
create index conversation_turn_by_conv on conversation_turn (workspace_id, conversation_id, seq asc);
create index conversation_turn_by_owner on conversation_turn (workspace_id, owner_id, created_at desc);

create table conversation_dispatch (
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
create index conversation_dispatch_by_job on conversation_dispatch (workspace_id, job_id, state);
create index conversation_dispatch_by_turn on conversation_dispatch (workspace_id, turn_id, state);
