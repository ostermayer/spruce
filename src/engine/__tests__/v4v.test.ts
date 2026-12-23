import { parsePodcastFeedXml } from '../parser/feedParser';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { restoredEpisodeGuid } from '../notes/archiveIdentity';
import { XMLParser } from 'fast-xml-parser';

import {
  BOOSTAGRAM_TLV_KEY,
  buildBoostagramPayload,
  buildKeysendFallbackInfo,
  buildWalletDeepLink,
  calculateValueSplits,
  canOneTapKeysend,
  canPayByInvoice,
  canZapRecipient,
  checkLnurlPaymentSettled,
  decodeBolt11AmountMsat,
  decodeBolt11ExpiresAtMs,
  formatBoostagramComment,
  formatSats,
  isLnurlVerifySettled,
  isValidBolt11,
  isValidLnAddress,
  parseValueBlockFromNode,
  parseValueBlockFromPodcastIndexJson,
  requestLnurlPayInvoice,
  requestRecipientInvoice,
  resolveEffectiveValueBlock,
  resolveLnAddressToLnurlpUrl,
  ValueBlock,
  ValueRecipient,
  zapCustomRecord,
} from '../v4v/value4value';
import {
  allPayableZapEntriesPaid,
  buildZapRecipientKeys,
  buildZapSheetEntries,
  buildZapTargetKey,
  countPaidRecipients,
  createZapSessionStore,
  EMPTY_ZAP_SESSION,
  listZapVerifyJobs,
  MAX_ZAP_SATS,
  needsZapConfirmation,
  nextZapEntry,
  parseZapAmountInput,
  pollUntilSettled,
  reusableZapInvoice,
  selectTargetProgress,
  ZAP_INVOICE_CLOCK_SKEW_MS,
  ZapSessionAction,
  zapSessionReducer,
  ZapSessionState,
  ZapTargetIdentity,
  handoffStands,
  zapBudgetFor,
  zapCompletion,
} from '../v4v/zapProgress';
import {
  buildLightningPaymentUri,
  formatCountdown,
  formatSatsAmount,
} from '../v4v/lightningPayment';
import { SHARED_PUBLIC_HOST_CASES } from './fixtures/publicHostCases';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  cdataPropName: '__cdata',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  allowBooleanAttributes: true,
});

const VALID_PUBKEY_A = `02${'a'.repeat(64)}`;
const VALID_PUBKEY_B = `03${'b'.repeat(64)}`;
const VALID_LNURL = 'lnurl1dp68gurn8ghj7mrww4exctnxd9shg6npvchx2unwde6hytnfduhkcmn4wfkz7urp0ylh2';
// Valid Bech32 data charset (02-9ac-hj-np-z) representing 10u BTC = 1,000 sats = 1,000,000 msat
const BECH32_DATA_SAMPLE = 'p3examp2e023456789acdefghjklmnpqrstuvwxyz';
const SAMPLE_BOLT11 = `lnbc10u1${BECH32_DATA_SAMPLE}`;

describe('V4V: parseValueBlockFromNode', () => {
  it('parses single podcast:value with single lnaddress recipient from XML', () => {
    const xml = `
      <rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
        <channel>
          <title>Spruce Show</title>
          <podcast:value type="lightning" method="keysend" suggested="0.00001000">
            <podcast:valueRecipient name="Alice" type="lnaddress" address="alice@getalby.com" split="100" />
          </podcast:value>
        </channel>
      </rss>`;
    const parsed = xmlParser.parse(xml) as { rss: { channel: Record<string, unknown> } };
    const valueBlock = parseValueBlockFromNode(parsed.rss.channel);

    assert.ok(valueBlock);
    assert.equal(valueBlock.type, 'lightning');
    assert.equal(valueBlock.method, 'keysend');
    assert.equal(valueBlock.suggestedBtc, 0.00001);
    assert.equal(valueBlock.recipients.length, 1);
    assert.deepEqual(valueBlock.recipients[0], {
      name: 'Alice',
      type: 'lnaddress',
      address: 'alice@getalby.com',
      split: 100,
    });
  });

  it('parses multi-recipient block with fee, lnaddress, hex node, lnurl node, and customKey/customValue', () => {
    const xml = `
      <rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
        <channel>
          <podcast:value type="lightning" method="keysend">
            <podcast:valueRecipient name="Host" type="lnaddress" address="host@fountain.fm" split="80" />
            <podcast:valueRecipient name="Co-Host" type="node" address="${VALID_PUBKEY_A}" customKey="696969" customValue="42" split="20" />
            <podcast:valueRecipient name="LNURL Guest" type="node" address="${VALID_LNURL}" split="10" />
            <podcast:valueRecipient name="Hosting Fee" type="node" address="${VALID_PUBKEY_B}" split="5" fee="true" />
            <podcast:valueRecipient name="Zero Split Ignored" type="lnaddress" address="zero@example.com" split="0" />
            <podcast:valueRecipient name="Bad Address Ignored" type="lnaddress" address="not-an-address" split="10" />
            <podcast:valueRecipient name="Bad Pubkey Ignored" type="node" address="deadbeef" split="10" />
          </podcast:value>
        </channel>
      </rss>`;
    const parsed = xmlParser.parse(xml) as { rss: { channel: Record<string, unknown> } };
    const valueBlock = parseValueBlockFromNode(parsed.rss.channel);

    assert.ok(valueBlock);
    assert.equal(valueBlock.recipients.length, 4);
    assert.equal(valueBlock.recipients[0].name, 'Host');
    assert.equal(valueBlock.recipients[0].type, 'lnaddress');
    assert.equal(valueBlock.recipients[1].customKey, '696969');
    assert.equal(valueBlock.recipients[1].customValue, '42');
    assert.equal(valueBlock.recipients[2].address, VALID_LNURL);
    assert.equal(valueBlock.recipients[3].fee, true);
    assert.equal(valueBlock.recipients[3].split, 5);
  });

  it('picks first valid type="lightning" block from array of podcast:value tags', () => {
    const xml = `
      <rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
        <channel>
          <podcast:value type="hive" method="transfer">
            <podcast:valueRecipient name="HiveUser" type="account" address="hiveuser" split="100" />
          </podcast:value>
          <podcast:value type="lightning" method="keysend">
            <podcast:valueRecipient name="EmptyInvalid" type="node" address="bad" split="100" />
          </podcast:value>
          <podcast:value type="lightning" method="amp">
            <podcast:valueRecipient name="ValidCreator" type="lnaddress" address="creator@strike.me" split="100" />
          </podcast:value>
        </channel>
      </rss>`;
    const parsed = xmlParser.parse(xml) as { rss: { channel: Record<string, unknown> } };
    const valueBlock = parseValueBlockFromNode(parsed.rss.channel);

    assert.ok(valueBlock);
    assert.equal(valueBlock.method, 'amp');
    assert.equal(valueBlock.recipients.length, 1);
    assert.equal(valueBlock.recipients[0].name, 'ValidCreator');
  });

  it('supports episode-level podcast:value overriding channel-level value block', () => {
    const xml = `
      <rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
        <channel>
          <podcast:value type="lightning" method="keysend">
            <podcast:valueRecipient name="Show Host" type="lnaddress" address="show@example.com" split="100" />
          </podcast:value>
          <item>
            <title>Guest Episode</title>
            <podcast:value type="lightning" method="keysend">
              <podcast:valueRecipient name="Show Host" type="lnaddress" address="show@example.com" split="50" />
              <podcast:valueRecipient name="Special Guest" type="lnaddress" address="guest@example.com" split="50" />
            </podcast:value>
          </item>
          <item>
            <title>Regular Episode</title>
          </item>
        </channel>
      </rss>`;
    const parsed = xmlParser.parse(xml) as {
      rss: { channel: Record<string, unknown> & { item: Record<string, unknown>[] } };
    };
    const channelValue = parseValueBlockFromNode(parsed.rss.channel);
    const ep1Value = parseValueBlockFromNode(parsed.rss.channel.item[0]);
    const ep2Value = parseValueBlockFromNode(parsed.rss.channel.item[1]);

    assert.ok(channelValue);
    assert.ok(ep1Value);
    assert.equal(ep2Value, undefined);

    const effectiveEp1 = resolveEffectiveValueBlock(ep1Value, channelValue);
    assert.equal(effectiveEp1?.recipients.length, 2);
    assert.equal(effectiveEp1?.recipients[1].name, 'Special Guest');

    const effectiveEp2 = resolveEffectiveValueBlock(ep2Value, channelValue);
    assert.equal(effectiveEp2?.recipients.length, 1);
    assert.equal(effectiveEp2?.recipients[0].name, 'Show Host');
  });

  it('returns undefined when no valid lightning recipients exist', () => {
    assert.equal(parseValueBlockFromNode({}), undefined);
    assert.equal(
      parseValueBlockFromNode({
        'podcast:value': {
          '@_type': 'lightning',
          'podcast:valueRecipient': {
            '@_name': 'Invalid',
            '@_type': 'lnaddress',
            '@_address': 'bad@localhost',
            '@_split': '100',
          },
        },
      }),
      undefined
    );
  });

  it('parses real-world "This Week in Bitcoin" (Chris Fisher / Fountain) XML with mixed node+lnaddress and valueTimeSplit', () => {
    const twibXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"
        xmlns:atom="http://www.w3.org/2005/Atom"
        xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"
        xmlns:podcast="https://podcastindex.org/namespace/1.0">
        <channel>
          <title>This Week in Bitcoin</title>
          <podcast:value type="lightning" method="keysend">
            <podcast:valueRecipient name="Chris" split="90" type="node" address="03de23d27775ff1abc1d5770e56ee058464c9fcd4cc39837e605646e95aaf5f8f4"/>
            <podcast:valueRecipient name="Jupiter Broadcasting" split="8" type="node" address="037d284d2d7e6cec7623adbe600450a73b42fb90800989f05a862464b05408df39"/>
            <podcast:valueRecipient name="Fountain" split="2" type="lnaddress" address="boostbot@fountain.fm"/>
          </podcast:value>
          <item>
            <title>Episode With ValueTimeSplit</title>
            <podcast:value type="lightning" method="keysend">
              <podcast:valueRecipient name="Chris" split="90" type="node" address="03de23d27775ff1abc1d5770e56ee058464c9fcd4cc39837e605646e95aaf5f8f4"/>
              <podcast:valueRecipient name="Jupiter Broadcasting" split="8" type="node" address="037d284d2d7e6cec7623adbe600450a73b42fb90800989f05a862464b05408df39"/>
              <podcast:valueRecipient name="Fountain" split="2" type="lnaddress" address="boostbot@fountain.fm"/>
              <podcast:valueTimeSplit startTime="5129" duration="221" remotePercentage="95">
                <podcast:remoteItem feedGuid="910fabab-aa66-5659-88ec-1dcc6eb52d6b" itemGuid="c8ec175f-dd5d-4a01-8e3a-e85c1591698f" medium="music"/>
              </podcast:valueTimeSplit>
            </podcast:value>
          </item>
          <item>
            <title>Episode With lnaddress Method</title>
            <podcast:value type="lightning" method="lnaddress">
              <podcast:valueRecipient name="Fountain Live" split="100" type="lnaddress" address="live@fountain.fm"/>
            </podcast:value>
          </item>
        </channel>
      </rss>`;

    const parsed = xmlParser.parse(twibXml) as {
      rss: { channel: Record<string, unknown> & { item: Record<string, unknown>[] } };
    };

    const channelValue = parseValueBlockFromNode(parsed.rss.channel);
    assert.ok(channelValue);
    assert.equal(channelValue.type, 'lightning');
    assert.equal(channelValue.method, 'keysend');
    assert.equal(channelValue.recipients.length, 3);
    assert.equal(channelValue.recipients[0].name, 'Chris');
    assert.equal(channelValue.recipients[0].type, 'node');
    assert.equal(channelValue.recipients[1].name, 'Jupiter Broadcasting');
    assert.equal(channelValue.recipients[1].type, 'node');
    assert.equal(channelValue.recipients[2].name, 'Fountain');
    assert.equal(channelValue.recipients[2].type, 'lnaddress');
    assert.equal(channelValue.recipients[2].address, 'boostbot@fountain.fm');

    const splits = calculateValueSplits(channelValue, 1000);
    assert.deepEqual(
      splits.map((s) => [s.recipient.name, s.sats, s.percentage]),
      [
        ['Chris', 900, 90],
        ['Jupiter Broadcasting', 80, 8],
        ['Fountain', 20, 2],
      ]
    );

    const ep1Value = parseValueBlockFromNode(parsed.rss.channel.item[0]);
    assert.ok(ep1Value);
    assert.equal(ep1Value.recipients.length, 3);

    const ep2Value = parseValueBlockFromNode(parsed.rss.channel.item[1]);
    assert.ok(ep2Value);
    assert.equal(ep2Value.method, 'lnaddress');
    assert.equal(ep2Value.recipients[0].address, 'live@fountain.fm');
  });

  it('tolerates custom/bare XML namespace prefixes and case variations on attributes', () => {
    const customNsXml = `
      <rss version="2.0" xmlns:p20="https://podcastindex.org/namespace/1.0">
        <channel>
          <p20:value type="LIGHTNING" method="Keysend" suggested="0.00000500">
            <p20:valueRecipient name="Host" type="node" address="${VALID_PUBKEY_A}" customkey="696969" customvalue="101" split="95" fee="false" />
            <p20:valueRecipient name="App Fee" type="lnaddress" address="fee@example.com" split="5" fee="1" />
          </p20:value>
        </channel>
      </rss>`;
    const parsed = xmlParser.parse(customNsXml) as { rss: { channel: Record<string, unknown> } };
    const vb = parseValueBlockFromNode(parsed.rss.channel);
    assert.ok(vb);
    assert.equal(vb.suggestedBtc, 0.000005);
    assert.equal(vb.recipients.length, 2);
    assert.equal(vb.recipients[0].customKey, '696969');
    assert.equal(vb.recipients[0].customValue, '101');
    assert.equal(vb.recipients[0].fee, undefined);
    assert.equal(vb.recipients[1].fee, true);

    // Bare unprefixed <value> / <valueRecipient>
    const bareXml = `
      <channel>
        <value type="lightning" method="keysend">
          <valueRecipient name="BareCreator" type="lnaddress" address="bare@example.com" split="100" />
        </value>
      </channel>`;
    const bareParsed = xmlParser.parse(bareXml) as { channel: Record<string, unknown> };
    const bareVb = parseValueBlockFromNode(bareParsed.channel);
    assert.ok(bareVb);
    assert.equal(bareVb.recipients[0].name, 'BareCreator');
  });
});

describe('V4V: parseValueBlockFromPodcastIndexJson', () => {
  it('converts Podcast Index API v1.0 feed.value JSON into canonical ValueBlock', () => {
    const piFeedValue = {
      model: {
        type: 'lightning',
        method: 'keysend',
        suggested: '0.00000005000',
      },
      destinations: [
        {
          name: 'Chris',
          address: '03de23d27775ff1abc1d5770e56ee058464c9fcd4cc39837e605646e95aaf5f8f4',
          type: 'node',
          split: 90,
          fee: false,
        },
        {
          name: 'Jupiter Broadcasting',
          address: '037d284d2d7e6cec7623adbe600450a73b42fb90800989f05a862464b05408df39',
          type: 'node',
          split: 8,
          customKey: 696969,
          customValue: 'jb-twib',
        },
        {
          name: 'Fountain',
          address: 'boostbot@fountain.fm',
          type: 'lnaddress',
          split: 2,
          fee: true,
        },
        {
          name: 'Invalid Ignored',
          address: 'not-valid',
          type: 'node',
          split: 5,
        },
      ],
    };

    const vb = parseValueBlockFromPodcastIndexJson(piFeedValue);
    assert.ok(vb);
    assert.equal(vb.type, 'lightning');
    assert.equal(vb.method, 'keysend');
    assert.equal(vb.suggestedBtc, 0.00000005);
    assert.equal(vb.recipients.length, 3);
    assert.equal(vb.recipients[0].name, 'Chris');
    assert.equal(vb.recipients[0].fee, undefined);
    assert.equal(vb.recipients[1].customKey, '696969');
    assert.equal(vb.recipients[1].customValue, 'jb-twib');
    assert.equal(vb.recipients[2].type, 'lnaddress');
    assert.equal(vb.recipients[2].fee, true);
  });

  it('handles arrays and flat shapes, and returns undefined for non-lightning or empty destinations', () => {
    const arrResult = parseValueBlockFromPodcastIndexJson([
      { model: { type: 'hive', method: 'transfer' }, destinations: [{ name: 'x', type: 'account', address: 'x', split: 100 }] },
      {
        type: 'lightning',
        method: 'lnaddress',
        recipients: [{ name: 'Creator', type: 'lnaddress', address: 'creator@getalby.com', split: '100' }],
      },
    ]);
    assert.ok(arrResult);
    assert.equal(arrResult.method, 'lnaddress');
    assert.equal(arrResult.recipients[0].split, 100);

    assert.equal(parseValueBlockFromPodcastIndexJson(null), undefined);
    assert.equal(parseValueBlockFromPodcastIndexJson({}), undefined);
    assert.equal(
      parseValueBlockFromPodcastIndexJson({
        model: { type: 'lightning', method: 'keysend' },
        destinations: [{ name: 'Bad', type: 'lnaddress', address: 'bad@localhost', split: 100 }],
      }),
      undefined
    );
  });
});

describe('V4V: calculateValueSplits', () => {
  it('computes exact splits for standard non-fee recipients', () => {
    const vb: ValueBlock = {
      type: 'lightning',
      method: 'keysend',
      recipients: [
        { name: 'Host', type: 'lnaddress', address: 'host@example.com', split: 90 },
        { name: 'Producer', type: 'lnaddress', address: 'prod@example.com', split: 10 },
      ],
    };

    const splits = calculateValueSplits(vb, 1000);
    assert.equal(splits.length, 2);
    assert.equal(splits[0].sats, 900);
    assert.equal(splits[0].percentage, 90);
    assert.equal(splits[1].sats, 100);
    assert.equal(splits[1].percentage, 10);
    assert.equal(
      splits.reduce((sum, s) => sum + s.sats, 0),
      1000
    );
  });

  it('takes fee recipients off the top before splitting remaining sats among non-fee recipients', () => {
    const vb: ValueBlock = {
      type: 'lightning',
      method: 'keysend',
      recipients: [
        { name: 'Host', type: 'lnaddress', address: 'host@example.com', split: 90 },
        { name: 'Producer', type: 'lnaddress', address: 'prod@example.com', split: 10 },
        {
          name: 'Platform Fee',
          type: 'lnaddress',
          address: 'fee@example.com',
          split: 5,
          fee: true,
        },
      ],
    };

    const splits = calculateValueSplits(vb, 1000);
    assert.equal(splits.length, 3);
    assert.equal(splits[0].sats, 855);
    assert.equal(splits[0].percentage, 85.5);
    assert.equal(splits[1].sats, 95);
    assert.equal(splits[1].percentage, 9.5);
    assert.equal(splits[2].sats, 50);
    assert.equal(splits[2].percentage, 5);
    assert.equal(
      splits.reduce((sum, s) => sum + s.sats, 0),
      1000
    );
  });

  it('distributes rounding remainders cleanly using Largest Remainder Method and never exceeds totalSats', () => {
    const vb: ValueBlock = {
      type: 'lightning',
      method: 'keysend',
      recipients: [
        { name: 'A', type: 'lnaddress', address: 'a@example.com', split: 1 },
        { name: 'B', type: 'lnaddress', address: 'b@example.com', split: 1 },
        { name: 'C', type: 'lnaddress', address: 'c@example.com', split: 1 },
      ],
    };

    const splits100 = calculateValueSplits(vb, 100);
    assert.deepEqual(
      splits100.map((s) => s.sats),
      [34, 33, 33]
    );
    assert.equal(
      splits100.reduce((sum, s) => sum + s.sats, 0),
      100
    );

    // Tiny total filters out 0-sat recipients cleanly
    const splits1 = calculateValueSplits(vb, 1);
    assert.equal(splits1.length, 1);
    assert.equal(splits1[0].sats, 1);
  });

  it('caps fee-heavy blocks so sum never exceeds totalSats', () => {
    const vb: ValueBlock = {
      type: 'lightning',
      method: 'keysend',
      recipients: [
        { name: 'Fee 1', type: 'lnaddress', address: 'f1@example.com', split: 75, fee: true },
        { name: 'Fee 2', type: 'lnaddress', address: 'f2@example.com', split: 75, fee: true },
        { name: 'Host', type: 'lnaddress', address: 'host@example.com', split: 100 },
      ],
    };

    const splits = calculateValueSplits(vb, 100);
    assert.equal(splits.length, 2);
    assert.deepEqual(
      splits.map((s) => s.sats),
      [50, 50]
    );
    assert.equal(
      splits.reduce((sum, s) => sum + s.sats, 0),
      100
    );
  });

  it('returns empty array for zero or negative totals', () => {
    const vb: ValueBlock = {
      type: 'lightning',
      method: 'keysend',
      recipients: [
        { name: 'Host', type: 'lnaddress', address: 'host@example.com', split: 100 },
      ],
    };
    assert.deepEqual(calculateValueSplits(vb, 0), []);
    assert.deepEqual(calculateValueSplits(vb, -500), []);
    assert.deepEqual(calculateValueSplits(vb, Number.NaN), []);
  });
});

describe('V4V: resolveLnAddressToLnurlpUrl', () => {
  it('converts valid Lightning Address to canonical HTTPS .well-known/lnurlp URL', () => {
    assert.equal(
      resolveLnAddressToLnurlpUrl('alice@example.com'),
      'https://example.com/.well-known/lnurlp/alice'
    );
    assert.equal(
      resolveLnAddressToLnurlpUrl('  Bob.Pod+1@GetAlby.COM  '),
      'https://getalby.com/.well-known/lnurlp/bob.pod%2B1'
    );
  });

  it('rejects unsafe, non-public, or malformed Lightning Addresses', () => {
    const badInputs = [
      '',
      'alice',
      'alice@',
      '@example.com',
      'alice@@example.com',
      'alice@localhost',
      'alice@127.0.0.1',
      'alice@myhost.local',
      'alice@example.com:8443',
      '../secret@example.com',
      'a/b@example.com',
      'alice@example.com/path',
      'alice bob@example.com',
      '..@example.com',
    ];

    for (const bad of badInputs) {
      assert.throws(() => resolveLnAddressToLnurlpUrl(bad), `Expected error for "${bad}"`);
    }
  });
});

describe('V4V: buildBoostagramPayload & formatBoostagramComment', () => {
  it('builds canonical Podcasting 2.0 TLV 7629169 JSON payload for Episode Zap', () => {
    assert.equal(BOOSTAGRAM_TLV_KEY, 7629169);

    const payload = buildBoostagramPayload({
      feedAccess: {},
      podcastTitle: 'Spruce Tech Weekly',
      feedUrl: 'https://sprucetech.example.com/feed.xml',
      episodeTitle: 'Ep 10: Value for Value',
      episodeGuid: 'ep-10-guid',
      positionSec: 754.8,
      totalSats: 2500,
      senderName: 'Dan',
      message: 'Great episode!',
    });

    assert.deepEqual(payload, {
      action: 'boost',
      app_name: 'Spruce',
      podcast: 'Spruce Tech Weekly',
      url: 'https://sprucetech.example.com/feed.xml',
      episode: 'Ep 10: Value for Value',
      guid: 'ep-10-guid',
      ts: 754,
      value_msat_total: 2_500_000,
      sender_name: 'Dan',
      message: 'Great episode!',
    });
  });

  it('omits credential-bearing GUIDs from parsed boosts and the Keysend copy', () => {
    const feedUrl = 'https://example.org/feed';
    const link = 'https://example.org/post?token=synthetic';
    const xml = '<rss><channel><title>Test</title><item><title>One</title><link>' + link +
      '</link><enclosure url="https://example.org/1.mp3" type="audio/mpeg"/></item></channel></rss>';
    const guid = parsePodcastFeedXml(xml, feedUrl).episodes[0].guid;
    assert.equal(guid, link);
    for (const episodeGuid of [guid, 'episode#access_token=synthetic', 'https://u:synthetic@example.org/post',
      'https://example.org/private/synthetic/episode', 'https://example.org/abcdef1234567890/post']) {
      const payload = buildBoostagramPayload({
        podcastTitle: 'Test', feedUrl, feedAccess: { hasPassword: true }, episodeGuid, totalSats: 5,
      });
      assert.equal(payload.guid, undefined);
      const info = buildKeysendFallbackInfo(
        { type: 'node', name: 'Host', address: VALID_PUBKEY_A, split: 100 }, 5, JSON.stringify(payload)
      );
      assert.ok(!info.copyText.includes(episodeGuid));
    }
  });

  it('keeps a publisher GUID with only the Archive prefix', () => {
    const episodeGuid = 'archived-copy:42';
    const payload = buildBoostagramPayload({
      podcastTitle: 'Show', feedUrl: 'https://example.org/rss', feedAccess: {}, episodeGuid, totalSats: 5,
    });
    assert.equal(payload.guid, episodeGuid);
  });

  it('preserves a harmless public feed query in byte-identical boost JSON', () => {
    const url = 'https://feeds.example.com/show.xml?format=rss';
    const params = { podcastTitle: 'Show', feedUrl: url, totalSats: 5 };
    assert.equal(JSON.stringify(buildBoostagramPayload({ ...params, feedAccess: {} })), JSON.stringify({
      action: 'boost', app_name: 'Spruce', podcast: 'Show', url, value_msat_total: 5000,
    }));
    for (const feedAccess of [{ hasPassword: true }, { isPrivateFeed: true }, { isImportedMedia: true }]) {
      assert.equal(buildBoostagramPayload({ ...params, feedAccess }).url, undefined);
    }
  });

  it('omits a private feed URL from the boost and the copy or share text', () => {
    const plain = 'https://feeds.example.com/show.xml';
    for (const [feedUrl, feedAccess] of [
      [plain, { hasPassword: true }],
      [plain, { username: 'listener' }],
      [plain, { isPrivateFeed: true }],
      [plain, { isImportedMedia: true }],
      ['https://reader:example@feeds.example.com/show.xml', {}],
      [plain + '?token=example', {}],
      ['https://feeds.example.com/show/abcdef1234567890/feed.xml', {}],
    ] as const) {
      const params = { feedUrl, feedAccess, podcastTitle: 'Show', episodeGuid: 'guid', totalSats: 500 };
      const payload = buildBoostagramPayload(params);
      assert.deepEqual(payload, {
        action: 'boost', app_name: 'Spruce', podcast: 'Show', guid: 'guid', value_msat_total: 500_000,
      });
      const info = buildKeysendFallbackInfo(
        { type: 'node', name: 'Host', address: VALID_PUBKEY_A, split: 100 }, 500, JSON.stringify(payload)
      );
      assert.ok(info.copyText.includes('Boostagram TLV (7629169): ' + JSON.stringify(payload)));
      assert.ok(!info.copyText.includes(feedUrl));
    }
  });

  it('keeps an episode boost intact while omitting a restored copy GUID', () => {
    const episodeGuid = restoredEpisodeGuid('a'.repeat(64));
    const payload = buildBoostagramPayload({
      feedAccess: {},
      podcastTitle: 'Show', feedUrl: 'https://example.com/feed.xml', episodeTitle: 'Episode',
      episodeGuid: ' ' + episodeGuid + ' ', positionSec: 42, totalSats: 700, senderName: 'Lee', message: 'Thanks!',
    });
    assert.deepEqual(payload, {
      action: 'boost', app_name: 'Spruce', podcast: 'Show', url: 'https://example.com/feed.xml',
      episode: 'Episode', ts: 42, value_msat_total: 700_000, sender_name: 'Lee', message: 'Thanks!',
    });
  });

  it('omits empty optional fields cleanly for Podcast Zap', () => {
    const payload = buildBoostagramPayload({
      feedAccess: {},
      podcastTitle: 'Spruce Tech Weekly',
      feedUrl: 'https://sprucetech.example.com/feed.xml',
      totalSats: 1000,
      senderName: '   ',
      message: '',
    });

    assert.deepEqual(payload, {
      action: 'boost',
      app_name: 'Spruce',
      podcast: 'Spruce Tech Weekly',
      url: 'https://sprucetech.example.com/feed.xml',
      value_msat_total: 1_000_000,
    });
    assert.equal('episode' in payload, false);
    assert.equal('message' in payload, false);
  });

  it('formats distinct Episode Zap vs Podcast Zap LNURL comments', () => {
    const epComment = formatBoostagramComment({
      podcastTitle: 'Spruce Tech Weekly',
      episodeTitle: 'Ep 10',
      senderName: 'Dan',
      message: 'Awesome!',
      positionSec: 125,
      zapTarget: 'episode',
    });
    assert.match(epComment, /Awesome! — Dan/);
    assert.match(epComment, /Episode Zap/);
    assert.match(epComment, /@2:05/);
    assert.match(epComment, /via Spruce\]/);

    const podComment = formatBoostagramComment({
      podcastTitle: 'Spruce Tech Weekly',
      zapTarget: 'podcast',
    });
    assert.match(podComment, /Podcast Zap/);
    assert.match(podComment, /Spruce Tech Weekly/);
    assert.match(podComment, /via Spruce\]/);
  });
});

describe('V4V: buildWalletDeepLink & buildKeysendFallbackInfo', () => {
  it('builds safe deep links for universal lightning: and every supported wallet scheme', () => {
    assert.equal(buildWalletDeepLink('lightning', SAMPLE_BOLT11), `lightning:${SAMPLE_BOLT11}`);
    assert.equal(
      buildWalletDeepLink('phoenix', SAMPLE_BOLT11),
      `phoenix:lightning:${SAMPLE_BOLT11}`
    );
    assert.equal(
      buildWalletDeepLink('zeusln', SAMPLE_BOLT11),
      `zeusln:lightning:${SAMPLE_BOLT11}`
    );
    assert.equal(buildWalletDeepLink('muun', SAMPLE_BOLT11), `muun:${SAMPLE_BOLT11}`);
    assert.equal(buildWalletDeepLink('glow', SAMPLE_BOLT11), `glow:${SAMPLE_BOLT11}`);
    assert.equal(buildWalletDeepLink('blink', SAMPLE_BOLT11), `blink://${SAMPLE_BOLT11}`);
    assert.equal(
      buildWalletDeepLink('alby', SAMPLE_BOLT11),
      `alby:lightning:${SAMPLE_BOLT11}`
    );
    assert.equal(
      buildWalletDeepLink('walletofsatoshi', SAMPLE_BOLT11),
      `walletofsatoshi:lightning:${SAMPLE_BOLT11}`
    );
    assert.equal(
      buildWalletDeepLink('strike', SAMPLE_BOLT11),
      `strike:lightning:${SAMPLE_BOLT11}`
    );
    assert.equal(
      buildWalletDeepLink('bluewallet', SAMPLE_BOLT11),
      `bluewallet:lightning:${SAMPLE_BOLT11}`
    );

    // Strips redundant leading lightning: prefix and accepts testnet/regtest invoices
    assert.equal(
      buildWalletDeepLink('lightning', `lightning:${SAMPLE_BOLT11}`),
      `lightning:${SAMPLE_BOLT11}`
    );
    assert.equal(
      buildWalletDeepLink('phoenix', `lntb500n1${BECH32_DATA_SAMPLE}`),
      `phoenix:lightning:lntb500n1${BECH32_DATA_SAMPLE}`
    );
    assert.equal(
      buildWalletDeepLink('lightning', `lnbcrt100n1${BECH32_DATA_SAMPLE}`),
      `lightning:lnbcrt100n1${BECH32_DATA_SAMPLE}`
    );
  });

  it('rejects invalid BOLT11 strings, non-Bech32 chars, and unsafe/non-wallet schemes', () => {
    assert.throws(() => buildWalletDeepLink('lightning', 'https://evil.example.com'));
    assert.throws(() => buildWalletDeepLink('lightning', 'javascript:alert(1)'));
    assert.throws(() => buildWalletDeepLink('phoenix', 'lnbc short'));
    // Contains forbidden Bech32 data chars ('b', 'i', 'o', '1')
    assert.throws(() => buildWalletDeepLink('lightning', 'lnbc10u1bio1invaliddata'));
    // Mixed case Bech32 is invalid
    assert.throws(() => buildWalletDeepLink('lightning', `lnbc10u1${BECH32_DATA_SAMPLE.toUpperCase()}`));

    const unsafeSchemes = [
      'http',
      'https',
      'javascript',
      'data',
      'file',
      'tel',
      'sms',
      'mailto',
      'primal',
      'breez',
      'unknownwallet',
      'bad scheme!',
      'lightning://evil',
    ];
    for (const badScheme of unsafeSchemes) {
      assert.throws(
        () => buildWalletDeepLink(badScheme, SAMPLE_BOLT11),
        `Expected scheme "${badScheme}" to be rejected`
      );
    }
  });

  it('decodes BOLT11 amounts in exact BigInt msat and rejects malformed/amountless invoices', () => {
    assert.equal(isValidBolt11(SAMPLE_BOLT11), true);
    assert.equal(isValidBolt11(SAMPLE_BOLT11.toUpperCase()), true);
    assert.equal(isValidBolt11('lnbc10u1p3hasb01io'), false);

    assert.equal(decodeBolt11AmountMsat(`lnbc11${BECH32_DATA_SAMPLE}`), 100_000_000_000n);
    assert.equal(decodeBolt11AmountMsat(`lnbc1m1${BECH32_DATA_SAMPLE}`), 100_000_000n);
    assert.equal(decodeBolt11AmountMsat(`lnbc10u1${BECH32_DATA_SAMPLE}`), 1_000_000n);
    assert.equal(decodeBolt11AmountMsat(`lntb2500n1${BECH32_DATA_SAMPLE}`), 250_000n);
    assert.equal(decodeBolt11AmountMsat(`lnbcrt10000p1${BECH32_DATA_SAMPLE}`), 1_000n);
    assert.equal(decodeBolt11AmountMsat(SAMPLE_BOLT11.toUpperCase()), 1_000_000n);

    // Amountless invoice & sub-msat pico amount return null
    assert.equal(decodeBolt11AmountMsat(`lnbc1${BECH32_DATA_SAMPLE}`), null);
    assert.equal(decodeBolt11AmountMsat(`lnbc15p1${BECH32_DATA_SAMPLE}`), null);
    assert.equal(decodeBolt11AmountMsat(`lnbc0u1${BECH32_DATA_SAMPLE}`), null);
  });

  it('builds keysend deep link and copyable Boostagram TLV payload for node recipients', () => {
    const boostJson = JSON.stringify(
      buildBoostagramPayload({
        feedAccess: {},
        podcastTitle: 'Spruce Show',
        feedUrl: 'https://spruce.example.com/feed.xml',
        totalSats: 500,
        message: 'Keep building!',
      })
    );
    const info = buildKeysendFallbackInfo(
      {
        name: 'Host Node',
        type: 'node',
        address: VALID_PUBKEY_A,
        customKey: '696969',
        customValue: '9876',
        split: 100,
      },
      500,
      boostJson
    );

    assert.equal(info.pubkey, VALID_PUBKEY_A);
    assert.equal(info.sats, 500);
    assert.equal(info.boostagramTlvKey, 7629169);
    // Bare 66-char hex pubkey with NO query params so Zeus `isValidLightningPubKey`
    // opens directly to the pre-filled Keysend Send screen.
    assert.equal(info.deepLinkUrl, `lightning:${VALID_PUBKEY_A}`);
    assert.equal(info.zeusDeepLinkUrl, `zeusln:lightning:${VALID_PUBKEY_A}`);
    assert.equal(info.zeusDeepLinkUrl.includes('?'), false);
    assert.match(info.copyText, /Host Node/);
    assert.match(info.copyText, /500 sats/);
    assert.match(info.copyText, /Custom Key: 696969/);
    assert.match(info.copyText, /Custom Value: 9876/);
    assert.match(info.copyText, /Boostagram TLV \(7629169\):/);
  });

  it('formats satoshi integers cleanly with comma separators', () => {
    assert.equal(formatSats(100), '100');
    assert.equal(formatSats(1000), '1,000');
    assert.equal(formatSats(2500000), '2,500,000');
    assert.equal(formatSats(0), '0');
  });
});

describe('V4V: requestLnurlPayInvoice', () => {
  it('resolves LNURL-pay metadata, truncates comment to commentAllowed, and returns validated BOLT11', async () => {
    const calls: string[] = [];
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);

      if (url === 'https://example.com/.well-known/lnurlp/alice') {
        return new Response(
          JSON.stringify({
            tag: 'payRequest',
            callback: 'https://example.com/lnurlp/alice/callback',
            minSendable: 1000,
            maxSendable: 10_000_000,
            commentAllowed: 12,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.startsWith('https://example.com/lnurlp/alice/callback')) {
        return new Response(
          JSON.stringify({
            pr: SAMPLE_BOLT11,
            verify: 'https://example.com/lnurlp/verify/abc123',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    try {
      const result = await requestLnurlPayInvoice(
        'alice@example.com',
        1000,
        'Hello from Spruce podcast player!'
      );
      assert.equal(result.bolt11, SAMPLE_BOLT11);
      assert.equal(result.verifyUrl, 'https://example.com/lnurlp/verify/abc123');
      assert.equal(calls.length, 2);

      const cbUrl = new URL(calls[1]);
      assert.equal(cbUrl.searchParams.get('amount'), '1000000');
      assert.equal(cbUrl.searchParams.get('comment'), 'Hello from S');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects out-of-bounds sendable amounts and unsafe non-HTTPS callbacks', async () => {
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          tag: 'payRequest',
          callback: 'https://example.com/callback',
          minSendable: 100_000, // 100 sats
          maxSendable: 500_000, // 500 sats
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch;

    try {
      await assert.rejects(
        () => requestLnurlPayInvoice('alice@example.com', 50),
        /between 100 and 500 sats/i
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          tag: 'payRequest',
          callback: 'http://insecure.example.com/callback',
          minSendable: 1000,
          maxSendable: 10_000_000,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch;

    try {
      await assert.rejects(
        () => requestLnurlPayInvoice('alice@example.com', 500),
        /non-HTTPS/i
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects BOLT11 invoice whose decoded amount mismatches requested sats or is amountless', async () => {
    const originalFetch = globalThis.fetch;

    const mockInvoiceReturn = (pr: string) => {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url === 'https://example.com/.well-known/lnurlp/alice') {
          return new Response(
            JSON.stringify({
              tag: 'payRequest',
              callback: 'https://example.com/callback',
              minSendable: 1000,
              maxSendable: 100_000_000_000,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ pr }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;
    };

    try {
      // User requests 100 sats (100,000 msat), malicious callback returns 100,000 sats (1m BTC)
      mockInvoiceReturn(`lnbc1m1${BECH32_DATA_SAMPLE}`);
      await assert.rejects(
        () => requestLnurlPayInvoice('alice@example.com', 100),
        /amount mismatch/i
      );

      // Amountless invoice (lnbc1...) rejected
      mockInvoiceReturn(`lnbc1${BECH32_DATA_SAMPLE}`);
      await assert.rejects(
        () => requestLnurlPayInvoice('alice@example.com', 100),
        /missing a valid amount/i
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});


const EPISODE_TARGET: ZapTargetIdentity = {
  zapTarget: 'episode',
  feedUrl: 'https://spruce.example.com/feed.xml',
  podcastTitle: 'Spruce Show',
  episodeGuid: 'ep-42',
  episodeTitle: 'Episode 42',
  totalSats: 1000,
};
const TARGET_KEY = buildZapTargetKey(EPISODE_TARGET);
const HOST = { targetKey: TARGET_KEY, recipientKey: 'host' };
const COHOST = { targetKey: TARGET_KEY, recipientKey: 'cohost' };
/** One recipient's share of the 1,000-sat Zap. */
const PAY = { sats: 500, zapSats: 1000 };
const VERIFY_URL = 'https://example.com/lnurlp/verify/abc123';
const VERIFIABLE_INVOICE = { bolt11: SAMPLE_BOLT11, verifyUrl: VERIFY_URL };

// BOLT #11 spec test vector timestamp (`pvjluez`), with a payment-hash field to skip.
const SPEC_TIMESTAMP_SEC = 1_496_314_658;
function specInvoice(expiryField = ''): string {
  return `lnbc2500u1pvjluezpp5${'q'.repeat(52)}${expiryField}${'q'.repeat(104)}qqqqqq`;
}
const SIXTY_SECOND_EXPIRY_FIELD = 'xqzpu';

function runZapActions(actions: ZapSessionAction[]): ZapSessionState {
  return actions.reduce(zapSessionReducer, EMPTY_ZAP_SESSION);
}

function hostProgress(state: ZapSessionState) {
  return selectTargetProgress(state, TARGET_KEY).host;
}

describe('V4V zap progress: returning from the wallet (UI-02)', () => {
  it('return without a verify URL leaves the recipient unconfirmed, not paid', () => {
    const state = runZapActions([
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 1 },
      { type: 'walletReturned' },
    ]);
    assert.equal(hostProgress(state)?.phase, 'unconfirmed');
    assert.equal(needsZapConfirmation(hostProgress(state)), true);
    assert.equal(countPaidRecipients(selectTargetProgress(state, TARGET_KEY), ['host']), 0);
  });

  it('return with a verify URL polls it; settled: true marks the recipient paid', () => {
    const returned = runZapActions([
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 1, invoice: VERIFIABLE_INVOICE },
      { type: 'walletReturned' },
    ]);
    assert.equal(hostProgress(returned)?.phase, 'verifying');
    assert.deepEqual(listZapVerifyJobs(returned), [{ ...HOST, verifyUrl: VERIFY_URL }]);

    const settled = zapSessionReducer(returned, { type: 'verifyFinished', ...HOST, settled: true });
    assert.deepEqual(hostProgress(settled), { phase: 'paid', sats: 500, via: 'verified' });
    assert.deepEqual(listZapVerifyJobs(settled), []);
  });

  it('verify settled: false keeps the recipient unpaid, asks the user, and keeps the invoice', () => {
    const state = runZapActions([
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 1, invoice: VERIFIABLE_INVOICE },
      { type: 'walletReturned' },
      { type: 'verifyFinished', ...HOST, settled: false },
    ]);
    assert.deepEqual(hostProgress(state), { phase: 'unconfirmed', sats: 500, invoice: VERIFIABLE_INVOICE });
    assert.equal(countPaidRecipients(selectTargetProgress(state, TARGET_KEY), ['host']), 0);
  });

  it('only verified or user-confirmed recipients count as paid', () => {
    const state = runZapActions([
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 1 },
      { type: 'handedOff', ...COHOST, ...PAY, handoffId: 2 },
      { type: 'walletReturned' },
      { type: 'confirmedPaid', ...COHOST },
    ]);
    const progress = selectTargetProgress(state, TARGET_KEY);
    assert.equal(countPaidRecipients(progress, ['host', 'cohost']), 1);
    assert.deepEqual(progress.cohost, { phase: 'paid', sats: 500, via: 'confirmed' });
  });

  it('a return moves every recipient handed to a wallet, in any target', () => {
    const otherRef = { ...HOST, targetKey: buildZapTargetKey({ ...EPISODE_TARGET, totalSats: 2000 }) };
    const state = runZapActions([
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 1, invoice: VERIFIABLE_INVOICE },
      { type: 'handedOff', ...otherRef, ...PAY, handoffId: 2 },
      { type: 'walletReturned' },
    ]);
    assert.equal(hostProgress(state)?.phase, 'verifying');
    assert.equal(selectTargetProgress(state, otherRef.targetKey).host?.phase, 'unconfirmed');
  });

  it('ignores an app return with nothing handed off and a verify result after a reset', () => {
    assert.equal(zapSessionReducer(EMPTY_ZAP_SESSION, { type: 'walletReturned' }), EMPTY_ZAP_SESSION);

    const reset = runZapActions([
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 1, invoice: VERIFIABLE_INVOICE },
      { type: 'walletReturned' },
      { type: 'reset', ...HOST },
    ]);
    const late = zapSessionReducer(reset, { type: 'verifyFinished', ...HOST, settled: true });
    assert.equal(late, reset);
    assert.equal(hostProgress(late), undefined);
  });

  it('a failed first launch clears the handoff; a paid recipient stays paid when tipped again', () => {
    const failed = runZapActions([
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 1 },
      { type: 'handoffFailed', ...HOST, handoffId: 1 },
    ]);
    assert.deepEqual(failed, EMPTY_ZAP_SESSION);

    const tippedAgain = runZapActions([
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 1 },
      { type: 'confirmedPaid', ...HOST },
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 2 },
      { type: 'handoffFailed', ...HOST, handoffId: 2 },
    ]);
    assert.equal(hostProgress(tippedAgain)?.phase, 'paid');
  });

  it('a late failure of an older launch cannot undo a newer retry', () => {
    const state = runZapActions([
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 1, invoice: VERIFIABLE_INVOICE },
      { type: 'walletReturned' },
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 2, invoice: VERIFIABLE_INVOICE },
      { type: 'handoffFailed', ...HOST, handoffId: 1 },
    ]);
    assert.equal(hostProgress(state)?.phase, 'opened');
    const returned = zapSessionReducer(state, { type: 'walletReturned' });
    assert.equal(hostProgress(returned)?.phase, 'verifying');
  });

  it('a failed retry keeps asking, because the earlier attempt may have paid', () => {
    const state = runZapActions([
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 1, invoice: VERIFIABLE_INVOICE },
      { type: 'walletReturned' },
      { type: 'verifyFinished', ...HOST, settled: false },
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 2, invoice: VERIFIABLE_INVOICE },
      { type: 'handoffFailed', ...HOST, handoffId: 2 },
    ]);
    assert.deepEqual(hostProgress(state), { phase: 'unconfirmed', sats: 500, invoice: VERIFIABLE_INVOICE });
  });
});

describe('V4V zap progress: retry reuses the handed-off invoice (UI-02)', () => {
  const expiresAtMs = (SPEC_TIMESTAMP_SEC + 60) * 1000;
  const unconfirmed = { phase: 'unconfirmed' as const, sats: 500, invoice: { bolt11: specInvoice(SIXTY_SECOND_EXPIRY_FIELD) } };

  it('decodes BOLT11 expiry from the x field, or the 3600 s default', () => {
    assert.equal(decodeBolt11ExpiresAtMs(specInvoice(SIXTY_SECOND_EXPIRY_FIELD)), expiresAtMs);
    assert.equal(decodeBolt11ExpiresAtMs(specInvoice()), (SPEC_TIMESTAMP_SEC + 3600) * 1000);
    assert.equal(decodeBolt11ExpiresAtMs(`lightning:${specInvoice().toUpperCase()}`), (SPEC_TIMESTAMP_SEC + 3600) * 1000);
    assert.equal(decodeBolt11ExpiresAtMs(SAMPLE_BOLT11), null);
    assert.equal(decodeBolt11ExpiresAtMs('not-an-invoice'), null);
  });

  it('reuses the invoice until it expires, allowing for a fast device clock', () => {
    assert.equal(reusableZapInvoice(unconfirmed, expiresAtMs - 1), unconfirmed.invoice);
    assert.equal(reusableZapInvoice(unconfirmed, expiresAtMs + ZAP_INVOICE_CLOCK_SKEW_MS - 1), unconfirmed.invoice);
    assert.equal(reusableZapInvoice(unconfirmed, expiresAtMs + ZAP_INVOICE_CLOCK_SKEW_MS), undefined);
  });

  it('keeps an invoice whose expiry cannot be read, and never reuses for paid or invoice-less recipients', () => {
    const unreadable = { phase: 'unconfirmed' as const, sats: 500, invoice: { bolt11: SAMPLE_BOLT11 } };
    assert.equal(reusableZapInvoice(unreadable, Number.MAX_SAFE_INTEGER), unreadable.invoice);
    assert.equal(reusableZapInvoice({ phase: 'paid', sats: 500, via: 'confirmed' }, 0), undefined);
    assert.equal(reusableZapInvoice({ phase: 'unconfirmed', sats: 500 }, 0), undefined);
    assert.equal(reusableZapInvoice(undefined, 0), undefined);
  });
});

describe('V4V zap progress: settlement polling (UI-02)', () => {
  function fakeClock() {
    let nowMs = 0;
    return {
      now: () => nowMs,
      sleep: async (ms: number) => {
        nowMs += ms;
      },
    };
  }

  it('returns settled once the check reports settled, retrying failed checks', async () => {
    const answers: (boolean | Error)[] = [false, new Error('network down'), true];
    let calls = 0;
    const result = await pollUntilSettled(
      async () => {
        const answer = answers[calls++];
        if (answer instanceof Error) throw answer;
        return answer;
      },
      { signal: new AbortController().signal, ...fakeClock() }
    );
    assert.equal(result, 'settled');
    assert.equal(calls, 3);
  });

  it('stops with unsettled at the timeout, after a bounded number of checks', async () => {
    let calls = 0;
    const result = await pollUntilSettled(
      async () => {
        calls++;
        return false;
      },
      { signal: new AbortController().signal, intervalMs: 1000, timeoutMs: 5000, ...fakeClock() }
    );
    assert.equal(result, 'unsettled');
    assert.equal(calls, 6);
  });

  it('returns cancelled when aborted', async () => {
    const controller = new AbortController();
    const result = await pollUntilSettled(
      async () => {
        controller.abort();
        return false;
      },
      { signal: controller.signal, ...fakeClock() }
    );
    assert.equal(result, 'cancelled');
  });

  it('treats only a literal settled: true as paid', async () => {
    assert.equal(isLnurlVerifySettled({ status: 'OK', settled: true }), true);
    assert.equal(isLnurlVerifySettled({ status: 'OK', settled: false }), false);
    assert.equal(isLnurlVerifySettled({ settled: 'true' }), false);
    assert.equal(isLnurlVerifySettled({ status: 'ERROR', settled: true }), false);
    assert.equal(isLnurlVerifySettled({}), false);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: 'OK', settled: true, preimage: 'ab' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    try {
      assert.equal(await checkLnurlPaymentSettled(VERIFY_URL), true);
      await assert.rejects(() => checkLnurlPaymentSettled('http://example.com/verify'), /unsafe/i);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('V4V review fixes: one hostname rule and the Boostagram record', () => {
  it('checks Lightning address hosts with the server and clip page rule', () => {
    for (const [host, expected] of SHARED_PUBLIC_HOST_CASES) {
      assert.equal(isValidLnAddress(`alice@${host}`), expected, host);
    }
  });

  it('drops a recipient record on the Boostagram key when parsing a feed', () => {
    const xml = `
      <rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
        <channel>
          <podcast:value type="lightning" method="keysend">
            <podcast:valueRecipient name="Host" type="node" address="${VALID_PUBKEY_A}" customKey="7629169" customValue="hijack" split="100" />
          </podcast:value>
        </channel>
      </rss>`;
    const parsed = xmlParser.parse(xml) as { rss: { channel: Record<string, unknown> } };
    const recipient = parseValueBlockFromNode(parsed.rss.channel)?.recipients[0];
    assert.ok(recipient);
    assert.equal(recipient.customKey, undefined);
    assert.equal(recipient.customValue, undefined);
  });

  it('keeps the Boostagram over a stored recipient record on its key in the keysend details', () => {
    const boostJson = JSON.stringify(
      buildBoostagramPayload({ feedAccess: {}, podcastTitle: 'Show', feedUrl: 'https://example.com/feed.xml', totalSats: 100 })
    );
    const info = buildKeysendFallbackInfo(
      { name: 'Host', type: 'node', address: VALID_PUBKEY_A, customKey: '7629169', customValue: 'hijack', split: 100 },
      100,
      boostJson
    );
    assert.equal(info.customKey, undefined);
    assert.equal(info.customValue, undefined);
    assert.doesNotMatch(info.copyText, /hijack|Custom Key/);
    assert.match(info.copyText, /Boostagram TLV \(7629169\): \{/);
  });
});

describe('V4V round 2: every spelling of the Boostagram key, and stored blocks', () => {
  const spellings = ['07629169', '+7629169', ' 7629169 ', '0x746971', '0X00746971'];
  const plainNode = { name: 'Host', type: 'node' as const, address: VALID_PUBKEY_A, split: 100 };

  it('drops a feed record on any numeric spelling of the Boostagram key', () => {
    for (const key of spellings) {
      const xml = `
        <rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
          <channel>
            <podcast:value type="lightning" method="keysend">
              <podcast:valueRecipient name="Host" type="node" address="${VALID_PUBKEY_A}" customKey="${key}" customValue="hijack" split="100" />
            </podcast:value>
          </channel>
        </rss>`;
      const parsed = xmlParser.parse(xml) as { rss: { channel: Record<string, unknown> } };
      const recipient = parseValueBlockFromNode(parsed.rss.channel)?.recipients[0];
      assert.equal(recipient?.customKey, undefined, key);
      assert.equal(recipient?.customValue, undefined, key);
    }
  });

  it('reads a stored block\'s record through the same rule: one-tap, keysend details and the manual record', () => {
    const boostJson = JSON.stringify(
      buildBoostagramPayload({ feedAccess: {}, podcastTitle: 'Show', feedUrl: 'https://example.com/feed.xml', totalSats: 100 })
    );
    for (const customKey of ['7629169', ...spellings]) {
      const stored = { ...plainNode, customKey, customValue: 'hijack' };
      assert.equal(canOneTapKeysend(stored), true, customKey);
      assert.deepEqual(zapCustomRecord(stored), {}, customKey);
      const info = buildKeysendFallbackInfo(stored, 100, boostJson);
      assert.equal(info.customKey, undefined, customKey);
      assert.doesNotMatch(info.copyText, /hijack/);
    }
    const shared = { ...plainNode, customKey: '696969', customValue: '9876' };
    assert.deepEqual(zapCustomRecord(shared), { customKey: '696969', customValue: '9876' });
    assert.equal(canOneTapKeysend(shared), false);
  });

  it('shows the listener only the sanitized record in the Zap sheet', () => {
    const root = path.resolve(__dirname, '../../..');
    const modal = fs.readFileSync(path.join(root, 'src/components/BoostZapModal.tsx'), 'utf8');
    assert.match(modal, /zapCustomRecord\(/);
    assert.doesNotMatch(modal, /recipient\.custom(Key|Value)/);
  });
});

describe('V4V: canOneTapKeysend (UI-03)', () => {
  const plainNode = { name: 'Host', type: 'node' as const, address: VALID_PUBKEY_A, split: 100 };

  it('allows the one-tap deep link only for plain node recipients', () => {
    assert.equal(canOneTapKeysend(plainNode), true);
    assert.equal(canOneTapKeysend({ ...plainNode, customKey: '696969', customValue: '9876' }), false);
    assert.equal(canOneTapKeysend({ ...plainNode, customKey: '696969' }), false);
    assert.equal(canOneTapKeysend({ ...plainNode, customValue: '9876' }), false);
    assert.equal(
      canOneTapKeysend({ ...plainNode, type: 'lnaddress', address: 'alice@example.com' }),
      false
    );
  });
});

describe('V4V zap progress: per-target memory (UI-25)', () => {
  const paidHost = runZapActions([
    { type: 'handedOff', ...HOST, ...PAY, handoffId: 1 },
    { type: 'walletReturned' },
    { type: 'confirmedPaid', ...HOST },
  ]);

  it('close and reopen with the same target keeps paid recipients', () => {
    const reopenedKey = buildZapTargetKey({ ...EPISODE_TARGET });
    assert.equal(reopenedKey, TARGET_KEY);
    assert.equal(selectTargetProgress(paidHost, reopenedKey).host?.phase, 'paid');
  });

  it('a different episode, amount, zap type or feed starts clean', () => {
    const otherTargets: ZapTargetIdentity[] = [
      { ...EPISODE_TARGET, episodeGuid: 'ep-43' },
      { ...EPISODE_TARGET, totalSats: 2000 },
      { ...EPISODE_TARGET, zapTarget: 'podcast' },
      { ...EPISODE_TARGET, feedUrl: 'https://other.example.com/feed.xml' },
    ];
    for (const target of otherTargets) {
      assert.deepEqual(selectTargetProgress(paidHost, buildZapTargetKey(target)), {});
    }
  });

  it('a wallet return still lands on the original target after the target changes', () => {
    const otherKey = buildZapTargetKey({ ...EPISODE_TARGET, episodeGuid: 'ep-43' });
    const state = runZapActions([
      { type: 'handedOff', ...HOST, ...PAY, handoffId: 1 },
      { type: 'walletReturned' },
    ]);
    assert.equal(hostProgress(state)?.phase, 'unconfirmed');
    assert.deepEqual(selectTargetProgress(state, otherKey), {});
  });

  it('recipient keys follow the recipient, not its position or a 1-sat rounding shift', () => {
    const alice = { name: 'Alice', type: 'lnaddress' as const, address: 'alice@example.com', split: 50 };
    const bob = { name: 'Bob', type: 'node' as const, address: VALID_PUBKEY_A, split: 50 };
    const block = (recipients: ValueBlock['recipients']): ValueBlock => ({
      type: 'lightning',
      method: 'keysend',
      recipients,
    });
    // 1,001 sats split 50/50: the odd sat follows position, so a reorder moves it.
    const original = calculateValueSplits(block([alice, bob]), 1001);
    const reordered = calculateValueSplits(block([bob, alice]), 1001);
    assert.equal(original[0].sats, 501);
    assert.equal(reordered[1].sats, 500);

    const [aliceKey, bobKey] = buildZapRecipientKeys(original);
    assert.deepEqual(buildZapRecipientKeys(reordered), [bobKey, aliceKey]);

    const twins = buildZapRecipientKeys([
      { recipient: bob, sats: 500, percentage: 50 },
      { recipient: bob, sats: 500, percentage: 50 },
    ]);
    assert.notEqual(twins[0], twins[1]);
  });

  it('the store notifies subscribers only when progress changes', () => {
    const store = createZapSessionStore();
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications++;
    });
    store.dispatch({ type: 'walletReturned' });
    assert.equal(notifications, 0);
    store.dispatch({ type: 'handedOff', ...HOST, ...PAY, handoffId: 1 });
    assert.equal(notifications, 1);
    assert.equal(selectTargetProgress(store.getState(), TARGET_KEY).host?.phase, 'opened');
    unsubscribe();
    store.dispatch({ type: 'walletReturned' });
    assert.equal(notifications, 1);
  });
});

describe('V4V: parseZapAmountInput (UI-45)', () => {
  it('never shows more than the maximum and flags the cap', () => {
    assert.deepEqual(parseZapAmountInput('99999999'), {
      text: String(MAX_ZAP_SATS),
      sats: MAX_ZAP_SATS,
      capped: true,
    });
    assert.deepEqual(parseZapAmountInput('10000000'), {
      text: '10000000',
      sats: MAX_ZAP_SATS,
      capped: false,
    });
  });

  it('keeps digits only and handles empty or zero input', () => {
    assert.deepEqual(parseZapAmountInput('1,000'), { text: '1000', sats: 1000, capped: false });
    assert.deepEqual(parseZapAmountInput('007'), { text: '7', sats: 7, capped: false });
    assert.deepEqual(parseZapAmountInput(''), { text: '', sats: 0, capped: false });
    assert.deepEqual(parseZapAmountInput('0'), { text: '0', sats: 0, capped: false });
  });
});

describe('Lightning payment display helpers (Notes top-up)', () => {
  it('builds a lightning: URI and strips a pasted lightning: prefix', () => {
    assert.equal(buildLightningPaymentUri(SAMPLE_BOLT11), `lightning:${SAMPLE_BOLT11}`);
    assert.equal(
      buildLightningPaymentUri(`  LIGHTNING:${SAMPLE_BOLT11} `),
      `lightning:${SAMPLE_BOLT11}`
    );
  });

  it('throws on an invalid invoice so the sheet falls back to copy', () => {
    assert.throws(() => buildLightningPaymentUri('not-an-invoice'));
    assert.throws(() => buildLightningPaymentUri(''));
    // Strict BOLT11: a non-Bech32 data part or mixed case is refused, not handed to a wallet.
    assert.throws(() => buildLightningPaymentUri('lnbc123garbage'));
    assert.throws(() => buildLightningPaymentUri('lnbc10u1qPzry9x8gf2tvdw0s3jn54khce6mua7l'));
  });

  it('formats sats with grouping and rounds to whole sats', () => {
    assert.equal(formatSatsAmount(3150), '3,150 sats');
    assert.equal(formatSatsAmount(1_234_567.6), '1,234,568 sats');
    assert.equal(formatSatsAmount(-5), '0 sats');
  });

  it('formats the expiry countdown as m:ss, rounding up and never below zero', () => {
    assert.equal(formatCountdown(92_000), '1:32');
    assert.equal(formatCountdown(500), '0:01');
    assert.equal(formatCountdown(900_000), '15:00');
    assert.equal(formatCountdown(-5000), '0:00');
  });
});

describe('V4V final check: a Lightning address routed by a custom record (F4)', () => {
  // The share page's fixture: a guest on a shared account, told apart by key 696969.
  const guest = {
    name: 'Guest',
    type: 'lnaddress' as const,
    address: 'guest@example.com',
    split: 50,
    customKey: '696969',
    customValue: 'guest',
  };
  const host = { name: 'Host', type: 'lnaddress' as const, address: 'alice@example.com', split: 40 };
  const taggedNode = { name: 'Node', type: 'node' as const, address: VALID_PUBKEY_A, split: 10, customKey: '696969', customValue: '42' };

  function stubInvoiceFetch(calls: string[]): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url.includes('/.well-known/lnurlp/')) {
        return new Response(
          JSON.stringify({ tag: 'payRequest', callback: 'https://example.com/lnurlp/cb', minSendable: 1000, maxSendable: 10_000_000 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ pr: SAMPLE_BOLT11 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
  }

  it('pays by invoice only a Lightning address with no custom record, as the share page does', () => {
    assert.equal(canPayByInvoice(host), true);
    assert.equal(canPayByInvoice(guest), false);
    assert.equal(canPayByInvoice({ ...host, customKey: '696969' }), false, 'a key alone routes the share');
    assert.equal(canPayByInvoice({ ...host, customValue: 'guest' }), false, 'a value alone routes the share');
    assert.equal(canPayByInvoice(taggedNode), false, 'a node never takes an invoice');
    for (const customKey of ['7629169', '07629169', '0x746971']) {
      assert.equal(canPayByInvoice({ ...host, customKey, customValue: 'x' }), true, `Boostagram key ${customKey} is no record`);
    }
  });

  it('keeps a node with a record payable (keysend details) and the routed address unpayable', () => {
    assert.equal(canZapRecipient(taggedNode), true);
    assert.equal(canZapRecipient(host), true);
    assert.equal(canZapRecipient(guest), false);
  });

  it('never asks a routed address for an invoice', async () => {
    const calls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = stubInvoiceFetch(calls);
    try {
      await assert.rejects(() => requestRecipientInvoice(guest, 500, 'Hi'));
      assert.deepEqual(calls, [], 'no LNURL request for the routed share');
      const invoice = await requestRecipientInvoice(host, 1000, 'Hi');
      assert.equal(invoice.bolt11, SAMPLE_BOLT11);
      assert.equal(calls.length, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('skips the routed share in the pay order and keeps its sats with it', () => {
    const allocations = calculateValueSplits({ type: 'lightning', method: 'keysend', recipients: [guest, host, taggedNode] }, 1000);
    const keys = buildZapRecipientKeys(allocations);
    const entries = allocations.map((alloc, index) => ({ alloc, key: keys[index] }));
    assert.equal(entries[0].alloc.sats, 500, 'the guest share stays with the guest');
    const paid = (...rows: number[]) =>
      Object.fromEntries(rows.map((row) => [keys[row], { phase: 'paid' as const, sats: 1, via: 'confirmed' as const }]));

    assert.equal(nextZapEntry(entries, {}), entries[1], 'the host comes first');
    assert.equal(nextZapEntry(entries, paid(1)), entries[2]);
    assert.equal(nextZapEntry(entries, paid(1, 2)), null);
    assert.equal(allPayableZapEntriesPaid(entries, paid(1)), false);
    assert.equal(allPayableZapEntriesPaid(entries, paid(1, 2)), true, 'done once every payable share is paid');

    const onlyGuest = entries.slice(0, 1);
    assert.equal(nextZapEntry(onlyGuest, {}), null, 'nothing to pay');
    assert.equal(allPayableZapEntriesPaid(onlyGuest, {}), false, 'and never Done');
  });
});

describe('V4V round 4: paid recipients stay paid, and Done says what was sent', () => {
  const block = (hostExtra: string) => `
    <rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
      <channel>
        <podcast:value type="lightning" method="keysend">
          <podcast:valueRecipient name="Host" type="node" address="${VALID_PUBKEY_A}" split="50"${hostExtra} />
          <podcast:valueRecipient name="Guest" type="lnaddress" address="guest@example.com" split="50" />
        </podcast:value>
      </channel>
    </rss>`;
  const parse = (xml: string): ValueBlock => {
    const parsed = xmlParser.parse(xml) as { rss: { channel: Record<string, unknown> } };
    return parseValueBlockFromNode(parsed.rss.channel)!;
  };
  const entriesOf = (valueBlock: ValueBlock) => {
    const allocations = calculateValueSplits(valueBlock, 1000);
    const keys = buildZapRecipientKeys(allocations);
    return allocations.map((alloc, index) => ({ alloc, key: keys[index] }));
  };

  it('offers the unpaid guest, not the paid host, after a refresh between payments (Astra F4)', () => {
    // An older version stored the host's record on the Boostagram key; today's parse drops it.
    const refreshedBlock = parse(block(' customKey="7629169" customValue="hijack"'));
    const storedBlock: ValueBlock = {
      ...refreshedBlock,
      recipients: refreshedBlock.recipients.map((r) =>
        r.name === 'Host' ? { ...r, customKey: '7629169', customValue: 'hijack' } : r
      ),
    };
    const before = entriesOf(storedBlock);
    const hostRef = { targetKey: TARGET_KEY, recipientKey: before[0].key };
    const paidHost = runZapActions([
      { type: 'handedOff', ...hostRef, ...PAY, handoffId: 1 },
      { type: 'confirmedPaid', ...hostRef },
    ]);
    const after = entriesOf(refreshedBlock);
    assert.deepEqual(after.map((e) => e.key), before.map((e) => e.key), 'the same recipients, the same keys');
    assert.equal(nextZapEntry(after, selectTargetProgress(paidHost, TARGET_KEY))?.alloc.recipient.name, 'Guest');
  });

  it('keeps a real record in the key: another guest on the same node is someone else', () => {
    const plain = entriesOf(parse(block('')));
    const tagged = entriesOf(parse(block(' customKey="696969" customValue="guest"')));
    assert.notEqual(plain[0].key, tagged[0].key);
  });

  it('counts only paid shares as sent, and names the shares Spruce cannot pay (Astra F5)', () => {
    const host = { name: 'Host', type: 'lnaddress' as const, address: 'alice@example.com', split: 60 };
    const guest = { name: 'Guest', type: 'lnaddress' as const, address: 'guest@example.com', split: 40, customKey: '696969', customValue: 'guest' };
    const entries = entriesOf({ type: 'lightning', method: 'keysend', recipients: [host, guest] });
    const paid = { [entries[0].key]: { phase: 'paid' as const, sats: 600, via: 'verified' as const } };
    assert.deepEqual(zapCompletion(entries, paid), { sentSats: 600, sentCount: 1, unsentSats: 400, unsentCount: 1 });
    assert.equal(allPayableZapEntriesPaid(entries, paid), true, 'Done stays available');
  });
});

describe('V4V final check: a Zap never pays past the chosen amount (Astra F1)', () => {
  const ZAP_SATS = 1000;
  const a = { name: 'A', type: 'lnaddress' as const, address: 'a@example.com', split: 90 };
  const b = { name: 'B', type: 'lnaddress' as const, address: 'b@example.com', split: 5 };
  const guest = { name: 'Guest', type: 'lnaddress' as const, address: 'g@example.com', split: 5, customKey: '696969', customValue: 'g' };
  const c = { name: 'C', type: 'lnaddress' as const, address: 'c@example.com', split: 5 };
  const block = (splits: [number, number, number], third: ValueRecipient = guest): ValueBlock => ({
    type: 'lightning',
    method: 'keysend',
    recipients: [{ ...a, split: splits[0] }, { ...b, split: splits[1] }, { ...third, split: splits[2] }],
  });
  const rows = (splits: [number, number, number], state: ZapSessionState, third: ValueRecipient = guest) =>
    buildZapSheetEntries(
      calculateValueSplits(block(splits, third), ZAP_SATS),
      selectTargetProgress(state, TARGET_KEY),
      ZAP_SATS
    );
  const pay = (state: ZapSessionState, row: { key: string; alloc: { sats: number } }, handoffId: number) =>
    [
      { type: 'handedOff' as const, targetKey: TARGET_KEY, recipientKey: row.key, sats: row.alloc.sats, zapSats: ZAP_SATS, handoffId },
      { type: 'confirmedPaid' as const, targetKey: TARGET_KEY, recipientKey: row.key },
    ].reduce(zapSessionReducer, state);

  it('caps a share the new split grew at what is left, after a split change between openings', () => {
    const first = rows([90, 5, 5], EMPTY_ZAP_SESSION);
    assert.equal(first[0].alloc.sats, 900);
    const paidA = pay(EMPTY_ZAP_SESSION, first[0], 1);

    // The publisher changes the split to 5/90/5; the sheet opens again.
    const reopened = rows([5, 90, 5], paidA);
    assert.equal(reopened[0].alloc.sats, 900, 'a paid row keeps what it was paid');
    assert.equal(reopened[1].alloc.sats, 100, 'B gets what is left, not 900');
    assert.equal(reopened[1].capped, true);
    const next = nextZapEntry(reopened, selectTargetProgress(paidA, TARGET_KEY))!;
    assert.equal(next.alloc.recipient.name, 'B');

    const paidB = pay(paidA, next, 2);
    const done = rows([5, 90, 5], paidB);
    const progress = selectTargetProgress(paidB, TARGET_KEY);
    assert.equal(allPayableZapEntriesPaid(done, progress), true);
    assert.equal(zapCompletion(done, progress).sentSats, ZAP_SATS);
  });

  it('refuses a handoff that would pass the chosen amount', () => {
    const first = rows([90, 5, 5], EMPTY_ZAP_SESSION);
    const paidA = pay(EMPTY_ZAP_SESSION, first[0], 1);
    const stale = { type: 'handedOff' as const, targetKey: TARGET_KEY, recipientKey: first[1].key, sats: 900, zapSats: ZAP_SATS, handoffId: 2 };
    assert.equal(zapSessionReducer(paidA, stale), paidA, 'B at its new 900-sat share is refused');
    const fits = zapSessionReducer(paidA, { ...stale, sats: 100 });
    assert.equal(selectTargetProgress(fits, TARGET_KEY)[first[1].key]?.phase, 'opened');
    assert.equal(zapSessionReducer(paidA, { ...stale, sats: 0 }), paidA, 'nothing to hand off');
  });

  it('counts a payment that may have gone through: an unconfirmed handoff holds its sats', () => {
    const first = rows([90, 5, 5], EMPTY_ZAP_SESSION);
    const openedA = zapSessionReducer(EMPTY_ZAP_SESSION, {
      type: 'handedOff', targetKey: TARGET_KEY, recipientKey: first[0].key, sats: 900, zapSats: ZAP_SATS, handoffId: 1,
    });
    const returned = zapSessionReducer(openedA, { type: 'walletReturned' });
    const reopened = rows([5, 90, 5], returned);
    assert.equal(reopened[0].alloc.sats, 900, 'a retry asks for the same 900 sats');
    assert.equal(reopened[1].alloc.sats, 100);
    assert.equal(zapBudgetFor(selectTargetProgress(returned, TARGET_KEY), first[0].key, ZAP_SATS), ZAP_SATS);
  });

  it('stops when the amount is spent: a share with nothing left is skipped, and the Zap is done', () => {
    // A and C first: 900 + 50. The split then moves 90% to B, with 50 sats left.
    const first = rows([90, 5, 5], EMPTY_ZAP_SESSION, c);
    const paidAC = pay(pay(EMPTY_ZAP_SESSION, first[0], 1), first[2], 2);
    const reopened = rows([5, 90, 5], paidAC, c);
    assert.equal(reopened[1].alloc.sats, 50, 'B gets the 50 sats left');
    const paidB = pay(paidAC, reopened[1], 3);
    const progress = selectTargetProgress(paidB, TARGET_KEY);
    assert.equal(zapCompletion(rows([5, 90, 5], paidB, c), progress).sentSats, ZAP_SATS);

    // Paid in full before the change: a share the new split adds has nothing left.
    const paidAll = pay(paidAC, first[1], 3);
    const spent = rows([5, 90, 5], paidAll, c);
    const spentProgress = selectTargetProgress(paidAll, TARGET_KEY);
    assert.equal(nextZapEntry(spent, spentProgress), null);
    assert.equal(allPayableZapEntriesPaid(spent, spentProgress), true);
    const withNewcomer = buildZapSheetEntries(
      calculateValueSplits({ ...block([5, 90, 5], c), recipients: [...block([5, 90, 5], c).recipients, { name: 'D', type: 'lnaddress', address: 'd@example.com', split: 50 }] }, ZAP_SATS),
      spentProgress,
      ZAP_SATS
    );
    const newcomer = withNewcomer.find((row) => row.alloc.recipient.name === 'D')!;
    assert.equal(newcomer.alloc.sats, 0, 'the amount is spent');
    assert.equal(nextZapEntry(withNewcomer, spentProgress), null, 'so nothing is offered');
    assert.equal(allPayableZapEntriesPaid(withNewcomer, spentProgress), true, 'and the Zap is done');
  });

  it('opens the wallet only for a handoff the store recorded, or an extra tip on a paid row', () => {
    const first = rows([90, 5, 5], EMPTY_ZAP_SESSION);
    const paidA = pay(EMPTY_ZAP_SESSION, first[0], 1);
    const tryB = (sats: number) => {
      const state = zapSessionReducer(paidA, {
        type: 'handedOff', targetKey: TARGET_KEY, recipientKey: first[1].key, sats, zapSats: ZAP_SATS, handoffId: 7,
      });
      return handoffStands(selectTargetProgress(state, TARGET_KEY)[first[1].key], 7);
    };
    assert.equal(tryB(900), false, 'refused: no wallet opens');
    assert.equal(tryB(100), true);
    assert.equal(handoffStands(selectTargetProgress(paidA, TARGET_KEY)[first[0].key], 9), true, 'Pay Again');
    const opened = { phase: 'opened' as const, sats: 100, handoffId: 6, isRetry: false };
    assert.equal(handoffStands(opened, 7), false, 'an older handoff is not this one');
  });

  it('pays the split as is when nothing changed', () => {
    const plain = rows([90, 5, 5], EMPTY_ZAP_SESSION);
    assert.deepEqual(plain.map((row) => row.alloc.sats), [900, 50, 50]);
    assert.deepEqual(plain.map((row) => row.capped), [false, false, false]);
    const paidA = pay(EMPTY_ZAP_SESSION, plain[0], 1);
    assert.deepEqual(rows([90, 5, 5], paidA).map((row) => row.alloc.sats), [900, 50, 50]);
  });
});
