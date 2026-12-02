import type { Store } from './db.ts';
import type { Campaign, CommentEvent, MessageEvent } from './types.ts';

export class CampaignError extends Error {
  readonly status: 400 | 409;

  constructor(message: string, status: 400 | 409 = 400) {
    super(message);
    this.status = status;
  }
}

function keyword(text: string): string {
  return text.trim().normalize('NFC').toLowerCase();
}

export async function publish(db: Store, campaign: Campaign): Promise<number> {
  const { id, account, post, publicReply, prompt, linkText } = campaign;
  const trigger = keyword(campaign.keyword);
  if ([id, account, trigger, publicReply, prompt, linkText].some(value => !value.trim()) ||
      (post !== undefined && !post.trim())) {
    throw new CampaignError('Campaign fields must be nonempty');
  }
  if (!linkText.split(/\s+/).some(word => URL.canParse(word) && new URL(word).protocol === 'https:')) {
    throw new CampaignError('The link message must include an HTTPS URL');
  }
  try {
    const [row] = await db.command<{ p_version: number }>(
      'CALL automation.publish_campaign($1, $2, $3, $4, $5, $6, $7, NULL)',
      [account, id, post ?? null, trigger, publicReply, prompt, linkText],
    );
    return row.p_version;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '23505') {
      throw new CampaignError('Another campaign uses this keyword for the same posts', 409);
    }
    throw error;
  }
}

export async function comment(db: Store, event: CommentEvent): Promise<string | null> {
  const [row] = await db.command<{ p_run_id: string | null }>(
    'CALL automation.admit_comment($1, $2, $3, $4, $5, $6, NULL)',
    [event.account, event.id, event.participant, event.post, keyword(event.text), event.at],
  );
  return row.p_run_id;
}

function emailAddress(text: string): string | null {
  const address = text.trim();
  if (address.length > 254) return null;
  const parts = address.split('@');
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  const atom = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+$/i;
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  const labels = domain.split('.');
  return local.length <= 64 && local.split('.').every(word => atom.test(word)) &&
    labels.length > 1 && labels.every(word => label.test(word)) ? address : null;
}

export async function message(db: Store, event: MessageEvent): Promise<void> {
  await db.command('CALL automation.receive_message($1, $2, $3, $4, $5, $6)',
    [event.account, event.id, event.participant, emailAddress(event.text), event.at, event.replyTo ?? null]);
}

export async function expireWaits(db: Store, now = Date.now()): Promise<number> {
  const [row] = await db.command<{ p_count: number }>('CALL automation.expire_waits($1, NULL)', [now]);
  return row.p_count;
}
