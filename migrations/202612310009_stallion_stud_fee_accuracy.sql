-- Correct or null unclaimed stallion stud fees that were scraped from farm pages.
-- Claimed owner listings are left alone. Deploy does not apply this file.
-- Apply by hand after review. Safe to re-run: backup rows are inserted once.
-- Rollback: migrations/202612310009_stallion_stud_fee_accuracy.down.sql
begin;

create table if not exists public.stallion_fee_accuracy_backup (
  stallion_id uuid primary key references public.stallions(id) on delete cascade,
  fee_cents bigint,
  season_year integer,
  backed_up_at timestamptz not null default now()
);

alter table public.stallion_fee_accuracy_backup enable row level security;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ad4e99ff-02b9-47d0-9e51-70227d9c2c21' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ad4e99ff-02b9-47d0-9e51-70227d9c2c21' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ad00bbf9-f14a-4b1b-85cb-c4cb28d05599' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ad00bbf9-f14a-4b1b-85cb-c4cb28d05599' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '136e93a7-9027-4d85-85db-6e28c629ca7c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '136e93a7-9027-4d85-85db-6e28c629ca7c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '364e8332-365c-4728-a349-458f175f4a42' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '364e8332-365c-4728-a349-458f175f4a42' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd0ff571a-04c4-4acd-bc8f-60d3c08e3a01' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd0ff571a-04c4-4acd-bc8f-60d3c08e3a01' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1ba9385c-11da-4c3a-b257-ee20e30be333' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1ba9385c-11da-4c3a-b257-ee20e30be333' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'aa75e05a-c1ec-4324-ada8-08167db2ea7e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = 11000000, updated_at = now() where id = 'aa75e05a-c1ec-4324-ada8-08167db2ea7e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '10eebf35-2030-427d-8391-07735f2bc72a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '10eebf35-2030-427d-8391-07735f2bc72a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4165bb0c-7cf2-42fc-9afd-4d6d14ebdc90' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4165bb0c-7cf2-42fc-9afd-4d6d14ebdc90' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1e144405-5801-4121-b961-37aadfa6ff1e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1e144405-5801-4121-b961-37aadfa6ff1e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2dc92313-d3fb-4bab-b5be-49f6afea9492' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2dc92313-d3fb-4bab-b5be-49f6afea9492' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '69eb6f90-90b2-4338-b004-a7351b83dc30' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '69eb6f90-90b2-4338-b004-a7351b83dc30' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '7f462cf0-d06e-4ddb-9fc1-c35276f5307e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '7f462cf0-d06e-4ddb-9fc1-c35276f5307e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'aecc2f41-b3f3-42cf-b865-09df136f4ee4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'aecc2f41-b3f3-42cf-b865-09df136f4ee4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b67bbb8b-686e-41a3-bc37-c5a8dc6664e6' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b67bbb8b-686e-41a3-bc37-c5a8dc6664e6' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0df01eaa-5f3b-4467-8ff4-46871b24964d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0df01eaa-5f3b-4467-8ff4-46871b24964d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '300a4a5e-f3a7-4ca9-8e63-7fff1f3c8813' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '300a4a5e-f3a7-4ca9-8e63-7fff1f3c8813' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5287c11c-66c8-43a0-a83c-79bb4de0d2a2' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5287c11c-66c8-43a0-a83c-79bb4de0d2a2' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '559a0e1a-558c-4a68-9b0b-1e2c39abc645' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '559a0e1a-558c-4a68-9b0b-1e2c39abc645' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6c2b664d-5e70-4cc2-a03f-4b8e3766c29d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6c2b664d-5e70-4cc2-a03f-4b8e3766c29d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8845f404-d6f9-4c40-9380-ca0a4e77006f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8845f404-d6f9-4c40-9380-ca0a4e77006f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9804d49c-08d8-40c2-934d-1084ded76a03' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9804d49c-08d8-40c2-934d-1084ded76a03' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9b0574a9-e6cc-4188-b2e3-15a6b51697de' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9b0574a9-e6cc-4188-b2e3-15a6b51697de' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9c4bbc4e-be47-4a72-bd28-264ad8611cd6' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9c4bbc4e-be47-4a72-bd28-264ad8611cd6' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a3ca1cd9-3ea6-4c38-a0e5-25e5bcfbaeb6' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a3ca1cd9-3ea6-4c38-a0e5-25e5bcfbaeb6' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b42bb3fb-40d6-4780-8bf8-a2d0cb48384e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b42bb3fb-40d6-4780-8bf8-a2d0cb48384e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'cc0e637c-7d39-4c26-94e1-db0b7dc30145' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'cc0e637c-7d39-4c26-94e1-db0b7dc30145' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd18df81b-7cca-4ca0-84cb-dd2c35bca9a6' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd18df81b-7cca-4ca0-84cb-dd2c35bca9a6' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd2395f68-61ac-4267-913f-075bbfc55b49' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd2395f68-61ac-4267-913f-075bbfc55b49' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e63eedd9-9bea-48ce-a84e-8ea71f3bbd72' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e63eedd9-9bea-48ce-a84e-8ea71f3bbd72' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'eb9f08be-40ec-49fa-b57e-2a7f88940808' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'eb9f08be-40ec-49fa-b57e-2a7f88940808' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'eea1e054-609a-49db-a212-dc5bcd1445a4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'eea1e054-609a-49db-a212-dc5bcd1445a4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f1d24bcf-b04c-49d2-8421-be28c1450d2a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f1d24bcf-b04c-49d2-8421-be28c1450d2a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f834d9b5-67d5-4ff8-924f-61489dc389ef' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f834d9b5-67d5-4ff8-924f-61489dc389ef' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fb4139fc-33de-43c7-8c54-8b0b58f78dff' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fb4139fc-33de-43c7-8c54-8b0b58f78dff' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3f80cab1-3b92-4261-9f14-246c7daaaffa' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3f80cab1-3b92-4261-9f14-246c7daaaffa' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4d9c1ad1-97d1-4fbe-9181-d91ee4e2ecb5' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4d9c1ad1-97d1-4fbe-9181-d91ee4e2ecb5' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '707a476a-7750-418c-aa3d-574a586330b0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '707a476a-7750-418c-aa3d-574a586330b0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '045bc6a2-ae52-40de-9fa6-ba942b8a5585' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '045bc6a2-ae52-40de-9fa6-ba942b8a5585' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '04afeec8-7bde-4c89-93cb-15ba30f95bb8' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '04afeec8-7bde-4c89-93cb-15ba30f95bb8' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0887bc57-961a-41d7-b3b3-f2346aef89f2' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0887bc57-961a-41d7-b3b3-f2346aef89f2' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '22da34e7-e41d-4044-8cc2-87e9a181232b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '22da34e7-e41d-4044-8cc2-87e9a181232b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2efe0cd7-2815-4200-8224-940f25d9fc28' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2efe0cd7-2815-4200-8224-940f25d9fc28' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3502a12c-b7eb-480b-9983-375adbd67f9e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3502a12c-b7eb-480b-9983-375adbd67f9e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3d812276-e797-4846-9781-fcc2fe0f242e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3d812276-e797-4846-9781-fcc2fe0f242e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5b07a91c-3f7f-4d0e-87b8-e65886ac82a2' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5b07a91c-3f7f-4d0e-87b8-e65886ac82a2' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '69342f83-a73d-4b1c-a125-3e622d7db27f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '69342f83-a73d-4b1c-a125-3e622d7db27f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6f579fb6-d20c-498f-ab0f-b98ce20ea071' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6f579fb6-d20c-498f-ab0f-b98ce20ea071' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '7b4b4a29-e09d-4fcf-a97e-1c3a3ecc4f4d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '7b4b4a29-e09d-4fcf-a97e-1c3a3ecc4f4d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '7b503002-d560-4a3f-8681-628c8d842bca' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '7b503002-d560-4a3f-8681-628c8d842bca' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '7fbcfcbe-f8b1-4d64-926c-8025a7e72759' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '7fbcfcbe-f8b1-4d64-926c-8025a7e72759' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '87189f72-ee12-4fa9-b32c-7f5bbbecb6a6' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '87189f72-ee12-4fa9-b32c-7f5bbbecb6a6' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '956ecd57-7d4d-4374-8079-89417eeb36e5' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '956ecd57-7d4d-4374-8079-89417eeb36e5' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9d98c912-7046-4548-bb86-db5af8da42e9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9d98c912-7046-4548-bb86-db5af8da42e9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ae4cc749-e79c-4df8-a246-12bf586bbd09' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ae4cc749-e79c-4df8-a246-12bf586bbd09' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b43d0931-6188-487b-ba98-a638150de5d9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b43d0931-6188-487b-ba98-a638150de5d9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b4f59c0b-287c-4cba-a15c-c70759e30adb' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b4f59c0b-287c-4cba-a15c-c70759e30adb' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'c11de695-ecae-4e9e-ba27-a41c327665cc' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'c11de695-ecae-4e9e-ba27-a41c327665cc' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e0b0d470-ba95-4d7b-bc3a-a5c151a167c9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e0b0d470-ba95-4d7b-bc3a-a5c151a167c9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e89abaf6-bc0b-454e-98d1-0681ef98ea8e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e89abaf6-bc0b-454e-98d1-0681ef98ea8e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f3ddb8a8-61f2-46e8-ab68-aff59bfd8cf8' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f3ddb8a8-61f2-46e8-ab68-aff59bfd8cf8' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8e5cc3f4-5c7d-49e1-9c7e-4e154b0b46fa' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8e5cc3f4-5c7d-49e1-9c7e-4e154b0b46fa' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'adb0ec92-f6c1-4931-a803-b00a7b70a0cd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'adb0ec92-f6c1-4931-a803-b00a7b70a0cd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '144d4894-8dc8-4a0f-8707-a7ccb8f637d7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '144d4894-8dc8-4a0f-8707-a7ccb8f637d7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '49011318-215f-4aa6-b97b-02f02ff2b694' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '49011318-215f-4aa6-b97b-02f02ff2b694' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '71c56c08-6aa4-4b20-aee2-bad9937ea0c6' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '71c56c08-6aa4-4b20-aee2-bad9937ea0c6' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '04d9e8df-e10b-4cc1-bf31-8b239be7db3e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '04d9e8df-e10b-4cc1-bf31-8b239be7db3e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '17ab8717-d911-429e-b42e-0f756fab5f2a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = 250000, updated_at = now() where id = '17ab8717-d911-429e-b42e-0f756fab5f2a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '800eea6f-ff7c-49c1-91e3-7ce49b4346b9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '800eea6f-ff7c-49c1-91e3-7ce49b4346b9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd101c151-56b4-4ded-8517-df5fc04b520b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd101c151-56b4-4ded-8517-df5fc04b520b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f19a839e-5337-4892-acdd-b1a4e11af9fd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f19a839e-5337-4892-acdd-b1a4e11af9fd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3fee8b6b-7195-450c-9854-b309edb7283d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3fee8b6b-7195-450c-9854-b309edb7283d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '500e2bce-799e-486f-bfc9-03bc6bdb75d9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '500e2bce-799e-486f-bfc9-03bc6bdb75d9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '892da64e-9662-4fad-9bf0-f7b5735370d4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '892da64e-9662-4fad-9bf0-f7b5735370d4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'c245d55a-a1da-4138-aded-1846ad113d7c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'c245d55a-a1da-4138-aded-1846ad113d7c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '06b00759-5270-4458-bc40-3b260fc86bf7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '06b00759-5270-4458-bc40-3b260fc86bf7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '09ec0e6e-2c2b-44e7-8f2b-86be0fdd6b01' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '09ec0e6e-2c2b-44e7-8f2b-86be0fdd6b01' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0a25b1bc-0834-4cb9-a043-2432738ea864' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0a25b1bc-0834-4cb9-a043-2432738ea864' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0e1c876e-2f14-4730-8d7f-86a34bc99e27' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0e1c876e-2f14-4730-8d7f-86a34bc99e27' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '187a6a29-5960-4514-8f70-e91f20ce9634' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '187a6a29-5960-4514-8f70-e91f20ce9634' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '34607c05-b971-4621-b0c0-5e1f1ea4e1bd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '34607c05-b971-4621-b0c0-5e1f1ea4e1bd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '387c29e4-27c6-4a69-95c7-1ba192d8031a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '387c29e4-27c6-4a69-95c7-1ba192d8031a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4204939f-8934-4f83-8b44-810bb6208cd0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4204939f-8934-4f83-8b44-810bb6208cd0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4da331ad-39e8-4460-a591-f310ca6e960f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4da331ad-39e8-4460-a591-f310ca6e960f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '70a0b540-10e4-47d8-bb11-3993f2ac48f3' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '70a0b540-10e4-47d8-bb11-3993f2ac48f3' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '77fcf210-6896-4c50-bf53-765148807907' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '77fcf210-6896-4c50-bf53-765148807907' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8035a4de-6a10-4ae2-8e99-df7241cc241e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8035a4de-6a10-4ae2-8e99-df7241cc241e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8623e240-29b1-4582-bc57-100c17990595' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8623e240-29b1-4582-bc57-100c17990595' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9260bb09-88f3-4e07-adee-5bbda5810617' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9260bb09-88f3-4e07-adee-5bbda5810617' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9577f103-cbde-4c87-9b8e-fa3b5bf3da35' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9577f103-cbde-4c87-9b8e-fa3b5bf3da35' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a456684f-7444-47d2-9e78-1b63760795bf' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a456684f-7444-47d2-9e78-1b63760795bf' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b1c4cc9f-b342-47ba-9468-20d4c761ece1' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b1c4cc9f-b342-47ba-9468-20d4c761ece1' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'cec82e2c-428f-44ce-ab1d-71ad8ee6c1c0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'cec82e2c-428f-44ce-ab1d-71ad8ee6c1c0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd21ca51c-99ad-4d51-91a6-d6e4dbeb4d0c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd21ca51c-99ad-4d51-91a6-d6e4dbeb4d0c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd5b67fff-ea0e-453c-a45e-16c70528c08d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd5b67fff-ea0e-453c-a45e-16c70528c08d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e9d840b1-1008-4702-9a71-58cc09d5d6ee' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e9d840b1-1008-4702-9a71-58cc09d5d6ee' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '00839b8c-608c-481c-99bb-7b7780576a98' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '00839b8c-608c-481c-99bb-7b7780576a98' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0e348011-3654-4b59-947b-a7df97184700' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0e348011-3654-4b59-947b-a7df97184700' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '130a1c55-6846-49e9-a36d-811cd6fd992e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '130a1c55-6846-49e9-a36d-811cd6fd992e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4c875e7b-beac-4145-8d21-799688f4b6c5' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4c875e7b-beac-4145-8d21-799688f4b6c5' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '73565c09-da86-400f-993e-d25adcb757df' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '73565c09-da86-400f-993e-d25adcb757df' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '78b86537-04f1-4aaa-a2e1-98b791d2824e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '78b86537-04f1-4aaa-a2e1-98b791d2824e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '953b0912-3c54-47d1-9dad-cb207be63aae' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '953b0912-3c54-47d1-9dad-cb207be63aae' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b15dc192-6f59-4bdb-bf3f-3a2b91e5cb99' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b15dc192-6f59-4bdb-bf3f-3a2b91e5cb99' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'cc1f64cf-0d4a-4a47-b2a6-13d42eb60269' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'cc1f64cf-0d4a-4a47-b2a6-13d42eb60269' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd369f3f1-56e8-410b-941b-d4e34d5cd66b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd369f3f1-56e8-410b-941b-d4e34d5cd66b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd61f9bf3-a685-4857-9d69-94ab34fad0c7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd61f9bf3-a685-4857-9d69-94ab34fad0c7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'df0a2280-99e2-49c7-ad30-094662773c0d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'df0a2280-99e2-49c7-ad30-094662773c0d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e0c97a5f-0fab-445e-bdc5-6f77f386f78d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e0c97a5f-0fab-445e-bdc5-6f77f386f78d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e2a9c8de-0d16-4819-a382-00ca941b3a68' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e2a9c8de-0d16-4819-a382-00ca941b3a68' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e61e2e29-e690-470e-9ae5-d9d9e0a11909' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e61e2e29-e690-470e-9ae5-d9d9e0a11909' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'eb4ce7c1-2599-4560-b90e-c2ef412a761a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'eb4ce7c1-2599-4560-b90e-c2ef412a761a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fe87f3d2-0183-4709-bceb-0c4815c65971' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fe87f3d2-0183-4709-bceb-0c4815c65971' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6c7c774a-66aa-48f5-b303-597a634afb75' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6c7c774a-66aa-48f5-b303-597a634afb75' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8eeae75d-9e56-4265-98d2-2405142e6a4e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8eeae75d-9e56-4265-98d2-2405142e6a4e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9909cffd-7b0b-4efe-9fc6-f993b153e677' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9909cffd-7b0b-4efe-9fc6-f993b153e677' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'bc56c91c-706b-4a06-ac90-9306df110da4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'bc56c91c-706b-4a06-ac90-9306df110da4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'dd863cac-02b4-45e4-8b0c-36de192eac65' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'dd863cac-02b4-45e4-8b0c-36de192eac65' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '12d97281-de06-4c48-87a2-05a546276e8f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '12d97281-de06-4c48-87a2-05a546276e8f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '337c4c57-4401-44a2-94ef-ab37ea917c49' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '337c4c57-4401-44a2-94ef-ab37ea917c49' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '840d3032-5c4a-4b2e-8711-aa79c539f7c7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '840d3032-5c4a-4b2e-8711-aa79c539f7c7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '91b33dc3-3e81-4047-a3bd-4d0fee003f0f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '91b33dc3-3e81-4047-a3bd-4d0fee003f0f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e6fbeae3-d9e0-4444-b33d-b2ad0a09d2ad' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e6fbeae3-d9e0-4444-b33d-b2ad0a09d2ad' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f40d0ee2-7e0c-436c-b92e-787d10469c3c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f40d0ee2-7e0c-436c-b92e-787d10469c3c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '22d4646d-5061-429f-81f8-908b70d0d8b5' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '22d4646d-5061-429f-81f8-908b70d0d8b5' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'afd316a0-6254-42d2-b82b-014463633daa' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'afd316a0-6254-42d2-b82b-014463633daa' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '08dab9ea-a078-431f-8772-c35816bcb2ae' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '08dab9ea-a078-431f-8772-c35816bcb2ae' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0d0ea808-d4de-4152-8669-ec7f033a788b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0d0ea808-d4de-4152-8669-ec7f033a788b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1b96b15c-f373-45ec-a171-e36354741dbd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1b96b15c-f373-45ec-a171-e36354741dbd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '20ab1a75-28fd-4f00-ae27-a4a66d5df9b6' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '20ab1a75-28fd-4f00-ae27-a4a66d5df9b6' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2253d69a-39a9-49a8-81e9-634eeac8bd58' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2253d69a-39a9-49a8-81e9-634eeac8bd58' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '31656b0a-af96-4b2a-ab26-ac9917349ddd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '31656b0a-af96-4b2a-ab26-ac9917349ddd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '45a578a6-02de-4719-8109-4738c46a39fe' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '45a578a6-02de-4719-8109-4738c46a39fe' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '54992b7d-607e-46ba-b0df-3d56837fc9c8' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '54992b7d-607e-46ba-b0df-3d56837fc9c8' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '55bcd7c4-2a33-4d06-982c-7b772e3d1cff' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '55bcd7c4-2a33-4d06-982c-7b772e3d1cff' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5be6adbc-fe53-4b2b-ad8d-50d38ea32656' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5be6adbc-fe53-4b2b-ad8d-50d38ea32656' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5cc848bf-e363-4565-b845-fb84893c679a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5cc848bf-e363-4565-b845-fb84893c679a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6174200b-640b-4c20-bf1b-5a6dc4cc7269' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6174200b-640b-4c20-bf1b-5a6dc4cc7269' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '63a2e11a-4b48-42b3-bdc2-b59a3a03d15f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '63a2e11a-4b48-42b3-bdc2-b59a3a03d15f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '84ee2afc-1325-4ec7-b20d-c0ff5efbeee4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '84ee2afc-1325-4ec7-b20d-c0ff5efbeee4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '91c03c0d-29ea-457f-b2eb-b126d6369658' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '91c03c0d-29ea-457f-b2eb-b126d6369658' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '99aa2fb7-ee1b-4fe9-9534-d0ae9faf939a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '99aa2fb7-ee1b-4fe9-9534-d0ae9faf939a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a46e398a-c14b-4fb9-b496-c7c8eb8f93ff' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a46e398a-c14b-4fb9-b496-c7c8eb8f93ff' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a8a051dc-9db1-4544-8f5f-927248003f60' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a8a051dc-9db1-4544-8f5f-927248003f60' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b17f0a2a-24a5-4f67-b468-cbe1e4c33214' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b17f0a2a-24a5-4f67-b468-cbe1e4c33214' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'bc70be4f-5a2b-41d0-b704-991edba65b24' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'bc70be4f-5a2b-41d0-b704-991edba65b24' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'c7861005-c2cd-43b3-b94e-b1a14244a76b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'c7861005-c2cd-43b3-b94e-b1a14244a76b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd811e930-3bb4-43b5-87e7-b9b2a2932119' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd811e930-3bb4-43b5-87e7-b9b2a2932119' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f2187999-fe5b-479b-8fb1-40e99e04fff1' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f2187999-fe5b-479b-8fb1-40e99e04fff1' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '061a8eb9-9a07-405d-af3a-65e36a6f1a99' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '061a8eb9-9a07-405d-af3a-65e36a6f1a99' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '167f77e8-0c37-47cb-9559-6d8b5488d8e0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '167f77e8-0c37-47cb-9559-6d8b5488d8e0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '19e68753-6dee-4fc2-9515-2c97cc900f69' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '19e68753-6dee-4fc2-9515-2c97cc900f69' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1b23e47c-6d80-4347-8e9f-5c1f0893798c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1b23e47c-6d80-4347-8e9f-5c1f0893798c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1d616134-cafd-413c-88e7-0b704ef9611d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1d616134-cafd-413c-88e7-0b704ef9611d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2561bd04-4cb9-4f01-bd25-93a8bddb9787' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2561bd04-4cb9-4f01-bd25-93a8bddb9787' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2f821e6e-49e5-4d1e-850b-c15fac83f29d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2f821e6e-49e5-4d1e-850b-c15fac83f29d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '800eea6f-ff7c-49c1-91e3-7ce49b4346b9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '800eea6f-ff7c-49c1-91e3-7ce49b4346b9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '800eea6f-ff7c-49c1-91e3-7ce49b4346b9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '800eea6f-ff7c-49c1-91e3-7ce49b4346b9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '99dff361-1fdf-4db2-829b-c5c5b24807cc' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '99dff361-1fdf-4db2-829b-c5c5b24807cc' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9c85894d-aef4-48e2-b59f-2c19f488c737' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9c85894d-aef4-48e2-b59f-2c19f488c737' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a2b94775-adb8-4720-80be-e4240a3f858e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a2b94775-adb8-4720-80be-e4240a3f858e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a6e28005-a026-4e57-9448-f189fdd8cdec' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a6e28005-a026-4e57-9448-f189fdd8cdec' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a7226d62-7bd6-4677-a217-431b10574d27' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a7226d62-7bd6-4677-a217-431b10574d27' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a72d063a-1d77-4bd0-9c6d-8387bd798c1b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a72d063a-1d77-4bd0-9c6d-8387bd798c1b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b065e644-f633-4cc4-b8d2-b4da96467e1b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b065e644-f633-4cc4-b8d2-b4da96467e1b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b5e3534e-99dc-4a20-a001-6743cedc5205' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b5e3534e-99dc-4a20-a001-6743cedc5205' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ba688526-7744-4d23-a734-ef615a7fc4b0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ba688526-7744-4d23-a734-ef615a7fc4b0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'bb82b218-ea95-4218-ba15-264ebed32c3a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'bb82b218-ea95-4218-ba15-264ebed32c3a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'bc971d72-51ef-43f6-b8aa-f40001db05ce' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'bc971d72-51ef-43f6-b8aa-f40001db05ce' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'bf6951ff-0d78-42a3-9ab0-a497b6b1c7e2' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'bf6951ff-0d78-42a3-9ab0-a497b6b1c7e2' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'bfc5578e-6698-4ea5-9d5f-ca7bf7e5d14e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'bfc5578e-6698-4ea5-9d5f-ca7bf7e5d14e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'c5de4603-4634-40c1-ac3f-298321d972bc' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'c5de4603-4634-40c1-ac3f-298321d972bc' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5ea68158-73c5-4d84-9746-9eaa797fc579' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5ea68158-73c5-4d84-9746-9eaa797fc579' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5ea68158-73c5-4d84-9746-9eaa797fc579' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5ea68158-73c5-4d84-9746-9eaa797fc579' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '62415966-752b-44c6-a3d0-65b25c4f440f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '62415966-752b-44c6-a3d0-65b25c4f440f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '62415966-752b-44c6-a3d0-65b25c4f440f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '62415966-752b-44c6-a3d0-65b25c4f440f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '666e6f65-fe43-4bd3-ae07-5ca26a877f91' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '666e6f65-fe43-4bd3-ae07-5ca26a877f91' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '70becc83-4146-451d-956c-a81a5a570101' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '70becc83-4146-451d-956c-a81a5a570101' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '7b39558d-2007-4059-bfaf-1ef4751101c8' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '7b39558d-2007-4059-bfaf-1ef4751101c8' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '81e50d65-26dc-4a17-8f6b-d92e36f7ac98' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '81e50d65-26dc-4a17-8f6b-d92e36f7ac98' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '83406db3-6d30-40f4-a779-d7e0dfd4226c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '83406db3-6d30-40f4-a779-d7e0dfd4226c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3736f661-c0db-425a-91f5-8fa4344cb868' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3736f661-c0db-425a-91f5-8fa4344cb868' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3ef3ccb0-b0ad-4a0c-bdeb-4362fcc01193' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3ef3ccb0-b0ad-4a0c-bdeb-4362fcc01193' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '440f2830-4ac4-455e-b638-a0e13b019d8a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '440f2830-4ac4-455e-b638-a0e13b019d8a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4457bd32-6973-420e-b6e1-04d9f78a53a4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4457bd32-6973-420e-b6e1-04d9f78a53a4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4586885a-ccd4-4f1e-99ca-6c2f63e715aa' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4586885a-ccd4-4f1e-99ca-6c2f63e715aa' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4790e4a5-a13f-4a4a-9024-1baf51ecbeaa' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4790e4a5-a13f-4a4a-9024-1baf51ecbeaa' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4ec99523-575b-4cc7-ad47-a3008a776234' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4ec99523-575b-4cc7-ad47-a3008a776234' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4fd0a348-3170-4234-b966-a77b24de3dd3' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4fd0a348-3170-4234-b966-a77b24de3dd3' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5d11c589-fa9a-43e8-81dc-e0f1755aab2f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5d11c589-fa9a-43e8-81dc-e0f1755aab2f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6127be45-ea31-45f3-9ae3-27eb041df303' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6127be45-ea31-45f3-9ae3-27eb041df303' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6a8855c2-eb6d-47cb-a1fe-627f13f7425d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6a8855c2-eb6d-47cb-a1fe-627f13f7425d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6db3b387-741a-4659-86c0-735b246e4a99' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6db3b387-741a-4659-86c0-735b246e4a99' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '793513ce-ff46-48fb-9dc7-4e5cace40e71' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '793513ce-ff46-48fb-9dc7-4e5cace40e71' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '7abd2c4d-caf8-4f5b-97d1-6557005de1a3' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '7abd2c4d-caf8-4f5b-97d1-6557005de1a3' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8813f674-196a-4d86-ba25-e4e6cb20ce7e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8813f674-196a-4d86-ba25-e4e6cb20ce7e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8fa02e98-5566-4dce-88c1-f2f047ab1a25' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8fa02e98-5566-4dce-88c1-f2f047ab1a25' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a516efa4-a3d2-4aeb-9e59-e2244d1c64a0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a516efa4-a3d2-4aeb-9e59-e2244d1c64a0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a77a8017-fe4f-416e-8859-7575436d0eca' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a77a8017-fe4f-416e-8859-7575436d0eca' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ba555859-618a-42f1-b2d5-0f98b84b2ef3' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ba555859-618a-42f1-b2d5-0f98b84b2ef3' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e441f066-962e-4fcb-a848-4b0a20878be0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e441f066-962e-4fcb-a848-4b0a20878be0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f50191f9-aec2-4c9b-b950-114c6be60817' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f50191f9-aec2-4c9b-b950-114c6be60817' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fb3e6267-d66f-4100-88ef-a36d878e2e20' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fb3e6267-d66f-4100-88ef-a36d878e2e20' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fbb9cb0e-6c6b-4361-bbec-71b42fc1aa28' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fbb9cb0e-6c6b-4361-bbec-71b42fc1aa28' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '037c4772-bd0e-43d6-bd6c-61b9c7578aee' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '037c4772-bd0e-43d6-bd6c-61b9c7578aee' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '144a23d6-9962-4c16-b432-ea152c6ce0d9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '144a23d6-9962-4c16-b432-ea152c6ce0d9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '19233cc3-b4bf-484b-a989-edf93e377b59' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '19233cc3-b4bf-484b-a989-edf93e377b59' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '25edea32-5ee6-4ff5-bbf4-3407672c761c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '25edea32-5ee6-4ff5-bbf4-3407672c761c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2d5d7448-ada4-43f0-bbec-3e1aeed2d346' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2d5d7448-ada4-43f0-bbec-3e1aeed2d346' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2da9a963-fb56-49d6-a7c2-be109ff78e38' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2da9a963-fb56-49d6-a7c2-be109ff78e38' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3450f220-de4b-4f30-8e2b-917faa0b956a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3450f220-de4b-4f30-8e2b-917faa0b956a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '350119ed-f708-4134-849b-a37cf4328b9a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '350119ed-f708-4134-849b-a37cf4328b9a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '366dd89e-3550-4020-b253-bdd68db37eb7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '366dd89e-3550-4020-b253-bdd68db37eb7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4025ea60-18b6-4f71-b0a8-ae453d863ffa' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4025ea60-18b6-4f71-b0a8-ae453d863ffa' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4d67d920-5671-49cc-94be-d06f403dbdfb' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4d67d920-5671-49cc-94be-d06f403dbdfb' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '52ac4ca7-98b1-40a0-9945-dac86866250e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '52ac4ca7-98b1-40a0-9945-dac86866250e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6225183f-ad62-4ca0-883a-b2e1479f0102' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6225183f-ad62-4ca0-883a-b2e1479f0102' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '65b992dd-72c3-4cd9-b68a-51acdd0d3db7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '65b992dd-72c3-4cd9-b68a-51acdd0d3db7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '85a67a1e-6cf0-4b9b-a33a-c7a040841e4d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '85a67a1e-6cf0-4b9b-a33a-c7a040841e4d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8d457821-b4f6-4d3b-9534-0accff80140b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8d457821-b4f6-4d3b-9534-0accff80140b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '96bd36c0-f66f-4c4e-87c4-406ca66ac701' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '96bd36c0-f66f-4c4e-87c4-406ca66ac701' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '99522010-6fcd-4945-9a41-0f0d8056f9a9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '99522010-6fcd-4945-9a41-0f0d8056f9a9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a655da1b-d24e-4537-8e0c-9dfa8d62c876' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a655da1b-d24e-4537-8e0c-9dfa8d62c876' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a6e99745-8d83-4353-9391-d50f246f1ad0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a6e99745-8d83-4353-9391-d50f246f1ad0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a79280be-fefa-4171-b7b7-da5e3d27f476' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a79280be-fefa-4171-b7b7-da5e3d27f476' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'aad6cf6a-16de-479e-9ea4-0b031d4f8be9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'aad6cf6a-16de-479e-9ea4-0b031d4f8be9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ab3be222-6487-4acb-a33f-4a0ce843b240' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ab3be222-6487-4acb-a33f-4a0ce843b240' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b56ddd94-21ed-4c04-a0af-c40d65304618' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b56ddd94-21ed-4c04-a0af-c40d65304618' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'bc8a6edf-9597-483c-b301-a4198b877585' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'bc8a6edf-9597-483c-b301-a4198b877585' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'c2985c96-a62b-486d-9721-04e49f0655bc' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'c2985c96-a62b-486d-9721-04e49f0655bc' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd5ca48af-5774-4133-9d60-a66d122bcac7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd5ca48af-5774-4133-9d60-a66d122bcac7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd77c0a9e-eb62-46e4-aca0-0ca39eb4cac7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd77c0a9e-eb62-46e4-aca0-0ca39eb4cac7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'dc23ff5c-2208-42e5-8ba4-3b8e6d28a44b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'dc23ff5c-2208-42e5-8ba4-3b8e6d28a44b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e2ee6d2d-c365-4f5b-913c-457e07652c2f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e2ee6d2d-c365-4f5b-913c-457e07652c2f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e7d0b006-b5ba-4cd8-9026-4c53ba5886aa' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e7d0b006-b5ba-4cd8-9026-4c53ba5886aa' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'eb55a604-30a7-410d-9d21-84a702f6023e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'eb55a604-30a7-410d-9d21-84a702f6023e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ef718ea6-259c-487f-86bc-0fc4ddd8006e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ef718ea6-259c-487f-86bc-0fc4ddd8006e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f660ad49-7621-4727-8411-8d68be9eb980' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f660ad49-7621-4727-8411-8d68be9eb980' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0073a96a-72d7-48db-be2f-4cb37d84d91e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0073a96a-72d7-48db-be2f-4cb37d84d91e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1a555df5-157d-4181-9f99-dc20a8b872cd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1a555df5-157d-4181-9f99-dc20a8b872cd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '20ee34a2-9d55-4236-aa56-439efd1a3952' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '20ee34a2-9d55-4236-aa56-439efd1a3952' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '22caf02b-0a65-487e-a0f6-9d90fe4a8520' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '22caf02b-0a65-487e-a0f6-9d90fe4a8520' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3a15881e-f3f5-478b-9394-8b42e54639a4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3a15881e-f3f5-478b-9394-8b42e54639a4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3b4b84e4-3291-4f3c-aa3a-9e366e5f7fa1' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3b4b84e4-3291-4f3c-aa3a-9e366e5f7fa1' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5d57d523-e945-4b47-ac2b-6e497488f0d0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5d57d523-e945-4b47-ac2b-6e497488f0d0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '619381e5-cbe2-414d-a4b8-530ddba99936' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '619381e5-cbe2-414d-a4b8-530ddba99936' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6660e79b-13f3-4665-b51c-31711dda98b1' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6660e79b-13f3-4665-b51c-31711dda98b1' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '69b28717-4582-45e8-a010-0c63800a12da' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '69b28717-4582-45e8-a010-0c63800a12da' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6b995dc5-2a59-4155-b725-67bc2101f07e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6b995dc5-2a59-4155-b725-67bc2101f07e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '738a6ba8-0ee0-4050-8eda-f59144dbf075' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '738a6ba8-0ee0-4050-8eda-f59144dbf075' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '73d0d03d-74cd-4f75-9329-d421e07d105c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '73d0d03d-74cd-4f75-9329-d421e07d105c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '7fad5c32-43bb-4973-a645-35337c86a9e0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '7fad5c32-43bb-4973-a645-35337c86a9e0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8d0e3e20-745b-4ba2-9e8f-d76740845b75' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8d0e3e20-745b-4ba2-9e8f-d76740845b75' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '93ed5a29-684f-4554-a439-4f8b52a4ef70' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '93ed5a29-684f-4554-a439-4f8b52a4ef70' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '99e13222-e0fb-493e-bccc-163bdeb65ad7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '99e13222-e0fb-493e-bccc-163bdeb65ad7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'abd6e169-df6c-4668-9759-8f8e6413d65b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'abd6e169-df6c-4668-9759-8f8e6413d65b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'bb151539-9306-48a7-82da-879a301ee068' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'bb151539-9306-48a7-82da-879a301ee068' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'bc733b02-2cf5-4a19-9f74-f89f22360d91' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'bc733b02-2cf5-4a19-9f74-f89f22360d91' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'c101870e-5f5d-4e0f-82cf-ec845c102cfe' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'c101870e-5f5d-4e0f-82cf-ec845c102cfe' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'c6488990-96d2-40ed-bc2b-730b42414de3' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'c6488990-96d2-40ed-bc2b-730b42414de3' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'cfce062b-1b7f-424e-8cfc-9d80ee0b52af' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'cfce062b-1b7f-424e-8cfc-9d80ee0b52af' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ddd4cffe-e4dd-4407-a6c1-14741c9e9db4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ddd4cffe-e4dd-4407-a6c1-14741c9e9db4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'de044e49-bccf-4bb5-900e-955a2883e5d6' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'de044e49-bccf-4bb5-900e-955a2883e5d6' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e32bf8cf-e116-400c-8097-7961a73acfda' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e32bf8cf-e116-400c-8097-7961a73acfda' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e4cd3e8b-9467-46e6-9764-9d5e032cab75' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e4cd3e8b-9467-46e6-9764-9d5e032cab75' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fd053e3d-560b-45fe-886e-c140648f0eb3' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fd053e3d-560b-45fe-886e-c140648f0eb3' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2d1805bc-4800-42b7-9525-34e079d33e2c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2d1805bc-4800-42b7-9525-34e079d33e2c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '31d9908d-8953-451d-8f8f-4f37aac9ab6d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '31d9908d-8953-451d-8f8f-4f37aac9ab6d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5eb53834-4502-419f-a7a7-fb99c03eb099' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5eb53834-4502-419f-a7a7-fb99c03eb099' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6355659e-1337-4517-a7bf-8d06a08a4873' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6355659e-1337-4517-a7bf-8d06a08a4873' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '70806f5b-6ba4-419f-8e37-439879d3c7a5' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '70806f5b-6ba4-419f-8e37-439879d3c7a5' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '80c742de-d8a4-4c3f-8f29-0e0a3b8d4700' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '80c742de-d8a4-4c3f-8f29-0e0a3b8d4700' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8334618f-e7f2-4a31-a077-fd93862dcef7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8334618f-e7f2-4a31-a077-fd93862dcef7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8fc207b3-23bc-4619-a3af-b3e29773b45d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8fc207b3-23bc-4619-a3af-b3e29773b45d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b1dc5b1f-7c54-4f8d-b660-9081a7adea11' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b1dc5b1f-7c54-4f8d-b660-9081a7adea11' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'c43fde81-25c8-4754-877e-077540e0176f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'c43fde81-25c8-4754-877e-077540e0176f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'c688cf0f-60d2-400c-8e12-e554de98a614' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'c688cf0f-60d2-400c-8e12-e554de98a614' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f00dd3e3-6019-4219-b261-1cb7b1414cc1' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f00dd3e3-6019-4219-b261-1cb7b1414cc1' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f700b4ad-1b61-456a-9522-ac149c910dba' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f700b4ad-1b61-456a-9522-ac149c910dba' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f841b380-19cc-4af9-a5d5-6df5b72c4994' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f841b380-19cc-4af9-a5d5-6df5b72c4994' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fa55a8fd-d95d-4a5b-9cba-42cd5a0ae19d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fa55a8fd-d95d-4a5b-9cba-42cd5a0ae19d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fd48c9a2-e5b0-4ca9-8d59-8a374430e173' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fd48c9a2-e5b0-4ca9-8d59-8a374430e173' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '024f5060-2925-4206-9e26-e06b9a4c0a90' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '024f5060-2925-4206-9e26-e06b9a4c0a90' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '04b6661b-720a-4c50-ad1f-de046e9aba9d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '04b6661b-720a-4c50-ad1f-de046e9aba9d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '051a53d8-7b21-4115-889e-b0a408e7c963' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '051a53d8-7b21-4115-889e-b0a408e7c963' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '13b977e4-8731-4778-b7bb-eab4a6365516' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '13b977e4-8731-4778-b7bb-eab4a6365516' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '165ad268-cc0b-41e7-ab7c-e951016f9cd5' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '165ad268-cc0b-41e7-ab7c-e951016f9cd5' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1cce42a1-4378-474e-ba9e-07005f5cfb24' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1cce42a1-4378-474e-ba9e-07005f5cfb24' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '27789332-1421-4788-a715-39205d9bcdc7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '27789332-1421-4788-a715-39205d9bcdc7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '28c8360c-b54f-4cd4-86c2-0754b7a9c931' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '28c8360c-b54f-4cd4-86c2-0754b7a9c931' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '293cafa8-e292-4f66-8dba-0c30198fbe83' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '293cafa8-e292-4f66-8dba-0c30198fbe83' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2e93f5bc-b144-4398-a511-e5b5bf404bb0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2e93f5bc-b144-4398-a511-e5b5bf404bb0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '397f766d-1509-46c6-bb26-281291482f95' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '397f766d-1509-46c6-bb26-281291482f95' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3b7f1331-0f69-4252-95b3-1e5709d8ef56' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3b7f1331-0f69-4252-95b3-1e5709d8ef56' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3bdf1454-3ad7-48a8-9648-df85c1af28db' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3bdf1454-3ad7-48a8-9648-df85c1af28db' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '44299758-946d-4583-8fe4-6dd25d27fabb' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '44299758-946d-4583-8fe4-6dd25d27fabb' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '48168d29-e9b4-4ad5-8eb8-63194262cd44' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '48168d29-e9b4-4ad5-8eb8-63194262cd44' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5377a071-7262-467e-8dfe-c83ec310d8c3' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5377a071-7262-467e-8dfe-c83ec310d8c3' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '54462f67-a910-48b1-90e0-071741ddad6a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '54462f67-a910-48b1-90e0-071741ddad6a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '569b0e0a-f028-447c-9216-5a4d3a393734' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '569b0e0a-f028-447c-9216-5a4d3a393734' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5b3efc53-d3f3-41a7-9b59-7b993abb2020' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5b3efc53-d3f3-41a7-9b59-7b993abb2020' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '61b5c68c-0008-4711-bb3b-cc3d3f43d288' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '61b5c68c-0008-4711-bb3b-cc3d3f43d288' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '62bd8b8e-9a62-433c-b2cf-fbbf9c02562e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '62bd8b8e-9a62-433c-b2cf-fbbf9c02562e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '659660fe-6ea7-4590-9773-8338797a0c22' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '659660fe-6ea7-4590-9773-8338797a0c22' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6852ccd2-2ffc-4e1e-9921-a8af79b2427b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6852ccd2-2ffc-4e1e-9921-a8af79b2427b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '7f7f6e77-2c71-4b69-8256-b38894ca7e96' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '7f7f6e77-2c71-4b69-8256-b38894ca7e96' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '80002ea3-d07b-4101-bfd3-7c5d6e18bde9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '80002ea3-d07b-4101-bfd3-7c5d6e18bde9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '86ec52fc-e55c-4a53-b44f-c20027f3d7b6' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '86ec52fc-e55c-4a53-b44f-c20027f3d7b6' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8c1d81db-dc8f-481a-8fbd-7a832fbcf0de' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8c1d81db-dc8f-481a-8fbd-7a832fbcf0de' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8e18473f-f957-42d3-9e85-355f2cf4a59a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8e18473f-f957-42d3-9e85-355f2cf4a59a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '906b42e1-9f75-43e7-b628-4f47fe68d64c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '906b42e1-9f75-43e7-b628-4f47fe68d64c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '92e88cfb-07a3-4a92-a2fe-d43019312bd8' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '92e88cfb-07a3-4a92-a2fe-d43019312bd8' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9ef4e86f-e5a6-453a-9858-a66c053dde8b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9ef4e86f-e5a6-453a-9858-a66c053dde8b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a9bda2c4-b7f0-4ce2-adb7-3602e419fac1' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a9bda2c4-b7f0-4ce2-adb7-3602e419fac1' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'aa2773ab-0e27-4ccb-95b6-846039921220' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'aa2773ab-0e27-4ccb-95b6-846039921220' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'af302496-2e3e-4872-be16-e93172316aac' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'af302496-2e3e-4872-be16-e93172316aac' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b22cad41-1a0a-4645-96b6-6f12603248ba' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b22cad41-1a0a-4645-96b6-6f12603248ba' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'c592c83e-e734-478f-ba0d-622ef852cdfb' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'c592c83e-e734-478f-ba0d-622ef852cdfb' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'cdbd6f18-dc3b-4bdb-bb4d-8b8310f34a14' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'cdbd6f18-dc3b-4bdb-bb4d-8b8310f34a14' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ce93eb3b-a22f-415e-9f7d-916ce0e7b5ff' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ce93eb3b-a22f-415e-9f7d-916ce0e7b5ff' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd11aaadb-0317-4d91-8ac7-3b9ada783f4d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd11aaadb-0317-4d91-8ac7-3b9ada783f4d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd211e192-d9cf-4988-80b1-81ef89fde4d5' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd211e192-d9cf-4988-80b1-81ef89fde4d5' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ef980985-2cad-4b09-b510-9de9935d3c15' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ef980985-2cad-4b09-b510-9de9935d3c15' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f2146c05-d29e-4a95-b0dc-31964f263980' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f2146c05-d29e-4a95-b0dc-31964f263980' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f4a7e258-5f47-4f96-8f36-f9e3159515fc' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f4a7e258-5f47-4f96-8f36-f9e3159515fc' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '008f1313-109a-411b-a148-71c34c1e6d1a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '008f1313-109a-411b-a148-71c34c1e6d1a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '02285919-3310-4a60-ad41-c927e8420443' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '02285919-3310-4a60-ad41-c927e8420443' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '065e9573-4e6d-4f52-8be8-8824f63aa792' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '065e9573-4e6d-4f52-8be8-8824f63aa792' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '09c0a832-5057-4341-8fac-c073a90919be' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '09c0a832-5057-4341-8fac-c073a90919be' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0a900f2d-e0ed-454b-b220-dd0ab3d772ca' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0a900f2d-e0ed-454b-b220-dd0ab3d772ca' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0bddaf20-2484-4148-9605-d773f9ddcb93' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0bddaf20-2484-4148-9605-d773f9ddcb93' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0c51ecc4-b2a5-470c-a386-84afbbe22dc9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0c51ecc4-b2a5-470c-a386-84afbbe22dc9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '12dd8f7a-75a5-4c2d-a9a2-c75f8e351a03' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '12dd8f7a-75a5-4c2d-a9a2-c75f8e351a03' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '145c8465-bf54-4093-97fc-692218ba6455' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '145c8465-bf54-4093-97fc-692218ba6455' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1535a75e-bf51-422d-924c-04846b271e36' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1535a75e-bf51-422d-924c-04846b271e36' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1d78cd91-3249-402d-9f61-9452ff557c87' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1d78cd91-3249-402d-9f61-9452ff557c87' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2a5dd32e-6445-4ddf-a976-54aceebf676b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2a5dd32e-6445-4ddf-a976-54aceebf676b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2c854a73-0637-42e9-b6f5-da9f87e669c8' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2c854a73-0637-42e9-b6f5-da9f87e669c8' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2e651d09-efc4-4273-bdd5-08987badd2e0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2e651d09-efc4-4273-bdd5-08987badd2e0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '312d7eff-45eb-450c-9245-953ee2d966ae' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '312d7eff-45eb-450c-9245-953ee2d966ae' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '32886da5-b7f8-4326-a25b-0c55b86c5bcc' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '32886da5-b7f8-4326-a25b-0c55b86c5bcc' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '34bbc4d1-a287-4ec2-b45d-cec806f06c0b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '34bbc4d1-a287-4ec2-b45d-cec806f06c0b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '39ee2c63-947b-4fb8-91a1-104a8cc9b08e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '39ee2c63-947b-4fb8-91a1-104a8cc9b08e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '39ee8a9c-1e2c-437f-b706-1271526fd298' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '39ee8a9c-1e2c-437f-b706-1271526fd298' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3d9b46d7-8e98-4373-a2f3-5b69c83603d8' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3d9b46d7-8e98-4373-a2f3-5b69c83603d8' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3ee86e36-6135-4bae-a4c0-9954cfaf8782' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3ee86e36-6135-4bae-a4c0-9954cfaf8782' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '518849b5-ab28-465e-a0a6-81ba90620bf1' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '518849b5-ab28-465e-a0a6-81ba90620bf1' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5655b4ef-8e1a-47d2-b360-6d5e5b05ddc9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5655b4ef-8e1a-47d2-b360-6d5e5b05ddc9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '56587ddc-386b-42c6-83e8-29922bb70f8e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '56587ddc-386b-42c6-83e8-29922bb70f8e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '575e10b8-b03c-4e46-857d-68e520c30613' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '575e10b8-b03c-4e46-857d-68e520c30613' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5ea68158-73c5-4d84-9746-9eaa797fc579' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5ea68158-73c5-4d84-9746-9eaa797fc579' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '62415966-752b-44c6-a3d0-65b25c4f440f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '62415966-752b-44c6-a3d0-65b25c4f440f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '666e6f65-fe43-4bd3-ae07-5ca26a877f91' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '666e6f65-fe43-4bd3-ae07-5ca26a877f91' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '70becc83-4146-451d-956c-a81a5a570101' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '70becc83-4146-451d-956c-a81a5a570101' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '7b39558d-2007-4059-bfaf-1ef4751101c8' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '7b39558d-2007-4059-bfaf-1ef4751101c8' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '81e50d65-26dc-4a17-8f6b-d92e36f7ac98' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '81e50d65-26dc-4a17-8f6b-d92e36f7ac98' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '83406db3-6d30-40f4-a779-d7e0dfd4226c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '83406db3-6d30-40f4-a779-d7e0dfd4226c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9653d5c6-783e-4e0d-96e8-daa2489d170c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9653d5c6-783e-4e0d-96e8-daa2489d170c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '983289fb-a5ae-40e9-9687-de951b98233f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '983289fb-a5ae-40e9-9687-de951b98233f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9a183e0c-91f0-4ecb-af24-edfd539d08ac' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9a183e0c-91f0-4ecb-af24-edfd539d08ac' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9ab93aed-ee4e-41c2-b485-5490f77e52c2' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9ab93aed-ee4e-41c2-b485-5490f77e52c2' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a1d24b41-a134-437d-b26a-75cbb8635fb9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a1d24b41-a134-437d-b26a-75cbb8635fb9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a64ecf1e-cb9a-4d0f-b962-46a5e8aedc06' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a64ecf1e-cb9a-4d0f-b962-46a5e8aedc06' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'aa761eb0-3314-4975-bf55-91b98504328e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'aa761eb0-3314-4975-bf55-91b98504328e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'afc8ec95-7937-4817-aa7d-b5327beeacf2' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'afc8ec95-7937-4817-aa7d-b5327beeacf2' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b8d81a2e-7686-4e1e-80b9-cddbc4105ff4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b8d81a2e-7686-4e1e-80b9-cddbc4105ff4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'c4b8fea3-74ad-446b-8ad5-1d0af16c6554' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'c4b8fea3-74ad-446b-8ad5-1d0af16c6554' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'cefd8fff-f53e-488d-803a-982dd40b8c95' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'cefd8fff-f53e-488d-803a-982dd40b8c95' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd48c176e-1d84-49c6-bc8b-c33ca0ab7fa2' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd48c176e-1d84-49c6-bc8b-c33ca0ab7fa2' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd81d434d-bdf1-44a2-b0f6-950ef8589366' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd81d434d-bdf1-44a2-b0f6-950ef8589366' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd9012963-0b10-427b-ae4f-7fe9f7097f4f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd9012963-0b10-427b-ae4f-7fe9f7097f4f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd9eba5ed-f189-497e-9449-72b1de661754' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd9eba5ed-f189-497e-9449-72b1de661754' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e4e5772c-85fc-4b82-b2cd-d0a679ee9b4e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e4e5772c-85fc-4b82-b2cd-d0a679ee9b4e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e7c40557-624c-4686-83fa-0044bd947ff5' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e7c40557-624c-4686-83fa-0044bd947ff5' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ffe78681-2873-4080-8574-eb699f0579e5' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ffe78681-2873-4080-8574-eb699f0579e5' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '04978b74-c939-4469-be4c-4e2f2969e5f4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '04978b74-c939-4469-be4c-4e2f2969e5f4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '271f60cc-e724-4b72-b09b-cd302ab41f51' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '271f60cc-e724-4b72-b09b-cd302ab41f51' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '47f9dc3c-1ac3-4df3-80d3-c6463f7857de' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '47f9dc3c-1ac3-4df3-80d3-c6463f7857de' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '58bb8d33-1f5a-4fb4-90b2-c95d19e20b96' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '58bb8d33-1f5a-4fb4-90b2-c95d19e20b96' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '76e6ea0f-fa38-4e6c-bf61-666ff3aefd83' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '76e6ea0f-fa38-4e6c-bf61-666ff3aefd83' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '7abd1613-831f-430b-8aa2-14f0e1538fb8' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '7abd1613-831f-430b-8aa2-14f0e1538fb8' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '86882799-6866-464d-b985-4fc5b3e5e804' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '86882799-6866-464d-b985-4fc5b3e5e804' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '900c5f4a-f9db-41e6-a145-9a5dfcb18908' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '900c5f4a-f9db-41e6-a145-9a5dfcb18908' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a1032f89-e100-474e-ba76-6d8c5a531b3f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a1032f89-e100-474e-ba76-6d8c5a531b3f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'c2ba4bb0-8a08-4238-9503-c6e4e45736c6' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'c2ba4bb0-8a08-4238-9503-c6e4e45736c6' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ec556c92-7fd1-4073-9a21-1b79d8d34d46' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ec556c92-7fd1-4073-9a21-1b79d8d34d46' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f6503d5d-c81a-47d9-9f29-fd7c885a8f5f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f6503d5d-c81a-47d9-9f29-fd7c885a8f5f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '227bf4b2-fcbf-498f-b3fe-c6330bd7bbd7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '227bf4b2-fcbf-498f-b3fe-c6330bd7bbd7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '25bd1f0c-91c9-4aa3-90df-c23ee475f29d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '25bd1f0c-91c9-4aa3-90df-c23ee475f29d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '43368072-ff7a-444b-a7a4-550ff5e57dff' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '43368072-ff7a-444b-a7a4-550ff5e57dff' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'baca4d75-0d49-4805-bda9-4137afbf1d75' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'baca4d75-0d49-4805-bda9-4137afbf1d75' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '06c2768b-b0c7-4097-ad0f-16c30d10e25e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '06c2768b-b0c7-4097-ad0f-16c30d10e25e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '06c2768b-b0c7-4097-ad0f-16c30d10e25e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '06c2768b-b0c7-4097-ad0f-16c30d10e25e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0df0cf9a-65f8-4204-a6a4-87a51a74df0d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0df0cf9a-65f8-4204-a6a4-87a51a74df0d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0df0cf9a-65f8-4204-a6a4-87a51a74df0d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0df0cf9a-65f8-4204-a6a4-87a51a74df0d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0e27fabb-1c4c-4593-ae28-9da7e828fc36' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0e27fabb-1c4c-4593-ae28-9da7e828fc36' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0e27fabb-1c4c-4593-ae28-9da7e828fc36' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0e27fabb-1c4c-4593-ae28-9da7e828fc36' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0f635518-5f57-42df-abd7-3d9fefa367de' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0f635518-5f57-42df-abd7-3d9fefa367de' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0f635518-5f57-42df-abd7-3d9fefa367de' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0f635518-5f57-42df-abd7-3d9fefa367de' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '149bb233-2bf5-483c-8b74-0c6b39d1dea5' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '149bb233-2bf5-483c-8b74-0c6b39d1dea5' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '149bb233-2bf5-483c-8b74-0c6b39d1dea5' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '149bb233-2bf5-483c-8b74-0c6b39d1dea5' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1b55bbcc-180a-48fb-9027-22533fdb2b6f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1b55bbcc-180a-48fb-9027-22533fdb2b6f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1b55bbcc-180a-48fb-9027-22533fdb2b6f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1b55bbcc-180a-48fb-9027-22533fdb2b6f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ef34a98e-423d-4f2e-b0ad-579f92df5479' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ef34a98e-423d-4f2e-b0ad-579f92df5479' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '14a6f747-9e7c-4ccf-a3dd-1baeaf0c249d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '14a6f747-9e7c-4ccf-a3dd-1baeaf0c249d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '391a8d7a-1902-46ac-be4d-5407aaaec81b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '391a8d7a-1902-46ac-be4d-5407aaaec81b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3caceb00-c51a-4ea2-ad0e-8d163ffd1fa1' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3caceb00-c51a-4ea2-ad0e-8d163ffd1fa1' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6d824f43-75c0-45e3-9f2c-b346713c0c7f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6d824f43-75c0-45e3-9f2c-b346713c0c7f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fa42e7c8-5421-432b-8236-8382f943c844' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fa42e7c8-5421-432b-8236-8382f943c844' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fcfb596e-4cbb-4456-a6b0-30d58a11f9bb' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fcfb596e-4cbb-4456-a6b0-30d58a11f9bb' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '07ee0661-01cf-41e4-9bc9-ce1d01b2d9e2' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '07ee0661-01cf-41e4-9bc9-ce1d01b2d9e2' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '13f25cb1-3ec0-41f4-96e6-9d9d20e6cc3c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '13f25cb1-3ec0-41f4-96e6-9d9d20e6cc3c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '18fe47e1-4a77-48d7-839c-cb0d54557ecb' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '18fe47e1-4a77-48d7-839c-cb0d54557ecb' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1ea62234-5ee6-4f6d-839e-080275bb0300' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1ea62234-5ee6-4f6d-839e-080275bb0300' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1eca0c94-e45f-4590-adda-6d678e86233e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1eca0c94-e45f-4590-adda-6d678e86233e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '25fbfed9-d41b-4db7-8ceb-f464fbedc5f1' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '25fbfed9-d41b-4db7-8ceb-f464fbedc5f1' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2b9313df-bf93-440d-bab8-0b5e6ab638ee' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2b9313df-bf93-440d-bab8-0b5e6ab638ee' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '338a0f6e-4711-4832-9b7d-3806d562e63b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '338a0f6e-4711-4832-9b7d-3806d562e63b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '659b968a-6c16-49fb-95f8-078cf6b8857d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '659b968a-6c16-49fb-95f8-078cf6b8857d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '701f5be6-9f9e-40a7-84f7-22de77728483' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '701f5be6-9f9e-40a7-84f7-22de77728483' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '71144710-3905-458d-beb5-08ecab100ff9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '71144710-3905-458d-beb5-08ecab100ff9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '762b023f-bac0-4bb1-bd4f-f2bbf1f4deec' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '762b023f-bac0-4bb1-bd4f-f2bbf1f4deec' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '7fdca5a7-7b04-409d-a1e3-dba928b4e2f0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '7fdca5a7-7b04-409d-a1e3-dba928b4e2f0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b531ef33-5302-4492-876c-ea1d97a1c39d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b531ef33-5302-4492-876c-ea1d97a1c39d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fb6226e9-12b8-44e7-b185-3067af0139a7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fb6226e9-12b8-44e7-b185-3067af0139a7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '02ce390d-2af5-4afa-afbe-a9605c1030cd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '02ce390d-2af5-4afa-afbe-a9605c1030cd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '06b03c28-c0ca-4f01-bc74-b57cd27cb5a8' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '06b03c28-c0ca-4f01-bc74-b57cd27cb5a8' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '09f288ca-c1f5-4044-b756-f708a27c21b4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '09f288ca-c1f5-4044-b756-f708a27c21b4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '126486c0-6a9d-4973-bc3f-5302272d6e20' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '126486c0-6a9d-4973-bc3f-5302272d6e20' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '196a712e-0521-46a5-b9c1-dfcb2eb0f3da' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '196a712e-0521-46a5-b9c1-dfcb2eb0f3da' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1f523068-16d0-491a-b65a-098e098e5cd2' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1f523068-16d0-491a-b65a-098e098e5cd2' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2e348748-ba03-4910-8d08-c10b84c68d3a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2e348748-ba03-4910-8d08-c10b84c68d3a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '325e043e-18a6-49ff-9c17-24f0a227a8ab' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '325e043e-18a6-49ff-9c17-24f0a227a8ab' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3314cf18-e9c4-49a0-890a-58d5d4f979b7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3314cf18-e9c4-49a0-890a-58d5d4f979b7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '35ab6f6c-c7b2-4c4c-90a3-a6f80746780a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '35ab6f6c-c7b2-4c4c-90a3-a6f80746780a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3ff99682-b14f-4c7e-916f-a63c19ba1dc4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3ff99682-b14f-4c7e-916f-a63c19ba1dc4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '40d1e971-18ae-4853-bf56-85240ee747c4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '40d1e971-18ae-4853-bf56-85240ee747c4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '474f4cf3-205a-488c-9c8e-224313d7e452' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '474f4cf3-205a-488c-9c8e-224313d7e452' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4ad106a6-a612-4d51-aa0b-f4195b33c9a0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4ad106a6-a612-4d51-aa0b-f4195b33c9a0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4ef177b1-981c-4164-9237-94ba7dfd85fa' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4ef177b1-981c-4164-9237-94ba7dfd85fa' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '568a9711-fa08-4a06-962d-ccc763b5140c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '568a9711-fa08-4a06-962d-ccc763b5140c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '574f4b79-43fa-43dd-9fa1-4046af5cd18d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '574f4b79-43fa-43dd-9fa1-4046af5cd18d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5c966c81-1d30-4b90-bcef-b119f951fd50' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5c966c81-1d30-4b90-bcef-b119f951fd50' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5d48317c-ce2e-424f-bcd6-0a059446c93c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5d48317c-ce2e-424f-bcd6-0a059446c93c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '639bcca5-5fb3-41c4-bde3-ae9ee5cabee8' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '639bcca5-5fb3-41c4-bde3-ae9ee5cabee8' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '692e2274-4d85-4ea3-9a86-418077911ee9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '692e2274-4d85-4ea3-9a86-418077911ee9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6f6bb1ae-9db9-445e-a3aa-8a4dbcbd3fea' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6f6bb1ae-9db9-445e-a3aa-8a4dbcbd3fea' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '733c87d9-3ef0-4750-9bb3-5deb1b923a16' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '733c87d9-3ef0-4750-9bb3-5deb1b923a16' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '74e7e589-cd0c-40fe-b14e-92ee00e531aa' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '74e7e589-cd0c-40fe-b14e-92ee00e531aa' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5eb53834-4502-419f-a7a7-fb99c03eb099' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5eb53834-4502-419f-a7a7-fb99c03eb099' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6355659e-1337-4517-a7bf-8d06a08a4873' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6355659e-1337-4517-a7bf-8d06a08a4873' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '80c742de-d8a4-4c3f-8f29-0e0a3b8d4700' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '80c742de-d8a4-4c3f-8f29-0e0a3b8d4700' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b1dc5b1f-7c54-4f8d-b660-9081a7adea11' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b1dc5b1f-7c54-4f8d-b660-9081a7adea11' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f841b380-19cc-4af9-a5d5-6df5b72c4994' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f841b380-19cc-4af9-a5d5-6df5b72c4994' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fa55a8fd-d95d-4a5b-9cba-42cd5a0ae19d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fa55a8fd-d95d-4a5b-9cba-42cd5a0ae19d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '024f5060-2925-4206-9e26-e06b9a4c0a90' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '024f5060-2925-4206-9e26-e06b9a4c0a90' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '04b6661b-720a-4c50-ad1f-de046e9aba9d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '04b6661b-720a-4c50-ad1f-de046e9aba9d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1cce42a1-4378-474e-ba9e-07005f5cfb24' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1cce42a1-4378-474e-ba9e-07005f5cfb24' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '28c8360c-b54f-4cd4-86c2-0754b7a9c931' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '28c8360c-b54f-4cd4-86c2-0754b7a9c931' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2e93f5bc-b144-4398-a511-e5b5bf404bb0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2e93f5bc-b144-4398-a511-e5b5bf404bb0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '397f766d-1509-46c6-bb26-281291482f95' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '397f766d-1509-46c6-bb26-281291482f95' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3bdf1454-3ad7-48a8-9648-df85c1af28db' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3bdf1454-3ad7-48a8-9648-df85c1af28db' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd247f3b6-408c-4e6b-a904-07e249221e1a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd247f3b6-408c-4e6b-a904-07e249221e1a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd4bfe615-55b6-40bb-9d34-08e0fbb95cb1' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd4bfe615-55b6-40bb-9d34-08e0fbb95cb1' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd5c6f788-f247-40f8-b55c-7e7c14717891' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd5c6f788-f247-40f8-b55c-7e7c14717891' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'dcbc313b-0a6a-47cb-9153-056016c396c2' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'dcbc313b-0a6a-47cb-9153-056016c396c2' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e3cdc175-594b-42c6-8451-75c03d97fd76' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e3cdc175-594b-42c6-8451-75c03d97fd76' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ec07581d-1f41-4400-99e3-6cb40d88f12c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ec07581d-1f41-4400-99e3-6cb40d88f12c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f19e6e31-b193-49eb-b17f-9db28cfba983' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f19e6e31-b193-49eb-b17f-9db28cfba983' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f384805b-61e1-4a20-8490-d069eb9a5e98' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f384805b-61e1-4a20-8490-d069eb9a5e98' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f605f8ed-ec1d-4dd3-a8e4-6bfdb18a010d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f605f8ed-ec1d-4dd3-a8e4-6bfdb18a010d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f624a75c-2dd8-4a64-92ff-43d17f29cc17' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f624a75c-2dd8-4a64-92ff-43d17f29cc17' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f845d5d4-35d4-4d39-91b6-5f57c8071eca' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f845d5d4-35d4-4d39-91b6-5f57c8071eca' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f9036e06-5c6a-4ec0-a58d-78dc6fc7ed47' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f9036e06-5c6a-4ec0-a58d-78dc6fc7ed47' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f939b595-5752-47c9-9a6c-95eb27f2e12a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f939b595-5752-47c9-9a6c-95eb27f2e12a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fedf9056-c49d-4abd-badf-aeeb22abfa64' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fedf9056-c49d-4abd-badf-aeeb22abfa64' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '0bd6cc6e-8bf3-4edb-b4fe-a2f52df17d23' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '0bd6cc6e-8bf3-4edb-b4fe-a2f52df17d23' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2a88c82c-7515-4eae-a3d7-35502ce4b1f2' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2a88c82c-7515-4eae-a3d7-35502ce4b1f2' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2c1aa522-08a4-4909-a3e9-d3d6aad4041c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2c1aa522-08a4-4909-a3e9-d3d6aad4041c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '7f75b1c8-96a8-46f3-b2ad-b42c2102b926' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '7f75b1c8-96a8-46f3-b2ad-b42c2102b926' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2c854a73-0637-42e9-b6f5-da9f87e669c8' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2c854a73-0637-42e9-b6f5-da9f87e669c8' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2e651d09-efc4-4273-bdd5-08987badd2e0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2e651d09-efc4-4273-bdd5-08987badd2e0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '312d7eff-45eb-450c-9245-953ee2d966ae' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '312d7eff-45eb-450c-9245-953ee2d966ae' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '32886da5-b7f8-4326-a25b-0c55b86c5bcc' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '32886da5-b7f8-4326-a25b-0c55b86c5bcc' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '34bbc4d1-a287-4ec2-b45d-cec806f06c0b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '34bbc4d1-a287-4ec2-b45d-cec806f06c0b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '39ee2c63-947b-4fb8-91a1-104a8cc9b08e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '39ee2c63-947b-4fb8-91a1-104a8cc9b08e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '39ee8a9c-1e2c-437f-b706-1271526fd298' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '39ee8a9c-1e2c-437f-b706-1271526fd298' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5655b4ef-8e1a-47d2-b360-6d5e5b05ddc9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5655b4ef-8e1a-47d2-b360-6d5e5b05ddc9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '56587ddc-386b-42c6-83e8-29922bb70f8e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '56587ddc-386b-42c6-83e8-29922bb70f8e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '575e10b8-b03c-4e46-857d-68e520c30613' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '575e10b8-b03c-4e46-857d-68e520c30613' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '666e6f65-fe43-4bd3-ae07-5ca26a877f91' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '666e6f65-fe43-4bd3-ae07-5ca26a877f91' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '70becc83-4146-451d-956c-a81a5a570101' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '70becc83-4146-451d-956c-a81a5a570101' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '7b39558d-2007-4059-bfaf-1ef4751101c8' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '7b39558d-2007-4059-bfaf-1ef4751101c8' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '81e50d65-26dc-4a17-8f6b-d92e36f7ac98' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '81e50d65-26dc-4a17-8f6b-d92e36f7ac98' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9653d5c6-783e-4e0d-96e8-daa2489d170c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9653d5c6-783e-4e0d-96e8-daa2489d170c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '983289fb-a5ae-40e9-9687-de951b98233f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '983289fb-a5ae-40e9-9687-de951b98233f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9a183e0c-91f0-4ecb-af24-edfd539d08ac' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9a183e0c-91f0-4ecb-af24-edfd539d08ac' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'aa761eb0-3314-4975-bf55-91b98504328e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'aa761eb0-3314-4975-bf55-91b98504328e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '1d629f72-7be4-4da9-99e8-481cdc8e04c0' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '1d629f72-7be4-4da9-99e8-481cdc8e04c0' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '207e9e9a-013e-4542-a9f9-e875db921415' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '207e9e9a-013e-4542-a9f9-e875db921415' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '20dfbb7e-4717-4595-95ef-a8ab29a1e3fd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = 1000000, updated_at = now() where id = '20dfbb7e-4717-4595-95ef-a8ab29a1e3fd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '21913d37-059f-447b-8ae9-0fcaa2185dd2' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '21913d37-059f-447b-8ae9-0fcaa2185dd2' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2562fc27-6384-4a2b-b0e9-45493a34ad73' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = 750000, updated_at = now() where id = '2562fc27-6384-4a2b-b0e9-45493a34ad73' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '2dd975bf-d879-4736-b6ae-8a1e54dd779a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '2dd975bf-d879-4736-b6ae-8a1e54dd779a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '30cbc00f-01b1-4b30-890b-86879aa3f399' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '30cbc00f-01b1-4b30-890b-86879aa3f399' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '311f48db-e822-416e-8fbe-da9a15211475' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '311f48db-e822-416e-8fbe-da9a15211475' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '328b0c23-47e8-4a2b-aa47-7aeb1a385e3e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '328b0c23-47e8-4a2b-aa47-7aeb1a385e3e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '334b63a4-8ad6-49ac-b2b0-9e1bfb84285a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '334b63a4-8ad6-49ac-b2b0-9e1bfb84285a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '336ab1d5-1f7b-41b3-8a8f-9480ee006b86' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '336ab1d5-1f7b-41b3-8a8f-9480ee006b86' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '34760dd8-aeea-4315-bf02-77052ba707b4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '34760dd8-aeea-4315-bf02-77052ba707b4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '36572428-93ea-4dda-a3e5-b403fee882c1' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '36572428-93ea-4dda-a3e5-b403fee882c1' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3bf24fba-bdc5-4ffe-99d3-2e2775335591' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3bf24fba-bdc5-4ffe-99d3-2e2775335591' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3db0276c-4a20-4f55-9f0f-c6332cf2307a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3db0276c-4a20-4f55-9f0f-c6332cf2307a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '3f43bfcc-4728-4d40-877a-b4530e2965e4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '3f43bfcc-4728-4d40-877a-b4530e2965e4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4072442d-b927-45e7-8db3-cd1556e451bd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4072442d-b927-45e7-8db3-cd1556e451bd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '43096b4c-e965-4756-b90c-e9b31a7aea92' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '43096b4c-e965-4756-b90c-e9b31a7aea92' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '47f1cc8b-2451-463f-a3df-283aa82e3f3d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '47f1cc8b-2451-463f-a3df-283aa82e3f3d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '491120b8-6a13-4b51-9176-31b84257a0dd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '491120b8-6a13-4b51-9176-31b84257a0dd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '4a0af9db-8bbe-4156-a097-6104524cc59c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '4a0af9db-8bbe-4156-a097-6104524cc59c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5052833d-a569-4ece-bf52-15998bf0e0b7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5052833d-a569-4ece-bf52-15998bf0e0b7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '5b2a3bdc-4fc4-45c6-b5ac-c77d287b1d1f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '5b2a3bdc-4fc4-45c6-b5ac-c77d287b1d1f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '60801654-9f29-4ad1-a6b0-4c53ef855efd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = 1000000, updated_at = now() where id = '60801654-9f29-4ad1-a6b0-4c53ef855efd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '6c98307c-d4fc-44d7-8fb4-6a70778851b4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '6c98307c-d4fc-44d7-8fb4-6a70778851b4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '76f21175-d386-4dfc-af42-2ca3aa0a9e2b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '76f21175-d386-4dfc-af42-2ca3aa0a9e2b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '774d6571-279e-44ab-8061-9df9c11a806b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '774d6571-279e-44ab-8061-9df9c11a806b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8179b4b8-d675-4cb6-a369-6be85923c00f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8179b4b8-d675-4cb6-a369-6be85923c00f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '818fa24d-063a-4129-b506-85b6c53c2515' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '818fa24d-063a-4129-b506-85b6c53c2515' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '85984109-0be0-4838-80ae-3e5128c1cc98' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = 250000, updated_at = now() where id = '85984109-0be0-4838-80ae-3e5128c1cc98' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '87587fb7-3ca6-4b02-acba-ac52109a0118' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '87587fb7-3ca6-4b02-acba-ac52109a0118' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '89b658d9-a183-4a33-8094-ddd737df41d9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '89b658d9-a183-4a33-8094-ddd737df41d9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '89c120a9-0c24-4c03-9314-a4811839374a' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '89c120a9-0c24-4c03-9314-a4811839374a' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '89cb4d80-b0a8-4df1-8c2c-5bec7399afc4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '89cb4d80-b0a8-4df1-8c2c-5bec7399afc4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '89e1dd1c-01f2-4c31-991d-6895df46ac9b' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '89e1dd1c-01f2-4c31-991d-6895df46ac9b' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8ba2f37a-2e93-41dd-b0e0-78c5525a9c6d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8ba2f37a-2e93-41dd-b0e0-78c5525a9c6d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '8deb9be5-a008-4cce-8a14-76205cbcc927' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '8deb9be5-a008-4cce-8a14-76205cbcc927' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '934bb679-5da8-4ece-b2d8-52591ff863a9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '934bb679-5da8-4ece-b2d8-52591ff863a9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '957ba8c6-945b-4eca-904b-727328058fb7' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '957ba8c6-945b-4eca-904b-727328058fb7' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '95a27757-5bd8-48a7-9c40-24c3d390cadb' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = 750000, updated_at = now() where id = '95a27757-5bd8-48a7-9c40-24c3d390cadb' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '969f6997-5bd1-44d7-addc-68b560012180' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = 1000000, updated_at = now() where id = '969f6997-5bd1-44d7-addc-68b560012180' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '97089727-378a-4251-9551-69dc898a2275' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '97089727-378a-4251-9551-69dc898a2275' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '97e5d0df-abd0-44e5-9bfd-98e7a66c9843' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '97e5d0df-abd0-44e5-9bfd-98e7a66c9843' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '995a9c3c-2c64-46e7-b60b-164f9c0aeef9' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '995a9c3c-2c64-46e7-b60b-164f9c0aeef9' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9cd68cc9-922e-4579-9393-11de00ff5f0d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = 12500000, updated_at = now() where id = '9cd68cc9-922e-4579-9393-11de00ff5f0d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = '9d5678a2-89de-43ba-8522-ec07a404bf7d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = '9d5678a2-89de-43ba-8522-ec07a404bf7d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a01eaa9d-52e6-41d7-8664-7bc764b4594c' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = 1500000, updated_at = now() where id = 'a01eaa9d-52e6-41d7-8664-7bc764b4594c' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a0eb0391-4f6c-41cc-9c63-583bb799350d' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a0eb0391-4f6c-41cc-9c63-583bb799350d' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a348bf3a-22f2-40c8-92b1-66a84d78d994' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a348bf3a-22f2-40c8-92b1-66a84d78d994' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a3f695c3-f5be-4728-8680-ecf89cd3861f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a3f695c3-f5be-4728-8680-ecf89cd3861f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a745cfef-f71d-430c-bfe0-c2ec9ff37aff' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a745cfef-f71d-430c-bfe0-c2ec9ff37aff' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a78b5c4a-cb49-4a0a-9520-0b5ec61f0cba' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a78b5c4a-cb49-4a0a-9520-0b5ec61f0cba' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'a8227782-a978-4bc7-84c5-e8f5e9bdd4bd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'a8227782-a978-4bc7-84c5-e8f5e9bdd4bd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b11306e3-cb33-4607-9e68-0b4d8afc1989' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b11306e3-cb33-4607-9e68-0b4d8afc1989' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b152e55c-e5c9-43fc-8229-7698ddeed74f' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b152e55c-e5c9-43fc-8229-7698ddeed74f' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b25d39ab-5295-46af-b289-6a13275bfbc1' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = 2500000, updated_at = now() where id = 'b25d39ab-5295-46af-b289-6a13275bfbc1' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b3feaab1-a527-43f1-a164-d3c303ef6955' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = 750000, updated_at = now() where id = 'b3feaab1-a527-43f1-a164-d3c303ef6955' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'b7d03528-7dd0-4250-be73-2a9d22f30dba' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'b7d03528-7dd0-4250-be73-2a9d22f30dba' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'bf91bbfd-9fe0-4cd2-9c02-b2e18c14cddd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'bf91bbfd-9fe0-4cd2-9c02-b2e18c14cddd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'c5ce1681-2c37-4888-99e4-1c94784225cd' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'c5ce1681-2c37-4888-99e4-1c94784225cd' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'cb53c47c-a83c-4bff-93b0-48464c2ceecf' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'cb53c47c-a83c-4bff-93b0-48464c2ceecf' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'cbe6e70a-7ed7-4b2d-bdcd-9f83d9814a4e' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'cbe6e70a-7ed7-4b2d-bdcd-9f83d9814a4e' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd439332d-20ce-4f77-afbb-f541f4aafeec' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'd439332d-20ce-4f77-afbb-f541f4aafeec' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'd9cae254-9ed0-4688-9061-2b9f0d5f9328' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = 1000000, updated_at = now() where id = 'd9cae254-9ed0-4688-9061-2b9f0d5f9328' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e3670b75-4904-42ad-9765-8ba4d0b17068' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e3670b75-4904-42ad-9765-8ba4d0b17068' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'e72de789-057b-4c75-a6b5-19a0118b1d84' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'e72de789-057b-4c75-a6b5-19a0118b1d84' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'ec40ca24-9607-4be3-8a26-71598a2989d4' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'ec40ca24-9607-4be3-8a26-71598a2989d4' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'efe2b13c-c700-4e94-98b3-37f2525dac28' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'efe2b13c-c700-4e94-98b3-37f2525dac28' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'f984e894-a343-4d71-b414-873a6acf8307' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'f984e894-a343-4d71-b414-873a6acf8307' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fbf7d7e5-0237-400f-ae78-bab3e56048b2' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fbf7d7e5-0237-400f-ae78-bab3e56048b2' and claimed = false;

insert into public.stallion_fee_accuracy_backup (stallion_id, fee_cents, season_year) select id, fee_cents, season_year from public.stallions where id = 'fdc83349-e9b8-4604-9393-a5bd88c5c613' and claimed = false on conflict (stallion_id) do nothing;
update public.stallions set fee_cents = null, updated_at = now() where id = 'fdc83349-e9b8-4604-9393-a5bd88c5c613' and claimed = false;

commit;
