# Module: v4v (Value for Value)

Files: `src/engine/v4v/value4value.ts`, `src/engine/v4v/zapProgress.ts` and `src/engine/v4v/lightningPayment.ts` (all pure, no Expo imports).
UI: `src/components/BoostZapModal.tsx`, opened from `src/app/player.tsx`, `src/app/episode/[id].tsx` and `src/app/podcast/[id].tsx`.
Data: `ValueBlock` is parsed from the feed by `feedParser.ts` and stored on `Podcast.valueBlock` and `Episode` (`value_json` columns). When the feed has none, the store backfills it with `lookupPodcastIndexValueBlock` (see [discovery.md](discovery.md)).

## Purpose

Send one-time Lightning payments ("zaps") to Podcasting 2.0 creators, split across the recipients the feed lists. Spruce holds no funds and has no wallet. It builds an invoice or payment link and hands it to a wallet app on the phone. There is no streaming payment.

Product rule (ADR-019): a hand-off to a wallet is never taken as payment. A recipient counts as paid only when its LNURL verify URL (LUD-21) reports `settled: true`, or when the user confirms it.

## Public API: `value4value.ts`

| Export | Behavior |
|---|---|
| Types | `ValueRecipientType` (`'node' \| 'lnaddress'`), `ValueRecipient`, `ValueBlock`, `ValueSplitAllocation`, `BoostagramParams`, `BoostagramPayload`, `LnurlPayInvoiceResult` (with optional `verifyUrl`), `WalletAppDescriptor`, `KeysendFallbackInfo` |
| `BOOSTAGRAM_TLV_KEY` | `7629169`, the Podcasting 2.0 boostagram TLV record |
| `DEFAULT_ZAP_PRESET_SATS` | `[100, 500, 1000, 2500, 5000, 10000]` |
| `LIGHTNING_WALLETS` | Default (`lightning:`), Phoenix, Zeus, Alby Go, Primal, Breez, Wallet of Satoshi, Strike, BlueWallet |
| `isValidLnAddress`, `isValidNodeAddress`, `isValidBolt11` | Input checks. A Lightning address host and every LNURL URL host must pass `isPublicHostname` (`utils/publicHost.ts`), the rule the server and the clip page share (Punycode TLDs accepted; IP literals, a trailing dot, `localhost`, `.local`, `.internal`, `home.arpa` refused) |
| `decodeBolt11AmountMsat(bolt11)`, `decodeBolt11ExpiresAtMs(bolt11)` | Read the invoice amount (with `BigInt`) and expiry, so the app can check the invoice and know when it can no longer be paid |
| `parseValueBlockFromNode(node)` | Parses `<podcast:value type="lightning">` and `<podcast:valueRecipient>` from parsed XML. A recipient record on the Boostagram key `7629169`, in any spelling a wallet reads as that number (`07629169`, `+7629169`, `0x746971`), is dropped: the Boostagram wins |
| `zapCustomRecord(recipient)` | The record a payment carries, by the same rule. `canOneTapKeysend`, `buildKeysendFallbackInfo` and the Zap sheet's manual-record text read records only through it, so a block stored before the rule is held to it too |
| `parseValueBlockFromPodcastIndexJson(value)` | Parses the Podcast Index `value` object |
| `resolveEffectiveValueBlock(episodeValue, podcastValue)` | The episode block wins when it has recipients |
| `calculateValueSplits(valueBlock, totalSats)` | Fee recipients first, then the rest by split, rounded with the largest-remainder method so the parts add up to `totalSats` |
| `buildBoostagramPayload(params)`, `formatBoostagramComment(params)` | Boostagram JSON with `app_name: 'Spruce'` and a comment for LNURL-pay. The builder checks the feed’s access details and address with the shared feed privacy rules. Public feed URLs retain harmless query parameters. Private feed URLs, complete restored Archive GUIDs and GUIDs carrying credentials are omitted independently. The boost and manual keysend details still work without either field. |
| `resolveLnAddressToLnurlpUrl(lnAddress)` | `name@host` to `https://host/.well-known/lnurlp/name` |
| `requestLnurlPayInvoice(lnAddress, sats, comment, signal)` | HTTPS-only LNURL-pay (LUD-06, LUD-12, LUD-16, LUD-21). Checks `minSendable` / `maxSendable` and the returned invoice amount. Keeps the `verify` URL only when it is a safe public HTTPS URL. |
| `isLnurlVerifySettled(body)`, `checkLnurlPaymentSettled(verifyUrl, signal)` | LUD-21 check, 8 s timeout. Only a literal `settled: true` without an error status counts. |
| `buildWalletDeepLink(scheme, bolt11)` | Wallet URL for the chosen app |
| `canOneTapKeysend(recipient)` | True only for a `node` recipient without a `zapCustomRecord`. A deep link cannot carry TLV records, so on a shared node the node owner would get the sats. |
| `canPayByInvoice(recipient)`, `canZapRecipient(recipient)` | An invoice pays only an `lnaddress` recipient without a `zapCustomRecord`, the share page's `pagePaysByInvoice` rule: an invoice cannot carry the record a guest on a shared account is routed by. Spruce has no other path for such an address, so it can pay any `node` and only those addresses. |
| `requestRecipientInvoice(recipient, sats, comment, signal)` | `requestLnurlPayInvoice` for one split recipient; refuses one `canPayByInvoice` rejects before any request. The Zap sheet gets every invoice through it. |
| `buildKeysendFallbackInfo(...)` | Node pubkey, amount and boostagram TLV for manual keysend |
| `formatSats(sats)` | Display helper |

## Public API: `zapProgress.ts`

| Export | Behavior |
|---|---|
| `MAX_ZAP_SATS` (10 000 000), `MAX_ZAP_SATS_DIGITS`, `parseZapAmountInput(text)` | Digits only, capped at the maximum, with a `capped` flag for the UI |
| `VERIFY_POLL_INTERVAL_MS` (2.5 s), `VERIFY_POLL_TIMEOUT_MS` (30 s), `pollUntilSettled(check, options)` | Polls a settlement check. A failed check counts as not settled, never as paid. Returns `settled`, `unsettled` or `cancelled`. |
| `ZapRecipientProgress` | `opened` (handed to a wallet), `verifying` (polling LUD-21), `unconfirmed` (no proof; the user must confirm), `paid` (`via: 'verified' \| 'confirmed'`) |
| `zapSessionReducer`, `createZapSessionStore`, `EMPTY_ZAP_SESSION` | Progress per zap target (feed + episode + amount, `buildZapTargetKey`) and per recipient (`buildZapRecipientKeys`). Closing the sheet or moving to another episode never loses or redirects a part-paid split. A recipient's key uses the record a payment carries (`zapCustomRecord`), so a block stored with a record on the Boostagram key and the same block refreshed without it keep the same keys and paid states (1.0.4 round 4, Astra F4). |
| `reusableZapInvoice(progress, nowMs)` | A retry reuses the handed-off invoice while it can still be paid (with `ZAP_INVOICE_CLOCK_SKEW_MS`, 60 s), so a wallet refuses a second payment. An unknown expiry keeps the invoice. |
| `nextZapEntry(entries, progress)`, `allPayableZapEntriesPaid(entries, progress)` | The Zap sheet's next row and its Done state. A share Spruce cannot pay (`canZapRecipient`) is skipped and never Done: it stays listed with its own sats, never moved to anyone else. |
| `buildZapSheetEntries(allocations, progress, zapSats)`, `zapBudgetFor(progress, key, zapSats)`, `handoffStands(progress, handoffId)` | The Zap never pays past the chosen amount (1.0.4 final check F1). Every progress phase keeps the sats handed to the wallet (`sats`). A row handed off keeps those sats (a retry asks for the same amount); any other row pays its split share capped at what is left (`capped`), so a split changed between openings cannot overpay. The store refuses a `handedOff` past the budget (the amount less every other row's handed-off sats, paid or maybe paid), and the sheet opens or copies nothing for a refused handoff. A row with nothing left shows a note and no actions, and counts as done. "Pay Again" on a paid row stays a deliberate extra tip outside the budget. |
| `zapCompletion(entries, progress)` | The Done banner's numbers: only paid shares count as sent; the shares Spruce cannot pay are named with their sats as not sent (1.0.4 round 4, Astra F5). |
| `isZapRecipientPaid`, `needsZapConfirmation`, `countPaidRecipients`, `selectTargetProgress`, `listZapVerifyJobs`, `nextZapHandoffId` | Helpers |

## Public API: `lightningPayment.ts`

Display helpers for a Lightning invoice the user pays from a wallet. The Notes credit top-up sheet (`NotesPaywallModal.tsx`) uses them.

| Export | Behavior |
|---|---|
| `buildLightningPaymentUri(bolt11)` | `lightning:<bolt11>` through `buildWalletDeepLink`; throws on an invalid invoice |
| `formatSatsAmount(sats)` | `"3,150 sats"`, rounded to whole sats |
| `formatCountdown(remainingMs)` | `m:ss`, rounded up, never below `0:00` |

## Flow (`BoostZapModal`)

1. Resolve the value block for the episode or podcast and compute splits with `calculateValueSplits`.
2. Probe installed wallets with `Linking.canOpenURL(wallet.probeUrl)`.
3. The user pays one recipient at a time, in feed order (`nextZapEntry`). For an `lnaddress` recipient the modal gets an invoice with `requestRecipientInvoice` and opens it with `buildWalletDeepLink`. If the chosen wallet cannot open it, it falls back to `lightning:`. The recipient moves to `opened`.
4. When the app returns from the wallet, a recipient with a verify URL moves to `verifying` and is polled with `pollUntilSettled`. Without a verify URL, or when polling ends unsettled, it moves to `unconfirmed`, and the user confirms or retries.
5. For `node` recipients, offer a one-tap keysend link only when `canOneTapKeysend` is true; otherwise show `buildKeysendFallbackInfo` and copy buttons.
6. An `lnaddress` recipient with a custom record (`canPayByInvoice` false) stays in the list with its share, its record and a note, and no pay or copy action. When every share is such a one, the main button reads "Can't Pay From Spruce" and is disabled.

## Edge cases

- LNURL endpoints and verify URLs must be HTTPS on a public host. Unsafe redirects are refused.
- An invoice with no amount, or an amount that differs from the request, is rejected (`decodeBolt11AmountMsat`).
- The send button is disabled when the amount is 0 or the split has no allocations.
- iOS needs the wallet schemes in `LSApplicationQueriesSchemes` (`app.json`) and Android 11+ needs `<queries>` (added by `plugins/withCloudBackup.js`) for `canOpenURL` to work.

## Tests

`src/engine/__tests__/v4v.test.ts`: value block parsing, splits, LNURL address resolution, boostagram payloads, wallet deep links and keysend info, `requestLnurlPayInvoice` (with a fake fetch), and zap progress: return from the wallet (UI-02), retry reuse of the handed-off invoice, settlement polling, `canOneTapKeysend` (UI-03), per-target memory (UI-25), `parseZapAmountInput` (UI-45), and the `lightningPayment.ts` helpers. `BoostZapModal.tsx` has no automated tests.
