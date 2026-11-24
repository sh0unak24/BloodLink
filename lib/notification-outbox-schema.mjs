// Additive migration shared by the web initializer and the manual migration command.
// Existing jobs stay on direct delivery; SQS is selected explicitly for new jobs.
export const NOTIFICATION_OUTBOX_SCHEMA_SQL=`
 ALTER TABLE bloodlink.notification_emails ADD COLUMN IF NOT EXISTS transport text NOT NULL DEFAULT 'direct';
 DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='bloodlink.notification_emails'::regclass AND conname='notification_emails_transport_check') THEN
   ALTER TABLE bloodlink.notification_emails ADD CONSTRAINT notification_emails_transport_check CHECK(transport IN ('direct','sqs'));
  END IF;
 END; $$;
 CREATE TABLE IF NOT EXISTS bloodlink.notification_email_publications(
  notification_id uuid PRIMARY KEY REFERENCES bloodlink.notification_emails(notification_id) ON DELETE CASCADE,
  generation integer NOT NULL DEFAULT 1 CHECK(generation>0),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','publishing','published')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  lease_token uuid,
  message_id text,
  last_error_code text,
  published_at timestamptz
 );
 CREATE INDEX IF NOT EXISTS notification_email_publications_due_idx ON bloodlink.notification_email_publications(status,next_attempt_at);
 CREATE INDEX IF NOT EXISTS notification_emails_transport_due_idx ON bloodlink.notification_emails(transport,status,next_attempt_at);
`;

// Manual pre-rollout migration: serialize with the existing application schema
// initializer and bound lock/statement waits. Ordinary index creation still
// needs a reviewed low-traffic window on a large existing email table.
export const NOTIFICATION_OUTBOX_MIGRATION_SQL=`BEGIN;
 SET LOCAL lock_timeout='5s';
 SET LOCAL statement_timeout='60s';
 SELECT pg_advisory_xact_lock(hashtext('bloodlink_schema_v2'));
 ${NOTIFICATION_OUTBOX_SCHEMA_SQL}
COMMIT;
`;
