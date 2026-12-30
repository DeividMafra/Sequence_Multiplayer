-- Explicit migration for each protected app's backend database. Never startup DDL.
-- No central identity foreign key: apps retain only opaque subject identifiers.
create table if not exists bsc_identity_app_pending (
 app_id varchar(64) character set ascii collate ascii_bin not null,
 state_hash char(64) character set ascii collate ascii_bin not null,
 browser_hash char(64) character set ascii collate ascii_bin not null,
 key_id varchar(64) character set ascii collate ascii_bin not null,
 nonce char(24) character set ascii collate ascii_bin not null,
 auth_tag char(32) character set ascii collate ascii_bin not null,
 ciphertext mediumtext character set ascii collate ascii_bin not null,
 expires_at bigint unsigned not null,
 primary key (app_id,state_hash),
 key bsc_app_pending_browser (app_id,browser_hash),
 key bsc_app_pending_expiry (expires_at)
) engine=InnoDB;
create table if not exists bsc_identity_app_sessions (
 app_id varchar(64) character set ascii collate ascii_bin not null,
 token_hash char(64) character set ascii collate ascii_bin not null,
 subject_id char(36) character set ascii collate ascii_bin not null,
 provider_sid varchar(128) character set ascii collate ascii_bin not null,
 security_epoch int unsigned not null,
 key_id varchar(64) character set ascii collate ascii_bin not null,
 nonce char(24) character set ascii collate ascii_bin not null,
 auth_tag char(32) character set ascii collate ascii_bin not null,
 ciphertext mediumtext character set ascii collate ascii_bin not null,
 expires_at bigint unsigned not null,
 primary key (app_id,token_hash),
 key bsc_app_session_subject (app_id,subject_id),
 key bsc_app_session_sid (app_id,provider_sid),
 key bsc_app_session_expiry (expires_at)
) engine=InnoDB;
create table if not exists bsc_identity_app_logout_replays (
 app_id varchar(64) character set ascii collate ascii_bin not null,
 jti_hash char(64) character set ascii collate ascii_bin not null,
 expires_at bigint unsigned not null,
 primary key (app_id,jti_hash),
 key bsc_app_logout_expiry (expires_at)
) engine=InnoDB;
create table if not exists bsc_identity_app_limits (
 app_id varchar(64) character set ascii collate ascii_bin not null,
 bucket_hash char(64) character set ascii collate ascii_bin not null,
 attempts int unsigned not null,
 expires_at bigint unsigned not null,
 primary key (app_id,bucket_hash),
 key bsc_app_limit_expiry (expires_at)
) engine=InnoDB;
