import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { XMLParser } from 'fast-xml-parser';

import {
  BOOSTAGRAM_TLV_KEY,
  buildBoostagramPayload,
  buildKeysendFallbackInfo,
  buildWalletDeepLink,
  calculateValueSplits,
  decodeBolt11AmountMsat,
  formatBoostagramComment,
  formatSats,
  isValidBolt11,
  parseValueBlockFromNode,
  parseValueBlockFromPodcastIndexJson,
  requestLnurlPayInvoice,
  resolveEffectiveValueBlock,
  resolveLnAddressToLnurlpUrl,
  ValueBlock,
} from '../v4v/value4value';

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

  it('omits empty optional fields cleanly for Podcast Zap', () => {
    const payload = buildBoostagramPayload({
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
      `phoenix:pay?invoice=${SAMPLE_BOLT11}`
    );
    assert.equal(
      buildWalletDeepLink('zeusln', SAMPLE_BOLT11),
      `zeusln:lightning:${SAMPLE_BOLT11}`
    );
    assert.equal(
      buildWalletDeepLink('breez', SAMPLE_BOLT11),
      `breez:lightning:${SAMPLE_BOLT11}`
    );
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
      buildWalletDeepLink('primal', SAMPLE_BOLT11),
      `primal:lightning:${SAMPLE_BOLT11}`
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
      `phoenix:pay?invoice=lntb500n1${BECH32_DATA_SAMPLE}`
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
