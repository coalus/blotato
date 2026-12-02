CREATE PROCEDURE automation.publish_campaign(
  p_account text, p_id text, p_post text, p_keyword text, p_public_reply text,
  p_prompt text, p_link_text text, INOUT p_version integer
)
LANGUAGE plpgsql SET search_path = automation, pg_catalog AS $$
BEGIN
  -- Serialize edits even when an account publishes its first revision.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account, 0));
  INSERT INTO accounts (id) VALUES (p_account) ON CONFLICT (id) DO NOTHING;
  SELECT coalesce(max(version), 0) + 1 INTO p_version
    FROM campaigns WHERE account = p_account AND id = p_id;
  UPDATE campaigns SET active = false WHERE account = p_account AND id = p_id AND active;
  INSERT INTO campaigns (account, id, version, post, keyword, public_reply, prompt, link_text, active)
    VALUES (p_account, p_id, p_version, p_post, p_keyword, p_public_reply, p_prompt, p_link_text, true);
END;
$$;

CREATE PROCEDURE automation.admit_comment(
  p_account text, p_id text, p_participant text, p_post text, p_keyword text, p_at bigint, INOUT p_run_id text
)
LANGUAGE plpgsql SET search_path = automation, pg_catalog AS $$
DECLARE
  revision campaigns%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(p_account), hashtext(p_participant));
  INSERT INTO events (account, kind, id, participant, occurred_at)
    VALUES (p_account, 'comment', p_id, p_participant, p_at)
    ON CONFLICT (account, kind, id) DO NOTHING;
  IF NOT FOUND THEN
    SELECT run_id INTO p_run_id FROM events WHERE account = p_account AND kind = 'comment' AND id = p_id;
    RETURN;
  END IF;
  p_run_id := NULL;
  SELECT * INTO revision FROM campaigns
    WHERE active AND account = p_account AND keyword = p_keyword AND coalesce(post, '') IN (p_post, '')
    ORDER BY (post IS NOT NULL) DESC LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO runs (account, participant, comment_id, campaign_id, version, phase)
    VALUES (p_account, p_participant, p_id, revision.id, revision.version, 'public_reply')
    ON CONFLICT DO NOTHING RETURNING id INTO p_run_id;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE events SET run_id = p_run_id WHERE account = p_account AND kind = 'comment' AND id = p_id;
  INSERT INTO actions (account, run_id, step, target, body, source_at)
    VALUES (p_account, p_run_id, 'public_reply', p_id, revision.public_reply, p_at);
END;
$$;

-- Prompt acceptance and DM arrival both check the other side of the wait.
CREATE PROCEDURE automation.resume_wait(p_run_id text)
LANGUAGE plpgsql SET search_path = automation, pg_catalog AS $$
DECLARE
  current_run runs%ROWTYPE;
  reply events%ROWTYPE;
BEGIN
  SELECT * INTO current_run FROM runs WHERE id = p_run_id AND phase = 'waiting' FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO reply FROM events
    WHERE run_id = p_run_id AND kind = 'message' AND NOT consumed AND text IS NOT NULL
      AND occurred_at < current_run.prompt_at + 604800000
      AND (reply_to = current_run.prompt_id OR (reply_to IS NULL AND occurred_at > current_run.prompt_at))
    ORDER BY seq LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;

  UPDATE events SET consumed = true WHERE account = reply.account AND kind = 'message' AND id = reply.id;
  UPDATE runs SET phase = 'link', email = reply.text WHERE id = p_run_id;
  INSERT INTO actions (account, run_id, step, target, body, source_at)
    SELECT account, p_run_id, 'link', current_run.participant, link_text, reply.occurred_at
    FROM campaigns WHERE account = current_run.account AND id = current_run.campaign_id AND version = current_run.version;
END;
$$;

CREATE PROCEDURE automation.receive_message(
  p_account text, p_id text, p_participant text, p_email text, p_at bigint, p_reply_to text
)
LANGUAGE plpgsql SET search_path = automation, pg_catalog AS $$
DECLARE
  candidate text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(p_account), hashtext(p_participant));
  SELECT id INTO candidate FROM runs
    WHERE account = p_account AND participant = p_participant AND phase IN ('prompt', 'waiting');
  INSERT INTO events (account, kind, id, participant, occurred_at, run_id, text, reply_to)
    VALUES (p_account, 'message', p_id, p_participant, p_at, candidate,
            CASE WHEN candidate IS NOT NULL THEN p_email END, p_reply_to)
    ON CONFLICT (account, kind, id) DO NOTHING;
  IF FOUND AND candidate IS NOT NULL AND p_email IS NOT NULL THEN
    CALL automation.resume_wait(candidate);
  END IF;
END;
$$;

CREATE PROCEDURE automation.accept_step(p_run_id text, p_step text, p_receipt_id text, p_at bigint)
LANGUAGE plpgsql SET search_path = automation, pg_catalog AS $$
DECLARE
  current_run runs%ROWTYPE;
BEGIN
  SELECT * INTO STRICT current_run FROM runs WHERE id = p_run_id;
  PERFORM pg_advisory_xact_lock(hashtext(current_run.account), hashtext(current_run.participant));
  UPDATE runs SET
    phase = CASE p_step WHEN 'public_reply' THEN 'prompt' WHEN 'prompt' THEN 'waiting' WHEN 'link' THEN 'done' END,
    prompt_id = CASE WHEN p_step = 'prompt' THEN p_receipt_id ELSE prompt_id END,
    prompt_at = CASE WHEN p_step = 'prompt' THEN p_at ELSE prompt_at END
    WHERE id = p_run_id AND phase = p_step;
  IF NOT FOUND THEN RAISE EXCEPTION 'Send receipt does not match the current step'; END IF;
  IF p_step = 'public_reply' THEN
    INSERT INTO actions (account, run_id, step, target, body, source_at)
      SELECT current_run.account, p_run_id, 'prompt', current_run.comment_id, c.prompt, a.source_at
      FROM campaigns c JOIN actions a ON a.run_id = p_run_id AND a.step = p_step
      WHERE c.account = current_run.account AND c.id = current_run.campaign_id AND c.version = current_run.version;
  ELSIF p_step = 'prompt' THEN
    CALL automation.resume_wait(p_run_id);
  END IF;
END;
$$;

CREATE PROCEDURE automation.expire_waits(p_now bigint, INOUT p_count integer)
LANGUAGE plpgsql SET search_path = automation, pg_catalog AS $$
BEGIN
  UPDATE runs SET phase = 'expired' WHERE phase = 'waiting' AND prompt_at <= p_now - 604800000;
  GET DIAGNOSTICS p_count = ROW_COUNT;
END;
$$;
