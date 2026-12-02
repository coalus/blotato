// The provider adapter supplies account-scoped identities and timestamps in Unix milliseconds.
export interface Campaign {
  id: string;
  account: string;
  post?: string;
  keyword: string;
  publicReply: string;
  prompt: string;
  linkText: string;
}

interface Incoming {
  id: string;
  account: string;
  participant: string;
  text: string;
  at: number;
}

export interface CommentEvent extends Incoming { post: string }
export interface MessageEvent extends Incoming { replyTo?: string }
export type Step = 'public_reply' | 'prompt' | 'link';

export interface Action {
  id: string;
  runId: string;
  account: string;
  step: Step;
  target: string;
  body: string;
  sourceAt: number;
}

export interface Receipt { id: string; at: number }
export type Delivery =
  | { status: 'accepted'; receipt: Receipt }
  | { status: 'retry'; at: number } // A definite rejection with an account-wide retry time.
  | { status: 'rejected' }
  | { status: 'unknown' };

export interface Adapter { send(action: Action, signal: AbortSignal): Promise<Delivery> }
