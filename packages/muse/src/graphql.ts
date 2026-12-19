import crypto from 'node:crypto';
import { S_WHATSAPP_NET } from 'baileys';
import type { MuseBinaryNode, MuseHost } from './host.js';
import type { CanonicalTokenRecord, MuseKeyStore } from './store.js';

export interface MuseGraphqlDocIds {
  WWWTradeNonceForAccessTokens: string;
  HatchLinkedStatusGetQuery: string;
  WassAccountListProfilesQuery: string;
  WassBotProfileQuery: string;
  AiSubscriptionStateQuery: string;
  HatchContactsMuseStatusQuery: string;
  MetaAIVoiceWAOptionsFetchQuery: string;
  MetaAiCommandGetQuery: string;
  PmtaGetAiControlsQuery: string;
  WamoAfsSubscriptionInfoQuery: string;
  WAGenAIPresetsQuery: string;
}

export const MUSE_GRAPHQL_DOC_IDS: Readonly<MuseGraphqlDocIds> = {
  WWWTradeNonceForAccessTokens: '24184092467936760',
  HatchLinkedStatusGetQuery: '28917918717862164',
  WassAccountListProfilesQuery: '39354589990852193',
  WassBotProfileQuery: '39532700399676520',
  AiSubscriptionStateQuery: '27296789283296819',
  HatchContactsMuseStatusQuery: '29195518256787308',
  MetaAIVoiceWAOptionsFetchQuery: '25173439348954281',
  MetaAiCommandGetQuery: '26391941983796719',
  PmtaGetAiControlsQuery: '35629699809954692',
  WamoAfsSubscriptionInfoQuery: '26173991525527519',
  WAGenAIPresetsQuery: '29435974589341042',
};

export interface WwwGraphqlOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  endpoint?: string;
  docIds?: Partial<MuseGraphqlDocIds>;
  /** Optional TTL in milliseconds for cached canonical tokens based on `obtainedAtMs`. */
  tokenTtlMs?: number;
}

export interface CanonicalTokenOptions {
  docId?: string;
  /** Optional TTL in milliseconds for cached canonical tokens based on `obtainedAtMs`. */
  ttlMs?: number;
}

export interface WwwGraphqlResponse {
  httpStatus: number;
  ok: boolean;
  data?: Record<string, unknown>;
  errors?: unknown[];
}

export interface HatchLinkedStatus {
  hasChannel: boolean;
  status?: string;
  isPaired: boolean;
  channelFbid?: string;
  wasaPaired?: string;
  abraLinked?: string;
  vmType?: string;
  vmState?: string;
  raw: Record<string, unknown>;
}

export interface AiBenefitBalance {
  benefitType?: string;
  remainingCredits?: number;
  refreshDate?: number;
  raw: Record<string, unknown>;
}

export interface AiSubscriptionState {
  remainingCredits?: number;
  refreshCreditsDate?: number;
  tierFriendlyName?: string;
  nextTierFriendlyName?: string;
  subscriptionStartTime?: number;
  isSubscribed: boolean;
  isSubscribedToAiBenefit: boolean;
  subscribedTier?: string;
  affordableBenefits: string[];
  benefitBalances: AiBenefitBalance[];
  raw: Record<string, unknown>;
}

export type WassProductType = 'MUSE' | 'THIRD_PARTY' | 'META_AI_THREAD' | 'WARP';

export interface WassBotProfile {
  botFbid: string;
  profilePicThumbUrl?: string;
  profilePicFullUrl?: string;
  tos?: Record<string, unknown>;
  isDeprecated: boolean;
  hcaEntrypointId?: string;
  generatedEmoji?: string;
  raw: Record<string, unknown>;
}

export interface MetaAiVoiceOption {
  category?: string;
  name: string;
  identifier: string;
  subtitle?: string;
  sampleAudioUrl?: string;
  thumbnailUrl?: string;
  version?: string;
  ringColor?: string;
  raw: Record<string, unknown>;
}

export interface MetaAiCommand {
  id: string;
  name: string;
  description?: string;
  prompt?: string;
  raw: Record<string, unknown>;
}

export interface AiControlsState {
  contentSettings?: string;
  raw: Record<string, unknown>;
}

export interface WamoSubscriptionInfo {
  errorCode?: string;
  subscriptionInfo: Record<string, unknown> | null;
  raw: Record<string, unknown>;
}

export interface ContactMuseStatusInput {
  recipientLid: string;
  trustedContactToken?: string;
}

export interface ContactMuseStatus {
  recipientLid: string;
  hasMuse: boolean;
  inviteProofBase64?: string;
  connectionState?: string;
  raw: Record<string, unknown>;
}

interface EncryptedCanonicalEnvelope {
  key: string;
  data: string;
  tag: string;
  nonce: string;
}

const DEFAULT_WWW_GRAPHQL_URL = 'https://graph.whatsapp.com/graphql';
const DEFAULT_CANONICAL_STORE_ID = 'default';
const utf8Decoder = new TextDecoder('utf-8');
const inFlightCanonicalTokens = new WeakMap<
  MuseKeyStore,
  Map<string, Promise<CanonicalTokenRecord>>
>();

function resolveCanonicalStoreKey(host: MuseHost): string {
  return host.ownLid() ?? host.ownPn() ?? DEFAULT_CANONICAL_STORE_ID;
}

function isTokenExpired(record: CanonicalTokenRecord, ttlMs?: number): boolean {
  if (ttlMs === undefined || ttlMs <= 0) {
    return false;
  }
  return Date.now() - record.obtainedAtMs >= ttlMs;
}

function isGraphqlAuthFailure(res: WwwGraphqlResponse): boolean {
  if (res.httpStatus === 401 || res.httpStatus === 403) {
    return true;
  }
  if (!Array.isArray(res.errors)) {
    return false;
  }
  return res.errors.some((entry) => {
    if (entry === null || typeof entry !== 'object') {
      return false;
    }
    const code = (entry as Record<string, unknown>).code;
    return code === 190 || code === 401;
  });
}

/** Explicitly removes a cached canonical access token from the store. */
export async function invalidateCanonicalToken(
  store: MuseKeyStore,
  accountKey?: string,
  expectedToken?: CanonicalTokenRecord,
): Promise<void> {
  const key = accountKey ?? DEFAULT_CANONICAL_STORE_ID;
  if (expectedToken) {
    const existing = await store.get('canonical-token', [key]);
    const current = existing[key];
    if (
      !current ||
      current.accessToken !== expectedToken.accessToken ||
      current.obtainedAtMs !== expectedToken.obtainedAtMs
    ) {
      return;
    }
  }
  await store.set({ 'canonical-token': { [key]: null } });
}

function findChildNode(node: MuseBinaryNode, tag: string): MuseBinaryNode | undefined {
  if (!Array.isArray(node.content)) {
    return undefined;
  }
  return node.content.find((child) => child.tag === tag);
}

function findEncryptedEnvelope(value: unknown): EncryptedCanonicalEnvelope | null {
  if (value === null || typeof value !== 'object') {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findEncryptedEnvelope(item);
      if (found) {
        return found;
      }
    }
    return null;
  }

  const rec = value as Record<string, unknown>;
  if (
    typeof rec.key === 'string' &&
    typeof rec.data === 'string' &&
    typeof rec.tag === 'string' &&
    typeof rec.nonce === 'string'
  ) {
    return {
      key: rec.key,
      data: rec.data,
      tag: rec.tag,
      nonce: rec.nonce,
    };
  }

  for (const child of Object.values(rec)) {
    const found = findEncryptedEnvelope(child);
    if (found) {
      return found;
    }
  }
  return null;
}

function extractCanonicalRecord(parsed: Record<string, unknown>): CanonicalTokenRecord | null {
  let payload: Record<string, unknown> = parsed;
  if (typeof parsed.data === 'string') {
    try {
      const inner = JSON.parse(parsed.data) as unknown;
      if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
        payload = inner as Record<string, unknown>;
      }
    } catch {
      payload = parsed;
    }
  }

  const token = payload.access_token;
  if (typeof token !== 'string' || token.length === 0) {
    return null;
  }

  return {
    accessToken: token,
    fbid: typeof payload.fbid === 'string' || typeof payload.fbid === 'number'
      ? String(payload.fbid)
      : undefined,
    obtainedAtMs: Date.now(),
  };
}

function decryptCanonicalEnvelope(
  envelope: EncryptedCanonicalEnvelope,
  privateKey: crypto.KeyObject,
): CanonicalTokenRecord {
  const encryptedAesKey = Buffer.from(envelope.key, 'base64');
  const ciphertext = Buffer.from(envelope.data, 'base64');
  const authTag = Buffer.from(envelope.tag, 'base64');
  const iv = Buffer.from(envelope.nonce, 'base64');

  const aesKey = crypto.privateDecrypt(
    {
      key: privateKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha1',
    },
    encryptedAesKey,
  );

  const algorithm = aesKey.length === 16 ? 'aes-128-gcm' : 'aes-256-gcm';
  const decipher = crypto.createDecipheriv(algorithm, aesKey, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const parsed = JSON.parse(decrypted.toString('utf8')) as Record<string, unknown>;
  const record = extractCanonicalRecord(parsed);
  if (!record) {
    throw new Error('Decrypted canonical token envelope missing access_token');
  }
  return record;
}

/**
 * Obtains the Companion Canonical User Access Token via `WWWTradeNonceForAccessTokens`
 * (`<iq xmlns="w:mex">`), caching it in `store` because the `server_cache` nonce is single-use.
 */
export async function fetchCanonicalAccessToken(
  host: MuseHost,
  store: MuseKeyStore,
  docIdOrOptions: string | CanonicalTokenOptions = MUSE_GRAPHQL_DOC_IDS.WWWTradeNonceForAccessTokens,
): Promise<CanonicalTokenRecord> {
  const opts: CanonicalTokenOptions =
    typeof docIdOrOptions === 'string' ? { docId: docIdOrOptions } : docIdOrOptions;
  const docId = opts.docId ?? MUSE_GRAPHQL_DOC_IDS.WWWTradeNonceForAccessTokens;
  const storeKey = resolveCanonicalStoreKey(host);
  const existing = await store.get('canonical-token', [storeKey]);
  const cached = existing[storeKey];
  if (cached && cached.accessToken.length > 0 && !isTokenExpired(cached, opts.ttlMs)) {
    return cached;
  }

  let storeInFlight = inFlightCanonicalTokens.get(store);
  if (!storeInFlight) {
    storeInFlight = new Map<string, Promise<CanonicalTokenRecord>>();
    inFlightCanonicalTokens.set(store, storeInFlight);
  }

  const pending = storeInFlight.get(storeKey);
  if (pending) {
    return pending;
  }

  const exchangePromise = (async (): Promise<CanonicalTokenRecord> => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const spkiBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const pem = `-----BEGIN PUBLIC KEY-----\n${spkiBase64}\n-----END PUBLIC KEY-----\n`;
    const clientPubKey = Buffer.from(pem, 'utf8').toString('base64');

    const iqResult = await host.query({
      tag: 'iq',
      attrs: {
        id: host.generateStanzaId(),
        type: 'get',
        to: S_WHATSAPP_NET,
        xmlns: 'w:mex',
      },
      content: [
        {
          tag: 'query',
          attrs: { query_id: docId },
          content: Buffer.from(
            JSON.stringify({
              variables: {
                input: {
                  client_pub_key: clientPubKey,
                  request_id: crypto.randomUUID(),
                },
              },
            }),
            'utf8',
          ),
        },
      ],
    });

    const resultNode = findChildNode(iqResult, 'result');
    if (!resultNode || !resultNode.content) {
      throw new Error('MEX WWWTradeNonceForAccessTokens returned no <result> node');
    }

    const rawText =
      resultNode.content instanceof Uint8Array
        ? utf8Decoder.decode(resultNode.content)
        : String(resultNode.content);
    const parsed = JSON.parse(rawText) as { data?: unknown; errors?: unknown[] };
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      throw new Error(`MEX WWWTradeNonceForAccessTokens error: ${JSON.stringify(parsed.errors[0])}`);
    }

    const envelope = findEncryptedEnvelope(parsed.data);
    if (!envelope) {
      throw new Error('MEX WWWTradeNonceForAccessTokens response missing encrypted envelope');
    }

    const record = decryptCanonicalEnvelope(envelope, privateKey);
    await store.set({
      'canonical-token': {
        [storeKey]: record,
      },
    });
    return record;
  })();

  storeInFlight.set(storeKey, exchangePromise);
  try {
    return await exchangePromise;
  } finally {
    if (storeInFlight.get(storeKey) === exchangePromise) {
      storeInFlight.delete(storeKey);
    }
  }
}

export async function executeWwwGraphql(
  accessToken: string,
  docId: string,
  variables: Record<string, unknown> = {},
  options: WwwGraphqlOptions = {},
): Promise<WwwGraphqlResponse> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const endpoint = options.endpoint ?? DEFAULT_WWW_GRAPHQL_URL;
  const timeoutMs = options.timeoutMs ?? 15_000;

  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      access_token: accessToken,
      doc_id: docId,
      lang: 'en_US',
      variables,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text();
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    if (response.status === 401 || response.status === 403) {
      return {
        httpStatus: response.status,
        ok: false,
        errors: [{ message: `WWW GraphQL non-JSON auth response (HTTP ${response.status})` }],
      };
    }
    throw new Error(`WWW GraphQL non-JSON response (HTTP ${response.status})`);
  }

  const errors = Array.isArray(parsed.errors)
    ? parsed.errors
    : parsed.error
      ? [parsed.error]
      : undefined;
  const data =
    parsed.data !== null && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
      ? (parsed.data as Record<string, unknown>)
      : undefined;

  return {
    httpStatus: response.status,
    ok: response.ok && (!errors || errors.length === 0) && data !== undefined,
    data,
    errors,
  };
}

async function executeAuthenticatedWwwGraphql(
  host: MuseHost,
  store: MuseKeyStore,
  operationName: string,
  docId: string,
  variables: Record<string, unknown>,
  options: WwwGraphqlOptions = {},
): Promise<Record<string, unknown>> {
  const storeKey = resolveCanonicalStoreKey(host);
  const token = await fetchCanonicalAccessToken(host, store, {
    docId: options.docIds?.WWWTradeNonceForAccessTokens,
    ttlMs: options.tokenTtlMs,
  });
  const res = await executeWwwGraphql(token.accessToken, docId, variables, options);

  if (!res.ok || !res.data) {
    if (isGraphqlAuthFailure(res)) {
      await invalidateCanonicalToken(store, storeKey, token);
    }
    throw new Error(
      `${operationName} failed (HTTP ${res.httpStatus}): ${JSON.stringify(res.errors ?? [])}`,
    );
  }
  return res.data;
}

function parseWassProfileRecord(raw: Record<string, unknown>): WassBotProfile {
  const tos =
    raw.tos !== null && typeof raw.tos === 'object' && !Array.isArray(raw.tos)
      ? (raw.tos as Record<string, unknown>)
      : undefined;
  return {
    botFbid: typeof raw.bot_fbid === 'string' ? raw.bot_fbid : '',
    profilePicThumbUrl:
      typeof raw.profile_pic_thumb_url === 'string' ? raw.profile_pic_thumb_url : undefined,
    profilePicFullUrl:
      typeof raw.profile_pic_full_url === 'string' ? raw.profile_pic_full_url : undefined,
    tos,
    isDeprecated: Boolean(raw.is_deprecated),
    hcaEntrypointId:
      typeof raw.hca_entrypoint_id === 'string' ? raw.hca_entrypoint_id : undefined,
    generatedEmoji: typeof raw.generated_emoji === 'string' ? raw.generated_emoji : undefined,
    raw,
  };
}

export async function fetchHatchLinkedStatus(
  host: MuseHost,
  store: MuseKeyStore,
  options: WwwGraphqlOptions = {},
): Promise<HatchLinkedStatus> {
  const linkedDocId =
    options.docIds?.HatchLinkedStatusGetQuery ?? MUSE_GRAPHQL_DOC_IDS.HatchLinkedStatusGetQuery;
  const data = await executeAuthenticatedWwwGraphql(
    host,
    store,
    'HatchLinkedStatusGetQuery',
    linkedDocId,
    {},
    options,
  );

  const root = Object.values(data).find(
    (value): value is Record<string, unknown> =>
      value !== null && typeof value === 'object' && !Array.isArray(value),
  );
  const raw =
    root && root.linked_status !== null && typeof root.linked_status === 'object' && !Array.isArray(root.linked_status)
      ? (root.linked_status as Record<string, unknown>)
      : (root ?? data);
  const vmInfo =
    raw.vm_info !== null && typeof raw.vm_info === 'object' && !Array.isArray(raw.vm_info)
      ? (raw.vm_info as Record<string, unknown>)
      : null;

  return {
    hasChannel: Boolean(raw.has_channel),
    status: typeof raw.status === 'string' ? raw.status : undefined,
    isPaired: Boolean(raw.is_paired),
    channelFbid: typeof raw.channel_fbid === 'string' ? raw.channel_fbid : undefined,
    wasaPaired: typeof raw.wasa_paired === 'string' ? raw.wasa_paired : undefined,
    abraLinked: typeof raw.abra_linked === 'string' ? raw.abra_linked : undefined,
    vmType: typeof vmInfo?.vm_type === 'string' ? vmInfo.vm_type : undefined,
    vmState: typeof vmInfo?.vm_state === 'string' ? vmInfo.vm_state : undefined,
    raw,
  };
}

/** Fetches the account's AI subscription tier, remaining credits, refresh date, and benefit balances (`AiSubscriptionStateQuery`). */
export async function fetchAiSubscriptionState(
  host: MuseHost,
  store: MuseKeyStore,
  options: WwwGraphqlOptions = {},
): Promise<AiSubscriptionState> {
  const docId =
    options.docIds?.AiSubscriptionStateQuery ?? MUSE_GRAPHQL_DOC_IDS.AiSubscriptionStateQuery;
  const data = await executeAuthenticatedWwwGraphql(
    host,
    store,
    'AiSubscriptionStateQuery',
    docId,
    { include_benefit_balances: true },
    options,
  );

  const root = Object.values(data).find(
    (value): value is Record<string, unknown> =>
      value !== null && typeof value === 'object' && !Array.isArray(value),
  );
  const raw = root ?? data;
  const affordableBenefits = Array.isArray(raw.affordable_benefits_v2)
    ? raw.affordable_benefits_v2.filter((item): item is string => typeof item === 'string')
    : [];
  const benefitBalances: AiBenefitBalance[] = Array.isArray(raw.benefit_balances)
    ? raw.benefit_balances
        .filter(
          (item): item is Record<string, unknown> =>
            item !== null && typeof item === 'object' && !Array.isArray(item),
        )
        .map((item) => ({
          benefitType: typeof item.benefit_type === 'string' ? item.benefit_type : undefined,
          remainingCredits:
            typeof item.remaining_credits === 'number' ? item.remaining_credits : undefined,
          refreshDate: typeof item.refresh_date === 'number' ? item.refresh_date : undefined,
          raw: item,
        }))
    : [];

  return {
    remainingCredits: typeof raw.remaining_credits === 'number' ? raw.remaining_credits : undefined,
    refreshCreditsDate:
      typeof raw.refresh_credits_date === 'number' ? raw.refresh_credits_date : undefined,
    tierFriendlyName:
      typeof raw.subscription_tier_friendly_name === 'string'
        ? raw.subscription_tier_friendly_name
        : undefined,
    nextTierFriendlyName:
      typeof raw.next_ai_subscription_tier_friendly_name === 'string'
        ? raw.next_ai_subscription_tier_friendly_name
        : undefined,
    subscriptionStartTime:
      typeof raw.subscription_start_time === 'number' ? raw.subscription_start_time : undefined,
    isSubscribed: Boolean(raw.is_subscribed),
    isSubscribedToAiBenefit: Boolean(raw.is_subscribed_to_ai_benefit),
    subscribedTier: typeof raw.subscribed_tier === 'string' ? raw.subscribed_tier : undefined,
    affordableBenefits,
    benefitBalances,
    raw,
  };
}

/** Lists WASS bot profiles linked to the account (`WassAccountListProfilesQuery`). */
export async function fetchWassProfiles(
  host: MuseHost,
  store: MuseKeyStore,
  product?: WassProductType,
  options: WwwGraphqlOptions = {},
): Promise<WassBotProfile[]> {
  const docId =
    options.docIds?.WassAccountListProfilesQuery ??
    MUSE_GRAPHQL_DOC_IDS.WassAccountListProfilesQuery;
  const variables: Record<string, unknown> = product ? { product } : {};
  const data = await executeAuthenticatedWwwGraphql(
    host,
    store,
    'WassAccountListProfilesQuery',
    docId,
    variables,
    options,
  );

  const list = Object.values(data).find((value): value is unknown[] => Array.isArray(value)) ?? [];
  return list
    .filter(
      (item): item is Record<string, unknown> =>
        item !== null && typeof item === 'object' && !Array.isArray(item),
    )
    .map(parseWassProfileRecord);
}

/** Fetches a single WASS bot profile by `bot_fbid` (`WassBotProfileQuery`). */
export async function fetchWassBotProfile(
  host: MuseHost,
  store: MuseKeyStore,
  botFbid: string,
  groupJid?: string,
  options: WwwGraphqlOptions = {},
): Promise<WassBotProfile | null> {
  const docId =
    options.docIds?.WassBotProfileQuery ?? MUSE_GRAPHQL_DOC_IDS.WassBotProfileQuery;
  const variables: Record<string, unknown> = groupJid
    ? { bot_fbid: botFbid, group_jid: groupJid }
    : { bot_fbid: botFbid };
  const data = await executeAuthenticatedWwwGraphql(
    host,
    store,
    'WassBotProfileQuery',
    docId,
    variables,
    options,
  );

  const root = Object.values(data).find(
    (value): value is Record<string, unknown> =>
      value !== null && typeof value === 'object' && !Array.isArray(value),
  );
  return root ? parseWassProfileRecord(root) : null;
}

/** Checks Muse availability and connection state for up to 500 WhatsApp contacts (`HatchContactsMuseStatusQuery`). */
export async function fetchContactsMuseStatus(
  host: MuseHost,
  store: MuseKeyStore,
  contacts: ContactMuseStatusInput[],
  options: WwwGraphqlOptions = {},
): Promise<ContactMuseStatus[]> {
  if (contacts.length === 0) {
    return [];
  }
  if (contacts.length > 500) {
    throw new Error(`HatchContactsMuseStatusQuery accepts at most 500 contacts, got ${contacts.length}`);
  }

  const docId =
    options.docIds?.HatchContactsMuseStatusQuery ??
    MUSE_GRAPHQL_DOC_IDS.HatchContactsMuseStatusQuery;
  const payload = contacts.map((item) => ({
    recipient_lid: item.recipientLid,
    ...(item.trustedContactToken ? { trusted_contact_token: item.trustedContactToken } : {}),
  }));
  const data = await executeAuthenticatedWwwGraphql(
    host,
    store,
    'HatchContactsMuseStatusQuery',
    docId,
    { contacts: payload },
    options,
  );

  const list = Object.values(data).find((value): value is unknown[] => Array.isArray(value)) ?? [];
  return list
    .filter(
      (item): item is Record<string, unknown> =>
        item !== null && typeof item === 'object' && !Array.isArray(item),
    )
    .map((item) => ({
      recipientLid: typeof item.recipient_lid === 'string' ? item.recipient_lid : '',
      hasMuse: Boolean(item.has_muse),
      inviteProofBase64:
        typeof item.invite_proof_b64 === 'string' ? item.invite_proof_b64 : undefined,
      connectionState:
        typeof item.connection_state === 'string' ? item.connection_state : undefined,
      raw: item,
    }));
}

/** Fetches available Meta AI voice options (`MetaAIVoiceWAOptionsFetchQuery`). */
export async function fetchMetaAiVoiceOptions(
  host: MuseHost,
  store: MuseKeyStore,
  options: WwwGraphqlOptions = {},
): Promise<MetaAiVoiceOption[]> {
  const docId =
    options.docIds?.MetaAIVoiceWAOptionsFetchQuery ??
    MUSE_GRAPHQL_DOC_IDS.MetaAIVoiceWAOptionsFetchQuery;
  const data = await executeAuthenticatedWwwGraphql(
    host,
    store,
    'MetaAIVoiceWAOptionsFetchQuery',
    docId,
    {},
    options,
  );

  const list = Object.values(data).find((value): value is unknown[] => Array.isArray(value)) ?? [];
  return list
    .filter(
      (item): item is Record<string, unknown> =>
        item !== null && typeof item === 'object' && !Array.isArray(item),
    )
    .map((item) => ({
      category: typeof item.category === 'string' ? item.category : undefined,
      name: typeof item.name === 'string' ? item.name : '',
      identifier: typeof item.identifier === 'string' ? item.identifier : '',
      subtitle: typeof item.subtitle === 'string' ? item.subtitle : undefined,
      sampleAudioUrl:
        typeof item.sample_audio_url === 'string' ? item.sample_audio_url : undefined,
      thumbnailUrl: typeof item.thumbnail_url === 'string' ? item.thumbnail_url : undefined,
      version: typeof item.version === 'string' ? item.version : undefined,
      ringColor: typeof item.ring_color === 'string' ? item.ring_color : undefined,
      raw: item,
    }));
}

/** Fetches available Meta AI slash commands (`MetaAiCommandGetQuery`). */
export async function fetchMetaAiCommands(
  host: MuseHost,
  store: MuseKeyStore,
  options: WwwGraphqlOptions = {},
): Promise<MetaAiCommand[]> {
  const docId =
    options.docIds?.MetaAiCommandGetQuery ?? MUSE_GRAPHQL_DOC_IDS.MetaAiCommandGetQuery;
  const data = await executeAuthenticatedWwwGraphql(
    host,
    store,
    'MetaAiCommandGetQuery',
    docId,
    {},
    options,
  );

  const list = Object.values(data).find((value): value is unknown[] => Array.isArray(value)) ?? [];
  return list
    .filter(
      (item): item is Record<string, unknown> =>
        item !== null && typeof item === 'object' && !Array.isArray(item),
    )
    .map((item) => ({
      id: typeof item.id === 'string' ? item.id : '',
      name: typeof item.name === 'string' ? item.name : '',
      description: typeof item.description === 'string' ? item.description : undefined,
      prompt: typeof item.prompt === 'string' ? item.prompt : undefined,
      raw: item,
    }));
}

/** Fetches account AI content controls (`PmtaGetAiControlsQuery`). */
export async function fetchAiControls(
  host: MuseHost,
  store: MuseKeyStore,
  options: WwwGraphqlOptions = {},
): Promise<AiControlsState> {
  const docId =
    options.docIds?.PmtaGetAiControlsQuery ?? MUSE_GRAPHQL_DOC_IDS.PmtaGetAiControlsQuery;
  const data = await executeAuthenticatedWwwGraphql(
    host,
    store,
    'PmtaGetAiControlsQuery',
    docId,
    {},
    options,
  );

  const root = Object.values(data).find(
    (value): value is Record<string, unknown> =>
      value !== null && typeof value === 'object' && !Array.isArray(value),
  );
  const raw = root ?? data;
  const controls =
    raw.ai_controls !== null && typeof raw.ai_controls === 'object' && !Array.isArray(raw.ai_controls)
      ? (raw.ai_controls as Record<string, unknown>)
      : raw;

  return {
    contentSettings:
      typeof controls.content_settings === 'string' ? controls.content_settings : undefined,
    raw,
  };
}

/** Fetches WAMO AFS subscription info (`WamoAfsSubscriptionInfoQuery`). */
export async function fetchWamoSubscriptionInfo(
  host: MuseHost,
  store: MuseKeyStore,
  options: WwwGraphqlOptions = {},
): Promise<WamoSubscriptionInfo> {
  const docId =
    options.docIds?.WamoAfsSubscriptionInfoQuery ??
    MUSE_GRAPHQL_DOC_IDS.WamoAfsSubscriptionInfoQuery;
  const data = await executeAuthenticatedWwwGraphql(
    host,
    store,
    'WamoAfsSubscriptionInfoQuery',
    docId,
    {},
    options,
  );

  const root = Object.values(data).find(
    (value): value is Record<string, unknown> =>
      value !== null && typeof value === 'object' && !Array.isArray(value),
  );
  const raw = root ?? data;
  const info =
    raw.subscription_info !== null &&
    typeof raw.subscription_info === 'object' &&
    !Array.isArray(raw.subscription_info)
      ? (raw.subscription_info as Record<string, unknown>)
      : null;

  return {
    errorCode: typeof raw.error_code === 'string' ? raw.error_code : undefined,
    subscriptionInfo: info,
    raw,
  };
}

/** Fetches available GenAI media presets (`WAGenAIPresetsQuery`). */
export async function fetchGenAiPresets(
  host: MuseHost,
  store: MuseKeyStore,
  options: WwwGraphqlOptions = {},
): Promise<Record<string, unknown>> {
  const docId = options.docIds?.WAGenAIPresetsQuery ?? MUSE_GRAPHQL_DOC_IDS.WAGenAIPresetsQuery;
  return executeAuthenticatedWwwGraphql(host, store, 'WAGenAIPresetsQuery', docId, {}, options);
}
