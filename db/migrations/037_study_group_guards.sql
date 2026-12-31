-- Older instances write the captured heartbeat time verbatim. A later arrival
-- must not shorten an existing open lease. A real leave or re-entry is a new
-- state and must not inherit this guard's previous timestamp.
CREATE OR REPLACE FUNCTION keep_open_seat_clock() RETURNS trigger
LANGUAGE plpgsql AS $seat$
BEGIN
  NEW.last_seen_at := GREATEST(OLD.last_seen_at, OLD.entered_at);
  RETURN NEW;
END
$seat$;

CREATE OR REPLACE TRIGGER study_group_seat_clock
  BEFORE UPDATE OF last_seen_at ON study_group_presences
  FOR EACH ROW WHEN (
    OLD.left_at IS NULL AND NEW.left_at IS NULL
    AND OLD.entered_at = NEW.entered_at AND OLD.session_id = NEW.session_id AND OLD.user_id = NEW.user_id
    AND (NEW.last_seen_at IS NULL OR NEW.last_seen_at < GREATEST(OLD.last_seen_at, OLD.entered_at)))
  EXECUTE FUNCTION keep_open_seat_clock();

-- The legacy application checked the group only before an async access lookup.
-- Reject a stale join transaction, never silently drop a write and return success.
-- Existing historical memberships survive cancellation and remain readable.
CREATE OR REPLACE FUNCTION require_active_membership_group() RETURNS trigger
LANGUAGE plpgsql AS $member$
DECLARE allowed boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.left_at IS NULL AND OLD.group_id = NEW.group_id
     AND OLD.user_id = NEW.user_id AND OLD.role = NEW.role THEN
    RETURN NULL;
  END IF;
  EXECUTE format('SELECT true FROM %I.study_groups WHERE id=$1 AND status=''active'' FOR SHARE', TG_TABLE_SCHEMA)
    INTO allowed USING NEW.group_id;
  IF allowed IS NOT TRUE THEN
    RAISE check_violation USING CONSTRAINT='study_group_active_membership',
      MESSAGE='New membership requires an active Study Group.';
  END IF;
  RETURN NULL;
END
$member$;

CREATE OR REPLACE TRIGGER study_group_member_active
  AFTER INSERT OR UPDATE ON study_group_memberships
  FOR EACH ROW WHEN (NEW.role='member' AND NEW.left_at IS NULL)
  EXECUTE FUNCTION require_active_membership_group();
