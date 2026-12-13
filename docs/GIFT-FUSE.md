# Token co-seal (in-mint)

Status: **signet only**, gated to test networks.

Co-seals an allocation of an existing RGB20 onto each minted RGB21 UDA, in the mint transaction.
One claim, one tx: the claimer gets the NFT and `perNft` of the token on the same output. Built on
`presign_sale` (co-signed sale). The launchpad input is a pre-signed coin holding `perNft`.

## TX layout (surcharge 330 sat)

```
in  0  claimer funding
in  1  escrow pre-signed coin        SIGHASH_SINGLE|ANYONECANPAY
out 0  OP_RETURN                     RGB commitment (the token transfer)
out 1  coin sats back to escrow      coin + 330   (pre-signed payout)
out 2  NFT seal                      UDA genesis + perNft token   330 sat
out 3  mint price -> launchpad
out 4  change -> claimer
```

UDA genesis is adopted locally (no on-chain commitment). The token on out 2 is a real transfer the
claimer accepts.

## Wallet — `src/rgb/LiteWallet.mjs`

`mintClaimGift()`:
- `presignedBuyPsbt(claimPsbt, inputs, sealScript, …)` builds the tx on the template; price (out 3)
  and change appended (SIGHASH covers in1/out1 only).
- stages a witness receive for the token at out 2; `sealScript = witnessSealScript(rr.invoice)`.
- mints the UDA at out 2 via `udaGenesisFor(txid, 2)`.
- launchpad co-signs; `checkCosignedPartial` rejects a tx that broke the pre-signed output.
- stores `giftRecipientId`, `giftInvoice`, `giftAccept {consignment, templateTxid, sealScript}`.

Accept (`instantPost`, `e.mint` branch): adopt the UDA, then take the token in like a bought instant
listing:
1. `completePresignedConsignment(consignment, templateTxid, <tx hex>)`
2. `expectPurchases([…, giftRecipientId])` — match the pre-signed seal without a derived blinding
3. `postOwnV1({invoice: giftInvoice, recipientId, completed})`
4. refresh — shows `WaitingConfirmations`, settles on confirmation.

`recoverWitnessPurchase` / `reopenPresignedReceive` do **not** credit a co-seal; use the `postOwnV1`
path.

### Transport fix — `src/rgb/rgbFetch.mjs`

rgb-lib stores endpoints as `rpc(s)://`. Native rgb-lib rewrites to `http(s)://` before the call;
the wasm build leaked the raw scheme to `fetch`, which rejects `rpcs` and every proxy post/GET failed
silently. `send()` now rewrites via `httpUrl()` for the call, reporting the original `rpc(s)` url back
to the engine.

## Escrow — `drops.mjs`, `server.mjs`

- `setGift` — `POST /api/admin/nft/gift` `{assetId, perNft, cap, select}`. Off unless a gift is set
  and `canGiftStock`. Changing token or `perNft` clears the pool.
- `giftStock` — `POST /api/admin/nft/gift/stock` `{slug, count}`. Pins fresh witness outputs holding
  `perNft`, presigns at min-conf 0. Returns `{slug, stocked, pool, free}`.
- `mintClaimNow` serves a gift claim only when: gift set, `canGiftStock`, a free gift-eligible NFT,
  and a free stocked coin. Else plain claim. All-gift or all-plain per claim.

Admin routes: `Authorization: Bearer <token>`, local-only unless `ADMIN_REMOTE=yes`.

### Restock (drains stale stash allocations)

`giftStock` fails with `bdk … UTXO not found … txid: <x> vout: <v>` on stale allocations. Loop marks
each spent and retries:

```sh
TOK=$(cat data-signet/admin-token)
for i in $(seq 1 50); do
  R=$(curl -s -XPOST localhost:8792/api/admin/nft/gift/stock \
    -H "authorization: Bearer $TOK" -H 'content-type: application/json' -d '{"slug":"<slug>","count":1}')
  echo "$R" | grep -q '"stocked"' && { echo "$R"; break; }
  TX=$(echo "$R" | grep -oE 'txid: [0-9a-f]{64}' | awk '{print $2}')
  V=$(echo "$R"  | grep -oE 'vout: [0-9]+' | awk '{print $2}')
  [ -z "$TX" ] && { echo "$R"; break; }
  curl -s -XPOST localhost:8792/api/admin/engine/mark-spent \
    -H "authorization: Bearer $TOK" -H 'content-type: application/json' -d "{\"outpoint\":\"$TX:$V\"}" >/dev/null
done
```

`mark-spent` force-marks an outpoint spent; on mainnet only run it against the exact outpoint the
error names.

## Limits

- Signet-gated. Lift the guard and set real `perNft`/`cap` after a clean signet run.
- NFTs minted before `giftInvoice` was stored cannot self-heal.
- Amounts are in token units at the token's precision.
- The token is an independent allocation on the NFT output. Carrying it with the NFT on resale (both
  assets in one transfer on sale) is not built; the market/listing path is single-asset.
