-- Synthetic PostgreSQL fixture only. Never apply as a production migration.
create schema alert_lab;
create table alert_lab.binding (
  id integer primary key, config jsonb not null,
  unique (config)
);
create table alert_lab.permission (
  workspace text, shop text, product text, email text,
  state text not null check (state in ('clear','withdrawn','suppressed')),
  primary key (workspace, shop, product, email)
);
create table alert_lab.preference (
  binding integer references alert_lab.binding, email text, evidence jsonb not null,
  primary key (binding,email),
  check (evidence ? 'email' and evidence->>'email' = email)
);
create table alert_lab.receipt (
  binding integer, attempt uuid, email text not null, fingerprint text not null,
  primary key (binding,attempt),
  foreign key (binding,email) references alert_lab.preference
);

-- Fixture rows represent independently verified merchant and workspace sessions.
create table alert_lab.grant_fixture (
  session_id uuid primary key, shop text not null, installation text not null,
  workspace text not null, owner boolean not null, expires timestamptz not null,
  revoked boolean not null default false
);
create table alert_lab.connection (
  shop text not null, installation text not null, workspace text not null,
  active boolean not null default true, primary key(shop,installation)
);
create unique index one_workspace_per_shop on alert_lab.connection(shop) where active;
