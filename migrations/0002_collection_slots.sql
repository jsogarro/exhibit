alter table collection add column removed_entries_json text not null default '{}' check (json_valid(removed_entries_json));

-- A downloaded bundle can still cite a document after the user removes its entry.
alter table export add column source_documents_json text not null default '[]' check (json_valid(source_documents_json));

-- Purge deletes membership rows before domain hooks run. Only the slot survives.
create trigger collection_item_slot after delete on collection_member
when old.member_type = 'item'
begin
  update collection set removed_entries_json = json_set(removed_entries_json, '$.' || old.id, old.position)
    where workspace_id = old.workspace_id and id = old.collection_id;
end;
