CREATE SEQUENCE automation.queue_turn;

-- Tests can supply a clock. Independent worker hosts use the database clock.
CREATE FUNCTION automation.queue_now(p_override bigint) RETURNS bigint
LANGUAGE sql VOLATILE SET search_path = automation, pg_catalog AS $$
  SELECT coalesce(p_override, floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint)
$$;

CREATE PROCEDURE automation.claim_send(
  p_now bigint, p_lease_ms integer, p_attempt text, INOUT p_claim jsonb
)
LANGUAGE plpgsql SET search_path = automation, pg_catalog AS $$
DECLARE
  v_now bigint := queue_now(p_now);
  v_account text;
  v_action actions%ROWTYPE;
BEGIN
  p_claim := NULL;
  SELECT ac.id INTO v_account FROM accounts ac
  WHERE ac.ready_at <= v_now AND EXISTS (
    SELECT 1 FROM actions a WHERE a.account = ac.id AND a.state = 'ready' AND a.available_at <= v_now
  ) ORDER BY ac.last_served, ac.id LIMIT 1 FOR NO KEY UPDATE OF ac SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT a.* INTO v_action FROM actions a
  WHERE a.account = v_account AND a.state = 'ready' AND a.available_at <= v_now
  ORDER BY a.seq LIMIT 1 FOR NO KEY UPDATE OF a SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;

  -- Start the lease after acquisition. A sender never holds these locks during network I/O.
  v_now := queue_now(p_now);
  UPDATE actions SET state = 'sending', attempt = p_attempt, started_at = v_now,
    available_at = v_now + p_lease_ms, attempt_count = attempt_count + 1 WHERE id = v_action.id;
  UPDATE accounts SET last_served = nextval('automation.queue_turn') WHERE id = v_account;
  p_claim := jsonb_build_object('expiresAt', v_now + p_lease_ms, 'action', jsonb_build_object(
    'id', v_action.id, 'runId', v_action.run_id, 'account', v_account, 'step', v_action.step,
    'target', v_action.target, 'body', v_action.body, 'sourceAt', v_action.source_at
  ));
END $$;

CREATE PROCEDURE automation.release_unsent(p_id text, p_attempt text)
LANGUAGE sql SET search_path = automation, pg_catalog AS $$
  UPDATE actions SET state = 'ready', available_at = 0, attempt = NULL,
    started_at = NULL, attempt_count = attempt_count - 1
  WHERE id = p_id AND attempt = p_attempt AND state = 'sending'
$$;

CREATE PROCEDURE automation.recover_queue(p_now bigint)
LANGUAGE plpgsql SET search_path = automation, pg_catalog AS $$
DECLARE
  v_now bigint := queue_now(p_now);
  a actions%ROWTYPE;
  v_review_until bigint;
BEGIN
  FOR a IN SELECT q.* FROM actions q
    WHERE q.state IN ('sending','unknown') AND q.available_at <= v_now
    ORDER BY q.available_at, q.seq LIMIT 100 FOR NO KEY UPDATE SKIP LOCKED
  LOOP
    v_review_until := CASE WHEN a.state = 'sending' THEN a.available_at + 86400000 ELSE a.available_at END;
    IF v_review_until <= v_now THEN
      UPDATE actions SET state = 'abandoned' WHERE id = a.id;
      UPDATE runs SET phase = 'abandoned' WHERE id = a.run_id AND phase IN (a.step, 'unknown');
    ELSE
      UPDATE actions SET state = 'unknown', available_at = v_review_until WHERE id = a.id;
      UPDATE runs SET phase = 'unknown' WHERE id = a.run_id AND phase = a.step;
    END IF;
  END LOOP;
END $$;

CREATE PROCEDURE automation.finish_send(
  p_id text, p_attempt text, p_result text, p_remote_id text, p_receipt_at bigint,
  p_retry_at bigint, p_now bigint
)
LANGUAGE plpgsql SET search_path = automation, pg_catalog AS $$
DECLARE
  a actions%ROWTYPE;
  v_now bigint;
  v_due bigint;
BEGIN
  SELECT * INTO a FROM actions WHERE id = p_id AND attempt = p_attempt FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  v_now := queue_now(p_now);

  -- A late receipt is evidence for review, never permission to restart a run.
  IF p_result IN ('accepted','late_receipt') THEN
    UPDATE actions SET remote_id = p_remote_id WHERE id = a.id;
  END IF;
  IF a.state <> 'sending' OR p_result = 'late_receipt' THEN RETURN; END IF;
  IF a.available_at <= v_now THEN
    p_result := 'unknown';
  END IF;

  IF p_result = 'accepted' THEN
    UPDATE actions SET state = 'accepted' WHERE id = a.id;
    CALL accept_step(a.run_id, a.step, p_remote_id, p_receipt_at);
    RETURN;
  ELSIF p_result = 'retry' THEN
    -- The adapter knows that this attempt did not deliver.
    v_due := greatest(v_now + least(60000, 1000 * (1 << (a.attempt_count - 1))), p_retry_at);
    UPDATE accounts SET ready_at = greatest(ready_at, v_due) WHERE id = a.account;
    IF a.attempt_count < 5 THEN
      UPDATE actions SET state = 'ready', available_at = v_due WHERE id = a.id;
      RETURN;
    END IF;
    p_result := 'rejected';
  END IF;

  IF p_result = 'rejected' THEN
    UPDATE actions SET state = 'rejected' WHERE id = a.id;
    UPDATE runs SET phase = 'failed' WHERE id = a.run_id AND phase = a.step;
  ELSIF p_result = 'unknown' THEN
    UPDATE actions SET state = 'unknown', available_at = least(v_now, a.available_at) + 86400000
    WHERE id = a.id;
    UPDATE runs SET phase = 'unknown' WHERE id = a.run_id AND phase = a.step;
  ELSE
    RAISE EXCEPTION 'Invalid delivery outcome: %', p_result;
  END IF;
END $$;
