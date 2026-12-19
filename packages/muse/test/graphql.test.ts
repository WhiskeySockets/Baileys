import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import {
  executeWwwGraphql,
  fetchAiControls,
  fetchAiSubscriptionState,
  fetchCanonicalAccessToken,
  fetchContactsMuseStatus,
  fetchGenAiPresets,
  fetchHatchLinkedStatus,
  fetchMetaAiCommands,
  fetchMetaAiVoiceOptions,
  fetchWamoSubscriptionInfo,
  fetchWassBotProfile,
  fetchWassProfiles,
  invalidateCanonicalToken,
} from '../src/graphql.js';
import type { MuseBinaryNode, MuseHost } from '../src/host.js';
import { createMemoryMuseKeyStore } from '../src/store.js';

function createStubHost(queryHandler: (node: MuseBinaryNode) => Promise<MuseBinaryNode>): MuseHost {
  return {
    ownLid: () => '10000000000001@lid',
    ownPn: () => '5511999999999@s.whatsapp.net',
    isConnected: () => true,
    generateStanzaId: () => 'STZ_GRAPHQL_1',
    getSignedDeviceIdentity: () => undefined,
    ensureBotSession: async () => {},
    hasSignalSession: async () => true,
    encryptSignal: async () => ({ type: 'msg', ciphertext: new Uint8Array() }),
    sendNode: async () => {},
    query: queryHandler,
    watchAck: () => ({ promise: Promise.resolve({}), cancel: () => {} }),
    resyncAppState: async () => {},
    downloadMms: async () => new Uint8Array(),
    downloadMmsStream: async () => Readable.from([]),
    uploadMms: async () => ({
      mediaUrl: 'https://mmg.whatsapp.net/o1/v/t24/stub',
      directPath: '/o1/v/t24/stub',
      mediaKey: new Uint8Array(32).fill(1),
      fileSha256: new Uint8Array(32).fill(2),
      fileEncSha256: new Uint8Array(32).fill(3),
      fileLength: 10,
      mediaKeyTimestamp: 1700000000,
    }),
    onMsmsg: () => () => {},
    onSyncDRootSecret: () => () => {},
    onReceipt: () => () => {},
    onConnectionChange: () => () => {},
  };
}

describe('graphql', () => {
  it('exchanges RSA-OAEP+AES-GCM canonical token once and serves subsequent calls from store', async () => {
    const store = createMemoryMuseKeyStore();
    let queryCount = 0;

    const host = createStubHost(async (node) => {
      queryCount += 1;
      const queryChild = Array.isArray(node.content) ? node.content[0] : undefined;
      assert.ok(queryChild?.content instanceof Uint8Array);
      const body = JSON.parse(Buffer.from(queryChild.content).toString('utf8')) as {
        variables: { input: { client_pub_key: string } };
      };
      const pem = Buffer.from(body.variables.input.client_pub_key, 'base64').toString('utf8');

      const aesKey = crypto.randomBytes(32);
      const iv = crypto.randomBytes(12);
      const innerPayload = JSON.stringify({
        data: JSON.stringify({ access_token: 'EAAG_TEST_TOKEN', fbid: '100000000000001' }),
        signature: 'sig',
      });

      const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
      const encrypted = Buffer.concat([cipher.update(innerPayload, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      const encryptedAesKey = crypto.publicEncrypt(
        {
          key: pem,
          padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: 'sha1',
        },
        aesKey,
      );

      const mexJson = JSON.stringify({
        data: {
          xwa2_www_trade_nonce: {
            key: encryptedAesKey.toString('base64'),
            data: encrypted.toString('base64'),
            tag: tag.toString('base64'),
            nonce: iv.toString('base64'),
          },
        },
      });

      return {
        tag: 'iq',
        attrs: { type: 'result' },
        content: [{ tag: 'result', attrs: {}, content: Buffer.from(mexJson, 'utf8') }],
      };
    });

    const first = await fetchCanonicalAccessToken(host, store);
    const second = await fetchCanonicalAccessToken(host, store);

    assert.equal(queryCount, 1);
    assert.equal(first.accessToken, 'EAAG_TEST_TOKEN');
    assert.equal(first.fbid, '100000000000001');
    assert.equal(second.accessToken, 'EAAG_TEST_TOKEN');
  });

  it('parses HatchLinkedStatusGetQuery response and propagates GraphQL errors', async () => {
    const store = createMemoryMuseKeyStore();
    await store.set({
      'canonical-token': {
        '10000000000001@lid': {
          accessToken: 'CACHED_TOKEN',
          fbid: '100000000000001',
          obtainedAtMs: 1,
        },
      },
    });
    const host = createStubHost(async () => {
      throw new Error('Should not query MEX when token is cached');
    });

    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            xwa2_hatch_linked_status_get: {
              has_channel: true,
              status: 'ACTIVE',
              is_paired: true,
              channel_fbid: '200000000000002',
              wasa_paired: 'COMPLETE',
              abra_linked: 'COMPLETE',
              vm_info: { vm_type: 'SVM', vm_state: 'ACTIVE' },
            },
          },
        }),
        { status: 200 },
      );

    const linked = await fetchHatchLinkedStatus(host, store, { fetch: mockFetch });
    assert.equal(linked.hasChannel, true);
    assert.equal(linked.isPaired, true);
    assert.equal(linked.channelFbid, '200000000000002');
    assert.equal(linked.vmType, 'SVM');
    assert.equal(linked.vmState, 'ACTIVE');

    const errorFetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ data: null, errors: [{ code: 1675030 }] }), { status: 200 });

    const errRes = await executeWwwGraphql('CACHED_TOKEN', '123', {}, { fetch: errorFetch });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.errors?.length, 1);
  });

  it('deduplicates concurrent fetchCanonicalAccessToken calls into a single MEX nonce exchange', async () => {
    const store = createMemoryMuseKeyStore();
    let queryCount = 0;

    const host = createStubHost(async (node) => {
      queryCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      const queryChild = Array.isArray(node.content) ? node.content[0] : undefined;
      assert.ok(queryChild?.content instanceof Uint8Array);
      const body = JSON.parse(Buffer.from(queryChild.content).toString('utf8')) as {
        variables: { input: { client_pub_key: string } };
      };
      const pem = Buffer.from(body.variables.input.client_pub_key, 'base64').toString('utf8');

      const aesKey = crypto.randomBytes(32);
      const iv = crypto.randomBytes(12);
      const innerPayload = JSON.stringify({
        data: JSON.stringify({ access_token: 'EAAG_DEDUP_TOKEN', fbid: '100000000000009' }),
      });

      const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
      const encrypted = Buffer.concat([cipher.update(innerPayload, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      const encryptedAesKey = crypto.publicEncrypt(
        {
          key: pem,
          padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: 'sha1',
        },
        aesKey,
      );

      return {
        tag: 'iq',
        attrs: { type: 'result' },
        content: [
          {
            tag: 'result',
            attrs: {},
            content: Buffer.from(
              JSON.stringify({
                data: {
                  xwa2_www_trade_nonce: {
                    key: encryptedAesKey.toString('base64'),
                    data: encrypted.toString('base64'),
                    tag: tag.toString('base64'),
                    nonce: iv.toString('base64'),
                  },
                },
              }),
              'utf8',
            ),
          },
        ],
      };
    });

    const [a, b, c] = await Promise.all([
      fetchCanonicalAccessToken(host, store),
      fetchCanonicalAccessToken(host, store),
      fetchCanonicalAccessToken(host, store),
    ]);

    assert.equal(queryCount, 1);
    assert.equal(a.accessToken, 'EAAG_DEDUP_TOKEN');
    assert.equal(b.accessToken, 'EAAG_DEDUP_TOKEN');
    assert.equal(c.accessToken, 'EAAG_DEDUP_TOKEN');
  });

  it('invalidates cached canonical token on HTTP 401 without auto-retrying nonce exchange and respects TTL', async () => {
    const store = createMemoryMuseKeyStore();
    await store.set({
      'canonical-token': {
        '10000000000001@lid': {
          accessToken: 'EXPIRED_OR_REVOKED',
          obtainedAtMs: Date.now() - 10_000,
        },
      },
    });

    let mexCalls = 0;
    const host = createStubHost(async () => {
      mexCalls += 1;
      throw new Error('MEX should not be retried automatically on 401');
    });

    const unauthorizedFetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Invalid token', code: 190 } }), {
        status: 401,
      });

    await assert.rejects(
      fetchHatchLinkedStatus(host, store, { fetch: unauthorizedFetch }),
      /HTTP 401/,
    );
    assert.equal(mexCalls, 0);

    const after401 = await store.get('canonical-token', ['10000000000001@lid']);
    assert.equal(after401['10000000000001@lid'], undefined);

    await store.set({
      'canonical-token': {
        '10000000000001@lid': {
          accessToken: 'OLD_TOKEN',
          obtainedAtMs: Date.now() - 60_000,
        },
      },
    });
    await assert.rejects(
      fetchCanonicalAccessToken(host, store, { ttlMs: 1_000 }),
      /MEX should not be retried/,
    );
    assert.equal(mexCalls, 1);

    await invalidateCanonicalToken(store, '10000000000001@lid');
    const afterManual = await store.get('canonical-token', ['10000000000001@lid']);
    assert.equal(afterManual['10000000000001@lid'], undefined);
  });

  it('fetches AI subscription state, WASS profiles, and contacts Muse status with batch validation', async () => {
    const store = createMemoryMuseKeyStore();
    await store.set({
      'canonical-token': {
        '10000000000001@lid': { accessToken: 'CACHED_OK', obtainedAtMs: Date.now() },
      },
    });
    const host = createStubHost(async () => {
      throw new Error('Should not call MEX');
    });

    const subFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            ai_subscription_state: {
              remaining_credits: 200000,
              refresh_credits_date: 1799456173,
              subscription_tier_friendly_name: 'WhatsApp Plus',
              is_subscribed: true,
              is_subscribed_to_ai_benefit: true,
              subscribed_tier: 'PLUS',
              affordable_benefits_v2: ['IMAGINE_IMAGE'],
              benefit_balances: [
                {
                  benefit_type: 'IMAGINE_IMAGE',
                  remaining_credits: 200000,
                  refresh_date: 1799456173,
                },
              ],
            },
          },
        }),
        { status: 200 },
      );

    const sub = await fetchAiSubscriptionState(host, store, { fetch: subFetch });
    assert.equal(sub.remainingCredits, 200000);
    assert.equal(sub.tierFriendlyName, 'WhatsApp Plus');
    assert.equal(sub.isSubscribed, true);
    assert.deepEqual(sub.affordableBenefits, ['IMAGINE_IMAGE']);
    assert.equal(sub.benefitBalances.length, 1);
    assert.equal(sub.benefitBalances[0]?.remainingCredits, 200000);

    const wassListFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            wass_account_list_profiles: [
              {
                bot_fbid: '9001',
                profile_pic_thumb_url: 'https://mmg.whatsapp.net/thumb',
                is_deprecated: false,
                generated_emoji: '🤖',
              },
            ],
          },
        }),
        { status: 200 },
      );
    const profiles = await fetchWassProfiles(host, store, 'MUSE', { fetch: wassListFetch });
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0]?.botFbid, '9001');
    assert.equal(profiles[0]?.generatedEmoji, '🤖');

    const wassOneFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            get_wass_account_profile: {
              bot_fbid: '9001',
              is_deprecated: false,
            },
          },
        }),
        { status: 200 },
      );
    const single = await fetchWassBotProfile(host, store, '9001', undefined, {
      fetch: wassOneFetch,
    });
    assert.equal(single?.botFbid, '9001');

    const contactsFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            wa_genai_muse_status_for_wa_contact_invites: [
              {
                recipient_lid: '20000000000002@lid',
                has_muse: true,
                connection_state: 'CONNECTED',
              },
            ],
          },
        }),
        { status: 200 },
      );
    const contacts = await fetchContactsMuseStatus(
      host,
      store,
      [{ recipientLid: '20000000000002@lid' }],
      { fetch: contactsFetch },
    );
    assert.equal(contacts.length, 1);
    assert.equal(contacts[0]?.hasMuse, true);

    const tooMany = Array.from({ length: 501 }, (_, i) => ({ recipientLid: `${i}@lid` }));
    await assert.rejects(
      fetchContactsMuseStatus(host, store, tooMany, { fetch: contactsFetch }),
      /at most 500 contacts/,
    );

    const voiceFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            xwa_meta_ai_voice_options_for_wa: [
              { category: 'META_AI_VOICE', name: 'Aspen', identifier: 'Meta_AI_S11', subtitle: 'Medium pitch' },
            ],
          },
        }),
        { status: 200 },
      );
    const voices = await fetchMetaAiVoiceOptions(host, store, { fetch: voiceFetch });
    assert.equal(voices[0]?.name, 'Aspen');
    assert.equal(voices[0]?.identifier, 'Meta_AI_S11');

    const cmdFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: { wa_meta_ai_command_get: [{ id: 'imagine', name: 'imagine', description: 'Create an image' }] },
        }),
        { status: 200 },
      );
    const cmds = await fetchMetaAiCommands(host, store, { fetch: cmdFetch });
    assert.equal(cmds[0]?.id, 'imagine');

    const controlsFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: { xwa_ai_controls: { ai_controls: { content_settings: 'AGE_13_PLUS' } } },
        }),
        { status: 200 },
      );
    const controls = await fetchAiControls(host, store, { fetch: controlsFetch });
    assert.equal(controls.contentSettings, 'AGE_13_PLUS');

    const wamoFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: { xwa_query_wamo_afs_subscription_info: { error_code: 'NO_WAMO_AFS_SUBSCRIPTION', subscription_info: null } },
        }),
        { status: 200 },
      );
    const wamo = await fetchWamoSubscriptionInfo(host, store, { fetch: wamoFetch });
    assert.equal(wamo.errorCode, 'NO_WAMO_AFS_SUBSCRIPTION');

    const presetsFetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ data: { xfb_genai_media_preset_list: [] } }), { status: 200 });
    const presets = await fetchGenAiPresets(host, store, { fetch: presetsFetch });
    assert.ok('xfb_genai_media_preset_list' in presets);
  });

  it('invalidates cached token on non-JSON HTTP 401 and does not read unowned default tokens for a named account', async () => {
    const store = createMemoryMuseKeyStore();
    await store.set({
      'canonical-token': {
        default: { accessToken: 'UNOWNED_DEFAULT', obtainedAtMs: 1 },
        '10000000000001@lid': { accessToken: 'OWN_TOKEN', obtainedAtMs: 2 },
      },
    });
    const host = createStubHost(async () => {
      throw new Error('Should not query MEX');
    });

    const nonJson401: typeof globalThis.fetch = async () => new Response('', { status: 401 });
    await assert.rejects(
      fetchHatchLinkedStatus(host, store, { fetch: nonJson401 }),
      /HTTP 401/,
    );

    const after = await store.get('canonical-token', ['10000000000001@lid', 'default']);
    assert.equal(after['10000000000001@lid'], undefined);
    assert.equal(after.default?.accessToken, 'UNOWNED_DEFAULT');
  });
});
