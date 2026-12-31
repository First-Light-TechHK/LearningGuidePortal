-- Lookup only the learner's associated orders and subscriptions.
CREATE INDEX IF NOT EXISTS orm_account_user_idx ON orm_rows USING hash ((payload->>'userId'))
  WHERE table_name IN ('orders','subscriptions');
-- UTC seconds are sortable. Noncanonical dates are candidates for the
-- application parser, which remains authoritative for expiry.
CREATE INDEX IF NOT EXISTS orm_due_access_idx ON orm_rows
  ((CASE WHEN payload->>'validTo' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?Z$'
      THEN left(payload->>'validTo',19) ELSE '' END) COLLATE "C")
  WHERE (table_name='entitlements' AND payload->>'state'='active')
     OR (table_name='subscriptions' AND payload->>'state' IN ('active','cancel_at_period_end','grace'));
-- Do not require historical data to be unique during an upgrade.
CREATE INDEX IF NOT EXISTS study_groups_active_host_course_idx
  ON study_groups(host_user_id, course_id) WHERE status='active';
CREATE INDEX IF NOT EXISTS live_sessions_status_start_idx
  ON live_sessions(status, starts_at) WHERE status IN ('live','scheduled');
CREATE INDEX IF NOT EXISTS orm_notifications_user_idx ON orm_rows USING hash ((payload->>'userId'))
  WHERE table_name='notifications';
CREATE INDEX IF NOT EXISTS orm_course_slug_idx ON orm_rows USING hash ((payload->>'slug'))
  WHERE table_name='courses';
CREATE INDEX IF NOT EXISTS orm_course_conflict_idx ON orm_rows USING hash ((payload->>'adminConflictedId'))
  WHERE table_name='courses' AND payload->>'adminConflictedId' IS NOT NULL;
CREATE INDEX IF NOT EXISTS orm_course_admin_idx ON orm_rows USING hash ((payload->>'adminCourseId'))
  WHERE table_name='courses' AND payload->>'origin'='admin';
CREATE INDEX IF NOT EXISTS orm_notice_mail_log_idx ON orm_rows USING hash ((payload->>'notificationId'))
  WHERE table_name='notificationLog' AND payload->>'channel'='email';
CREATE INDEX IF NOT EXISTS orm_notice_event_idx ON orm_rows USING hash ((payload->>'eventKey'))
  WHERE table_name IN ('notifications','notificationLog');
CREATE INDEX IF NOT EXISTS orm_mail_candidates_idx ON orm_rows (id)
  WHERE table_name='notifications' AND payload ? 'params'
    AND jsonb_typeof(payload->'params') IN ('object','array');
