CREATE SCHEMA automation;
REVOKE ALL ON SCHEMA automation FROM PUBLIC;

CREATE TABLE automation.accounts (
  id text PRIMARY KEY, ready_at bigint NOT NULL DEFAULT 0, last_served bigint NOT NULL DEFAULT 0
);
CREATE TABLE automation.campaigns (
  account text NOT NULL REFERENCES automation.accounts, id text NOT NULL, version integer NOT NULL,
  post text, keyword text NOT NULL, public_reply text NOT NULL, prompt text NOT NULL, link_text text NOT NULL,
  active boolean NOT NULL DEFAULT true, PRIMARY KEY (account, id, version)
);
CREATE UNIQUE INDEX active_trigger ON automation.campaigns (account, keyword, COALESCE(post,'')) WHERE active;
CREATE TABLE automation.runs (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text, account text NOT NULL REFERENCES automation.accounts,
  participant text NOT NULL, comment_id text NOT NULL, campaign_id text NOT NULL, version integer NOT NULL,
  phase text NOT NULL CHECK (phase IN ('public_reply','prompt','waiting','link','done','failed','unknown','abandoned','expired')),
  prompt_id text, prompt_at bigint, email text, UNIQUE (account, comment_id),
  FOREIGN KEY (account, campaign_id, version) REFERENCES automation.campaigns
);
CREATE UNIQUE INDEX one_conversation ON automation.runs (account,participant)
  WHERE phase IN ('public_reply','prompt','waiting','link','unknown');
CREATE INDEX incoming_conversation ON automation.runs (account,participant) WHERE phase IN ('prompt','waiting');
CREATE INDEX waiting_deadline ON automation.runs (prompt_at) WHERE phase='waiting';
CREATE TABLE automation.events (
  account text NOT NULL, kind text NOT NULL, id text NOT NULL, participant text NOT NULL, occurred_at bigint NOT NULL,
  run_id text REFERENCES automation.runs, text text, reply_to text, consumed boolean NOT NULL DEFAULT false,
  seq bigint GENERATED ALWAYS AS IDENTITY, PRIMARY KEY (account,kind,id)
);
CREATE INDEX candidate_reply ON automation.events (run_id,seq) WHERE kind='message' AND NOT consumed;
CREATE UNIQUE INDEX consumed_reply ON automation.events (run_id) WHERE kind='message' AND consumed;
CREATE TABLE automation.actions (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text, run_id text NOT NULL REFERENCES automation.runs,
  step text NOT NULL CHECK (step IN ('public_reply','prompt','link')), account text NOT NULL REFERENCES automation.accounts,
  target text NOT NULL, body text NOT NULL, source_at bigint NOT NULL, state text NOT NULL DEFAULT 'ready'
    CHECK (state IN ('ready','sending','accepted','unknown','rejected','abandoned')),
  available_at bigint NOT NULL DEFAULT 0, attempt text, started_at bigint, attempt_count integer NOT NULL DEFAULT 0,
  remote_id text, seq bigint GENERATED ALWAYS AS IDENTITY, UNIQUE (run_id,step)
);
CREATE INDEX action_deadline ON automation.actions (state,available_at);
CREATE INDEX pending_send ON automation.actions (account,seq) WHERE state='ready';
CREATE INDEX account_rotation ON automation.accounts (last_served,id);
