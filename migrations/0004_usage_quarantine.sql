-- Durable non-content quarantined spend accounting (survives conversation deletion and TTL).
create table usage_quarantine (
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
create index usage_quarantine_open on usage_quarantine (workspace_id, state, created_at);
create index usage_quarantine_by_conv on usage_quarantine (workspace_id, conversation_id, state);
create index usage_quarantine_by_job on usage_quarantine (workspace_id, job_id, state);

-- Backfill existing quarantined dispatches whose reservation has not settled.
insert or ignore into usage_quarantine (
  workspace_id, reservation_id, conversation_id, job_id, user_id, api_key_id, micros, state, created_at
)
select
  cd.workspace_id,
  cd.reservation_id,
  cd.conversation_id,
  coalesce(r.job_id, cd.job_id),
  r.user_id,
  r.api_key_id,
  cd.reserved_micros,
  'quarantined',
  r.created_at
from conversation_dispatch cd
join usage_reservation r
  on r.workspace_id = cd.workspace_id and r.id = cd.reservation_id
where cd.state = 'quarantined' and r.state <> 'settled';

update usage_reservation
set state = 'released'
where state = 'held'
  and exists (
    select 1 from usage_quarantine uq
    where uq.workspace_id = usage_reservation.workspace_id
      and uq.reservation_id = usage_reservation.id
      and uq.state = 'quarantined'
  );
